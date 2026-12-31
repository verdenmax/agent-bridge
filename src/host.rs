//! Guide: docs/components/runtime.md
use crate::{
    engine::{
        Config, Info, agy, check_project, claude, codex,
        decision::Decisions,
        files,
        library::{Library, Pins},
        task::{self, Managed, Task},
    },
    store::{Access, Store},
    wire::*,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{collections::HashMap, sync::Arc};
use tokio::{
    sync::{Mutex, broadcast, mpsc, oneshot},
    time::{Duration, timeout},
};

struct Job {
    op: Op,
    access: Access,
    reply: oneshot::Sender<Result<Value>>,
}
struct Route {
    cfg: Config,
    // The server/UUID binding can outlive its cwd. Keep the native lookup
    // separate from the project-specific handle used by grants and receipts.
    native_source: Option<String>,
    thread_ref: Option<String>,
    writer: Option<String>,
}
pub struct Host {
    pub db: Store,
    pub ssh: crate::ssh::Gateway,
    cfg: Config,
    queues: Mutex<HashMap<String, mpsc::Sender<Job>>>,
    // Wake hints only. The reader still builds its own authorized view.
    changes: broadcast::Sender<String>,
    managed: Mutex<HashMap<String, Managed>>,
    library: Library,
    quotas: crate::engine::quota::Quotas,
    // Immutable project binding per discovered session. Engine adapters revalidate cwd on use.
    routes: std::sync::RwLock<HashMap<String, Route>>,
    decisions: Decisions,
    observers: codex::Observers,
    uploads: files::Uploads,
    issued: files::Issued,
}
impl Host {
    pub async fn worker_idle(&self) -> bool {
        self.managed.lock().await.is_empty()
    }
    pub fn new(cfg: Config, db: Store) -> Arc<Self> {
        Arc::new(Self {
            cfg,
            ssh: Default::default(),
            db,
            queues: Mutex::default(),
            changes: broadcast::channel(64).0,
            managed: Mutex::default(),
            library: Library::default(),
            quotas: Default::default(),
            routes: Default::default(),
            decisions: Decisions::default(),
            observers: codex::Observers::default(),
            uploads: files::Uploads::default(),
            issued: Default::default(),
        })
    }
    fn config_for(&self, key: &str) -> Config {
        self.routes
            .read()
            .unwrap()
            .get(key)
            .map_or(&self.cfg, |route| &route.cfg)
            .clone()
    }
    fn native_source(&self, key: &str) -> String {
        self.routes
            .read()
            .unwrap()
            .get(key)
            .and_then(|route| route.native_source.clone())
            .unwrap_or_else(|| key.to_owned())
    }
    fn base_config(&self, a: &Access) -> Config {
        let mut cfg = self.cfg.clone();
        if let Some(root) = a.project() {
            cfg.project = root.into();
        }
        cfg
    }
    fn select_project(&self, a: &Access, project: Option<&str>) -> Result<Config> {
        let mut cfg = self.base_config(a);
        if let Some(path) = project {
            let path = project_path(path);
            ensure!(a.machine() || cfg.project == path, "DENIED");
            cfg.project = path.to_owned();
        }
        check_project(&cfg.project)?;
        Ok(cfg)
    }
    // A task selector cannot be combined with a different project or global root.
    // Never substitute the startup project for an unknown binding.
    async fn browse_files(&self, a: &Access, op: Op) -> Result<Value> {
        let (session, root, project) = match &op {
            Op::Files {
                session,
                root,
                project,
                ..
            }
            | Op::RevealFile {
                session,
                root,
                project,
                ..
            }
            | Op::ReadFile {
                session,
                root,
                project,
                ..
            }
            | Op::FileChunk {
                session,
                root,
                project,
                ..
            } => (session, root, project),
            _ => bail!("UNSUPPORTED"),
        };
        ensure!(
            [session, root, project]
                .iter()
                .filter(|s| s.is_some())
                .count()
                <= 1,
            "DENIED"
        );
        let base = self.base_config(a);
        let path = if let Some(key) = session {
            if key.starts_with("log-") {
                ensure!(a.workspace, "DENIED");
                self.library.file_project(&base, key, a.machine()).await?
            } else {
                self.routes
                    .read()
                    .unwrap()
                    .get(key)
                    .context("STALE_BINDING")?
                    .cfg
                    .project
                    .clone()
            }
        } else if let Some(id) = root {
            files::location(a, id)?
        } else {
            ensure!(a.workspace, "DENIED");
            // Compatibility for old project-only clients. Machine-wide task
            // discovery alone must not make arbitrary paths into file roots.
            let path = project
                .as_deref()
                .map(|s| project_path(s).to_owned())
                .unwrap_or_else(|| base.project.clone());
            if path != base.project && a.peer != LOCAL {
                ensure!(a.machine(), "DENIED");
                let known = self
                    .routes
                    .read()
                    .unwrap()
                    .values()
                    .any(|r| r.cfg.project == path);
                ensure!(
                    known || self.library.projects(&base).await?.contains(&path),
                    "DENIED"
                );
            }
            path
        };
        let access = a.clone();
        let result =
            tokio::task::spawn_blocking(move || files::browse(&path, &op, &access)).await??;
        match result {
            files::Browse::Data(value) => Ok(value),
            files::Browse::Reveal(file) => {
                crate::platform::reveal_file(file)
                    .await
                    .context("FILE_MANAGER_UNAVAILABLE")?;
                Ok(json!({"requested":true}))
            }
        }
    }
    fn in_scope(&self, a: &Access, key: &str) -> bool {
        a.machine()
            || a.session.as_deref() == Some(key)
            || (a.workspace
                && (key == "@create"
                    || key.starts_with("log-")
                    || self.routes.read().unwrap().get(key).is_some_and(|r| {
                        r.cfg.project == a.project().unwrap_or(&self.cfg.project)
                    })))
    }
    fn remember(&self, info: &mut Info, cfg: &Config) -> Result<()> {
        let mut routes = self.routes.write().unwrap();
        let mut native_source = None;
        if !info.managed
            && let Some(prior) = routes.get(&info.session)
            && prior.cfg.project != cfg.project
        {
            // Never rebind the old handle. A delayed send or a single-session
            // grant issued for the old project must not follow a directory move.
            let key = info.project_session(&cfg.project)?;
            native_source = Some(std::mem::replace(&mut info.session, key));
        }
        let route = routes.entry(info.session.clone()).or_insert_with(|| Route {
            cfg: cfg.clone(),
            native_source,
            thread_ref: info.thread_ref.clone(),
            writer: None,
        });
        ensure!(route.cfg.project == cfg.project, "STALE_BINDING");
        Ok(())
    }
    fn row(&self, mut item: Info, a: &Access) -> Value {
        let cfg = self.config_for(&item.session);
        item.project = a.workspace.then_some(cfg.project.clone());
        let mut row = json!(item);
        if !a.workspace && a.files {
            // A task-only phone cannot infer folder access from a redacted path.
            row["task_files"] = json!(a.file_policy.describes(&cfg.project));
        }
        if a.workspace && row["thread_ref"].is_string() {
            row["can_pin"] = json!(a.write);
        }
        if a.workspace && cfg.project != self.cfg.project {
            row["external"] = json!(true);
        }
        row
    }
    async fn running(&self, cfg: &Config) -> Vec<Info> {
        let (cx, cc) = tokio::join!(
            timeout(
                Duration::from_secs(4),
                codex::list(cfg, Some(&self.observers))
            ),
            claude::list(cfg)
        );
        let mut out = cx.ok().and_then(Result::ok).unwrap_or_default();
        out.extend(cc.unwrap_or_default());
        out
    }
    async fn list(&self, a: &Access) -> Result<Vec<Info>> {
        let mut out = self.running(&self.cfg).await;
        // Cache only bindings, never conversation content. A transient probe failure must not
        // redirect an already selected foreign session to the fallback working directory.
        out.retain_mut(|r| {
            let Some(project) = r.project.clone() else {
                return false;
            };
            self.remember(
                r,
                &Config {
                    project,
                    ..self.cfg.clone()
                },
            )
            .is_ok()
        });
        self.observers.reconcile(&out).await;
        out.retain(|s| self.in_scope(a, &s.session));
        let managed = self.managed.lock().await.clone();
        for (key, m) in managed {
            if !self.in_scope(a, &key) {
                continue;
            }
            // A failed metadata refresh must not hide the live binding.
            let _ = m.refresh(None).await;
            out.push(m.info().await)
        }
        let mut archived = None;
        for item in &mut out {
            if item.managed
                && item.engine == "codex"
                && item.state == "idle"
                && let Some(reference) = &item.thread_ref
            {
                if archived.is_none() {
                    archived = Some(self.library.archived_threads(&self.cfg).await);
                }
                let project = self.config_for(&item.session).project;
                if archived.as_ref().is_some_and(|keys| {
                    keys.contains(&pin_key(&project.to_string_lossy(), reference))
                }) {
                    item.readonly_reason = Some("ARCHIVED");
                    item.actions.retain(|a| matches!(*a, "history" | "models"));
                }
            }
            self.capabilities(item, a).await;
        }
        Ok(out)
    }
    async fn capabilities(&self, item: &mut Info, a: &Access) {
        if item.managed && a.peer == LOCAL && item.state != "active" {
            item.actions.push("close");
        }
        if item.engine == "codex"
            && item
                .actions
                .iter()
                .any(|s| matches!(*s, "send" | "steer" | "interrupt" | "observe"))
        {
            item.actions.push("stream");
            let input = item.actions.contains(&"send") || item.actions.contains(&"steer");
            if input {
                item.actions.push("upload");
            }
            if input && a.decide {
                item.actions.push("reviewer");
                if a.sandbox {
                    item.actions.push("permission")
                }
            }
        }
        if item.managed && item.engine == "claude" && item.actions.contains(&"send") {
            item.actions.push("upload");
        }
        if a.decide
            && item.actions.contains(&"observe")
            && let Some(action) = self.observers.subscription(&item.session, a).await
        {
            item.actions.retain(|s| *s != "observe");
            item.actions.push(action);
        }
        if !a.workspace {
            item.thread_ref = None;
        }
        if a.peer != LOCAL {
            item.actions.retain(|s| {
                !matches!(*s, "cancel" | "claude_join")
                    && (!matches!(*s, "observe" | "detach") || a.decide)
                    && (!matches!(*s, "rename" | "compact" | "review" | "fork") || a.workspace)
                    && (*s != "mode" || a.workspace && a.decide && a.sandbox && a.machine())
                    && (!matches!(*s, "interrupt" | "redirect") || a.interrupt)
                    && (a.write || matches!(*s, "history" | "models"))
            });
        }
    }
    async fn acp_models(&self, a: &Access, defaults: &Value) -> Vec<Value> {
        let sessions: Vec<_> = self
            .managed
            .lock()
            .await
            .iter()
            .filter(|(key, _)| self.in_scope(a, key))
            .filter_map(|(_, m)| {
                if let Managed::Acp(v) = m {
                    Some(v.clone())
                } else {
                    None
                }
            })
            .collect();
        let mut options: std::collections::BTreeMap<String, Value> = Default::default();
        for session in sessions {
            for model in session.creation_models(defaults).await {
                let key = model["id"].as_str().unwrap_or_default().to_owned();
                // A current model with no effort selector explicitly takes
                // precedence over an unverified preference from another task.
                if options.get(&key).is_none_or(|prior| {
                    prior["saved_effort"] == true
                        || model["saved_effort"] != true
                            && model["efforts"].as_array().is_some_and(|e| !e.is_empty())
                }) {
                    options.insert(key, model);
                }
            }
        }
        // Preserve a saved selection across host restarts. Mark it as a
        // preference, never as evidence that the engine offers this model.
        if options.is_empty()
            && defaults["harness"] == "antigravity"
            && let Some(id) = defaults["model"].as_str().filter(|id| model_id(id))
        {
            let levels: Vec<_> = defaults["effort"]
                .as_str()
                .filter(|e| identifier(e))
                .into_iter()
                .collect();
            return vec![json!({"id":id,"efforts":levels,"saved":true})];
        }
        options.into_values().collect()
    }
    // Scoped discovery uses in-memory negotiated options only. Do not start
    // CLIs or send the entire model menu on each authorization check.
    async fn acp_revision(&self, a: &Access, scope: &mut Value) -> Result<Vec<Value>> {
        let models = self.acp_models(a, &scope["defaults"]).await;
        scope["acp_revision"] = json!(digest(serde_json::to_vec(&models)?));
        Ok(models)
    }
    async fn settings(&self, a: &Access, cfg: &Config, op: &Op) -> Result<Value> {
        let defaults = self.db.preferences(a).await?;
        let selection = task::Selection::new(&defaults, op)?;
        // Saving a preference never requires the engine to be installed.
        if matches!(op, Op::Create { .. }) {
            cfg.program(selection.engine).await?;
        }
        // Only the new session can confirm its model and dependent effort.
        // A cold host has no live ACP catalog, even for valid saved defaults.
        let acp = if selection.engine == "antigravity" && matches!(op, Op::Configure { .. }) {
            Some(self.acp_models(a, &defaults).await)
        } else {
            None
        };
        selection.resolve(cfg, acp.as_deref()).await
    }
    async fn installations(&self, cfg: &Config, local: bool) -> Result<Value> {
        let report = cfg.engine_report(local).await?;
        self.quotas.observe_installations(&report);
        Ok(report)
    }
    pub async fn engine_check(&self) -> Result<Value> {
        let report = self.installations(&self.cfg, true).await?;
        self.quotas.recheck_installations();
        Ok(report)
    }

    async fn catalog(&self, a: &Access, defer_models: bool) -> Result<Value> {
        if !a.workspace {
            return Ok(
                json!({"workspace":false,"write":a.write,"decide":a.decide,"sandbox":a.sandbox}),
            );
        }
        let base = self.base_config(a);
        let mut projects = std::collections::BTreeSet::from([base.project.clone()]);
        if a.machine() {
            projects.extend(self.library.projects(&base).await?);
            projects.extend(
                self.routes
                    .read()
                    .unwrap()
                    .values()
                    .map(|r| r.cfg.project.clone()),
            );
        }
        let defaults = self.db.preferences(a).await?;
        let mut result = json!({"workspace":true,"write":a.write,"decide":a.decide,"sandbox":a.sandbox,"files":a.files,"machine":a.machine(),"project":base.project,"projects":projects,
            "defaults":defaults,"model_project":base.project,"harnesses":{}});
        let acp = self.acp_revision(a, &mut result).await?;
        // Refresh before the stdio probe. A lower-priority Windows CLI may
        // still be cached and launchable after another one is installed.
        if a.write {
            result["installations"] = self.installations(&base, false).await?;
        }
        for h in task::ENGINES {
            if defer_models && h == "codex" && result["defaults"]["harness"] != "codex" {
                result["deferred_models"] = json!([h]);
                result["harnesses"][h] = json!([]);
            } else {
                result["harnesses"][h] = json!(task::models(&base, h, &acp).await?);
            }
        }
        Ok(result)
    }
    async fn managed_thread(&self, reference: &str) -> Option<Info> {
        // New tasks learn their native ID on the first turn. Read the current
        // binding without holding the pool lock while waiting for task state.
        let tasks: Vec<_> = self.managed.lock().await.values().cloned().collect();
        for task in tasks {
            let info = task.info().await;
            if !(info.engine == "antigravity" && info.state == "offline")
                && info.thread_ref.as_deref() == Some(reference)
            {
                return Some(info);
            }
        }
        None
    }
    async fn attach(&self, a: &Access, key: &str) -> Result<Value> {
        if key.starts_with("log-agy-") {
            let base = self.base_config(a);
            let saved = self
                .library
                .saved_record(&base, key, a.machine(), true)
                .await?;
            let cfg = saved.config(&base, a.machine())?;
            let reference = binding("ref", "antigravity", &saved.id);
            let session = if let Some(info) = self.managed_thread(&reference).await {
                ensure!(
                    self.in_scope(a, &info.session)
                        && self.config_for(&info.session).project == cfg.project,
                    "DENIED"
                );
                info.session
            } else {
                ensure!(self.managed.lock().await.len() < 32, "BUSY");
                ensure!(saved.idle(&cfg).await?, "WRITER_BUSY");
                let task = agy::Managed::new(
                    &cfg,
                    agy::Start::Load(&saved.id),
                    self.decisions.clone(),
                    &Value::Null,
                )
                .await?;
                self.register(&cfg, Managed::Acp(task)).await?.session
            };
            return Ok(json!({"state":"accepted","detail":session}));
        }
        let prior = self
            .library
            .conversation(&self.base_config(a), key, a.machine())
            .await?;
        let cfg = prior.cfg.clone();
        let accepted = |key: String| json!({"state":"accepted","detail":key});
        let live = task::attached(&cfg, prior.engine, &prior.native).await?;
        let reference = binding("ref", prior.engine, &prior.native);
        let managed = self.managed_thread(&reference).await;
        if let Some(mut live) = live {
            let project = live.project.as_ref().context("STALE_BINDING")?;
            // The log was authorized in its original project. Independently
            // authorize the target supplied by the loaded thread, never the UI.
            if project != &cfg.project {
                ensure!(a.machine(), "DENIED");
                check_project(project)?;
            }
            let cfg = Config {
                project: project.clone(),
                ..cfg
            };
            ensure!(managed.is_none_or(|m| m.state != "active"), "BUSY");
            self.remember(&mut live, &cfg)?;
            self.observers.reconcile(std::slice::from_ref(&live)).await;
            return Ok(accepted(live.session));
        }
        if prior.engine == "codex" && managed.as_ref().is_none_or(|m| m.state != "active") {
            ensure!(!codex::writer_busy(&cfg, &prior.native), "WRITER_BUSY");
        }
        // All creates share the existing @create writer queue. Reopening returns the same binding.
        if let Some(info) = managed {
            ensure!(
                self.config_for(&info.session).project == cfg.project
                    && self.in_scope(a, &info.session),
                "DENIED"
            );
            let binding = self
                .managed
                .lock()
                .await
                .get(&info.session)
                .cloned()
                .context("STALE_BINDING")?;
            binding.refresh(Some(&prior.origin)).await?;
            return Ok(accepted(info.session));
        }
        // A running log forbids a second writer, not reuse of the original one.
        ensure!(!prior.running, "BUSY");
        let task = Managed::Cli(Task::resume(prior, self.decisions.clone()).await?);
        Ok(accepted(self.register(&cfg, task).await?.session))
    }
    async fn create(&self, a: &Access, op: &Op, project: Option<&str>) -> Result<Value> {
        let cfg = self.select_project(a, project)?;
        let spec = self.settings(a, &cfg, op).await?;
        ensure!(self.managed.lock().await.len() < 32, "BUSY");
        let Op::Create { fork, .. } = op else {
            bail!("UNSUPPORTED")
        };
        let source = fork.as_deref();
        let live = source.filter(|key| !key.starts_with("log-"));
        if let Some(key) = live {
            ensure!(
                self.in_scope(a, key) && self.config_for(key).project == cfg.project,
                "DENIED"
            );
        }
        let managed = if spec["harness"] == "antigravity" {
            let parent = match source {
                Some(key) if key.starts_with("log-agy-") => {
                    let saved = self.library.saved_record(&cfg, key, false, true).await?;
                    ensure!(saved.fork, "UNSUPPORTED");
                    Some(saved.id)
                }
                Some(key) => {
                    let Some(Managed::Acp(m)) = self.managed.lock().await.get(key).cloned() else {
                        bail!("STALE_BINDING")
                    };
                    Some(m.fork_parent()?.to_owned())
                }
                None => None,
            };
            let start = parent.as_deref().map_or(agy::Start::New, agy::Start::Fork);
            let m = agy::Managed::new(&cfg, start, self.decisions.clone(), &spec).await?;
            Managed::Acp(m)
        } else {
            let engine = spec["harness"].as_str().context("BAD_HARNESS")?;
            let mut parent_binding = None;
            let mut parent_title = None;
            let source_ref = if let Some(key) = live {
                let info = self
                    .list(a)
                    .await?
                    .into_iter()
                    .find(|item| item.session == key)
                    .context("STALE_BINDING")?;
                ensure!(info.readonly_reason != Some("ARCHIVED"), "ARCHIVED");
                ensure!(
                    info.engine == engine && info.actions.contains(&"fork"),
                    "UNSUPPORTED"
                );
                if info.managed {
                    parent_binding = Some(
                        self.managed
                            .lock()
                            .await
                            .get(key)
                            .cloned()
                            .context("STALE_BINDING")?,
                    );
                } else {
                    parent_title = info.title;
                }
                Some(info.thread_ref.context("STALE_BINDING")?)
            } else {
                None
            };
            let origin = if let Some(key) = source {
                let origin = self
                    .library
                    .fork(&cfg, key, engine, source_ref.as_deref())
                    .await?;
                if let Some(parent) = parent_binding {
                    parent.refresh(Some(&origin)).await?;
                    parent_title = parent.info().await.title;
                }
                Some(origin)
            } else {
                None
            };
            let task = Task::new(&cfg, spec, self.decisions.clone(), origin)?;
            Managed::Cli(
                task.materialize_branch(&self.library, parent_title.as_deref())
                    .await?,
            )
        };
        let info = self.register(&cfg, managed).await?;
        Ok(json!({"state":"accepted","detail":info.session}))
    }
    async fn register(&self, cfg: &Config, managed: Managed) -> Result<Info> {
        let mut info = managed.info().await;
        let mut pool = self.managed.lock().await;
        ensure!(pool.len() < 32, "BUSY");
        if let Managed::Acp(new) = &managed {
            ensure!(
                !pool
                    .values()
                    .any(|m| matches!(m,Managed::Acp(prior) if prior.same_session(new))),
                "STALE_BINDING"
            );
        }
        self.remember(&mut info, cfg)?;
        pool.insert(info.session.clone(), managed);
        Ok(info)
    }
    async fn media_scopes(&self, session: &str) -> Vec<String> {
        let mut scopes = vec![session.to_owned()];
        let task = self.managed.lock().await.get(session).cloned();
        let reference = if let Some(task) = task {
            task.info().await.thread_ref
        } else {
            self.routes
                .read()
                .unwrap()
                .get(session)
                .and_then(|r| r.thread_ref.clone())
        };
        if let Some(reference) = reference
            && let Some(project) = self.config_for(session).project.to_str()
        {
            scopes.push(pin_key(project, &reference));
        }
        scopes
    }
    async fn remember_media(&self, session: &str, labels: files::Labels) {
        let scopes = self.media_scopes(session).await;
        if scopes.len() == 1
            && let Some(Managed::Cli(task)) = self.managed.lock().await.get(session).cloned()
        {
            // The first managed Claude turn may not have its native UUID yet.
            // Keep the live scope now and add the archive scope once verified.
            let db = self.db.clone();
            let labels = labels.clone();
            let cfg = self.config_for(session);
            tokio::spawn(async move {
                if let Some(project) = cfg.project.to_str()
                    && let Some(reference) = task.first_thread_ref().await
                {
                    let _ = db
                        .remember_names(vec![pin_key(project, &reference)], labels)
                        .await;
                }
            });
        }
        // A label cache failure must never turn a native acknowledgement into a retry.
        let _ = self.db.remember_names(scopes, labels).await;
    }

    // A native echo may precede the receipt that confirms its filenames.
    // Label the page before computing its visible revision and watch cursor.
    async fn project_messages(&self, a: &Access, session: &str, mut page: Value) -> Result<Value> {
        let identity = page.as_object_mut().and_then(|v| v.remove("_media_scope"));
        let (messages, keys): (Vec<_>, Vec<_>) = page
            .get_mut("events")
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
            .filter_map(|event| {
                let keys = files::message_keys(event)?;
                Some((event, keys))
            })
            .unzip();
        if !keys.is_empty() {
            let scopes = if let Some(Value::String(s)) = identity {
                vec![s]
            } else {
                self.media_scopes(session).await
            };
            let labels = self.db.media_names(scopes, keys).await?;
            for (event, names) in messages.into_iter().zip(labels) {
                files::label_message(event, names);
            }
        }
        Ok(project_view(page, a.workspace, a.files))
    }
    async fn view(&self, a: &Access, session: &str, settled: bool) -> Result<Value> {
        let mut source = self
            .dispatch(
                a,
                &Op::History {
                    session: session.into(),
                },
                "",
            )
            .await?;
        if settled && let Some(rows) = source["events"].as_array_mut() {
            rows.retain(|e| e["streaming"] != true);
        }
        let mut view = self.project_messages(a, session, source).await?;
        if a.decide {
            view["pending"] = json!(self.decisions.list(session).await);
        }
        Ok(view)
    }
    pub async fn handle(self: &Arc<Self>, peer: &str, op: Op) -> Result<Value> {
        self.handle_scoped(peer, op, Vec::new(), None).await
    }
    pub async fn handle_scoped(
        self: &Arc<Self>,
        peer: &str,
        op: Op,
        destinations: Vec<String>,
        expected: Option<&str>,
    ) -> Result<Value> {
        op.validate()?;
        let a = self.db.access(peer).await?;
        ensure!(expected.is_none_or(|rev| rev == a.revision), "DENIED");
        ensure!(a.permits(&op), "DENIED");
        let catalog = matches!(&op, Op::Catalog { .. });
        let remote_command = a.peer != LOCAL && op.command_id().is_some();
        let grant_changed = matches!(&op, Op::Scope { .. } | Op::Grant { .. } | Op::Revoke { .. });
        if let Some(key) = op.target() {
            ensure!(self.in_scope(&a, key), "DENIED");
        }
        // Check the negotiated capability before allocating a token. Subsequent
        // chunks are bound to that session. Shared Codex has no managed handle.
        if let Op::Upload {
            session,
            token: None,
            ..
        } = &op
            && !session.starts_with("codex-")
        {
            ensure!(
                self.managed
                    .lock()
                    .await
                    .get(session)
                    .is_some_and(Managed::supports_upload),
                "UNSUPPORTED"
            );
        }
        let visible = match &op {
            Op::History { session } | Op::Around { session, .. } => {
                Some((session.clone(), None, None))
            }
            Op::Watch {
                session,
                event_base,
                ..
            } => Some((session.clone(), event_base.clone(), None)),
            Op::Transcript {
                session,
                before,
                event_base,
                ..
            } => Some((session.clone(), event_base.clone(), *before)),
            _ => None,
        };
        let mut v = match &op {
            Op::Attachment {
                session,
                id,
                offset,
                length,
            } => self.issued.read(&a, session, id, *offset, *length)?,
            Op::Pin { session, pinned } => {
                let key = if session.starts_with("log-") {
                    self.library
                        .pin_identity(&self.base_config(&a), session, a.machine())
                        .await?
                } else {
                    let row = self
                        .list(&a)
                        .await?
                        .into_iter()
                        .find(|r| r.session == *session)
                        .context("STALE_BINDING")?;
                    let project = self.config_for(session).project;
                    PinIdentity::new(
                        project.to_str().context("PROJECT_UNAVAILABLE")?,
                        row.thread_ref.as_deref().context("NO_HISTORY")?,
                    )
                };
                self.db.pin(&a, key, *pinned).await?
            }
            Op::List => {
                let pins = if a.workspace {
                    self.db.pins(&a).await?
                } else {
                    Default::default()
                };
                // Every row in a list is projected under one grant. Give phones
                // the same change signal even for grants without file access.
                let revision = (a.peer != LOCAL).then(|| json!(digest(&a.revision)));
                let mut rows = vec![];
                for item in self.list(&a).await? {
                    let mut row = self.row(item, &a);
                    if let (Some(project), Some(reference)) =
                        (row["project"].as_str(), row["thread_ref"].as_str())
                    {
                        let pinned = PinIdentity::new(project, reference).matches(&pins);
                        row["pinned"] = json!(pinned);
                    }
                    if a.decide {
                        let n = self.decisions.count(row["session"].as_str().unwrap()).await;
                        if n > 0 {
                            row["pending_count"] = json!(n);
                        }
                    }
                    if a.workspace && a.peer != LOCAL {
                        row["workspace"] = json!(true);
                        row["files"] = json!(a.files);
                    }
                    if let Some(revision) = &revision {
                        row["grant_revision"] = revision.clone();
                        if a.files {
                            row["files"] = json!(true);
                            row["file_revision"] = revision.clone(); // Older phone clients.
                        }
                    }
                    rows.push(row);
                }
                Value::Array(rows)
            }
            Op::Alerts { since } => {
                self.decisions
                    .alerts(since.as_deref(), |key| self.in_scope(&a, key))
                    .await
            }
            Op::Stream { session, since } if session.starts_with("codex-") => {
                let feed = self
                    .observers
                    .subscribe(
                        &self.config_for(session),
                        session,
                        &self.native_source(session),
                        self.decisions.clone(),
                        self.db.clone(),
                        None,
                    )
                    .await?;
                feed.poll(since.as_deref(), a.workspace).await
            }
            Op::Stream { session, since } => {
                let task = self
                    .managed
                    .lock()
                    .await
                    .get(session)
                    .cloned()
                    .context("UNSUPPORTED")?;
                let feed = match task {
                    Managed::Cli(task) => task.feed()?,
                    Managed::Acp(task) => task.feed().await,
                };
                feed.poll(since.as_deref(), a.workspace).await
            }
            Op::Upload { .. } => match self.uploads.append(&a, &op).await {
                // An expired grant may still have a partial transfer. A full
                // pool rejected this chunk before appending any of its bytes.
                Err(e)
                    if e.to_string() == "UPLOAD_FULL"
                        && self.uploads.reclaim_retired(&self.db).await =>
                {
                    self.uploads.append(&a, &op).await?
                }
                result => result?,
            },
            Op::FileRoots => {
                let access = a.clone();
                tokio::task::spawn_blocking(move || files::roots(&access)).await??
            }
            Op::Files { .. }
            | Op::ReadFile { .. }
            | Op::FileChunk { .. }
            | Op::RevealFile { .. } => self.browse_files(&a, op.clone()).await?,
            Op::Quota { harness, refresh } => {
                self.quotas
                    .read(&self.cfg, &self.library, harness, *refresh)
                    .await?
            }
            Op::Catalog {
                scope_only: false,
                project: None,
                defer_models,
            } => self.catalog(&a, *defer_models).await?,
            Op::Catalog {
                scope_only,
                project,
                defer_models,
            } => {
                ensure!(!*defer_models, "BAD_INPUT");
                let mut scope = json!({"workspace":a.workspace,"machine":a.machine(),"write":a.write,"decide":a.decide,"sandbox":a.sandbox,"files":a.files,"project":a.workspace.then(||self.base_config(&a).project)});
                if let Some(path) = project {
                    // A project probe may launch a CLI in the requested directory.
                    // Authorize it exactly as for creation before inspecting the path.
                    ensure!(!*scope_only, "BAD_INPUT");
                    ensure!(a.workspace && a.write, "DENIED");
                    let cfg = self.select_project(&a, Some(path))?;
                    scope["installations"] = self.installations(&cfg, false).await?;
                    let models = task::models(&cfg, "codex", &[]).await?;
                    scope["model_project"] = json!(path);
                    scope["harnesses"] = json!({"codex":models});
                }
                // Neither a scope refresh nor a model probe changes the defaults scope.
                if a.workspace && a.write {
                    scope["defaults"] = self.db.preferences(&a).await?;
                    if *scope_only {
                        self.acp_revision(&a, &mut scope).await?;
                    }
                }
                scope
            }
            Op::Configure { if_revision, .. } => {
                let settings = self.settings(&a, &self.base_config(&a), &op).await?;
                self.db.configure(&a, settings, if_revision.clone()).await?
            }
            Op::Scope {
                file_mode,
                file_roots,
                hidden_files,
                preview_only,
                if_revision,
                sandbox,
                peer,
                workspace,
                decide,
                files,
            } => {
                ensure!(!*files || *workspace || file_mode.is_some(), "BAD_GRANT");
                let (enabled, mode, roots, hidden, preview) = (
                    *files,
                    file_mode.clone(),
                    file_roots.clone(),
                    *hidden_files,
                    *preview_only,
                );
                let policy = tokio::task::spawn_blocking(move || {
                    files::FilePolicy::from_scope(enabled, mode.as_deref(), &roots, hidden, preview)
                })
                .await??;
                self.db
                    .scope(
                        peer.clone(),
                        *workspace,
                        *decide,
                        policy,
                        *sandbox,
                        if_revision.clone(),
                    )
                    .await?
            }
            Op::ToolDetail {
                session,
                call,
                offset,
                before,
                raw,
            } => {
                let view = if session.starts_with("log-") {
                    self.library
                        .run(
                            &self.base_config(&a),
                            &Op::Transcript {
                                session: session.clone(),
                                before: *before,
                                event_base: None,
                                tail_messages: None,
                            },
                            a.project(),
                            a.machine(),
                            Pins {
                                writable: a.write,
                                reader: binding("reader", &a.revision, &a.peer),
                                ..Pins::default()
                            },
                        )
                        .await?
                } else if session.starts_with("task-") || session.starts_with("agy-") {
                    self.dispatch(&a, &op, "").await?
                } else if before.is_some() {
                    self.dispatch(
                        &a,
                        &Op::Transcript {
                            session: session.clone(),
                            before: *before,
                            event_base: None,
                            tail_messages: None,
                        },
                        "",
                    )
                    .await?
                } else {
                    self.dispatch(
                        &a,
                        &Op::History {
                            session: session.clone(),
                        },
                        "",
                    )
                    .await?
                };
                tool_page(&view, call, offset.unwrap_or(0), *raw)?
            }
            Op::Library { .. } => project_view(
                self.library
                    .run(
                        &self.base_config(&a),
                        &op,
                        a.project(),
                        a.machine(),
                        Pins {
                            identities: self.db.pins(&a).await?,
                            writable: a.write,
                            reader: binding("reader", &a.revision, &a.peer),
                        },
                    )
                    .await?,
                a.workspace,
                a.files,
            ),
            Op::Transcript {
                session, before, ..
            }
            | Op::Outline {
                session, before, ..
            }
            | Op::Around {
                session, before, ..
            } => {
                // Navigation is a projection of the normal authorized transcript. A target
                // never selects a session or bypasses the engine's own cursor validation.
                let request;
                let read = if matches!(op, Op::Transcript { .. }) {
                    &op
                } else {
                    request = Op::Transcript {
                        session: session.clone(),
                        before: *before,
                        event_base: None,
                        tail_messages: None,
                    };
                    &request
                };
                let source = if session.starts_with("log-") {
                    self.library
                        .run(
                            &self.base_config(&a),
                            read,
                            a.project(),
                            a.machine(),
                            Pins {
                                writable: a.write,
                                reader: binding("reader", &a.revision, &a.peer),
                                ..Pins::default()
                            },
                        )
                        .await?
                } else {
                    self.dispatch(&a, read, "").await?
                };
                let page = self.project_messages(&a, session, source).await?;
                match &op {
                    Op::Transcript { .. } => page,
                    Op::Outline { query, .. } => {
                        navigation(page, &a.revision, session, *before, query.as_deref(), None)?
                    }
                    Op::Around { target, .. } => {
                        navigation(page, &a.revision, session, *before, None, Some(target))?
                    }
                    _ => unreachable!(),
                }
            }
            Op::Create { .. } => {
                let result = self.submit(a.clone(), op).await?;
                if result["state"] == "accepted" {
                    let key = result["detail"].as_str().context("BAD_SESSION")?;
                    ensure!(self.in_scope(&a, key), "DENIED");
                    let managed = self.managed.lock().await.get(key).cloned();
                    let info = if let Some(m) = managed {
                        let mut info = m.info().await;
                        self.capabilities(&mut info, &a).await;
                        info
                    } else {
                        self.list(&a)
                            .await?
                            .into_iter()
                            .find(|r| r.session == key)
                            .context("STALE_BINDING")?
                    };
                    self.row(info, &a)
                } else {
                    result
                }
            }
            Op::Grant {
                peer,
                machine,
                project,
                session,
                write,
                interrupt,
                seconds,
                persistent,
                workspace,
                decide,
                files,
            } => {
                let peer = peer
                    .parse::<iroh::EndpointId>()
                    .context("BAD_PEER")?
                    .to_string();
                ensure!(!(*machine && project.is_some()), "BAD_GRANT");
                let scope_root = if *machine {
                    "*".to_string()
                } else if let Some(root) = project {
                    self.select_project(&a, Some(root))?
                        .project
                        .to_str()
                        .context("PROJECT_UNAVAILABLE")?
                        .to_owned()
                } else {
                    String::new()
                };
                let workspace = *workspace || !scope_root.is_empty();
                if let Some(id) = session {
                    ensure!(
                        self.list(&a).await?.iter().any(|v| v.session == *id),
                        "STALE_BINDING"
                    );
                } else {
                    ensure!(workspace, "BAD_GRANT");
                }
                self.db
                    .grant_access(
                        peer,
                        session.clone(),
                        *write,
                        *interrupt,
                        *seconds,
                        crate::store::GrantOptions {
                            workspace,
                            scope_root,
                            decide: *decide,
                            files: *files,
                            persistent: *persistent,
                            destinations,
                        },
                    )
                    .await?
            }
            Op::Revoke { peer, if_revision } => {
                self.db
                    .revoke(
                        peer.parse::<iroh::EndpointId>()
                            .context("BAD_PEER")?
                            .to_string(),
                        if_revision.clone(),
                    )
                    .await?
            }
            Op::Status { id } => self.lookup(&a, id, None).await?.context("NOT_FOUND")?,
            Op::Probe => agy::probe(&self.cfg).await?,
            Op::Watch { session, .. } if session.starts_with("log-") => {
                ensure!(a.workspace, "DENIED");
                let result = self
                    .library
                    .run(
                        &self.base_config(&a),
                        &op,
                        a.project(),
                        a.machine(),
                        Pins {
                            writable: a.write,
                            reader: binding("reader", &a.revision, &a.peer),
                            ..Pins::default()
                        },
                    )
                    .await?;
                if result["events"].is_array() {
                    let view = self.project_messages(&a, session, result).await?;
                    json!({"cursor":view["observation"],"snapshot":view})
                } else {
                    result
                }
            }
            Op::Watch {
                session,
                since,
                settled,
                ..
            } => {
                let mut out = json!({"cursor":since});
                let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
                // Subscribe before the first read so a concurrent write cannot get lost.
                let mut changes = self.changes.subscribe();
                for attempt in 0..5 {
                    if attempt > 0 {
                        if tokio::time::Instant::now() + Duration::from_millis(750) > deadline {
                            break;
                        }
                        // External clients may also write. Keep the bounded poll as fallback.
                        let _ = timeout(Duration::from_millis(750), async {
                            while let Ok(key) = changes.recv().await {
                                if key == *session {
                                    break;
                                }
                            }
                        })
                        .await;
                        self.db.check(&a).await?;
                    }
                    let started = tokio::time::Instant::now();
                    let view = self.view(&a, session, *settled).await?;
                    // Includes engine-specific state such as model and stop_reason.
                    let cursor = digest(serde_json::to_vec(&view)?);
                    if since.as_ref() != Some(&cursor) {
                        out = json!({"cursor":cursor,"snapshot":view});
                        break;
                    }
                    // The read itself may already have consumed a poll interval.
                    if started.elapsed() >= Duration::from_millis(750) {
                        break;
                    }
                }
                out
            }
            Op::History { session } => self.view(&a, session, false).await?,
            Op::Models { .. } | Op::Cancel { .. } => self.dispatch(&a, &op, "").await?,
            Op::New { .. }
            | Op::Close { .. }
            | Op::Control { .. }
            | Op::Resolve { .. }
            | Op::Send { .. }
            | Op::Steer { .. }
            | Op::Interrupt { .. }
            | Op::Redirect { .. } => self.submit(a.clone(), op).await?,
            _ => bail!("UNSUPPORTED"),
        };
        if catalog {
            // Reading an issued message attachment is independent of a
            // project-files grant. Old clients ignore this capability.
            v["attachment_ranges"] = json!(true);
            v["conversation_navigation"] = json!(true);
            v["history_window"] = json!(true);
            v["defer_acp"] = json!(true);
            v["quota_refresh"] = json!(true);
            if a.peer != LOCAL {
                v["grant_revision"] = json!(digest(&a.revision));
                v["event_cache"] = json!({"version":1,"expires":a.expires});
            }
        }
        if catalog && a.files {
            v["files"] = json!(true);
            v["file_policy"] = a.file_policy.descriptor(&a);
            if a.peer == LOCAL {
                v["file_policy"]["reveal"] = json!(true);
            }
            if !a.workspace
                && let Some(session) = &a.session
                && let Some(route) = self.routes.read().unwrap().get(session)
            {
                v["file_policy"]["task_files"] = json!(a.file_policy.describes(&route.cfg.project));
            }
        }
        if grant_changed {
            self.uploads.reclaim_retired(&self.db).await;
        }
        if let Some((session, event_base, before)) = visible {
            let page = if v["snapshot"].is_object() {
                &mut v["snapshot"]
            } else {
                &mut v
            };
            self.issued.show(&a, &session, page);
            if let Some(base) = event_base {
                page_delta(page, &base, &a.revision, &session, before);
            }
        }
        // An engine can already have accepted a write when its grant changes.
        // Withhold the entire reply without presenting a pre-dispatch denial.
        let access = self.db.check(&a).await;
        if remote_command {
            access.context("RECEIPT_WITHHELD")?;
        } else {
            access?;
        }
        Ok(v)
    }
    async fn lookup(&self, a: &Access, id: &str, op: Option<&Op>) -> Result<Option<Value>> {
        let Some(row) = self.db.get(a, id, op).await? else {
            return Ok(None);
        };
        let sess = row["session"].as_str().unwrap();
        let marker = row["marker"].as_str().unwrap();
        if row["state"] == "unknown"
            && sess.starts_with("claude-")
            && claude::seen(&self.config_for(sess), sess, marker, a.machine()).await
        {
            self.db
                .finish(marker.into(), "recorded", String::new())
                .await?;
            return self.db.get(a, id, op).await;
        }
        Ok(Some(row))
    }
    // A terminal may open the native thread of a managed task. Share its
    // writer without substituting the target in the grant, ledger or RPC.
    async fn writer(&self, access: &Access, op: &Op) -> Result<String> {
        let session = match op {
            Op::New { .. } => "@create",
            _ => op.target().context("BAD_SESSION")?,
        };
        if !session.starts_with("codex-") && !session.starts_with("claude-") {
            return Ok(session.into());
        }
        let reference = || {
            self.routes
                .read()
                .unwrap()
                .get(session)
                .and_then(|r| r.thread_ref.clone())
        };
        let id = if let Some(id) = reference() {
            id
        } else {
            // A persistent grant can be used before the first list after restart.
            if !self
                .managed
                .lock()
                .await
                .values()
                .any(|m| matches!(m, Managed::Cli(_)))
            {
                return Ok(session.into());
            }
            self.list(access).await?;
            reference().context("STALE_BINDING")?
        };
        let owner = self.managed_thread(&id).await;
        // A changed cwd creates a new authorization handle, not another writer.
        let source = self.native_source(session);
        let mut routes = self.routes.write().unwrap();
        let route = routes.get_mut(&source).context("STALE_BINDING")?;
        // Closing the idle managed handle must not split an existing live queue.
        if let Some(owner) = owner {
            route.writer = Some(owner.session);
        }
        Ok(route.writer.clone().unwrap_or(source))
    }
    async fn submit(self: &Arc<Self>, access: Access, op: Op) -> Result<Value> {
        if let Some(id) = op.command_id()
            && let Some(row) = self.lookup(&access, id, Some(&op)).await?
        {
            return Ok(row);
        }
        let session = self.writer(&access, &op).await?;
        let (reply, rx) = oneshot::channel();
        {
            let mut queues = self.queues.lock().await;
            queues.retain(|_, s| !s.is_closed());
            ensure!(queues.len() < 256 || queues.contains_key(&session), "BUSY");
            let tx = queues.entry(session).or_insert_with_key(|writer| {
                let writer = writer.clone();
                let (tx, mut rx) = mpsc::channel::<Job>(32);
                let host = Arc::downgrade(self);
                tokio::spawn(async move {
                    while let Ok(Some(job)) = timeout(Duration::from_secs(120), rx.recv()).await {
                        let Some(host) = host.upgrade() else { break };
                        let result = host.write(&job.access, &job.op, &writer).await;
                        let _ = job.reply.send(result);
                    }
                });
                tx
            });
            tx.try_send(Job { op, access, reply })
                .map_err(|_| anyhow::anyhow!("BUSY"))?;
        }
        rx.await?
    }
    async fn write(&self, a: &Access, op: &Op, writer: &str) -> Result<Value> {
        if let Some(key) = op.target() {
            ensure!(self.in_scope(a, key), "DENIED");
        }
        if let Op::New { resume } = op {
            ensure!(a.peer == LOCAL, "DENIED");
            check_project(&self.cfg.project)?;
            {
                let pool = self.managed.lock().await;
                ensure!(pool.len() < 32, "BUSY");
                if let Some(id) = resume {
                    ensure!(
                        !pool
                            .values()
                            .any(|m| matches!(m, Managed::Acp(acp) if acp.occupies(id))),
                        "BUSY"
                    );
                }
            }
            // A native resume may check ownership after the ACP handshake.
            let m = timeout(
                Duration::from_secs(if resume.is_some() { 25 } else { 12 }),
                agy::Managed::new(
                    &self.cfg,
                    resume
                        .as_deref()
                        .map_or(agy::Start::New, agy::Start::Resume),
                    self.decisions.clone(),
                    &Value::Null,
                ),
            )
            .await
            .context("TIMEOUT")??;
            return Ok(json!(self.register(&self.cfg, Managed::Acp(m)).await?));
        }
        if let Op::Close { session } = op {
            ensure!(a.peer == LOCAL, "DENIED");
            let m = self
                .managed
                .lock()
                .await
                .get(session)
                .cloned()
                .context("NOT_MANAGED")?;
            let info = m.info().await;
            ensure!(info.state != "active", "BUSY");
            let cfg = self.config_for(session);
            self.managed.lock().await.remove(session);
            self.routes.write().unwrap().remove(session);
            self.uploads.close(session).await;
            drop(m);
            let mut result = json!({"closed": true});
            // A missing or ambiguous log must not turn a successful close into a retry.
            if let Some(reference) = info.thread_ref
                && let Some(history) = self
                    .library
                    .closed_history(
                        &self.cfg,
                        &cfg.project,
                        &reference,
                        &self.db.pins(a).await.unwrap_or_default(),
                        info.engine,
                    )
                    .await
            {
                result["history"] = history;
            }
            return Ok(result);
        }
        let id = op.command_id().context("UNSUPPORTED")?;
        if let Some(marker) = self.db.begin(a, op).await? {
            // Leave room for managed CLI cold start + model validation, below
            // the 30 s owner transport deadline. Other queues keep their budget.
            let managed_start = matches!(op, Op::Send{session,..}|Op::Control{session,..} if session.starts_with("task-"))
                || matches!(op, Op::Create { fork: Some(_), .. })
                || matches!(op, Op::Create { resume: Some(key), .. } if key.starts_with("log-agy-"));
            let budget = if managed_start { 25 } else { 12 };
            let r = timeout(Duration::from_secs(budget), async {
                if let Op::Control {
                    session, command, ..
                } = op
                    && session.starts_with("codex-")
                    && matches!(command.as_str(), "observe" | "detach")
                {
                    if command == "detach" {
                        self.observers.detach(session, a).await?
                    } else {
                        self.observers
                            .subscribe(
                                &self.config_for(session),
                                session,
                                &self.native_source(session),
                                self.decisions.clone(),
                                self.db.clone(),
                                Some(a.clone()),
                            )
                            .await?;
                    }
                    return Ok(json!({"state":"accepted","detail":command}));
                }
                if let Op::Create {
                    resume: Some(key), ..
                } = op
                {
                    return self.attach(a, key).await;
                }
                if let Op::Create { project, .. } = op {
                    return self.create(a, op, project.as_deref()).await;
                }
                if op.target() != Some(writer) && !matches!(op, Op::Resolve { .. }) {
                    let owner = self.managed.lock().await.get(writer).cloned();
                    if let Some(owner) = owner {
                        ensure!(owner.info().await.state != "active", "BUSY");
                    }
                }
                if !op.attachments().is_empty() {
                    let (prepared, labels) = self.uploads.prepare(a, op).await?;
                    let result = self.dispatch(a, &prepared, &marker).await?;
                    if matches!(result["state"].as_str(), Some("accepted" | "submitted")) {
                        self.uploads.submitted(op.attachments()).await;
                        self.remember_media(op.target().unwrap(), labels).await;
                    }
                    return Ok(result);
                }
                self.dispatch(a, op, &marker).await
            })
            .await;
            let (state, detail) = match r {
                Ok(Ok(v)) => {
                    let s = match v["state"].as_str() {
                        Some("submitted") => "submitted",
                        Some("accepted") => "accepted",
                        Some("recorded") => "recorded",
                        Some("rejected") => "rejected",
                        _ => "unknown",
                    };
                    (s, v["detail"].as_str().unwrap_or_default().to_owned())
                }
                Ok(Err(e)) => {
                    let reason = e.to_string();
                    match reason.as_str() {
                        "STALE_BINDING"
                        | "DENIED"
                        | "UNSUPPORTED"
                        | "READ_ONLY"
                        | "STALE_REQUEST"
                        | "CORRUPT_HISTORY"
                        | "ARCHIVED"
                        | "AMBIGUOUS_HISTORY"
                        | "PROJECT_UNAVAILABLE"
                        | "NO_HISTORY"
                        | "BAD_ATTACHMENT"
                        | "BAD_INPUT"
                        | "BAD_DECISION"
                        | "BAD_MODEL"
                        | "BAD_HARNESS"
                        | "BAD_EFFORT"
                        | "BAD_PERMISSION"
                        | "HARNESS_UNAVAILABLE"
                        | "HARNESS_DENIED"
                        | "HARNESS_START_FAILED"
                        | "HARNESS_BAD_PATH"
                        | "HARNESS_WRAPPER_ONLY"
                        | "HARNESS_DESKTOP_ONLY"
                        | "AUTH_REQUIRED"
                        | "BUSY"
                        | "STALE_TURN"
                        | "MISSING_HISTORY_BASE"
                        | "WRITER_BUSY"
                        | "CODEX_START_FAILED"
                        | "CODEX_OPEN_TIMEOUT"
                        | "CODEX_EXITED"
                        | "CLAUDE_INIT_FAILED"
                        | "CLAUDE_INIT_TIMEOUT"
                        | "CLAUDE_AUTH_REQUIRED"
                        | "CLAUDE_UNSUPPORTED_PROTOCOL"
                        | "CLAUDE_INBOX_UNAVAILABLE"
                        | "AGY_MODEL_UNCONFIRMED"
                        | "AGY_MODE_CHANGED"
                        | "CODEX_PREFLIGHT_FAILED"
                        | "CODEX_IO_FAILED"
                        | "CODEX_OUTPUT_CLOSED"
                        | "CODEX_OVERSIZE"
                        | "CODEX_TRUNCATED"
                        | "CODEX_INVALID_RESPONSE"
                        | "CODEX_NO_THREAD"
                        | "CODEX_INVALID_THREAD"
                        | "CODEX_INIT_REFUSED"
                        | "CODEX_THREAD_REFUSED"
                        | "CODEX_PERMISSION_UNCONFIRMED"
                        | "CODEX_AUTH_REQUIRED"
                        | "CODEX_MODEL_UNAVAILABLE"
                        | "CODEX_MODELS_TIMEOUT"
                        | "CODEX_MODELS_FAILED"
                        | "AGY_INIT_TIMEOUT"
                        | "AGY_INVALID_RESPONSE"
                        | "AGY_INIT_FAILED"
                        | "AGY_UNSUPPORTED_PROTOCOL"
                        | "NATIVE_REJECTED"
                        | "OFFLINE_OR_BUSY" => ("rejected", reason),
                        // These can occur after a command has crossed the engine boundary.
                        // Persist only safe, closed-set reason codes, never the native text.
                        "UNKNOWN_RESULT" | "DISCONNECTED" | "INVALID_RESPONSE"
                        | "VERIFY_BRANCH" | "BAD_ACP" | "BAD_ACP_FRAME" => ("unknown", reason),
                        _ if e.is::<tokio_tungstenite::tungstenite::Error>() => {
                            ("unknown", "DISCONNECTED".to_owned())
                        }
                        _ if e.is::<serde_json::Error>() => {
                            ("unknown", "INVALID_RESPONSE".to_owned())
                        }
                        _ => ("unknown", "VERIFY_STATUS".to_owned()),
                    }
                }
                Err(_) => ("unknown", "TIMEOUT".to_owned()),
            };
            self.db.finish(marker, state, detail).await?;
            if state != "rejected"
                && let Some(session) = op.target()
            {
                let _ = self.changes.send(session.to_owned());
            }
        }
        self.lookup(a, id, Some(op)).await?.context("NOT_FOUND")
    }
    async fn dispatch(&self, a: &Access, op: &Op, marker: &str) -> Result<Value> {
        let target = op.target().context("BAD_SESSION")?;
        if matches!(op, Op::Resolve { .. }) {
            return self.decisions.resolve(op).await;
        }
        if matches!(
            op,
            Op::Send {
                effort: Some(_),
                ..
            }
        ) && !(target.starts_with("codex-")
            || target.starts_with("task-")
            || target.starts_with("agy-"))
        {
            bail!("BAD_EFFORT")
        }
        if op.reviewer().is_some() && !target.starts_with("codex-") && !target.starts_with("task-")
        {
            bail!("UNSUPPORTED")
        }
        if target.starts_with("codex-") {
            return codex::run(
                &self.config_for(target),
                &self.native_source(target),
                op,
                marker,
                &self.observers,
                &self.library,
                a.machine(),
            )
            .await;
        }
        if target.starts_with("claude-") {
            ensure!(op.attachments().is_empty(), "UNSUPPORTED");
            let cfg = self.config_for(target);
            return match op {
                Op::Send {
                    model: None, text, ..
                } => claude::send(&cfg, target, text, marker, None, a.machine()).await,
                Op::Redirect { turn, text, .. } => {
                    claude::send(&cfg, target, text, marker, Some(turn), a.machine()).await
                }
                Op::Transcript { before, .. } => {
                    claude::page(&cfg, target, *before, a.machine()).await
                }
                Op::History { .. } => claude::page(&cfg, target, None, a.machine()).await,
                _ => bail!("UNSUPPORTED"),
            };
        }
        let m = self
            .managed
            .lock()
            .await
            .get(target)
            .cloned()
            .context("STALE_BINDING")?;
        m.run(op, marker, &self.library).await
    }
}
