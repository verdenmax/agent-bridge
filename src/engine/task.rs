//! Guide: docs/components/tasks.md
//! Resolution is shared by create and configure. Native model options stay in the adapter.
use super::*;
use std::{process::Stdio, sync::Arc};
use tokio::{
    io::{AsyncWriteExt, BufReader},
    process::Command,
    sync::{Mutex, Notify, oneshot},
    time::{Duration, Instant, timeout, timeout_at},
};
use uuid::Uuid;

pub async fn attached(cfg: &Config, engine: &str, id: &str) -> Result<Option<Info>> {
    let result = match engine {
        "codex" => codex::attached(cfg, id).await?,
        "claude" => claude::attached(cfg, id).await?,
        _ => bail!("UNSUPPORTED"),
    };
    Ok(result)
}
fn claude_aliases() -> Vec<Value> {
    vec![
        json!({"id":"opus","efforts":["low","medium","high","xhigh","max"]}),
        json!({"id":"sonnet","efforts":["low","medium","high"]}),
        json!({"id":"haiku","efforts":[]}),
    ]
}

pub async fn models(cfg: &Config, engine: &str, acp: &[Value]) -> Result<Vec<Value>> {
    Ok(match engine {
        // Browsing the catalog must still work when one CLI is offline.
        "codex" => codex_models(cfg).await.unwrap_or_default(),
        "claude" => claude_aliases(),
        "antigravity" => acp.to_vec(),
        _ => bail!("BAD_HARNESS"),
    })
}

pub const ENGINES: [&str; 3] = ["codex", "claude", "antigravity"];
pub struct Selection<'a> {
    pub engine: &'a str,
    model: &'a str,
    effort: &'a str,
}
impl<'a> Selection<'a> {
    pub fn new(defaults: &'a Value, op: &'a Op) -> Result<Self> {
        let (engine, model, effort) = match op {
            Op::Configure {
                harness,
                model,
                effort,
                ..
            } => (harness.as_str(), model, effort),
            Op::Create {
                harness,
                model,
                effort,
                ..
            } => (
                harness
                    .as_deref()
                    .or(defaults["harness"].as_str())
                    .unwrap_or("codex"),
                model,
                effort,
            ),
            _ => bail!("UNSUPPORTED"),
        };
        let prior = if matches!(op, Op::Create { .. }) && defaults["harness"] == engine {
            defaults
        } else {
            &Value::Null
        };
        let model = model.as_deref().or(prior["model"].as_str()).unwrap_or("");
        let effort = effort.as_deref().unwrap_or_else(|| {
            if prior["model"] == model {
                prior["effort"].as_str().unwrap_or("")
            } else {
                ""
            }
        });
        Ok(Self {
            engine,
            model,
            effort,
        })
    }
    fn requested(&self) -> Result<Value> {
        let Self {
            engine,
            model,
            effort,
        } = *self;
        ensure!(ENGINES.contains(&engine), "BAD_HARNESS");
        // The SDK's default entry means omitting both CLI flags.
        let model = if engine == "claude" && model == "default" {
            ""
        } else {
            model
        };
        ensure!(!model.is_empty() || effort.is_empty(), "BAD_EFFORT");
        Ok(json!({"harness":engine,"model":model,"effort":effort}))
    }
    pub async fn resolve(self, cfg: &Config, advertised: Option<&[Value]>) -> Result<Value> {
        let settings = self.requested()?;
        if settings["model"] != "" {
            // A failed catalog read cannot prove the chosen model is absent.
            if let Some(choices) = advertised {
                validate_settings(choices, &settings)?;
            } else if self.engine == "codex" {
                validate_settings(&codex_models(cfg).await?, &settings)?;
            } else if self.engine != "antigravity" {
                validate_settings(&models(cfg, self.engine, &[]).await?, &settings)?;
            }
        }
        Ok(settings)
    }
}

fn validate_settings(models: &[Value], settings: &Value) -> Result<()> {
    let model = settings["model"].as_str().unwrap_or_default();
    if model.is_empty() {
        return Ok(());
    }
    validate_model(
        models,
        model,
        settings["effort"].as_str().unwrap_or_default(),
    )
}

fn validate_model(models: &[Value], model: &str, effort: &str) -> Result<()> {
    let chosen = models
        .iter()
        .find(|v| v["id"] == model)
        .context("BAD_MODEL")?;
    ensure!(
        effort.is_empty()
            || chosen["efforts"]
                .as_array()
                .is_some_and(|es| es.iter().any(|e| e == effort)),
        "BAD_EFFORT"
    );
    Ok(())
}

#[derive(Clone)]
pub enum Managed {
    Acp(agy::Managed),
    Cli(Task),
}
impl Managed {
    pub fn supports_upload(&self) -> bool {
        match self {
            Self::Acp(m) => m.supports_upload(),
            Self::Cli(_) => true,
        }
    }

