//! Guide: docs/components/antigravity.md
//! One managed ACP subprocess per conversation. No attempt to hijack a terminal's stdin.
mod options;
pub(crate) mod saved;
use super::*;
use options::Options;
use std::{process::Stdio, sync::Arc};
use tokio::{
    io::{AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout},
    sync::{Mutex, mpsc, oneshot},
    time::{Duration, timeout},
};
use uuid::Uuid;

pub(super) fn shared_version(version: &str) -> bool {
    matches!(version, "1.6.2" | "1.6.3" | "1.6.4")
}

fn managed_version(init: &Value) -> bool {
    let version = init["agentInfo"]["version"].as_str().unwrap_or_default();
    version == "1.5.30" || shared_version(version)
}

struct Pipe {
    input: ChildStdin,
    out: BufReader<ChildStdout>,
    _child: Child,
    n: u64,
    frame: Vec<u8>,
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
    async fn read(&mut self) -> Result<Value> {
        read_frame(&mut self.out, &mut self.frame, 8 << 20)
            .await
            .map_err(|err| {
                if err.to_string() == "ENGINE_INVALID_JSON" {
                    anyhow::anyhow!("BAD_ACP")
                } else {
                    anyhow::anyhow!("BAD_ACP_FRAME")
                }
            })
    }
    async fn start(cfg: &Config) -> Result<(Self, Value)> {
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
        };
        // No session/new, resume or prompt has been sent yet. Later errors
        // keep the normal uncertain-delivery rules.
        let params = json!({"protocolVersion":1,"clientCapabilities":{"elicitation":{"form":{}}},"clientInfo":{"name":"agent-bridge","version":"0.1"}});
        let v = timeout(Duration::from_secs(8), p.rpc("initialize", params))
            .await
            .context("AGY_INIT_TIMEOUT")?
            .map_err(|err| match err.to_string().as_str() {
                "AUTH_REQUIRED" | "NATIVE_REJECTED" => err,
                "BAD_ACP" => anyhow::anyhow!("AGY_INVALID_RESPONSE"),
                _ => anyhow::anyhow!("AGY_INIT_FAILED"),
            })?;
        ensure!(v["protocolVersion"] == 1, "AGY_UNSUPPORTED_PROTOCOL");
        Ok((p, v))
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
            let v = self.read().await?;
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
                if !v["error"].is_null() {
                    ensure!(v["error"].is_object() && v["result"].is_null(), "BAD_ACP");
                    let e = v["error"]["message"]
                        .as_str()
                        .unwrap_or_default()
                        .to_ascii_lowercase();
                    if v["error"]["code"] == -32000
                        || e.contains("auth")
                        || e.contains("log in")
                        || e.contains("sign in")
                    {
                        bail!("AUTH_REQUIRED")
                    }
                    if v["error"]["code"] == -32002
                        && matches!(method, "session/load" | "session/resume" | "session/fork")
                    {
                        bail!("NO_HISTORY")
                    }
                    bail!("NATIVE_REJECTED")
                }
                let result = v.get("result").context("BAD_ACP")?;
                // Accept an empty acknowledgement, never a flag or diagnostic
                // in place of the ACP response to a model change.
                if method == "session/set_model" {
                    ensure!(result.is_object() || result.is_null(), "BAD_ACP");
                }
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
fn can_load(init: &Value) -> bool {
    let caps = &init["agentCapabilities"];
    init["agentInfo"]["version"] == "1.6.4"
        && (caps["loadSession"] == true || caps["sessionCapabilities"]["load"].is_object())
}
fn history_supported(init: &Value) -> bool {
    can_load(init) && init["agentCapabilities"]["sessionCapabilities"]["list"].is_object()
}
pub async fn probe(cfg: &Config) -> Result<Value> {
    let (_, v) = Pipe::start(cfg).await?;
    let caps = &v["agentCapabilities"]["sessionCapabilities"];
    let managed = managed_version(&v);
    Ok(
        json!({"protocol":v["protocolVersion"],"name":v["agentInfo"]["name"],
        "version":v["agentInfo"]["version"],"managed":managed,"attach_existing_tui":false,
        "history":history_supported(&v),"steer":v["agentInfo"]["version"]=="1.6.4",
        "resume":managed && caps["resume"].is_object(),"fork":managed && caps["fork"].is_object()}),
    )
}
#[derive(Default)]
struct View {
    events: Timeline,
    active: Option<String>,
    replaying: bool,
    feed: live::Feed,
    streaming: Option<String>,
    cancelling: bool,
    options: Options,
    title: Option<String>,
    usage: Option<Value>,
    commands: Vec<&'static str>,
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
        out["current_model"] = json!(self.options.current);
        out["engine_settings"] = self.options.settings();
        if !self.options.modes.is_empty() {
            out["modes"] = json!(self.options.modes);
        }
        if let Some(name) = &self.title {
            out["name"] = json!(name);
        }
        if let Some(usage) = &self.usage {
            out["usage"] = usage.clone();
        }
        Ok(out)
    }
    fn update(&mut self, v: &Value) {
        let kind = v["sessionUpdate"].as_str().unwrap_or_default();
        match kind {
            "config_option_update" => self.options = Options::read(v),
            "current_mode_update" => {
                self.options.mode = v["currentModeId"]
                    .as_str()
                    .filter(|s| identifier(s))
                    .map(String::from)
            }
            "session_info_update" => {
                if let Some(title) = v["title"].as_str().filter(|s| !s.trim().is_empty()) {
                    self.title = Some(clean(title).chars().take(110).collect());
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
                let e = detail(tool(&json!(id), name, status), "input", &v["rawInput"]);
                let out = v.get("rawOutput").unwrap_or(&v["content"]);
                self.append(native(detail(e, "output", out), v))
            }
            _ => (),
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
        ensure!(managed_version(&init), "AGY_UNSUPPORTED_VERSION");
        let caps = &init["agentCapabilities"]["sessionCapabilities"];
        let supports_fork = caps["fork"].is_object();
        let mut params = json!({"cwd":cfg.project,"mcpServers":[]});
        let method = match start {
            Start::New => "session/new",
            Start::Resume(id) => {
                ensure!(caps["resume"].is_object(), "UNSUPPORTED");
                params["sessionId"] = json!(id);
                "session/resume"
            }
            Start::Load(_) => {
                ensure!(can_load(&init), "UNSUPPORTED");
                "session/load"
            }
            Start::Fork(parent) => {
                ensure!(supports_fork, "UNSUPPORTED");
                params["sessionId"] = json!(parent);
                "session/fork"
            }
        };
        let mut initial = View::default();
        // Some peers announce commands before the session/new response.
        // Retain only bounded presentation metadata until the binding is known.
        let mut early = Vec::new();
        let v = if let Start::Load(id) = start {
            initial = saved::replay(&mut p, cfg, id).await?;
            json!({})
        } else {
            p.rpc_with(method, params, |event| {
                if early.len() < 16
                    && matches!(
                        event["update"]["sessionUpdate"].as_str(),
                        Some("available_commands_update" | "session_info_update" | "usage_update")
                    )
                    && serde_json::to_vec(event).is_ok_and(|bytes| bytes.len() <= 65536)
                {
                    early.push(event.clone());
                }
            })
            .await?
        };
        let returned = v["sessionId"].as_str().filter(|s| !s.is_empty());
        let id = match start {
            Start::Load(expected) => expected,
            Start::Resume(expected) => {
                ensure!(
                    v.get("sessionId").is_none() || returned == Some(expected),
                    "STALE_BINDING"
                );
                expected
            }
            Start::Fork(parent) => {
                // An ambiguous success must never bind a second writer to the parent.
                returned.filter(|s| *s != parent).context("VERIFY_BRANCH")?
            }
            Start::New => returned.context("BAD_SESSION")?,
        }
        .to_owned();
        for event in early {
            if event["sessionId"] == id {
                initial.update(&event["update"]);
            }
        }
        let mut options = if matches!(start, Start::Load(_)) {
            std::mem::take(&mut initial.options)
        } else {
            Options::read(&v)
        };
        let model = selection["model"].as_str().unwrap_or_default();
        let effort = selection["effort"].as_str().unwrap_or_default();
        timeout(
            Duration::from_secs(5),
            options.apply(&mut p, &id, model, effort),
        )
        .await
        .context("AGY_MODEL_UNCONFIRMED")??;
        let view = Arc::new(Mutex::new(View {
            options,
            partial: !matches!(start, Start::New | Start::Load(_)),
            ..initial
        }));
        let key = binding("agy", &Uuid::new_v4().to_string(), &id);
        let native = id.clone();
        let (tx, rx) = mpsc::channel(8);
        let shared = view.clone();
        let (requests, replies) = decisions.channel(&key);
        tokio::spawn(async move {
            let _ = drive(p, id, rx, shared.clone(), &requests, replies).await;
            requests.clear(None).await;
            let mut v = shared.lock().await;
            v.settle();
            v.dead = true;
            if v.active.take().is_some() {
                v.stop = Some("unknown".to_owned())
            }
        });
        Ok(Self {
            key,
            native,
            supports_fork,
            steering: init["agentInfo"]["version"] == "1.6.4",
            images: init["agentCapabilities"]["promptCapabilities"]["image"] == true,
            tx,
            view,
        })
    }
    pub async fn feed(&self) -> live::Feed {
        self.view.lock().await.feed.clone()
    }
    pub async fn models(&self) -> Vec<Value> {
        let v = self.view.lock().await;
        if v.dead {
            return vec![];
        }
        v.options.models.clone()
    }
    pub async fn info(&self) -> Info {
        let v = self.view.lock().await;
        let mut ops = vec!["history"];
        let state = if v.dead {
            "offline"
        } else if v.active.is_some() {
            if !v.cancelling {
                ops.extend(["cancel", "interrupt"]);
                if self.steering {
                    ops.push("steer");
                    if self.supports_upload() {
                        ops.push("upload");
                    }
                }
            }
            "active"
        } else {
            ops.push("send");
            ops.extend(&v.commands);
            if !v.options.modes.is_empty() {
                ops.push("mode");
            }
            if self.supports_upload() {
                ops.push("upload")
            }
            if !v.options.models.is_empty() {
                ops.push("send_with_model")
            }
            "idle"
        };
        if !v.dead {
            ops.push("stream");
        }
        if !v.dead && self.supports_fork {
            ops.push("fork");
        }
        if !v.dead && !v.options.models.is_empty() {
            ops.push("models");
        }
        Info {
            managed: true,
            project: None,
            title: v.title.clone(),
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
            readonly_reason: None,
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
                ensure!(!v.options.models.is_empty(), "UNSUPPORTED");
                Ok(v.options.catalog())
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
    mut p: Pipe,
    id: String,
    mut rx: mpsc::Receiver<Job>,
    view: Arc<Mutex<View>>,
    requests: &decision::Channel,
    mut replies: mpsc::Receiver<decision::Reply>,
) -> Result<()> {
    let mut prompt = None;
    // A second session/prompt during a turn is a steering request. Its
    // acknowledgement must never finish the original prompt or drop questions.
    let mut steering = std::collections::HashSet::new();
    loop {
        tokio::select! {
            Some(reply)=replies.recv()=>{put(&mut p.input,reply.body).await?;let _=reply.ack.send(());}
            job=rx.recv()=>{
                let Some((op,marker,reply))=job else{return Ok(())};
                if reply.is_closed(){continue}
                match op{
                    Op::Send{..} | Op::Control{..}=>{
                        if prompt.is_some(){let _=reply.send(Err(anyhow::anyhow!("BUSY")));continue}
                        let mut options=view.lock().await.options.clone();
                        let mut command_text=None;
                        let change=async {
                            match &op {
                                Op::Send{model,effort,..}=>options.apply(&mut p,&id,model.as_deref().unwrap_or(""),effort.as_deref().unwrap_or("")).await,
                                Op::Control{command,argument:Some(value),..} if command=="mode"=>options.set_mode(&mut p,&id,value).await,
                                Op::Control{command,argument,..}=>{
                                    ensure!(view.lock().await.commands.contains(&command.as_str()),"UNSUPPORTED");
                                    let mut text=format!("/{command}");
                                    if let Some(arg)=argument {text.push(' ');text.push_str(arg);}
                                    command_text=Some(text);
                                    Ok(())
                                }
                                _=>bail!("UNSUPPORTED"),
                            }
                        };
                        match timeout(Duration::from_secs(5),change).await {
                            Ok(Ok(()))=>view.lock().await.options=options,
                            Ok(Err(e)) if matches!(e.to_string().as_str(),"AUTH_REQUIRED"|"NATIVE_REJECTED"|"BAD_EFFORT"|"BAD_MODEL"|"BAD_PERMISSION"|"UNSUPPORTED")=>{
                                view.lock().await.options=options;
                                let _=reply.send(Err(e));continue
                            }
                            _=>{
                                view.lock().await.options=Options::default();
                                let _=reply.send(Err(anyhow::anyhow!("AGY_MODEL_UNCONFIRMED")));
                                return Ok(())
                            }
                        }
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
                        if state.cancelling || prompt.is_none() || state.active.as_ref()!=Some(turn){
                            let _=reply.send(Err(anyhow::anyhow!("STALE_TURN")));continue
                        }
                        if steering.len()>=16 {
                            let _=reply.send(Err(anyhow::anyhow!("BUSY")));continue
                        }
                        drop(state);
                        let n=p.request("session/prompt",json!({"sessionId":id,"prompt":files::prompt(&op,false)})).await?;
                        steering.insert(n);
                        view.lock().await.append(received(files::outgoing(&op)));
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
                let v=v?;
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
                }else if v["id"].as_u64().is_some_and(|n| steering.remove(&n)){
                    if !v["error"].is_null(){
                        view.lock().await.append(received(text_event("system","Antigravity 未接受这条追加指令。")));
                    }
                }else if prompt.is_some() && v["id"].as_u64()==prompt{
                    steering.clear();
                    requests.clear(None).await;prompt=None;
                    let mut state=view.lock().await;
                    state.settle();
                    state.active=None;
                    let completed=!state.cancelling && v["result"]["stopReason"]=="end_turn";
                    state.events.finish_reply(completed);
                    state.cancelling=false;
                    state.stop=Some(v["result"]["stopReason"].as_str().unwrap_or("error").into());
                }
            }
        }
    }
}
