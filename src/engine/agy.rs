//! Guide: docs/components/antigravity.md
//! One managed ACP subprocess per conversation. No attempt to hijack a terminal's stdin.
mod options;
pub(crate) mod saved;
use super::*;
use options::Options;
use std::{collections::BTreeMap, process::Stdio, sync::Arc};
use tokio::{
    io::{AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout},
    sync::{Mutex, mpsc, oneshot},
    time::{Duration, timeout},
};
use uuid::Uuid;

const MAX_STEERS: usize = 16;
#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
enum DeliveryFailure {
    Rejected,
    Unknown,
}
struct Steer {
    position: u64,
    label: String,
}
struct Pipe {
    input: ChildStdin,
    out: BufReader<ChildStdout>,
    _child: Child,
    n: u64,
    frame: Vec<u8>,
    // A second prompt may be acknowledged during a later settings RPC.
    // Keep only a short, user-visible label for each outstanding request.
    steering: BTreeMap<u64, Steer>,
    notices: Vec<(Steer, DeliveryFailure)>,
}
// None is an explicit refusal, distinct from an invalid acknowledgement.
fn rpc_result(v: &Value) -> Result<Option<&Value>> {
    ensure!(v["jsonrpc"] == "2.0", "BAD_ACP");
    match (v.get("result"), v.get("error")) {
        (Some(data), None) => Ok(Some(data)),
        (None, Some(err)) if err["code"].is_i64() && err["message"].is_string() => Ok(None),
        _ => bail!("BAD_ACP"),
    }
}
fn prompt_result(v: &Value) -> Result<Option<&str>> {
    rpc_result(v)?
        .map(|data| {
            data["stopReason"]
                .as_str()
                .filter(|s| identifier(s))
                .context("BAD_ACP")
        })
        .transpose()
}
// A prompt has already been submitted. Only show a fixed explanation of
// its matched refusal. Native diagnostics can contain account information.
fn prompt_failure(error: &Value) -> &'static str {
    if error["code"] == -32601 {
        return "当前 Antigravity 不支持这项请求，请在电脑上检查 agy 版本。";
    }
    if login_required(error) {
        "Antigravity 需要登录，请在电脑上检查登录状态。"
    } else {
        "Antigravity 未能完成这一轮，请在原客户端查看错误详情。"
    }
}
fn login_required(error: &Value) -> bool {
    // Some servers use -32000 for general failures during a turn. Match
    // whole words in a short diagnostic prefix ("log index" is unrelated).
    let message = error["message"]
        .as_str()
        .unwrap_or_default()
        .chars()
        .take(512)
        .collect::<String>()
        .to_ascii_lowercase();
    let words: Vec<_> = message
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|word| !word.is_empty())
        .collect();
    words.contains(&"unauthenticated")
        || words.windows(2).any(|pair| {
            matches!(
                pair,
                ["authentication" | "auth" | "login", "required"] | ["not", "authenticated"]
            )
        })
        || words.windows(3).any(|phrase| {
            matches!(
                phrase,
                ["please", "log" | "sign", "in"]
                    | ["not", "logged" | "signed", "in"]
                    | ["sign" | "log", "in", "required"]
            )
        })
}
// Load and resume may omit the requested ID, but both require an object.
fn check_restore(data: &Value, id: &str) -> Result<()> {
    ensure!(
        data.is_object() && data.get("sessionId").is_none_or(|r| r == id),
        "STALE_BINDING"
    );
    Ok(())
}
async fn put(w: &mut ChildStdin, v: Value) -> Result<()> {
    w.write_all(format!("{v}\n").as_bytes()).await?;
    w.flush().await?;
    Ok(())
}
// Can receive the pending request or its queued, unwritten response.
pub(super) fn cancelled(frame: &Value) -> Value {
    let result = if frame["method"] == "elicitation/create" || frame["result"]["action"].is_string()
    {
        json!({"action":"cancel"})
    } else {
        json!({"outcome":{"outcome":"cancelled"}})
    };
    json!({"id":frame["id"],"jsonrpc":"2.0","result":result})
}
impl Pipe {
    fn track(&mut self, n: u64, position: u64, event: &Value) {
        // Only an older turn can be evicted. Missing acknowledgements must
        // not exhaust every later turn's allowance.
        if self.steering.len() == MAX_STEERS
            && let Some((_, old)) = self.steering.pop_first()
        {
            self.notices.push((old, DeliveryFailure::Unknown));
        }
        let text = event["text"].as_str().unwrap_or_default().trim();
        let mut label: String = text.chars().take(32).collect();
        if label.is_empty() {
            label.push_str("附件");
        } else if label.len() < text.len() {
            label.push('…');
        }
        self.steering.insert(n, Steer { position, label });
    }
    fn publish(&mut self, view: &mut View) {
        // Mark the original row, even between chunks or while waiting for a
        // decision. Never split an assistant message to insert a notice.
        self.notices.retain(|(sent, failure)| {
            if let Some(row) = view.events.live_row(sent.position) {
                row["delivery"] = json!(failure);
                return false;
            }
            // An old page may have been evicted or frozen on another client.
            if view.streaming.is_some() {
                return true;
            }
            let label = &sent.label;
            let text = match failure {
                DeliveryFailure::Rejected => format!("Antigravity 未接受追加指令「{label}」。"),
                DeliveryFailure::Unknown => {
                    format!("未能确认 Antigravity 是否接受了追加指令「{label}」，请先核对会话。")
                }
            };
            view.events.append(received(text_event("system", &text)));
            false
        });
    }
    async fn read(&mut self) -> Result<Option<Value>> {
        let v = read_frame(&mut self.out, &mut self.frame, 8 << 20)
            .await
            .map_err(|err| {
                if err.to_string() == "ENGINE_INVALID_JSON" {
                    anyhow::anyhow!("BAD_ACP")
                } else {
                    anyhow::anyhow!("BAD_ACP_FRAME")
                }
            })?;
        if v.get("method").is_some() {
            ensure!(
                v["jsonrpc"] == "2.0"
                    && v["method"].is_string()
                    && v.get("result").is_none()
                    && v.get("error").is_none(),
                "BAD_ACP"
            );
        } else if let Some(sent) = v["id"].as_u64().and_then(|n| self.steering.remove(&n)) {
            // Consume once, including while waiting for a synchronous RPC.
            // Never change the active turn, its stream or its decisions here.
            match prompt_result(&v) {
                Ok(Some(_)) => (),
                Ok(None) => self.notices.push((sent, DeliveryFailure::Rejected)),
                Err(_) => self.notices.push((sent, DeliveryFailure::Unknown)),
            }
            return Ok(None);
        }
        Ok(Some(v))
    }
    async fn start(cfg: &Config) -> Result<(Self, compat::Acp)> {
        let mut child = engine_command(cfg.program("antigravity").await?)
            .args(["acp", "--disable-telemetry"])
            .env_remove("BRIDGE_FORWARD_ADDR")
            .env_remove("UPLINK_HOST")
            .env_remove("UPLINK_PORT")
            .current_dir(&cfg.project)
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(spawn_error)?;
        let mut p = Self {
            input: child.stdin.take().unwrap(),
            out: BufReader::new(child.stdout.take().unwrap()),
            _child: child,
            n: 0,
            frame: vec![],
            steering: BTreeMap::new(),
            notices: vec![],
        };
        // No session/new, resume or prompt has been sent yet. Later errors
        // keep the normal uncertain-delivery rules.
        let params = json!({"protocolVersion":1,"clientCapabilities":{"elicitation":{"form":{}}},"clientInfo":{"name":"agent-bridge","version":"0.1"}});
        let v = timeout(Duration::from_secs(8), p.rpc("initialize", params))
            .await
            .context("AGY_INIT_TIMEOUT")?
            .map_err(|err| match err.to_string().as_str() {
                "AUTH_REQUIRED" | "NATIVE_REJECTED" => err,
                "UNSUPPORTED" => anyhow::anyhow!("AGY_UNSUPPORTED_PROTOCOL"),
                "BAD_ACP" => anyhow::anyhow!("AGY_INVALID_RESPONSE"),
                _ => anyhow::anyhow!("AGY_INIT_FAILED"),
            })?;
        Ok((p, compat::Acp::negotiate(&v)?))
    }
    async fn request(&mut self, method: &str, params: Value) -> Result<u64> {
        self.n += 1;
        put(
            &mut self.input,
            json!({"jsonrpc":"2.0","method":method,"params":params,"id":self.n}),
        )
        .await?;
        Ok(self.n)
    }
    async fn rpc(&mut self, method: &str, params: Value) -> Result<Value> {
        self.rpc_with(method, params, |_| {}).await
    }
    async fn rpc_with(
        &mut self,
        method: &str,
        params: Value,
        mut update: impl FnMut(&Value),
    ) -> Result<Value> {
        let id = self.request(method, params).await?;
        loop {
            let Some(v) = self.read().await? else {
                continue;
            };
            if v.get("method").is_some() {
                if v["method"] == "session/update" {
                    update(&v["params"])
                }
                self.reject(&v).await?;
                continue;
            }
            if method == "initialize" {
                ensure!(v["id"] == id, "BAD_ACP");
            }
            if v["id"] == id {
                let Some(result) = rpc_result(&v)? else {
                    ensure!(v["error"]["code"] != -32601, "UNSUPPORTED");
                    if login_required(&v["error"])
                        || v["error"]["code"] == -32000
                            && matches!(
                                method,
                                "initialize"
                                    | "session/new"
                                    | "session/list"
                                    | "session/load"
                                    | "session/resume"
                                    | "session/fork"
                            )
                    {
                        bail!("AUTH_REQUIRED")
                    }
                    if v["error"]["code"] == -32002
                        && matches!(method, "session/load" | "session/resume" | "session/fork")
                    {
                        bail!("NO_HISTORY")
                    }
                    bail!("NATIVE_REJECTED")
                };
                return Ok(result.clone());
            }
        }
    }
    async fn reject(&mut self, v: &Value) -> Result<()> {
        if let Some(id) = v.get("id") {
            let reply = if matches!(
                v["method"].as_str(),
                Some("session/request_permission" | "elicitation/create")
            ) {
                cancelled(v)
            } else {
                json!({"id":id,"jsonrpc":"2.0","error":{"code":-32601,"message":"Unsupported"}})
            };
            put(&mut self.input, reply).await?
        }
        Ok(())
    }
}
pub async fn probe(cfg: &Config) -> Result<Value> {
    let (_, caps) = Pipe::start(cfg).await?;
    Ok(json!({"protocol":1,"name":caps.name,"version":caps.version,
        "managed":true,"attach_existing_tui":false,"history":caps.history(),
        "steer":caps.steer,"resume":caps.resume,"fork":caps.fork,"images":caps.images}))
}
// Clone this bounded snapshot while waiting for a setting. Reading history
// never needs to wait for the engine, and a refusal can carry fresh metadata.
#[derive(Default, Clone)]
struct Metadata {
    options: Options,
    // Keep setter availability and outstanding permission checks separate
    // from a catalog that the agent can replace at any point.
    config_missing: bool,
    legacy_missing: bool,
    mode_changed: bool,
    title: Option<String>,
    usage: Option<Value>,
    commands: Vec<&'static str>,
}
impl Metadata {
    fn update(&mut self, v: &Value) {
        match v["sessionUpdate"].as_str().unwrap_or_default() {
            "config_option_update" => self.options = self.options.updated(v),
            "current_mode_update" => self.options.observe_mode(&v["currentModeId"]),
            "session_info_update" => {
                if let Some(title) = v["title"].as_str().filter(|s| !s.trim().is_empty()) {
                    self.title = Some(clean(title.trim()));
                }
            }
            "usage_update" => {
                if let (Some(used), Some(size)) = (v["used"].as_u64(), v["size"].as_u64()) {
                    self.usage = Some(json!({"used":used,"size":size}));
                }
            }
            "available_commands_update" => {
                self.commands = ["compact", "review", "rename"]
                    .into_iter()
                    .filter(|name| {
                        v["availableCommands"]
                            .as_array()
                            .is_some_and(|cs| cs.iter().any(|c| c["name"] == *name))
                    })
                    .collect();
            }
            _ => (),
        }
    }
}
#[derive(Default)]
struct View {
    events: Timeline,
    active: Option<String>,
    replaying: bool,
    feed: live::Feed,
    streaming: Option<String>,
    cancelling: bool,
    meta: Metadata,
    partial: bool,
    stop: Option<String>,
    dead: bool,
}
impl View {
    // ACP does not send message IDs. A run of adjacent assistant chunks
    // forms one item. The completed row and the feed share its opaque ID.
    fn settle(&mut self) {
        if let Some(key) = self.streaming.take() {
            if let Some(last) = self.events.tail.last_mut() {
                last["message_ref"] = json!(key);
            }
            self.feed.reset();
        }
    }
    fn append(&mut self, event: Value) {
        self.settle();
        self.events.append(event);
    }