    pub async fn refresh(&self, prior: Option<&library::Origin>) -> Result<()> {
        if let Self::Cli(task) = self {
            task.catch_up(false, prior).await?;
        }
        Ok(())
    }
    pub async fn info(&self) -> Info {
        match self {
            Self::Acp(m) => m.info().await,
            Self::Cli(m) => m.info().await,
        }
    }
    pub async fn run(&self, op: &Op, marker: &str, library: &library::Library) -> Result<Value> {
        match self {
            Self::Acp(m) => m.run(op, marker).await,
            Self::Cli(m) => m.run(op, marker, library).await,
        }
    }
}
use super::decision::{Channel, Decisions, Reply};
use tokio::{
    process::{Child, ChildStdin, ChildStdout},
    sync::mpsc,
};
#[derive(Clone)]
pub struct Task {
    key: String,
    engine: &'static str,
    cfg: Config,
    live: live::Feed,
    decisions: Decisions,
    state: Arc<Mutex<State>>,
    thread_ready: Arc<Notify>,
    fork: Option<Arc<library::Origin>>,
}
// Only the live driver owns stdio. Metadata changes share its bounded queue
// with turn/steer, but must never append a user message or start another turn.
enum TurnAction {
    Steer {
        input: Vec<Value>,
        event: Value,
        marker: String,
    },
    Rename(String),
}
struct TurnRequest {
    action: TurnAction,
    ack: oneshot::Sender<Result<()>>,
}
// One stdio process owns one turn. A method refusal applies to this
// process only. Preserve the other control and renegotiate next turn.
struct TurnControls {
    sender: mpsc::Sender<TurnRequest>,
    actions: Vec<&'static str>,
}
impl TurnAction {
    fn name(&self) -> &'static str {
        match self {
            Self::Steer { .. } => "steer",
            Self::Rename(_) => "rename",
        }
    }
    fn request(&self, id: u64, thread: &str, turn: &str) -> Value {
        match self {
            Self::Steer { input, marker, .. } => json!({"id":id,"method":"turn/steer",
                "params":{"threadId":thread,"expectedTurnId":turn,"clientUserMessageId":marker,"input":input}}),
            Self::Rename(name) => {
                let (method, params) = codex::rename(thread, name);
                json!({"id":id,"method":method,"params":params})
            }
        }
    }
    fn apply(self, response: &Value, turn: &str, state: &mut State) -> Result<()> {
        if let Some(error) = response.get("error") {
            ensure!(
                error["code"].is_i64() && response.get("result").is_none(),
                "INVALID_RESPONSE"
            );
            if error["code"] == -32601
                && let Some(controls) = &mut state.turn_commands
            {
                controls.actions.retain(|a| *a != self.name());
            }
            bail!(match self {
                Self::Steer { .. } => codex::turn_refusal(error),
                Self::Rename(_) => codex::refusal(error),
            });
        }
        match self {
            Self::Steer { event, .. } => {
                codex::turn_id(&response["result"], Some(turn))?;
                state.events.append(received(event));
            }
            Self::Rename(name) => {
                ensure!(response["result"].is_object(), "INVALID_RESPONSE");
                state.renamed(&name);
            }
        }
        Ok(())
    }
}
// Only settings persist. A sandbox override belongs to this submission.
struct TurnOptions {
    purpose: Opening,
    settings: Value,
    preset: Option<codex::Preset>,
    validate_codex_model: bool,
    claude_init: Option<EngineSettings>,
}
#[derive(Clone, Copy)]
enum Opening {
    Turn,
    Rename,
}
struct State {
    negotiated_models: Option<Arc<[Value]>>,
    model_revision: Option<String>,
    turn_commands: Option<TurnControls>,
    name: Option<String>,
    // A resumed or newly materialized session stays bound to its verified source.
    origin: Option<Arc<library::Origin>>,
    server_origin: Option<ThreadOrigin>,
    pending_names: Vec<String>,
    unbound_turn: Option<String>,
    settings: Value,
    native: Option<String>,
    observed: Value,
    // Only the resume future owns the strong reference. Dropping it on
    // timeout, refusal or cancellation ends the opening phase automatically.
    opening: std::sync::Weak<Opening>,
    active: Option<String>,
    stop: Option<oneshot::Sender<()>>,
    events: Timeline,
    control_boundary: bool,
    partial: bool,
    stopped: Option<String>,
    usage: Value,
    streaming: String,
}
impl State {
    fn publish_models(&mut self, choices: Vec<Value>) {
        self.model_revision = Some(compat::model_revision(&choices));
        self.negotiated_models = Some(choices.into());
    }
    fn renamed(&mut self, raw: &str) {
        self.name = codex::thread_name(raw);
        if let Some(name) = &self.name {
            // Keep only recent acknowledgements if the native index is unavailable.
            if self.pending_names.len() == 16 {
                self.pending_names.remove(0);
            }
            self.pending_names.push(name.clone());
        }
    }
    fn record(&mut self, mut event: Value) {
        // Unlike sends, reviews and compactions have no leading user row.
        if std::mem::take(&mut self.control_boundary) {
            event["turn_boundary"] = json!(true);
        }
        if event["kind"] == "tool"
            && let Some(id) = event["id"].as_str()
        {
            // Each turn launches a new process, which may restart its call numbering.
            let scoped = self
                .active
                .as_ref()
                .filter(|_| !id.is_empty())
                .map(|turn| binding("tool", turn, id));
            event["id"] = json!(scoped);
        }
        self.events.append(if event["timestamp"].is_null() {
            received(event)
        } else {
            event
        });
    }
}
impl Task {
    pub fn feed(&self) -> Result<live::Feed> {
        ensure!(self.engine == "codex", "UNSUPPORTED");
        Ok(self.live.clone())
    }
    pub fn new(
        cfg: &Config,
        settings: Value,
        decisions: Decisions,
        fork: Option<library::Origin>,
    ) -> Result<Self> {
        let engine = match settings["harness"].as_str() {
            Some("codex") => "codex",
            Some("claude") => "claude",
            _ => bail!("BAD_HARNESS"),
        };
        Ok(Self {
            engine,
            key: binding("task", engine, &Uuid::new_v4().to_string()),
            cfg: cfg.clone(),
            live: live::Feed::default(),
            decisions,
            fork: fork.map(Arc::new),
            thread_ready: Arc::default(),
            state: Arc::new(Mutex::new(State {
                settings,
                negotiated_models: None,
                model_revision: None,
                turn_commands: None,
                name: None,
                origin: None,
                server_origin: None,
                pending_names: Vec::new(),
                unbound_turn: None,
                native: None,
                observed: Value::Null,
                opening: Default::default(),
                active: None,
                stop: None,
                events: Timeline::default(),
                control_boundary: false,
                partial: false,
                stopped: None,
                usage: Value::Null,
                streaming: String::new(),
            })),
        })
    }
    pub async fn resume(mut prior: library::Conversation, decisions: Decisions) -> Result<Self> {
        let task = Self::new(
            &prior.cfg,
            json!({"harness":prior.engine,"model":"","effort":""}),
            decisions,
            None,
        )?;
        {
            let mut s = task.state.lock().await;
            s.native = Some(prior.native);
            if let Some(at) = prior.page["before"].as_u64() {
                s.events.origin = Some((prior.origin.clone(), at));
            }
            s.observed = prior.page["engine_settings"].take();
            s.name = prior.title;
            s.partial = prior.page["partial"] == true;
            s.events.tail = serde_json::from_value(prior.page["events"].take())?;
            s.origin = Some(Arc::new(prior.origin));
        }
        Ok(task)
    }

    // Reads are optimistic. Recheck the checkpoint after blocking IO so a
    // simultaneous watch cannot replay rows or overwrite a new driver.
    async fn catch_up(&self, writing: bool, resume: Option<&library::Origin>) -> Result<()> {
        let (origin, late) = {
            let s = self.state.lock().await;
            if let (Some(origin), Some(target)) = (&s.origin, resume) {
                ensure!(origin.same_binding(target), "STALE_BINDING");
            }
            if s.active.is_some() || s.opening.upgrade().is_some() {
                return Ok(());
            }
            match (&s.origin, resume) {
                (Some(origin), _) => (origin.clone(), None),
                (None, Some(target)) if self.engine == "codex" => {
                    ensure!(
                        s.native.as_deref() == Some(target.native()),
                        "STALE_BINDING"
                    );
                    let turn = s.unbound_turn.clone().context("STALE_BINDING")?;
                    (Arc::new(target.clone()), Some(turn))
                }
                _ => return Ok(()),
            }
        };
        let Some(update) = origin.extension(writing, late.clone()).await? else {
            return Ok(());
        };
        let mut s = self.state.lock().await;
        let unchanged = match &s.origin {
            Some(o) => Arc::ptr_eq(o, &origin),
            None => late.is_some() && s.unbound_turn == late,
        };
        if s.active.is_some() || s.opening.upgrade().is_some() || !unchanged {
            return Ok(());
        }
        s.unbound_turn = None;
        if let Some(settings) = update.observed {
            // Native observations update the display only, never the next send policy.
            s.observed = settings;
            self.live.reset();
        }
        if let Some(name) = update.rename {
            // Consecutive acknowledgements can precede separate disk writes.
            // A delayed intermediate name must not roll back the latest one.
            let appended = update.next.edits().saturating_sub(origin.edits());
            if appended > 0
                && appended < s.pending_names.len()
                && s.name.as_ref() != Some(&name)
                && let Some(i) = s.pending_names.iter().position(|n| n == &name)
            {
                s.pending_names.drain(..=i);
            } else {
                s.pending_names.clear();
                s.name = Some(name);
            }
        }
        for event in update.events {
            s.events.import(event);
        }
        s.events.reply_at = update.reply_at.max(s.events.reply_at);
        s.partial |= update.partial;
        s.origin = Some(Arc::new(update.next));
        Ok(())
    }

    async fn checkpoint(&self, library: &library::Library) {
        let (native, prior) = {
            let s = self.state.lock().await;
            (s.native.clone(), s.origin.clone())
        };
        if let Some(next) = prior.as_ref().and_then(|o| o.after_turn()) {
            self.state.lock().await.origin = Some(Arc::new(next));
            return;
        }
        let Some(native) = native else { return };
        let Ok(view) = library
            .managed_history(&self.cfg, self.engine, &native, false)
            .await
        else {
            return;
        };
        if prior
            .as_ref()
            .is_some_and(|old| !old.same_binding(&view.origin))
        {
            return;
        }
        let mut s = self.state.lock().await;
        // A rename can be acknowledged during the first turn, before the
        // first checkpoint learns the original, auto-generated title.
        if view.origin.named() && s.name == view.title {
            s.pending_names.clear();
        } else if s.name.is_none()
            || view.origin.named() && prior.is_none() && s.pending_names.is_empty()
        {
            s.name = view.title;
        }
        s.unbound_turn = None;
        s.origin = Some(Arc::new(view.origin));
    }
    // Claude publishes its UUID asynchronously, after accepting the first
    // input. Do not guess an identity or delay acknowledgement of the turn.
    pub async fn first_thread_ref(&self) -> Option<String> {
        let ready = self.thread_ready.notified();
        let pending = {
            let s = self.state.lock().await;
            s.active.is_some() && s.native.is_none()
        };
        if pending {
            ready.await;
        }
        self.info().await.thread_ref
    }

