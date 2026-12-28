//! Guide: docs/components/antigravity.md
//! One managed ACP subprocess per conversation. No attempt to hijack a terminal's stdin.
use super::*;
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
        let id = self.request(method, params).await?;
        loop {
            let v = self.read().await?;
            if v.get("method").is_some() {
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
pub async fn probe(cfg: &Config) -> Result<Value> {
    let (_, v) = Pipe::start(cfg).await?;
    let caps = &v["agentCapabilities"]["sessionCapabilities"];
    let managed = managed_version(&v);
    Ok(
        json!({"protocol":v["protocolVersion"],"name":v["agentInfo"]["name"],
        "version":v["agentInfo"]["version"],"managed":managed,"attach_existing_tui":false,
        "resume":managed && caps["resume"].is_object(),"fork":managed && caps["fork"].is_object()}),
    )
}
#[derive(Default)]
struct View {
    events: Timeline,
    active: Option<String>,
    cancelling: bool,
    models: Vec<String>,
    current: Option<String>,
    partial: bool,
    stop: Option<String>,
    dead: bool,
}
impl View {
    fn update(&mut self, v: &Value) {
        let kind = v["sessionUpdate"].as_str().unwrap_or_default();
        match kind {
            "agent_message_chunk" | "user_message_chunk" => {
                let role = if kind == "agent_message_chunk" {
                    "assistant"
                } else {
                    "user"
                };
                if let Some(t) = v["content"]["text"].as_str() {
                    if let Some(last) = self.events.tail.last_mut()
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
                        next["timestamp"] = last["timestamp"].take();
                        next["time_source"] = last["time_source"].take();
                        *last = next;
                    } else {
                        self.events.append(received(text_event(role, t)))
                    }
                }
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
                self.events.append(native(detail(e, "output", out), v))
            }
            _ => (),
        }
    }
}
type Job = (Op, String, oneshot::Sender<Result<Value>>);
pub enum Start<'a> {
    New,
    Resume(&'a str),
    Fork(&'a Managed),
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
            Start::Fork(parent) => {
                ensure!(parent.supports_fork && supports_fork, "UNSUPPORTED");
                ensure!(!parent.tx.is_closed(), "STALE_BINDING");
                params["sessionId"] = json!(parent.native);
                "session/fork"
            }
        };
        let v = p.rpc(method, params).await?;
        let returned = v["sessionId"].as_str().filter(|s| !s.is_empty());
        let id = match start {
            Start::Resume(expected) => {
                ensure!(
                    v.get("sessionId").is_none() || returned == Some(expected),
                    "STALE_BINDING"
                );
                expected
            }
            Start::Fork(parent) => {
                // An ambiguous success must never bind a second writer to the parent.
                returned
                    .filter(|s| *s != parent.native)
                    .context("VERIFY_BRANCH")?
            }
            Start::New => returned.context("BAD_SESSION")?,
        }
        .to_owned();
        let models = v["models"]["availableModels"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|x| x["modelId"].as_str().map(String::from))
            .collect();
        let view = Arc::new(Mutex::new(View {
            models,
            current: v["models"]["currentModelId"].as_str().map(String::from),
            partial: !matches!(start, Start::New),
            ..Default::default()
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
    pub async fn models(&self) -> Vec<String> {
        self.view.lock().await.models.clone()
    }
    pub async fn set_initial_model(&self, model: &str) -> Result<()> {
        if model.is_empty() {
            return Ok(());
        }
        let (tx, rx) = oneshot::channel();
        self.tx
            .try_send((
                Op::Models {
                    session: self.key.clone(),
                },
                model.to_string(),
                tx,
            ))
            .map_err(|_| anyhow::anyhow!("OFFLINE_OR_BUSY"))?;
        rx.await??;
        Ok(())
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
            if self.supports_upload() {
                ops.push("upload")
            }
            if !v.models.is_empty() {
                ops.push("send_with_model")
            }
            "idle"
        };
        if !v.dead && self.supports_fork {
            ops.push("fork");
        }
        if !v.dead && !v.models.is_empty() {
            ops.push("models");
        }
        Info {
            managed: true,
            project: None,
            title: None,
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
                let mut out = v.events.view(v.active.clone(), v.partial, "", before)?;
                out["stop_reason"] = json!(v.stop);
                out["offline"] = json!(v.dead);
                out["current_model"] = json!(v.current);
                Ok(out)
            }
            Op::Models { .. } => {
                let v = self.view.lock().await;
                ensure!(!v.models.is_empty(), "UNSUPPORTED");
                Ok(json!({"models":v.models,"current":v.current,"scope":"session"}))
            }
            Op::Send { .. } | Op::Steer { .. } | Op::Cancel { .. } | Op::Interrupt { .. } => {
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
                    Op::Models{..}=>{
                        if !view.lock().await.models.contains(&marker){let _=reply.send(Err(anyhow::anyhow!("BAD_MODEL")));continue}
                        let r=timeout(Duration::from_secs(5),p.rpc("session/set_model",json!({"sessionId":id,"modelId":marker}))).await?;
                        if r.is_ok(){view.lock().await.current=Some(marker);}
                        let _=reply.send(r);
                    }
                    Op::Send{ref model,..}=>{
                        if prompt.is_some(){let _=reply.send(Err(anyhow::anyhow!("BUSY")));continue}
                        if let Some(m)=model{
                            if !view.lock().await.models.contains(m){let _=reply.send(Err(anyhow::anyhow!("BAD_MODEL")));continue}
                            match timeout(Duration::from_secs(5),p.rpc("session/set_model",json!({"sessionId":id,"modelId":m}))).await {
                                Ok(Ok(_)) => view.lock().await.current=Some(m.clone()),
                                Ok(Err(e)) if matches!(e.to_string().as_str(), "AUTH_REQUIRED" | "NATIVE_REJECTED") => {
                                    let _=reply.send(Err(e));
                                    continue
                                }
                                _ => {
                                    // The model may have changed, but session/prompt was never written.
                                    view.lock().await.current=None;
                                    let _=reply.send(Err(anyhow::anyhow!("AGY_MODEL_UNCONFIRMED")));
                                    return Ok(())
                                }
                            }
                            if reply.is_closed() {continue}
                        }
                        let n=p.request("session/prompt",json!({"sessionId":id,"prompt":files::prompt(&op,false)})).await?;
                        prompt=Some(n);
                        let mut v=view.lock().await;v.active=Some(marker);v.stop=None;
                        v.events.turn_started_at=now_millis();
                        v.events.append(received(files::outgoing(&op)));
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
                        view.lock().await.events.append(received(files::outgoing(&op)));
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
                        view.lock().await.events.append(decision::unavailable());
                    }
                    p.reject(&v).await?;
                }else if v["id"].as_u64().is_some_and(|n| steering.remove(&n)){
                    if !v["error"].is_null(){
                        view.lock().await.events.append(received(text_event("system","Antigravity 未接受这条追加指令。")));
                    }
                }else if prompt.is_some() && v["id"].as_u64()==prompt{
                    steering.clear();
                    requests.clear(None).await;prompt=None;
                    let mut state=view.lock().await;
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