    fn page(&self, before: Option<u64>) -> Result<Value> {
        let mut out = self
            .events
            .view(self.active.clone(), self.partial, "", before)?;
        if before.is_none()
            && let Some(key) = &self.streaming
            && let Some(row) = out["events"]
                .as_array_mut()
                .and_then(|rows| rows.last_mut())
        {
            row["streaming"] = json!(true);
            row["message_ref"] = json!(key);
        }
        out["stop_reason"] = json!(self.stop);
        out["offline"] = json!(self.dead);
        out["current_model"] = json!(self.meta.options.current);
        out["model_revision"] = json!(self.meta.options.revision);
        out["engine_settings"] = self.meta.options.settings();
        if self.meta.mode_changed {
            out["mode_confirmation_required"] = json!(true);
        }
        if !self.meta.options.modes.is_empty() {
            out["modes"] = json!(self.meta.options.modes);
        }
        if let Some(name) = &self.meta.title {
            out["name"] = json!(name);
        }
        if let Some(usage) = &self.meta.usage {
            out["usage"] = usage.clone();
        }
        Ok(out)
    }
    fn update(&mut self, v: &Value) {
        let kind = v["sessionUpdate"].as_str().unwrap_or_default();
        match kind {
            "agent_message_chunk" | "user_message_chunk" => {
                let role = if kind == "agent_message_chunk" {
                    "assistant"
                } else {
                    "user"
                };
                if let Some(t) = v["content"]["text"].as_str().filter(|s| !s.is_empty()) {
                    let continuing = self.replaying || self.streaming.is_some();
                    if role == "assistant"
                        && !self.replaying
                        && let Some(turn) = self.active.as_deref()
                    {
                        let key = self
                            .streaming
                            .get_or_insert_with(|| Uuid::new_v4().to_string());
                        self.feed.assistant(turn, key, t);
                    } else {
                        self.settle();
                    }
                    if let Some(last) = self.events.tail.last_mut()
                        && continuing
                        && role == "assistant"
                        && last["role"] == role
                    {
                        // Once clean text exceeds the preview, its prefix is fixed.
                        // A chunk with many control characters can still leave room.
                        let shown = last["text"].as_str().map_or(0, str::len);
                        if let Some(Value::String(full)) = last.get_mut("_text")
                            && full.len() > shown
                        {
                            full.extend(
                                t.chars()
                                    .filter(|c| !c.is_control() || matches!(c, '\n' | '\t')),
                            );
                            return;
                        }
                        let old = last
                            .get("_text")
                            .unwrap_or(&last["text"])
                            .as_str()
                            .unwrap_or_default();
                        let mut next = text_event(role, &format!("{old}{t}"));
                        if !self.replaying {
                            next["timestamp"] = last["timestamp"].take();
                            next["time_source"] = last["time_source"].take();
                        }
                        *last = next;
                    } else {
                        let event = text_event(role, t);
                        self.events.append(if self.replaying {
                            event
                        } else {
                            received(event)
                        })
                    }
                }
            }
            "plan" if v["entries"].is_array() => {
                let turn = self.active.as_deref().unwrap_or_default();
                let key = binding("plan", "antigravity", turn);
                let done = v["entries"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .all(|e| e["status"] == "completed");
                let row = tool(
                    &json!(key),
                    &json!("执行计划"),
                    if done { "done" } else { "running" },
                );
                self.append(native(detail(row, "output", &v["entries"]), v))
            }
            "tool_call" | "tool_call_update" => {
                let status = match v["status"].as_str() {
                    Some("completed") => "done",
                    Some("failed") => "failed",
                    Some("pending" | "in_progress") => "running",
                    _ => "unknown",
                };
                // A peer can reuse its native call IDs on the next prompt.
                // Keep the original ID in the raw record, scoped to this turn in the UI.
                let id = v["toolCallId"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(|id| binding("tool", self.active.as_deref().unwrap_or_default(), id));
                // A later rawInput can omit the original title, including
                // after its matching call moved into the scrollback.
                let previous = if kind == "tool_call_update"
                    && self.active.is_some()
                    && !v["rawInput"].is_null()
                {
                    id.as_deref().and_then(|id| self.events.tool_name(id))
                } else {
                    None
                };
                let name = v.get("title").or(previous).unwrap_or(&v["kind"]);
                let mut e = detail(tool(&json!(id), name, status), "input", &v["rawInput"]);
                if let Some(locations) = v["locations"].as_array() {
                    tool_locations(&mut e, locations);
                }
                let out = v.get("rawOutput").unwrap_or(&v["content"]);
                self.append(native(detail(e, "output", out), v))
            }
            // Session setup, replay and explicit setters each reconcile their
            // own acknowledgements. A later notification cannot authorize a
            // switch on its own, even after a setter already returned an error.
            "current_mode_update" | "config_option_update" if !self.replaying => {
                let previous = self.meta.options.mode.clone();
                self.meta.update(v);
                if previous.is_some() && previous != self.meta.options.mode {
                    self.meta.mode_changed = true;
                }
            }
            _ => self.meta.update(v),
        }
    }
}
type Job = (Op, String, oneshot::Sender<Result<Value>>);
pub enum Start<'a> {
    New,
    Resume(&'a str),
    Fork(&'a str),
    Load(&'a str),
}
#[derive(Clone)]
pub struct Managed {
    pub key: String,
    native: String,
    supports_fork: bool,
    steering: bool,
    images: bool,
    tx: mpsc::Sender<Job>,
    view: Arc<Mutex<View>>,
}
impl Managed {
    pub fn supports_upload(&self) -> bool {
        self.images
    }

    pub fn fork_parent(&self) -> Result<&str> {
        ensure!(self.supports_fork, "UNSUPPORTED");
        ensure!(!self.tx.is_closed(), "STALE_BINDING");
        Ok(&self.native)
    }
    pub fn same_session(&self, other: &Self) -> bool {
        self.occupies(&other.native)
    }
    pub fn occupies(&self, id: &str) -> bool {
        self.native == id && !self.tx.is_closed()
    }
    pub async fn new(
        cfg: &Config,
        start: Start<'_>,
        decisions: decision::Decisions,
        selection: &Value,
    ) -> Result<Self> {
        let (mut p, init) = Pipe::start(cfg).await?;
        let supports_fork = init.fork;
        let mut params = json!({"cwd":cfg.project,"mcpServers":[]});
        let method = match start {
            Start::New => "session/new",
            Start::Resume(id) => {
                ensure!(init.resume, "UNSUPPORTED");
                params["sessionId"] = json!(id);
                "session/resume"
            }
            Start::Load(_) => {
                ensure!(init.load, "UNSUPPORTED");
                "session/load"
            }
            Start::Fork(parent) => {
                ensure!(supports_fork, "UNSUPPORTED");
                params["sessionId"] = json!(parent);
                "session/fork"
            }
        };
        let mut initial = View::default();
        // Fold only bounded metadata by session until the binding is known.
        // Descriptions and extensions may dwarf the projected catalog. Avoid
        // serializing the whole frame a second time to budget a small index.
        let mut early = BTreeMap::<String, Metadata>::new();
        let v = if let Start::Load(id) = start {
            initial = saved::replay(&mut p, cfg, id).await?;
            json!({})
        } else {
            p.rpc_with(method, params, |event| {
                if let Some(sid) = event["sessionId"].as_str()
                    && (early.len() < 16 || early.contains_key(sid))
                    && matches!(
                        event["update"]["sessionUpdate"].as_str(),
                        Some(
                            "available_commands_update"
                                | "session_info_update"
                                | "usage_update"
                                | "config_option_update"
                                | "current_mode_update"
                        )
                    )
                    && !sid.is_empty()
                    && sid.len() <= 4096
                {
                    early
                        .entry(sid.to_owned())
                        .or_default()
                        .update(&event["update"]);
                }
            })
            .await?
        };
        let returned = v["sessionId"].as_str().filter(|s| !s.is_empty());
        let id = match start {
            Start::Load(expected) => expected,
            Start::Resume(expected) => {
                check_restore(&v, expected)?;
                expected
            }
            Start::Fork(parent) => {
                // An ambiguous success must never bind a second writer to the parent.
                returned.filter(|s| *s != parent).context("VERIFY_BRANCH")?
            }
            Start::New => returned.context("BAD_SESSION")?,
        }
        .to_owned();
        if let Some(meta) = early.remove(&id) {
            initial.meta = meta;
        }
        initial.meta.options.merge_session(&v);
        let model = selection["model"].as_str().unwrap_or_default();
        let effort = selection["effort"].as_str().unwrap_or_default();
        timeout(
            Duration::from_secs(5),
            initial.meta.apply(&mut p, &id, model, effort),
        )
        .await
        .context("AGY_MODEL_UNCONFIRMED")??;
        let view = Arc::new(Mutex::new(View {
            partial: !matches!(start, Start::New | Start::Load(_)),
            ..initial
        }));
        let key = binding("agy", &Uuid::new_v4().to_string(), &id);
        let native = id.clone();
        let (tx, rx) = mpsc::channel(8);
        let shared = view.clone();
        let (requests, replies) = decisions.channel(&key);
        tokio::spawn(async move {
            let _ = drive(&mut p, id, rx, shared.clone(), &requests, replies).await;
            requests.clear(None).await;
            let mut v = shared.lock().await;
            v.settle();
            p.notices.extend(
                std::mem::take(&mut p.steering)
                    .into_values()
                    .map(|sent| (sent, DeliveryFailure::Unknown)),
            );
            p.publish(&mut v);
            v.dead = true;
            if v.active.take().is_some() {
                v.stop = Some("unknown".to_owned())
            }
        });
        Ok(Self {
            key,
            native,
            supports_fork,
            steering: init.steer,
            images: init.images,
            tx,
            view,
        })
    }
    pub async fn feed(&self) -> live::Feed {
        self.view.lock().await.feed.clone()
    }
    pub async fn creation_models(&self, defaults: &Value) -> Vec<Value> {
        let v = self.view.lock().await;
        if v.dead || !v.meta.can_select_model() {
            return vec![];
        }
        v.meta.options.creation_models(defaults)
    }
    pub async fn info(&self) -> Info {
        let v = self.view.lock().await;
        let mut ops = vec!["history"];
        let state = if v.dead {
            "offline"
        } else if v.active.is_some() {
            if !v.cancelling {
                ops.extend(["cancel", "interrupt"]);
                if self.steering && !v.meta.mode_changed {
                    ops.push("steer");
                    if self.supports_upload() {
                        ops.push("upload");
                    }
                }
            }
            "active"
        } else {
            if !v.meta.config_missing && !v.meta.options.modes.is_empty() {
                ops.push("mode");
            }
            if !v.meta.mode_changed {
                ops.push("send");
                ops.extend(&v.meta.commands);
                if self.supports_upload() {
                    ops.push("upload")
                }
                if v.meta.can_select_model() && !v.meta.options.models.is_empty() {
                    ops.push("send_with_model")
                }
            }
            "idle"
        };
        if !v.dead {
            ops.push("stream");
        }
        if !v.dead && self.supports_fork {
            ops.push("fork");
        }
        if !v.dead && !v.meta.options.models.is_empty() {
            ops.push("models");
        }
        Info {
            managed: true,
            project: None,
            thread_origin: None,
            title: v.meta.title.clone(),
            reply_at: v.events.reply_at,
            turn_started_at: v.active.as_ref().map(|_| v.events.turn_started_at),
            updated: v
                .events
                .tail
                .iter()
                .rev()
                .find_map(|e| e["timestamp"].as_u64()),
            thread_ref: Some(binding("ref", "antigravity", &self.native)),
            session: self.key.clone(),
            engine: "antigravity",
            readonly_reason: v.meta.mode_changed.then_some("AGY_MODE_CHANGED"),
            actions: ops,
            state: state.into(),
        }
    }
    pub async fn run(&self, op: &Op, marker: &str) -> Result<Value> {
        match op {
            Op::History { .. } | Op::Transcript { .. } => {
                let before = if let Op::Transcript { before, .. } = op {
                    *before
                } else {
                    None
                };
                let v = self.view.lock().await;
                v.page(before)
            }
            Op::Models { .. } => {
                let v = self.view.lock().await;
                ensure!(!v.meta.options.models.is_empty(), "UNSUPPORTED");
                Ok(v.meta.options.catalog())
            }
            Op::Control { .. }
            | Op::Send { .. }
            | Op::Steer { .. }
            | Op::Cancel { .. }
            | Op::Interrupt { .. } => {
                ensure!(
                    !matches!(op, Op::Steer { .. }) || self.steering,
                    "UNSUPPORTED"
                );
                ensure!(
                    op.attachments().is_empty() || self.supports_upload(),
                    "UNSUPPORTED"
                );
                let (tx, rx) = oneshot::channel();
                self.tx
                    .try_send((op.clone(), marker.into(), tx))
                    .map_err(|_| anyhow::anyhow!("OFFLINE_OR_BUSY"))?;
                rx.await?
            }
            _ => bail!("UNSUPPORTED"),
        }
    }
}
async fn drive(
    p: &mut Pipe,
    id: String,
    mut rx: mpsc::Receiver<Job>,
    view: Arc<Mutex<View>>,
    requests: &decision::Channel,
    mut replies: mpsc::Receiver<decision::Reply>,
) -> Result<()> {
    let mut prompt = None;
    loop {
        if !p.notices.is_empty() {
            p.publish(&mut *view.lock().await);
        }
        tokio::select! {
            Some(reply)=replies.recv()=>{put(&mut p.input,reply.body).await?;let _=reply.ack.send(());}
            job=rx.recv()=>{
                let Some((op,marker,reply))=job else{return Ok(())};
                if reply.is_closed(){continue}
                match op{
                    Op::Send{..} | Op::Control{..}=>{
                        if prompt.is_some(){let _=reply.send(Err(anyhow::anyhow!("BUSY")));continue}
                        let mut meta=view.lock().await.meta.clone();
                        let mut command_text=None;
                        let change=async {
                            match &op {
                                Op::Send{model,effort,..}=>meta.apply(p,&id,model.as_deref().unwrap_or(""),effort.as_deref().unwrap_or("")).await,
                                Op::Control{command,argument:Some(value),..} if command=="mode"=>meta.set_mode(p,&id,value).await,
                                Op::Control{command,argument,..}=>{
                                    ensure!(!meta.mode_changed,"AGY_MODE_CHANGED");
                                    ensure!(meta.commands.contains(&command.as_str()),"UNSUPPORTED");
                                    let mut text=format!("/{command}");
                                    if let Some(arg)=argument {text.push(' ');text.push_str(arg);}
                                    command_text=Some(text);
                                    Ok(())
                                }
                                _=>bail!("UNSUPPORTED"),
                            }
                        };
                        let changed=timeout(Duration::from_secs(5),change).await;
                        let mut state=view.lock().await;
                        p.publish(&mut state);
                        match changed {
                            Ok(Ok(()))=>state.meta=meta,
                            Ok(Err(e)) if matches!(e.to_string().as_str(),"AUTH_REQUIRED"|"NATIVE_REJECTED"|"BAD_EFFORT"|"BAD_MODEL"|"BAD_PERMISSION"|"AGY_MODE_CHANGED"|"UNSUPPORTED")=>{
                                state.meta=meta;
                                let _=reply.send(Err(e));continue
                            }
                            _=>{
                                state.meta.options=Options::default();
                                // A mode change is the operation itself. A model
                                // change precedes a prompt we have not sent.
                                let reason=if matches!(op,Op::Control{..}) {
                                    "UNKNOWN_RESULT"
                                } else {
                                    "AGY_MODEL_UNCONFIRMED"
                                };
                                let _=reply.send(Err(anyhow::anyhow!(reason)));
                                return Ok(())
                            }
                        }
                        drop(state);
                        if matches!(op,Op::Control{..})&&command_text.is_none(){
                            let _=reply.send(Ok(json!({"state":"accepted","detail":"mode"})));continue
                        }
                        if reply.is_closed(){continue}
                        let (blocks,event)=if let Some(text)=command_text {
                            (vec![json!({"type":"text","text":text})],text_event("user",&text))
                        }else{(files::prompt(&op,false),files::outgoing(&op))};
                        let n=p.request("session/prompt",json!({"sessionId":id,"prompt":blocks})).await?;
                        prompt=Some(n);
                        let mut v=view.lock().await;v.active=Some(marker);v.stop=None;
                        v.events.turn_started_at=now_millis();
                        v.events.append(received(event));
                        let _=reply.send(Ok(json!({"state":"submitted"})));
                    }
                    Op::Steer{ref turn,..}=>{
                        let state=view.lock().await;
                        let Some(active)=prompt.filter(|_| !state.cancelling && state.active.as_ref()==Some(turn)) else {
                            let _=reply.send(Err(anyhow::anyhow!("STALE_TURN")));continue
                        };
                        if state.meta.mode_changed {
                            let _=reply.send(Err(anyhow::anyhow!("AGY_MODE_CHANGED")));continue
                        }
                        if p.steering.range(active..).count()>=MAX_STEERS {
                            let _=reply.send(Err(anyhow::anyhow!("BUSY")));continue
                        }
                        drop(state);
                        let n=p.request("session/prompt",json!({"sessionId":id,"prompt":files::prompt(&op,false)})).await?;
                        let event=received(files::outgoing(&op));
                        let mut state=view.lock().await;
                        let position=state.events.next_position();
                        p.track(n,position,&event);
                        state.append(event);
                        let _=reply.send(Ok(json!({"state":"submitted","detail":turn})));
                    }
                    Op::Cancel{..} | Op::Interrupt{..} =>{
                        let expected=match &op {
                            Op::Interrupt{turn,..}=>Some(turn),
                            _=>None,
                        };
                        let mut state=view.lock().await;
                        if state.cancelling || prompt.is_none() || expected.is_some_and(|turn| state.active.as_ref()!=Some(turn)) {
                            let reason=if expected.is_some() {"STALE_TURN"} else {"NOT_ACTIVE"};
                            let _=reply.send(Err(anyhow::anyhow!(reason)));continue
                        }
                        state.cancelling=true;
                        drop(state);
                        let pending=requests.withdraw_acp(&mut replies).await;
                        put(&mut p.input,json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":id}})).await?;
                        // The stop was written. A slow reader of the permission
                        // replies must not turn that receipt into a timeout.
                        let _=reply.send(Ok(match expected {
                            Some(turn)=>json!({"state":"submitted","detail":turn}),
                            None=>json!({"cancel_requested":true}),
                        }));
                        for request in pending {
                            put(&mut p.input,request).await?;
                        }
                    }
                    _=>{let _=reply.send(Err(anyhow::anyhow!("NOT_ACTIVE")));}
                }
            }
            v=p.read()=>{
                let Some(v)=v? else {continue};
                if v.get("method").is_some(){
                    if v["method"]=="session/update" && v["params"]["sessionId"]==id {
                        view.lock().await.update(&v["params"]["update"]);
                    }
                    if prompt.is_some() && matches!(v["method"].as_str(),Some("session/request_permission"|"elicitation/create")) && v["params"]["sessionId"]==id
                        && !view.lock().await.cancelling {
                        if requests.offer(&v).await{continue}
                        view.lock().await.append(decision::unavailable());
                    }
                    p.reject(&v).await?;
                }else if prompt.is_some() && v["id"].as_u64()==prompt{
                    let result=prompt_result(&v)?;
                    requests.clear(None).await;prompt=None;
                    let mut state=view.lock().await;
                    state.settle();
                    if result.is_none() {
                        state.append(received(text_event("system",prompt_failure(&v["error"]))));
                    }
                    let stop=result.unwrap_or("error");
                    state.active=None;
                    let completed=!state.cancelling && stop=="end_turn";
                    state.events.finish_reply(completed);
                    state.cancelling=false;
                    state.stop=Some(stop.into());
                }
            }
        }
    }
}