    async fn info(&self) -> Info {
        let s = self.state.lock().await;
        let opening = s.opening.upgrade();
        let (state, mut actions) =
            if s.active.is_some() || matches!(opening.as_deref(), Some(Opening::Turn)) {
                let mut actions = vec!["history", "models"];
                if s.stop.is_some() {
                    actions.push("interrupt");
                }
                ("active", actions)
            } else if s.stopped.is_some() && s.native.is_none() {
                ("offline", vec!["history"])
            } else {
                ("idle", vec!["history", "send", "models", "send_with_model"])
            };
        let mut readonly_reason = None;
        if s.negotiated_models.as_deref().is_some_and(<[_]>::is_empty) {
            actions.retain(|a| !matches!(*a, "models" | "send_with_model"));
        }
        // A branch reads published history, independently of the parent's writer.
        if s.native.is_some() {
            actions.push("fork");
        }
        if self.engine == "codex" {
            if state == "idle"
                && let Some(id) = s.native.as_deref()
            {
                if opening.is_none() && codex::writer_busy(&self.cfg, id) {
                    readonly_reason = Some("WRITER_BUSY");
                    actions.retain(|a| !matches!(*a, "send" | "send_with_model"));
                } else {
                    actions.extend(["review", "rename", "compact"]);
                }
            }
            if let Some(controls) = &s.turn_commands {
                actions.extend_from_slice(&controls.actions);
            }
        }
        Info {
            managed: true,
            project: None,
            title: s.name.clone(),
            message_preview: s.events.message_preview(s.name.as_deref()),
            thread_origin: s
                .origin
                .as_ref()
                .and_then(|o| o.thread_origin())
                .or(s.server_origin),
            reply_at: s.events.reply_at,
            turn_started_at: (state == "active").then_some(s.events.turn_started_at),
            updated: s
                .events
                .tail
                .iter()
                .rev()
                .find_map(|e| e["timestamp"].as_u64()),
            engine: self.engine,
            session: self.key.clone(),
            thread_ref: s.native.as_ref().map(|id| binding("ref", self.engine, id)),
            readonly_reason,
            actions,
            state: state.into(),
        }
    }
    async fn command(&self, native: Option<&str>, settings: &Value) -> Result<Command> {
        let mut c = engine_command(self.cfg.program(self.engine).await?);
        if self.engine == "codex" {
            c.args(["app-server", "--listen", "stdio://"]);
        } else {
            c.args([
                "-p",
                "--verbose",
                "--output-format",
                "stream-json",
                "--input-format",
                "stream-json",
                "--permission-prompt-tool",
                "stdio",
            ]);
            for (key, flag) in [("model", "--model"), ("effort", "--effort")] {
                if let Some(s) = settings[key].as_str().filter(|x| !x.is_empty()) {
                    c.args([flag, s]);
                }
            }
            if let Some(id) = native {
                c.args(["--resume", id]);
            } else if let Some(parent) = &self.fork {
                c.args(["--resume", parent.native(), "--fork-session"]);
            }
        }
        c.env_remove("BRIDGE_STATE")
            .env_remove("BRIDGE_FORWARD_ADDR")
            .env_remove("UPLINK_HOST")
            .env_remove("UPLINK_PORT")
            .current_dir(&self.cfg.project)
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        Ok(c)
    }
    // No turn or control command can have been sent before this returns.
    // Only a fork may already have created a new conversation of its own.
    async fn launch(
        &self,
        native: Option<&str>,
        options: &mut TurnOptions,
    ) -> Result<(Child, ChildStdin, BufReader<ChildStdout>, Option<String>)> {
        let mut child = spawn_engine(&mut self.command(native, &options.settings).await?)?;
        let mut input = child.stdin.take().context("HARNESS_START_FAILED")?;
        let mut output = BufReader::new(child.stdout.take().context("HARNESS_START_FAILED")?);
        let thread = if self.engine == "codex" {
            Some(
                match self
                    .open_thread(&mut input, &mut output, native, options)
                    .await
                {
                    Ok(id) => id,
                    Err(e) => return Err(open_failure(&mut child, e).await),
                },
            )
        } else {
            let handshake = timeout(
                Duration::from_secs(10),
                initialize_claude(
                    &mut input,
                    &mut output,
                    native,
                    self.fork.as_ref().map(|p| p.native()),
                ),
            )
            .await
            .context("CLAUDE_INIT_TIMEOUT")??;
            let mut choices = handshake.models.unwrap_or_else(claude_aliases);
            let mut s = self.state.lock().await;
            let checked = validate_settings(&choices, &options.settings);
            // Only a deliberate selection can clear an unavailable override.
            if s.settings["model"]
                .as_str()
                .is_some_and(|id| !id.is_empty())
                && (checked.is_err() || validate_settings(&choices, &s.settings).is_err())
            {
                choices.insert(
                    0,
                    json!({"id":"default","name":"引擎默认","efforts":[],"reset":true}),
                );
            }
            s.publish_models(choices);
            checked?;
            // Publish the early announcement together with the active turn,
            // never on a refused handshake or an invalid model choice.
            options.claude_init = handshake.observed;
            handshake.announced
        };
        Ok((child, input, output, thread))
    }
    // Fork immediately, before accepting a prompt. The new binding, including
    // scrollback, must point at the child's own persisted rollout.
    pub async fn materialize_branch(
        self,
        library: &library::Library,
        parent_title: Option<&str>,
    ) -> Result<Self> {
        if self.engine != "codex" || self.fork.is_none() {
            return Ok(self);
        }
        let settings = self.state.lock().await.settings.clone();
        let mut options = TurnOptions {
            purpose: Opening::Turn,
            settings,
            preset: None,
            validate_codex_model: true,
            claude_init: None,
        };
        let (mut child, w, _r, thread) = self.launch(None, &mut options).await?;
        let id = thread.context("VERIFY_BRANCH")?;
        drop(w);
        if timeout(Duration::from_secs(2), child.wait()).await.is_err() {
            let _ = child.kill().await;
        }
        let mut prior = library
            .codex_history(&self.cfg, &id, false)
            .await
            .context("VERIFY_BRANCH")?;
        if let Some(source) = &self.fork
            && !prior.origin.named()
        {
            // The index may still be waiting for the native child name or
            // the most recent rename accepted on its verified parent.
            let parent = parent_title.unwrap_or_else(|| source.title());
            prior.title =
                Some(
                    self.state.lock().await.name.take().unwrap_or_else(|| {
                        format!("分支 · {}", parent.trim_start_matches("分支 · "))
                    }),
                );
        }
        // The copied log can end in the parent's turn_context. This unpublished
        // child's feed contains only the validated thread/fork settings.
        prior.page["engine_settings"] = Value::Null;
        let mut task = Self::resume(prior, self.decisions).await?;
        task.live = self.live;
        task.state.lock().await.settings = options.settings;
        Ok(task)
    }
    // No user message, control or local echo until Codex confirms the binding.
    async fn open_thread(
        &self,
        w: &mut ChildStdin,
        r: &mut BufReader<ChildStdout>,
        native: Option<&str>,
        options: &mut TurnOptions,
    ) -> Result<String> {
        let deadline = Instant::now() + Duration::from_secs(18);
        timeout_at(deadline, initialize(w, r))
            .await
            .context("CODEX_OPEN_TIMEOUT")?
            .map_err(|e| {
                if e.to_string() == "NATIVE_REJECTED" {
                    anyhow::anyhow!("CODEX_INIT_REFUSED")
                } else {
                    e
                }
            })?;
        let mut p = json!({"cwd":self.cfg.project});
        // Opening for a title change must not apply the last turn's overrides.
        let settings = match options.purpose {
            Opening::Rename => &Value::Null,
            Opening::Turn => &options.settings,
        };
        if let Some(preset) = &mut options.preset {
            if preset.needs_readiness() {
                let readiness = timeout_at(
                    deadline,
                    stdio_call(w, r, 0, "windowsSandbox/readiness", Value::Null),
                )
                .await
                .context("CODEX_OPEN_TIMEOUT")?
                .context("CODEX_PERMISSION_UNCONFIRMED")?;
                preset.check_windows(&readiness)?;
            }
            preset.open(&mut p);
        }
        if let Some(reviewer) = settings["reviewer"].as_str() {
            p["approvalsReviewer"] = json!(reviewer)
        }
        if settings["model"].as_str().is_some_and(|m| !m.is_empty()) {
            if options.validate_codex_model {
                // The shared daemon's catalog can differ from this executable
                // or project. Check before allocating or resuming a thread.
                let rows = timeout_at(
                    deadline.min(Instant::now() + Duration::from_secs(4)),
                    read_models(w, r),
                )
                .await
                .context("CODEX_MODELS_TIMEOUT")??;
                let choices = codex::model_options(rows);
                ensure!(!choices.is_empty(), "CODEX_MODELS_FAILED");
                // Keep the actual writer's options even on refusal. Falling
                // back to a different daemon would offer the same bad choice.
                let checked = validate_settings(&choices, settings);
                self.state.lock().await.publish_models(choices);
                checked?;
            }
            p["model"] = settings["model"].clone()
        }
        // The stdio server can omit thread/settings/updated after turn/start.
        // Ask for the selected effort at open too, so its native read-back
        // describes this task instead of the CLI's unrelated default.
        if let Some(effort) = settings["effort"].as_str().filter(|v| !v.is_empty()) {
            p["config"] = json!({"model_reasoning_effort":effort});
        }
        let method = if let Some(id) = native {
            p["threadId"] = json!(id);
            p["excludeTurns"] = json!(true);
            "thread/resume"
        } else if let Some(parent) = &self.fork {
            p["threadId"] = json!(parent.native());
            p["excludeTurns"] = json!(true);
            "thread/fork"
        } else {
            "thread/start"
        };
        // Before the fork RPC, even a timeout is a definite non-delivery.
        // After it, only an explicit refusal rules out an existing new branch.
        let fork = method == "thread/fork";
        let verify = |code: &'static str| if fork { "VERIFY_BRANCH" } else { code };
        let result = timeout_at(deadline, stdio_call(w, r, 2, method, p))
            .await
            .context(verify("CODEX_OPEN_TIMEOUT"))?
            .map_err(|err| match err.to_string().as_str() {
                "WRITER_BUSY" | "CODEX_AUTH_REQUIRED" | "CODEX_MODEL_UNAVAILABLE" => err,
                "NATIVE_REJECTED" => anyhow::anyhow!("CODEX_THREAD_REFUSED"),
                _ if fork => anyhow::anyhow!("VERIFY_BRANCH"),
                _ => err,
            })?;
        let t = &result["thread"];
        let id = t["id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .context(verify("CODEX_NO_THREAD"))?;
        ensure!(
            Uuid::parse_str(id).is_ok() && t["cwd"].is_string(),
            verify("CODEX_INVALID_THREAD")
        );
        ensure!(
            same_dir(&t["cwd"], &self.cfg.project)
                && native.is_none_or(|n| n == id)
                && self.fork.as_ref().is_none_or(|parent| id != parent.native()
                    && t["forkedFromId"]
                        .as_str()
                        .is_none_or(|from| from == parent.native())),
            verify("STALE_BINDING")
        );
        ensure!(t["status"]["type"] != "active", verify("BUSY"));
        ensure!(codex::ready(t), verify("CODEX_INVALID_THREAD"));
        if let Some(preset) = &options.preset {
            ensure!(preset.confirmed(&result), "CODEX_PERMISSION_UNCONFIRMED");
        }
        if let Some(reviewer) = settings["reviewer"].as_str() {
            ensure!(
                codex::reviewer_compatible(&result, reviewer),
                "CODEX_PERMISSION_UNCONFIRMED"
            );
        }
        if matches!(options.purpose, Opening::Turn) {
            if native.is_none() {
                let mut state = self.state.lock().await;
                state.server_origin = codex::thread_origin(t);
                if let Some(name) = t["name"].as_str().and_then(codex::thread_name) {
                    state.name = Some(name);
                }
            }
            self.live.settings(&result);
        }
        Ok(id.to_owned())
    }
    async fn run(&self, op: &Op, marker: &str, library: &library::Library) -> Result<Value> {
        ensure!(
            op.reviewer().is_none() || self.engine == "codex",
            "UNSUPPORTED"
        );
        if matches!(op, Op::Models { .. }) {
            let choices = self.state.lock().await.negotiated_models.clone();
            let list = match choices {
                Some(list) => list.to_vec(),
                None => models(&self.cfg, self.engine, &[]).await?,
            };
            let s = self.state.lock().await;
            return Ok(
                json!({"models":list.iter().map(|m|&m["id"]).collect::<Vec<_>>(),"options":list,"current":s.settings["model"],"scope":"session"}),
            );
        }
        if let Some(page) = TimelinePage::request(op) {
            if page.before.is_none() {
                let _ = self.catch_up(false, None).await;
            }
            let mut state = self.state.lock().await;
            let s = &mut *state;
            if let Some(at) = page.before.filter(|p| *p < MEMORY_BASE) {
                let (origin, max) = s.events.origin.clone().context("BAD_CURSOR")?;
                ensure!(at <= max, "BAD_CURSOR");
                drop(state);
                return origin.older(at).await;
            }
            let mut v = s
                .events
                .view(s.active.clone(), s.partial, &s.streaming, page)?;
            v["name"] = json!(s.name);
            v["engine_settings"] = self.live.observed().unwrap_or_else(|| s.observed.clone());
            v["settings"] = s.settings.clone();
            v["current_model"] = s.settings["model"].clone();
            if let Some(revision) = &s.model_revision {
                v["model_revision"] = json!(revision);
                if s.negotiated_models
                    .as_deref()
                    .is_some_and(|rows| validate_settings(rows, &s.settings).is_err())
                {
                    v["model_choice_required"] = json!(true);
                }
            }
            v["stop_reason"] = json!(s.stopped);
            v["usage"] = s.usage.clone();
            return Ok(v);
        }
        let mut s = self.state.lock().await;
        match op {
            Op::Steer { .. } | Op::Control { .. } if s.active.is_some() => {
                let (action, detail) = match op {
                    Op::Steer { turn, .. } => {
                        ensure!(s.active.as_ref() == Some(turn), "STALE_TURN");
                        (
                            TurnAction::Steer {
                                input: op.input(),
                                event: files::outgoing(op),
                                marker: marker.into(),
                            },
                            turn,
                        )
                    }
                    Op::Control {
                        command,
                        argument: Some(name),
                        ..
                    } if command == "rename" && self.engine == "codex" => {
                        (TurnAction::Rename(name.clone()), command)
                    }
                    _ => bail!("BUSY"),
                };
                let (ack, answer) = oneshot::channel();
                let controls = s.turn_commands.as_ref().context("STALE_TURN")?;
                ensure!(controls.actions.contains(&action.name()), "UNSUPPORTED");
                controls
                    .sender
                    .try_send(TurnRequest { action, ack })
                    .map_err(|_| anyhow::anyhow!("BUSY"))?;
                drop(s);
                answer.await.context("UNKNOWN_RESULT")??;
                Ok(json!({"state":"accepted","detail":detail}))
            }
            Op::Steer { .. } => bail!("STALE_TURN"),
            Op::Interrupt { turn, .. } => {
                ensure!(s.active.as_ref() == Some(turn), "STALE_TURN");
                s.turn_commands = None;
                s.stop
                    .take()
                    .context("STALE_TURN")?
                    .send(())
                    .map_err(|_| anyhow::anyhow!("STALE_TURN"))?;
                Ok(json!({"state":"submitted","detail":turn}))
            }
            Op::Send { .. } | Op::Control { .. } => {
                let (text, model, effort) = match op {
                    Op::Send {
                        text,
                        model,
                        effort,
                        ..
                    } => (text.as_str(), model, effort),
                    Op::Control {
                        command, argument, ..
                    } if self.engine == "codex" && s.native.is_some() => {
                        codex::control("", command, argument)?;
                        ("", &None, &None)
                    }
                    _ => bail!("UNSUPPORTED"),
                };
                ensure!(s.active.is_none(), "BUSY");
                ensure!(s.stopped.is_none() || s.native.is_some(), "STALE_BINDING");
                let rename = match op {
                    Op::Control {
                        command, argument, ..
                    } if command == "rename" => argument.as_deref(),
                    _ => None,
                };
                if rename.is_none() {
                    s.events.turn_started_at = now_millis();
                }
                // The session queue owns startup. Let history readers through while checking
                // the selected model and the original native conversation.
                let native = s.native.clone();
                let bound = s.origin.is_some();
                let mut settings = s.settings.clone();
                let choices = s.negotiated_models.clone();
                drop(s);
                if let Some(model) = model {
                    let reviewer = settings["reviewer"].clone();
                    let selection = Selection {
                        engine: self.engine,
                        model,
                        effort: effort.as_deref().unwrap_or(""),
                    };
                    // The stdio child will validate both explicit and inherited
                    // choices. Don't start a second server just to ask it first.
                    settings = if self.engine == "codex" {
                        selection.requested()?
                    } else {
                        selection.resolve(&self.cfg, choices.as_deref()).await?
                    };
                    if !reviewer.is_null() {
                        settings["reviewer"] = reviewer;
                    }
                }
                if let Some(who) = op.reviewer() {
                    settings["reviewer"] = json!(who);
                }
                if let Some(id) = &native {
                    // A terminal could have opened this conversation since attachment.
                    ensure!(
                        attached(&self.cfg, self.engine, id).await?.is_none(),
                        "STALE_BINDING"
                    );
                    ensure!(
                        self.engine != "codex" || !codex::writer_busy(&self.cfg, id),
                        "WRITER_BUSY"
                    );
                }
                // A fork depends on its parent only until it gets an ID of its own.
                if bound {
                    self.catch_up(true, None).await?;
                } else if let Some(parent) = self.fork.as_ref().filter(|_| native.is_none()) {
                    parent.verify().await?;
                } else {
                    check_project(&self.cfg.project)?;
                    if self.engine == "codex"
                        && let Some(id) = &native
                    {
                        library.check_idle(&self.cfg, id).await?;
                    }
                }
                let mut options = TurnOptions {
                    purpose: if rename.is_some() {
                        Opening::Rename
                    } else {
                        Opening::Turn
                    },
                    settings,
                    preset: op.permission().map(codex::Preset::new),
                    validate_codex_model: matches!(op, Op::Send { .. }),
                    claude_init: None,
                };
                // thread/resume can hold the rollout lock before replying.
                // Keep reads nonblocking and publish no turn or stop handle yet.
                let _opening = if self.engine == "codex" && native.is_some() {
                    let token = Arc::new(options.purpose);
                    self.state.lock().await.opening = Arc::downgrade(&token);
                    Some(token)
                } else {
                    None
                };
                let (mut child, mut input, mut output, opened) =
                    self.launch(native.as_deref(), &mut options).await?;
                // A metadata write needs the verified native binding but no turn,
                // interrupt handle, decision channel, or synthetic completion.
                if let Some(name) = rename {
                    let id = opened.as_deref().context("STALE_BINDING")?;
                    let (method, params) = codex::rename(id, name);
                    let result = stdio_call(&mut input, &mut output, 3, method, params).await;
                    drop(input);
                    if timeout(Duration::from_secs(2), child.wait()).await.is_err() {
                        let _ = child.kill().await;
                    }
                    let result = result.map_err(|err| match err.to_string().as_str() {
                        "ENGINE_EOF" | "ENGINE_TRUNCATED" => anyhow::anyhow!("DISCONNECTED"),
                        "ENGINE_INVALID_JSON" | "ENGINE_OVERSIZE" => {
                            anyhow::anyhow!("INVALID_RESPONSE")
                        }
                        _ => err,
                    })?;
                    ensure!(result.is_object(), "INVALID_RESPONSE");
                    self.state.lock().await.renamed(name);
                    return Ok(json!({"state":"accepted","detail":"rename"}));
                }
                let mut s = self.state.lock().await;
                ensure!(s.active.is_none() && s.native == native, "STALE_BINDING");
                if let Some(id) = opened {
                    s.native = Some(id);
                }
                if let Some(init) = &options.claude_init {
                    s.observed = json!(init);
                }
                let (stop, cancel) = oneshot::channel();
                let (mut decisions, mut replies) = self.decisions.channel(&self.key);
                decisions.managed_turn = Some(marker.into());
                s.streaming.clear();
                s.unbound_turn = None;
                s.active = Some(marker.into());
                s.control_boundary = matches!(op, Op::Control { .. });
                s.stop = Some(stop);
                s.stopped = None;

                if !text.is_empty() || !op.attachments().is_empty() {
                    s.events.append(received(files::outgoing(op)));
                }
                let task = self.clone();
                let library = library.clone();
                let op = op.clone();
                tokio::spawn(async move {
                    let result = {
                        let interrupt = Notify::new();
                        let run = task.drive(
                            &mut input,
                            &mut output,
                            &op,
                            &options,
                            (&decisions, &mut replies),
                            &interrupt,
                        );
                        tokio::pin!(run);
                        tokio::select! {
                            result=&mut run=>result,
                            Ok(())=cancel=>{
                                // Let the owner of stdio finish the frame and ask
                                // the engine to interrupt and flush its session.
                                interrupt.notify_one();
                                timeout(Duration::from_secs(3),run).await.unwrap_or(Ok("unknown"))
                            },
                        }
                    };
                    let (outcome, problem) = match result {
                        Ok("unknown") => {
                            ("unknown", Some("未收到引擎的中断结果，请先核对原会话。"))
                        }
                        Ok(status) => (status, None),
                        Err(e) => (
                            "failed",
                            Some(match e.to_string().as_str() {
                                "WRITER_BUSY" => {
                                    "Codex App 或其他客户端正在占用此对话。请在原客户端关闭对话后重试，或新建分支。"
                                }
                                "UNSUPPORTED" => "当前引擎未提供这项操作，请检查可用功能。",
                                "NATIVE_REJECTED" => {
                                    "引擎未能完成这一轮，请在原客户端查看错误详情。"
                                }
                                "CLAUDE_AUTH_REQUIRED" => {
                                    "Claude Code 需要登录。请在电脑上登录并核对本轮结果。"
                                }
                                "CLAUDE_ID_CHANGED" => {
                                    "Claude Code 返回的会话编号不一致，已停止接收。请先核对原会话。"
                                }
                                "CLAUDE_RESULT_UNCONFIRMED" => {
                                    "无法确认 Claude Code 是否完成了这一轮，请先核对原会话。"
                                }
                                "ENGINE_EOF" | "ENGINE_TRUNCATED" => {
                                    "引擎在完成前断开了输出，请先核对原会话。"
                                }
                                "ENGINE_OVERSIZE" => {
                                    "引擎返回的内容超过单次接收上限，请在原会话查看结果。"
                                }
                                "ENGINE_INVALID_JSON" => {
                                    "引擎返回的数据不是有效的 JSON，请先核对原会话。"
                                }
                                "CODEX_AUTH_REQUIRED" => {
                                    "Codex 登录已失效或没有登录，请在电脑重新登录。"
                                }
                                "CODEX_MODEL_UNAVAILABLE" => {
                                    "Codex 无法使用所选模型，请检查模型和账号权限。"
                                }
                                _ => "与引擎的通信中断，请先核对原会话，再决定是否重试。",
                            }),
                        ),
                    };
                    task.live.ingest("turn/completed", &Value::Null);
                    decisions.clear(None).await;
                    drop(replies);
                    drop(input);
                    if outcome == "unknown"
                        || timeout(Duration::from_secs(2), child.wait()).await.is_err()
                    {
                        let _ = child.kill().await;
                    }
                    task.checkpoint(&library).await;
                    let mut s = task.state.lock().await;
                    s.turn_commands = None;
                    s.active = None;
                    task.thread_ready.notify_waiters();
                    s.stop = None;
                    s.stopped = Some(outcome.into());
                    if !s.streaming.is_empty() {
                        let partial = std::mem::take(&mut s.streaming);
                        s.events.append(received(text_event("assistant", &partial)));
                    }
                    if let Some(message) = problem {
                        s.events.append(received(text_event("system", message)));
                    }
                    if task.engine == "codex" && outcome == "interrupted" {
                        s.record(codex::interruption());
                    }
                    s.events.finish_reply(outcome == "completed");
                });
                Ok(json!({"state":"submitted","detail":marker}))
            }
            _ => bail!("UNSUPPORTED"),
        }
    }
    async fn drive(
        &self,
        w: &mut ChildStdin,
        r: &mut BufReader<ChildStdout>,
        op: &Op,
        options: &TurnOptions,
        (requests, replies): (&Channel, &mut mpsc::Receiver<Reply>),
        interrupt: &Notify,
    ) -> Result<&'static str> {
        let settings = &options.settings;
        let text = op.message().map(|(_, text)| text).unwrap_or("");
        let cx = self.engine == "codex";
        let thread = if cx {
            self.state
                .lock()
                .await
                .native
                .clone()
                .context("NO_THREAD")?
        } else {
            String::new()
        };
        if cx {
            if let Op::Control {
                command, argument, ..
            } = op
            {
                let (method, params) = codex::control(&thread, command, argument)?;
                put(w, json!({"id":3,"method":method,"params":params})).await?;
            } else {
                let mut p = json!({"threadId":thread,"input":op.input()});
                for k in ["model", "effort"] {
                    if settings[k] != "" {
                        p[k] = settings[k].clone()
                    }
                }
                codex::apply_permission(&mut p, op.reviewer(), options.preset.as_ref());
                put(w, json!({"id":3,"method":"turn/start","params":p})).await?;
            }
        } else {
            let content = if op.attachments().is_empty() {
                json!(text)
            } else {
                json!(files::prompt(op, true))
            };
            put(w,json!({"type":"user","message":{"role":"user","content":content},"parent_tool_use_id":null,"session_id":""})).await?;
        }
        let mut buf = Vec::new();
        let (commands, mut incoming) = mpsc::channel::<TurnRequest>(4);
        let mut native_turn = String::new();
        let mut review_turn = None;
        // Codex may publish notifications before the response identifies
        // the new turn. Never bind an older completion to our pending send.
        let mut awaiting_start = cx;
        let mut early = std::collections::VecDeque::new();
        let mut early_bytes = 0;
        let mut frame_limit = if op.parts().is_empty() {
            16 << 20
        } else {
            files::MEDIA_FRAME
        };
        let mut seq = 3;
        let mut submitted = std::collections::HashMap::new();
        let mut stopping = false;
        let mut interrupt_id = None;
        let mut claude_stop = None;
        let mut claude_ack = false;
        let mut claude_auth_failed = false;
        let mut claude_mode = options
            .claude_init
            .as_ref()
            .and_then(|s| s.permission_mode.clone());
        let mut claude_reply = None;
        loop {
            let v = tokio::select! {
                // Codex needs its exact turn ID. Claude's private child
                // handles just this turn, even if init has not arrived yet.
                _=interrupt.notified(), if !cx || !native_turn.is_empty() => {
                    stopping = true;
                    requests.clear(None).await;
                    if cx {
                        seq += 1;
                        interrupt_id=Some(seq);
                        put(w,json!({"id":seq,"method":"turn/interrupt",
                            "params":{"threadId":thread,"turnId":native_turn}})).await?;
                    } else {
                        let id = Uuid::new_v4().to_string();
                        put(w,json!({"type":"control_request","request_id":id,
                            "request":{"subtype":"interrupt"}})).await?;
                        claude_stop = Some(id);
                    }
                    continue
                }
                Some(intent)=incoming.recv()=>{
                    if intent.ack.is_closed(){continue}
                    seq+=1;
                    if let TurnAction::Steer { event, .. } = &intent.action
                        && event["attachments"].is_array() {
                        frame_limit=files::MEDIA_FRAME;
                    }
                    put(w,intent.action.request(seq,&thread,&native_turn)).await?;
                    submitted.insert(seq,intent);
                    continue
                }
                Some(reply)=replies.recv(), if !stopping=>{put(w,reply.body).await?;let _=reply.ack.send(());continue}
                frame=async {
                    if !awaiting_start&&let Some(frame)=early.pop_front(){
                        return Ok(frame)
                    }
                    read_frame(r,&mut buf,frame_limit).await
                }=>match frame {
                    Ok(frame)=>frame,
                    Err(_) if stopping=>return Ok("unknown"),
                    Err(e)=>return Err(e),
                }
            };
            if !cx {
                let mut s = self.state.lock().await;
                if stopping
                    && v["type"] == "result"
                    && v["session_id"].as_str().is_none_or(str::is_empty)
                {
                    return Ok("unknown");
                }
                if let Some(id) = v.get("session_id") {
                    let id = id.as_str().context("CLAUDE_ID_CHANGED")?;
                    confirm_claude_id(
                        id,
                        s.native.as_deref(),
                        self.fork.as_ref().map(|p| p.native()),
                    )
                    .context("CLAUDE_ID_CHANGED")?;
                    let control = matches!(
                        v["type"].as_str(),
                        Some("control_request" | "control_response" | "control_cancel_request")
                    );
                    if !control && s.native.is_none() {
                        s.native = Some(id.to_owned());
                        self.thread_ready.notify_waiters();
                    }
                }
                match v["type"].as_str() {
                    Some("control_response") if stopping => {
                        let response = &v["response"];
                        if response["request_id"].as_str() == claude_stop.as_deref() {
                            claude_ack = response["subtype"] == "success";
                        }
                    }
                    Some("control_request") => {
                        drop(s);
                        if stopping || !requests.offer(&v).await {
                            if !stopping {
                                self.state
                                    .lock()
                                    .await
                                    .events
                                    .append(super::decision::unavailable());
                            }
                            put(w,json!({"type":"control_response","response":{"subtype":"error","request_id":v["request_id"],"error":"Unsupported request"}})).await?
                        }
                    }
                    Some("control_cancel_request") => {
                        drop(s);
                        requests.clear(Some(&v["request_id"])).await;
                    }
                    _ => {
                        if v["type"] == "result" {
                            s.usage = v["usage"].clone();
                            let mut status = "completed";
                            // A successful interrupt ACK can race a normal
                            // completion. Require Claude's terminal result too.
                            if stopping {
                                match (v["subtype"].as_str(), v["is_error"].as_bool()) {
                                    (Some("error_during_execution"), Some(true)) if claude_ack => {
                                        status = "interrupted";
                                    }
                                    (Some("success"), Some(false)) | (_, Some(true)) => (),
                                    _ => return Ok("unknown"),
                                }
                            }
                            if status == "completed" {
                                confirm_claude_success(&v, claude_auth_failed)?;
                                s.settings = settings.clone();
                            }
                            // The native turn is final even if the optional log
                            // lookup is still running. Refuse late interactions.
                            s.stop = None;
                            replies.close();
                            drop(s);
                            if let Some((sid, reply, model)) = claude_reply
                                && let Some(effort) =
                                    claude::reply_effort(&self.cfg, sid, reply, model).await
                            {
                                self.state.lock().await.observed["effort"] = json!(effort);
                            }
                            return Ok(status);
                        }

                        // The SDK can emit a private authentication diagnostic
                        // as an assistant message. Wait for the final result.
                        if v["type"] == "assistant" && v["parent_tool_use_id"].is_null() {
                            claude_auth_failed = v["error"] == "authentication_failed";
                            if claude_auth_failed {
                                continue;
                            }
                        }
                        if v["type"] == "system" && v["subtype"] == "init" {
                            let init = claude_init_settings(&v);
                            claude_mode = init.permission_mode.clone();
                            s.observed = json!(init);
                        }
                        let mut observed = EngineSettings::default();
                        claude::settings(&v, &mut observed);
                        if let Some(model) = &observed.model {
                            observed.permission_mode = claude_mode.clone();
                            claude_reply = s
                                .native
                                .clone()
                                .zip(setting(&v["uuid"]))
                                .filter(|_| observed.effort.is_none())
                                .map(|(sid, reply)| (sid, reply, model.clone()));
                            s.observed = json!(observed);
                            s.settings = settings.clone();
                        }
                        let mut batch = Vec::new();
                        claude::record(&v, &mut batch);
                        for e in batch {
                            s.record(e);
                        }
                    }
                }
                continue;
            }
            if v["method"].is_null() {
                if let Some(id) = v["id"].as_u64()
                    && let Some(intent) = submitted.remove(&id)
                {
                    let mut state = self.state.lock().await;
                    let result = intent.action.apply(&v, &native_turn, &mut state);
                    let _ = intent.ack.send(result);
                    continue;
                }
                if awaiting_start {
                    ensure!(v["id"] == 3, "INVALID_RESPONSE");
                } else if interrupt_id.is_some() && v["id"].as_u64() == interrupt_id {
                    interrupt_id = None;
                } else {
                    // A duplicate or unrelated RPC response cannot fail an
                    // accepted main turn or settle a different control.
                    continue;
                }
                if !v["error"].is_null() {
                    ensure!(
                        v["error"].is_object() && v.get("result").is_none(),
                        "INVALID_RESPONSE"
                    );
                    bail!(codex::refusal(&v["error"]))
                }
                if v["id"] == 3 {
                    ensure!(v.get("result").is_some(), "INVALID_RESPONSE");
                    awaiting_start = false;
                    if let Op::Control { command, .. } = op
                        && command == "review"
                    {
                        // Review completes on its root turn, while interrupt
                        // targets the working turn from turn/started.
                        ensure!(v["result"]["reviewThreadId"] == thread, "STALE_BINDING");
                        review_turn = Some(codex::turn_id(&v["result"], None)?.to_owned());
                    }
                    if matches!(op, Op::Send { .. }) {
                        native_turn = codex::turn_id(&v["result"], None)?.into();
                        let mut s = self.state.lock().await;
                        s.settings = settings.clone();
                        if s.stop.is_some() {
                            s.turn_commands = Some(TurnControls {
                                sender: commands.clone(),
                                actions: vec!["steer", "rename"],
                            });
                        }
                    }
                }
                continue;
            }
            let p = &v["params"];
            if v["id"].is_number() || v["id"].is_string() {
                let bound = super::decision::same_thread(&v, &thread);
                if !bound || stopping || !requests.offer(&v).await {
                    if bound && !stopping {
                        self.state
                            .lock()
                            .await
                            .events
                            .append(super::decision::unavailable());
                    }
                    put(w,json!({"id":v["id"],"error":{"code":-32601,"message":"Unsupported request"}})).await?;
                }
                continue;
            }
            if thread.is_empty() || p["threadId"] != thread {
                continue;
            }
            // Keep interactive server requests above live. Only notifications
            // with turn-local effects need ordering behind the start response.
            if awaiting_start && v["method"] != "serverRequest/resolved" {
                early_bytes += v.to_string().len();
                ensure!(
                    early.len() < 128 && early_bytes <= frame_limit,
                    "ENGINE_OVERSIZE"
                );
                early.push_back(v);
                continue;
            }
            if matches!(op, Op::Send { .. }) {
                let event_turn = p.get("turnId").or_else(|| p["turn"].get("id"));
                if event_turn.is_some_and(|id| id != &native_turn) {
                    continue;
                }
            }
            if v["method"] == "turn/completed" {
                let expected = review_turn.as_deref().unwrap_or(&native_turn);
                if expected.is_empty() || p["turn"]["id"] != expected {
                    continue;
                }
            }
            self.live.ingest_for_turn(
                v["method"].as_str().unwrap_or(""),
                p,
                requests.managed_turn.as_deref(),
            );
            match v["method"].as_str() {
                Some("turn/started") if matches!(op, Op::Control { .. }) => {
                    native_turn = p["turn"]["id"].as_str().context("STALE_TURN")?.into();
                }
                Some("serverRequest/resolved") => requests.clear(Some(&p["requestId"])).await,
                Some("thread/tokenUsage/updated") => {
                    self.state.lock().await.usage = p["tokenUsage"].clone()
                }
                Some("item/agentMessage/delta") => {
                    let mut state = self.state.lock().await;
                    if state.streaming.len() < 65536 {
                        state.streaming.push_str(p["delta"].as_str().unwrap_or(""))
                    }
                }
                Some("item/started" | "item/completed") => {
                    let item = &p["item"];
                    if item["type"] == "userMessage"
                        || (v["method"] == "item/started"
                            && matches!(
                                item["type"].as_str(),
                                Some("agentMessage" | "plan" | "contextCompaction")
                            ))
                    {
                        continue;
                    }
                    let mut s = self.state.lock().await;

                    if item["type"] == "agentMessage" {
                        s.streaming.clear();
                    }
                    let mut batch = Vec::new();
                    codex::item(&mut batch, item, s.active.as_deref());
                    for event in batch {
                        s.record(event);
                    }
                }
                Some("turn/completed") => {
                    if p["turn"]["status"] == "interrupted" {
                        return Ok("interrupted");
                    }
                    ensure!(p["turn"]["status"] == "completed", "NATIVE_REJECTED");
                    let mut s = self.state.lock().await;
                    if s.origin.is_none() && !native_turn.is_empty() {
                        s.unbound_turn = Some(native_turn);
                    }
                    return Ok("completed");
                }
                _ => {}
            }
        }
    }
}
async fn codex_models(cfg: &Config) -> Result<Vec<Value>> {
    let rows = timeout(Duration::from_secs(4), async {
        match codex::options(cfg).await {
            Ok(items) => Ok(items),
            Err(_) => {
                check_project(&cfg.project)?;
                standalone_read(cfg, &cfg.project, read_models)
                    .await
                    .map(codex::model_options)
            }
        }
    })
    .await
    .context("CODEX_MODELS_TIMEOUT")??;
    ensure!(!rows.is_empty(), "CODEX_MODELS_FAILED");
    Ok(rows)
}
// A missing shared daemon does not imply a missing CLI. This probe opens no thread.
pub(super) async fn standalone_quota(cfg: &Config) -> Result<Value> {
    // A moved or deleted project cannot invalidate an account-level query.
    let home = PathBuf::from(crate::platform::home());
    // The primary budget includes CLI startup. Keep the extra second for
    // account classification and a child slow to exit on EOF.
    let deadline = Instant::now() + Duration::from_secs(12);
    let request = standalone_read(cfg, &home, async |w, r| {
        let report = timeout_at(
            deadline,
            stdio_call(w, r, 2, "account/rateLimits/read", json!({})),
        )
        .await
        .context("TIMEOUT")?;
        // An API-only provider has no subscription quota. Only distinguish
        // this on authentication refusal, and never request a token refresh.
        if let Err(err) = &report
            && err.to_string() == "CODEX_AUTH_REQUIRED"
            && let Ok(Ok(account)) = timeout(
                Duration::from_millis(500),
                stdio_call(w, r, 3, "account/read", json!({"refreshToken":false})),
            )
            .await
            && (account["account"]["type"] == "apiKey"
                || (account["account"].is_null() && account["requiresOpenaiAuth"] == false))
        {
            bail!("NO_PLAN");
        }
        report
    });
    timeout_at(deadline + Duration::from_secs(1), request)
        .await
        .context("TIMEOUT")?
}

