//! Guide: docs/components/runtime.md
use crate::{
    engine::{
        Config, Info, agy, claude, codex,
        decision::Decisions,
        files,
        library::Library,
        task::{self, Managed, Task},
    },
    store::{Access, Store},
    wire::*,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{collections::HashMap, sync::Arc};
use tokio::{
    sync::{Mutex, mpsc, oneshot},
    time::{Duration, timeout},
};

struct Job {
    op: Op,
    access: Access,
    reply: oneshot::Sender<Result<Value>>,
}
pub struct Host {
    pub db: Store,
    cfg: Config,
    queues: Mutex<HashMap<String, mpsc::Sender<Job>>>,
    managed: Mutex<HashMap<String, Managed>>,
    library: Library,
    // Only explicit owner attachments outside the startup project. Never widen workspace grants.
    external: std::sync::RwLock<HashMap<String, Config>>,
    decisions: Decisions,
    observers: codex::Observers,
    uploads: files::Uploads,
}
impl Host {
    pub fn new(cfg: Config, db: Store) -> Arc<Self> {
        Arc::new(Self {
            cfg,
            db,
            queues: Mutex::default(),
            managed: Mutex::default(),
            library: Library::default(),
            external: Default::default(),
            decisions: Decisions::default(),
            observers: codex::Observers::default(),
            uploads: files::Uploads::default(),
        })
    }
    fn config_for(&self, key: &str) -> Config {
        self.external
            .read()
            .unwrap()
            .get(key)
            .unwrap_or(&self.cfg)
            .clone()
    }
    fn in_scope(&self, a: &Access, key: &str) -> bool {
        a.peer == LOCAL
            || a.session.as_deref() == Some(key)
            || (a.workspace && !self.external.read().unwrap().contains_key(key))
    }
    fn remember(&self, key: &str, cfg: &Config) -> Result<()> {
        if cfg.project != self.cfg.project {
            let mut ext = self.external.write().unwrap();
            ensure!(ext.len() < 32 || ext.contains_key(key), "BUSY");
            ext.insert(key.into(), cfg.clone());
        }
        Ok(())
    }
    async fn running(cfg: &Config) -> Vec<Info> {
        let (cx, cc) = tokio::join!(
            timeout(Duration::from_secs(4), codex::list(cfg)),
            claude::list(cfg)
        );
        let mut out = cx.ok().and_then(Result::ok).unwrap_or_default();
        out.extend(cc.unwrap_or_default());
        out
    }
    async fn list(&self, a: &Access) -> Result<Vec<Info>> {
        // One probe per distinct project. A slow socket must not multiply the list timeout.
        let routes = self.external.read().unwrap().clone();
        let mut projects = HashMap::from([(&self.cfg.project, &self.cfg)]);
        for (key, cfg) in &routes {
            if !key.starts_with("task-") && self.in_scope(a, key) {
                projects.entry(&cfg.project).or_insert(cfg);
            }
        }
        let mut out = Vec::new();
        for (cfg, rows) in futures_util::future::join_all(
            projects
                .into_values()
                .map(|cfg| async move { (cfg, Self::running(cfg).await) }),
        )
        .await
        {
            out.extend(rows.into_iter().filter(|r| {
                cfg.project == self.cfg.project
                    || routes
                        .get(&r.session)
                        .is_some_and(|c| c.project == cfg.project)
            }));
        }
        let managed: Vec<_> = self.managed.lock().await.values().cloned().collect();
        for m in managed {
            out.push(m.info().await)
        }
        out.retain(|s| self.in_scope(a, &s.session));
        for item in &mut out {
            self.capabilities(item, a).await;
        }
        Ok(out)
    }
    async fn capabilities(&self, item: &mut Info, a: &Access) {
        if item.engine == "codex"
            && item
                .actions
                .iter()
                .any(|s| matches!(*s, "send" | "steer" | "interrupt"))
        {
            item.actions.extend(["stream", "upload"]);
            if a.decide {
                item.actions.push("reviewer")
            }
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
                    && (!matches!(*s, "rename" | "compact" | "review") || a.workspace)
                    && (!matches!(*s, "interrupt" | "redirect") || a.interrupt)
                    && (a.write || matches!(*s, "history" | "models"))
            });
        }
    }
    async fn catalog(&self, a: &Access) -> Result<Value> {
        if !a.workspace {
            return Ok(json!({"workspace":false,"write":a.write,"decide":a.decide}));
        }
        let acp = self.managed.lock().await.values().find_map(|m| match m {
            Managed::Acp(a) => Some(a.clone()),
            _ => None,
        });
        let acp_models = if let Some(m) = acp {
            m.models().await
        } else {
            vec![]
        };
        Ok(
            json!({"workspace":true,"write":a.write,"decide":a.decide,"files":a.files,"project":self.cfg.project,
            "defaults":self.db.preferences(a,None).await?,
            "harnesses":task::options(&self.cfg,acp_models).await}),
        )
    }
    async fn attach(&self, a: &Access, key: &str) -> Result<Value> {
        let prior = self
            .library
            .conversation(&self.cfg, key, a.peer == LOCAL)
            .await?;
        let cfg = prior.cfg.clone();
        let accepted = |key: String| json!({"state":"accepted","detail":key});
        if let Some(live) = task::attached(&cfg, prior.engine, &prior.native).await? {
            self.remember(&live.session, &cfg)?;
            return Ok(accepted(live.session));
        }
        // All creates share the existing @create writer queue. Reopening returns the same binding.
        let reference = binding("ref", prior.engine, &prior.native);
        let mut pool = self.managed.lock().await;
        for item in pool.values() {
            let info = item.info().await;
            if info.thread_ref.as_ref() == Some(&reference) {
                ensure!(
                    self.config_for(&info.session).project == cfg.project
                        && self.in_scope(a, &info.session),
                    "DENIED"
                );
                return Ok(accepted(info.session));
            }
        }
        ensure!(pool.len() < 32, "BUSY");
        let task = Managed::Cli(Task::resume(prior, self.decisions.clone()).await?);
        let id = task.info().await.session;
        self.remember(&id, &cfg)?;
        pool.insert(id.clone(), task);
        Ok(accepted(id))
    }
    async fn create(&self, op: &Op) -> Result<Value> {
        let catalog = self.catalog(&Access::local()).await?;
        let spec = task::resolve(&catalog["harnesses"], &catalog["defaults"], op)?;
        ensure!(self.managed.lock().await.len() < 32, "BUSY");
        let fork = if let Op::Create {
            fork: Some(key), ..
        } = op
        {
            Some(
                self.library
                    .fork(&self.cfg, key, spec["harness"].as_str().unwrap_or(""))
                    .await?,
            )
        } else {
            None
        };
        let managed = if spec["harness"] == "antigravity" {
            let m = agy::Managed::new(&self.cfg, None, self.decisions.clone()).await?;
            m.set_initial_model(spec["model"].as_str().unwrap_or_default())
                .await?;
            Managed::Acp(m)
        } else {
            Managed::Cli(Task::new(&self.cfg, spec, self.decisions.clone(), fork)?)
        };
        let info = managed.info().await;
        let mut pool = self.managed.lock().await;
        ensure!(pool.len() < 32, "BUSY");
        pool.insert(info.session.clone(), managed);
        Ok(json!({"state":"accepted","detail":info.session}))
    }
    async fn view(&self, a: &Access, session: &str, settled: bool) -> Result<Value> {
        let mut source = self
            .dispatch(
                &Op::History {
                    session: session.into(),
                },
                "",
            )
            .await?;
        if settled && let Some(rows) = source["events"].as_array_mut() {
            rows.retain(|e| e["streaming"] != true);
        }
        let mut view = project_view(source, a.workspace);
        if a.decide {
            view["pending"] = json!(self.decisions.list(session).await);
        }
        Ok(view)
    }
    pub async fn handle(self: &Arc<Self>, peer: &str, op: Op) -> Result<Value> {
        op.validate()?;
        let a = self.db.access(peer).await?;
        ensure!(a.permits(&op), "DENIED");
        if let Some(key) = op.target() {
            ensure!(self.in_scope(&a, key), "DENIED");
        }
        let v = match &op {
            Op::List => {
                let mut rows = vec![];
                for item in self.list(&a).await? {
                    let mut row = json!(item);
                    if let Some(cfg) = self.external.read().unwrap().get(&item.session) {
                        row["external"] = json!(true);
                        if a.peer == LOCAL {
                            row["project"] = json!(cfg.project);
                        }
                    }
                    if a.decide {
                        let n = self.decisions.count(&item.session).await;
                        if n > 0 {
                            row["pending_count"] = json!(n);
                        }
                    }
                    if a.workspace && a.peer != LOCAL {
                        row["workspace"] = json!(true);
                        row["files"] = json!(a.files);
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
                        self.decisions.clone(),
                        self.db.clone(),
                        None,
                    )
                    .await?;
                feed.poll(since.as_deref(), a.workspace).await
            }
            Op::Stream { session, since } => {
                let Some(Managed::Cli(task)) = self.managed.lock().await.get(session).cloned()
                else {
                    bail!("UNSUPPORTED")
                };
                task.feed()?.poll(since.as_deref(), a.workspace).await
            }
            Op::Upload { .. } => self.uploads.append(&a, &op).await?,
            Op::Files { .. } | Op::ReadFile { .. } => {
                let project = self.cfg.project.clone();
                tokio::task::spawn_blocking(move || files::browse(&project, &op)).await??
            }
            Op::Catalog => self.catalog(&a).await?,
            Op::Configure { .. } => {
                let catalog = self.catalog(&a).await?;
                let settings = task::resolve(&catalog["harnesses"], &catalog["defaults"], &op)?;
                self.db.preferences(&a, Some(settings)).await?
            }
            Op::Scope {
                peer,
                workspace,
                decide,
                files,
            } => {
                self.db
                    .scope(peer.clone(), *workspace, *decide, *files)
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
                            &self.cfg,
                            &Op::Transcript {
                                session: session.clone(),
                                before: *before,
                            },
                        )
                        .await?
                } else {
                    self.dispatch(
                        &Op::History {
                            session: session.clone(),
                        },
                        "",
                    )
                    .await?
                };
                tool_page(&view, call, offset.unwrap_or(0), *raw)?
            }
            Op::Library { .. } | Op::Transcript { .. } => {
                project_view(self.library.run(&self.cfg, &op).await?, a.workspace)
            }
            Op::Create { .. } => {
                let result = self.submit(a.clone(), op).await?;
                if result["state"] == "accepted" {
                    let key = result["detail"].as_str().context("BAD_SESSION")?;
                    ensure!(self.in_scope(&a, key), "DENIED");
                    let managed = self.managed.lock().await.get(key).cloned();
                    let mut info = if let Some(m) = managed {
                        m.info().await
                    } else {
                        Self::running(&self.config_for(key))
                            .await
                            .into_iter()
                            .find(|r| r.session == key)
                            .context("STALE_BINDING")?
                    };
                    self.capabilities(&mut info, &a).await;
                    let mut row = json!(info);
                    if let Some(cfg) = self.external.read().unwrap().get(key) {
                        row["external"] = json!(true);
                        if a.peer == LOCAL {
                            row["project"] = json!(cfg.project);
                        }
                    }
                    row
                } else {
                    result
                }
            }
            Op::Grant {
                peer,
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
                if let Some(id) = session {
                    ensure!(
                        self.list(&a).await?.iter().any(|v| v.session == *id),
                        "STALE_BINDING"
                    );
                } else {
                    ensure!(*workspace, "BAD_GRANT");
                }
                self.db
                    .grant_access(
                        peer,
                        session.clone(),
                        *write,
                        *interrupt,
                        *seconds,
                        crate::store::GrantOptions {
                            workspace: *workspace,
                            decide: *decide,
                            files: *files,
                            persistent: *persistent,
                        },
                    )
                    .await?
            }
            Op::Revoke { peer } => {
                self.db
                    .revoke(
                        peer.parse::<iroh::EndpointId>()
                            .context("BAD_PEER")?
                            .to_string(),
                    )
                    .await?
            }
            Op::Status { id } => self.lookup(&a, id, None).await?.context("NOT_FOUND")?,
            Op::Probe => agy::probe(&self.cfg).await?,
            Op::New { resume } => {
                let m =
                    agy::Managed::new(&self.cfg, resume.clone(), self.decisions.clone()).await?;
                let info = m.info().await;
                let mut pool = self.managed.lock().await;
                ensure!(pool.len() < 32, "BUSY");
                pool.insert(m.key.clone(), Managed::Acp(m));
                json!(info)
            }
            Op::Close { session } => {
                let mut pool = self.managed.lock().await;
                let m = pool.get(session).context("NOT_MANAGED")?;
                ensure!(m.info().await.state != "active", "BUSY");
                pool.remove(session);
                self.external.write().unwrap().remove(session);
                json!({"closed":true})
            }
            Op::Watch {
                session,
                since,
                settled,
            } => {
                let mut out = json!({"cursor":since});
                for attempt in 0..5 {
                    if attempt > 0 {
                        tokio::time::sleep(Duration::from_millis(750)).await;
                        self.db.check(&a).await?;
                    }
                    let view = self.view(&a, session, *settled).await?;
                    // Includes engine-specific state such as model and stop_reason.
                    let cursor = digest(serde_json::to_vec(&view)?);
                    if since.as_ref() != Some(&cursor) {
                        out = json!({"cursor":cursor,"snapshot":view});
                        break;
                    }
                }
                out
            }
            Op::History { session } => self.view(&a, session, false).await?,
            Op::Models { .. } | Op::Cancel { .. } => self.dispatch(&op, "").await?,
            Op::Control { .. }
            | Op::Resolve { .. }
            | Op::Send { .. }
            | Op::Steer { .. }
            | Op::Interrupt { .. }
            | Op::Redirect { .. } => self.submit(a.clone(), op).await?,
            _ => bail!("UNSUPPORTED"),
        };
        self.db.check(&a).await?;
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
            && claude::seen(&self.config_for(sess), sess, marker).await
        {
            self.db
                .finish(marker.into(), "recorded", String::new())
                .await?;
            return self.db.get(a, id, op).await;
        }
        Ok(Some(row))
    }
    async fn submit(self: &Arc<Self>, access: Access, op: Op) -> Result<Value> {
        let session = op.target().unwrap().to_owned();
        if let Some(row) = self
            .lookup(&access, op.command_id().unwrap(), Some(&op))
            .await?
        {
            return Ok(row);
        }
        let (reply, rx) = oneshot::channel();
        {
            let mut queues = self.queues.lock().await;
            queues.retain(|_, s| !s.is_closed());
            ensure!(queues.len() < 256 || queues.contains_key(&session), "BUSY");
            let tx = queues.entry(session).or_insert_with(|| {
                let (tx, mut rx) = mpsc::channel::<Job>(32);
                let host = Arc::downgrade(self);
                tokio::spawn(async move {
                    while let Ok(Some(job)) = timeout(Duration::from_secs(120), rx.recv()).await {
                        let Some(host) = host.upgrade() else { break };
                        let result = host.write(&job.access, &job.op).await;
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
    async fn write(&self, a: &Access, op: &Op) -> Result<Value> {
        if let Some(key) = op.target() {
            ensure!(self.in_scope(a, key), "DENIED");
        }
        let id = op.command_id().unwrap();
        if let Some(marker) = self.db.begin(a, op).await? {
            let r = timeout(Duration::from_secs(12), async {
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
                if !op.attachments().is_empty() {
                    let prepared = self.uploads.prepare(a, op).await?;
                    return self.dispatch(&prepared, &marker).await;
                }
                self.dispatch(op, &marker).await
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
                        | "UNSUPPORTED_VERSION"
                        | "READ_ONLY"
                        | "STALE_REQUEST"
                        | "CORRUPT_HISTORY"
                        | "AMBIGUOUS_HISTORY"
                        | "PROJECT_UNAVAILABLE"
                        | "NO_HISTORY"
                        | "BAD_ATTACHMENT"
                        | "BAD_INPUT"
                        | "BAD_DECISION"
                        | "BAD_MODEL"
                        | "BAD_HARNESS"
                        | "BAD_EFFORT"
                        | "HARNESS_UNAVAILABLE"
                        | "AUTH_REQUIRED"
                        | "BUSY"
                        | "STALE_TURN"
                        | "NATIVE_REJECTED"
                        | "OFFLINE_OR_BUSY" => ("rejected", reason),
                        _ => ("unknown", "VERIFY_STATUS".to_owned()),
                    }
                }
                Err(_) => ("unknown", "TIMEOUT".to_owned()),
            };
            self.db.finish(marker, state, detail).await?;
        }
        self.lookup(a, id, Some(op)).await?.context("NOT_FOUND")
    }
    async fn dispatch(&self, op: &Op, marker: &str) -> Result<Value> {
        if matches!(op, Op::Create { .. }) {
            return self.create(op).await;
        }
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
        ) && !(target.starts_with("codex-") || target.starts_with("task-"))
        {
            bail!("BAD_EFFORT")
        }
        if op.reviewer().is_some() && !target.starts_with("codex-") && !target.starts_with("task-")
        {
            bail!("UNSUPPORTED")
        }
        if target.starts_with("codex-") {
            return codex::run(&self.config_for(target), op, marker, &self.observers).await;
        }
        if target.starts_with("claude-") {
            let cfg = self.config_for(target);
            return match op {
                Op::Send {
                    model: None, text, ..
                } => claude::send(&cfg, target, text, marker, None).await,
                Op::Redirect { turn, text, .. } => {
                    claude::send(&cfg, target, text, marker, Some(turn)).await
                }
                Op::History { .. } => claude::history(&cfg, target).await,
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
        m.run(op, marker).await
    }
}