async fn standalone_read<T>(
    cfg: &Config,
    cwd: &Path,
    read: impl AsyncFnOnce(&mut ChildStdin, &mut BufReader<ChildStdout>) -> Result<T>,
) -> Result<T> {
    let mut command = engine_command(cfg.program("codex").await?);
    #[cfg(windows)]
    command.creation_flags(0x08000000); // CREATE_NO_WINDOW for background reads
    command
        .args(["app-server", "--listen", "stdio://"])
        .current_dir(cwd)
        .env_remove("BRIDGE_FORWARD_ADDR")
        .env_remove("UPLINK_HOST")
        .env_remove("UPLINK_PORT")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let mut child = spawn_engine(&mut command)?;
    let mut w = child.stdin.take().context("HARNESS_START_FAILED")?;
    let mut r = BufReader::new(child.stdout.take().context("HARNESS_START_FAILED")?);
    let result = async {
        initialize(&mut w, &mut r).await?;
        read(&mut w, &mut r).await
    }
    .await;
    let result = match result {
        Ok(data) => Ok(data),
        Err(e) => Err(open_failure(&mut child, e).await),
    };
    drop(w);
    if timeout(Duration::from_millis(250), child.wait())
        .await
        .is_err()
    {
        let _ = child.kill().await;
    }
    result
}
async fn read_models(w: &mut ChildStdin, r: &mut BufReader<ChildStdout>) -> Result<Vec<Value>> {
    let mut rows = vec![];
    let mut cursor = Value::Null;
    // Keep request IDs separate from open (2), start (3) and live controls.
    for seq in 0..64 {
        let page = stdio_call(
            w,
            r,
            u32::MAX as u64 - seq,
            "model/list",
            json!({"cursor":cursor}),
        )
        .await?;
        rows.extend(
            page["data"]
                .as_array()
                .context("CODEX_MODELS_FAILED")?
                .iter()
                .cloned(),
        );
        cursor = page["nextCursor"].clone();
        if cursor.is_null() {
            break;
        }
    }
    ensure!(cursor.is_null(), "CODEX_MODELS_FAILED");
    Ok(rows)
}

fn confirm_claude_id(id: &str, native: Option<&str>, parent: Option<&str>) -> Result<()> {
    let parsed = Uuid::parse_str(id).context("STALE_BINDING")?;
    ensure!(
        parent.is_none_or(|old| Uuid::parse_str(old).ok() != Some(parsed))
            && native.is_none_or(|prior| prior == id),
        "STALE_BINDING"
    );
    Ok(())
}

#[derive(Default)]
struct ClaudeHandshake {
    announced: Option<String>,
    observed: Option<EngineSettings>,
    models: Option<Vec<Value>>,
}

fn claude_init_settings(frame: &Value) -> EngineSettings {
    EngineSettings {
        model: setting(&frame["model"]),
        permission_mode: setting(&frame["permissionMode"]),
        ..Default::default()
    }
}

fn confirm_claude_success(frame: &Value, auth_failed: bool) -> Result<()> {
    // A success result can omit is_error. Its absence alone does not
    // establish completion, especially for new or truncated error formats.
    match (frame["subtype"].as_str(), frame.get("is_error")) {
        (Some("success"), None | Some(Value::Bool(false))) => Ok(()),
        (kind, error)
            if error == Some(&Value::Bool(true))
                || kind.is_some_and(|s| s.starts_with("error_")) =>
        {
            if auth_failed || compat::claude_login_result(frame) {
                bail!("CLAUDE_AUTH_REQUIRED");
            }
            bail!("NATIVE_REJECTED")
        }
        _ => bail!("CLAUDE_RESULT_UNCONFIRMED"),
    }
}

// SDK control traffic stays on the same subprocess as the subsequent user turn.
// Do not write a prompt or accept callback requests before the correlated ACK.
async fn initialize_claude(
    w: &mut ChildStdin,
    r: &mut BufReader<ChildStdout>,
    native: Option<&str>,
    parent: Option<&str>,
) -> Result<ClaudeHandshake> {
    let id = Uuid::new_v4().to_string();
    put(
        w,
        json!({"type":"control_request","request_id":id,"request":{"subtype":"initialize"}}),
    )
    .await
    .context("CLAUDE_INIT_FAILED")?;
    let mut buf = Vec::new();
    let mut handshake = ClaudeHandshake::default();
    loop {
        let frame = read_frame(r, &mut buf, 16 << 20)
            .await
            .context("CLAUDE_INIT_FAILED")?;
        // Some CLI profiles announce the native session before acknowledging
        // the SDK handshake. A conflicting announcement must stop the prompt.
        if frame["type"] == "system" && frame["subtype"] == "init" {
            if let Some(id) = frame.get("session_id") {
                let id = id.as_str().context("STALE_BINDING")?;
                confirm_claude_id(id, handshake.announced.as_deref().or(native), parent)?;
                handshake.announced = Some(id.into());
            }
            handshake.observed = Some(claude_init_settings(&frame));
        }
        if matches!(frame["type"].as_str(), Some("system" | "keep_alive")) {
            continue;
        }
        handshake.models = compat::claude(&frame, &id)?;
        return Ok(handshake);
    }
}

async fn initialize(w: &mut ChildStdin, r: &mut BufReader<ChildStdout>) -> Result<()> {
    let reply = stdio_call(
        w,
        r,
        1,
        "initialize",
        json!({"clientInfo":{"name":"agent_bridge","version":env!("CARGO_PKG_VERSION")}}),
    )
    .await?;
    compat::codex(&reply)?;
    put(w, json!({"method":"initialized"})).await
}
async fn stdio_call(
    w: &mut ChildStdin,
    r: &mut BufReader<ChildStdout>,
    id: u64,
    method: &str,
    params: Value,
) -> Result<Value> {
    put(w, json!({"id":id,"method":method,"params":params})).await?;
    let mut buf = vec![];
    loop {
        let mut v = read_frame(r, &mut buf, 16 << 20).await?;
        if !v["method"].is_null() {
            if !v["id"].is_null() {
                put(
                    w,
                    json!({"id":v["id"],"error":{"code":-32601,"message":"Unsupported request"}}),
                )
                .await?;
            }
            continue;
        }
        // Only one request is in flight during the stdio handshake.
        ensure!(v["id"] == id, "INVALID_RESPONSE");
        if !v["error"].is_null() {
            ensure!(
                v["error"].is_object() && v.get("result").is_none(),
                "INVALID_RESPONSE"
            );
            bail!(codex::rpc_refusal(method, &v["error"]))
        }
        return v
            .get_mut("result")
            .map(Value::take)
            .context("INVALID_RESPONSE");
    }
}
// Never expose stdout, stderr or an OS path in a receipt.
async fn open_failure(child: &mut Child, err: anyhow::Error) -> anyhow::Error {
    let reason = match err.to_string().as_str() {
        "ENGINE_EOF" => "CODEX_OUTPUT_CLOSED",
        "ENGINE_TRUNCATED" => "CODEX_TRUNCATED",
        "ENGINE_OVERSIZE" => "CODEX_OVERSIZE",
        "ENGINE_INVALID_JSON" | "INVALID_RESPONSE" => "CODEX_INVALID_RESPONSE",
        _ if err.is::<std::io::Error>() => "CODEX_IO_FAILED",
        _ => return err,
    };
    if matches!(reason, "CODEX_OUTPUT_CLOSED" | "CODEX_IO_FAILED")
        && let Ok(Ok(_)) = timeout(Duration::from_millis(150), child.wait()).await
    {
        return anyhow::anyhow!("CODEX_EXITED");
    }
    anyhow::anyhow!(reason)
}
async fn put(w: &mut ChildStdin, v: Value) -> Result<()> {
    w.write_all(format!("{v}\n").as_bytes()).await?;
    w.flush().await?;
    Ok(())
}
