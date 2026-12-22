//! Guide: docs/components/codex.md
//! A short-lived second client of an *already loaded* thread. Never starts a daemon.
use super::*;
use futures_util::{SinkExt, StreamExt};
use std::collections::HashSet;
use tokio::net::UnixStream;
use tokio_tungstenite::{WebSocketStream, client_async, tungstenite::Message};

struct Client {
    ws: WebSocketStream<UnixStream>,
    seq: u64,
    instance: String,
    certified: bool,
}
impl Client {
    async fn open(cfg: &Config) -> Result<Self> {
        let sock =
            UnixStream::connect(cfg.codex.join("app-server-control/app-server-control.sock"))
                .await?;
        let cred = sock.peer_cred()?;
        ensure!(cred.uid() == uid()?, "WRONG_OWNER");
        let instance = identity(cred.pid().context("BAD_PID")? as u32)?;
        let (ws, _) = client_async("ws://localhost/", sock).await?;
        let mut c = Self {
            ws,
            seq: 0,
            instance,
            certified: false,
        };

        let init = c
            .call(
                "initialize",
                json!({"clientInfo":{"name":"agent_bridge","version":env!("CARGO_PKG_VERSION")}}),
            )
            .await?;
        c.certified = init["userAgent"]
            .as_str()
            .unwrap_or("")
            .split_whitespace()
            .any(|p| p.ends_with("/0.177.4") || p.ends_with("/0.179.0"));
        c.ws.send(Message::text(r#"{"method":"initialized"}"#))
            .await?;
        Ok(c)
    }
    async fn call(&mut self, method: &str, params: Value) -> Result<Value> {
        self.seq += 1;
        let req = json!({"id":self.seq,"method":method,"params":params});
        self.ws.send(Message::text(req.to_string())).await?;
        while let Some(frame) = self.ws.next().await {
            let Message::Text(s) = frame? else { continue };
            let v: Value = serde_json::from_str(&s)?;
            if v.get("method").is_some() || v["id"] != self.seq {
                continue;
            }
            if let Some(e) = v.get("error") {
                if matches!(method, "turn/steer" | "turn/interrupt") && e["code"] == -32600 {
                    return Err(anyhow::anyhow!("STALE_TURN"));
                }
                bail!("NATIVE_REJECTED")
            }
            return v.get("result").cloned().context("INVALID_RESPONSE");
        }
        bail!("DISCONNECTED")
    }
    async fn join_loaded(&mut self, cfg: &Config, id: &str) -> Result<Value> {
        ensure!(
            self.loaded().await?.iter().any(|s| s == id),
            "STALE_BINDING"
        );
        let mut joined = self.call("thread/resume", json!({"threadId":id})).await?;
        let t = joined["thread"].take();
        ensure!(
            t["id"] == id && same_dir(&t["cwd"], &cfg.project) && user_thread(&t),
            "STALE_BINDING"
        );
        Ok(t)
    }
    async fn pages(&mut self, method: &str, mut p: Value) -> Result<Vec<Value>> {
        let mut items = vec![];
        for _ in 0..64 {
            let page = self.call(method, p.clone()).await?;
            items.extend(page["data"].as_array().context("BAD_PAGE")?.iter().cloned());
            if page["nextCursor"].is_null() {
                return Ok(items);
            }
            ensure!(
                page["nextCursor"].is_string() && page["nextCursor"] != p["cursor"],
                "BAD_CURSOR"
            );
            p["cursor"] = page["nextCursor"].clone();
        }
        bail!("TOO_MANY_PAGES")
    }
    async fn loaded(&mut self) -> Result<Vec<String>> {
        Ok(self
            .pages("thread/loaded/list", json!({}))
            .await?
            .into_iter()
            .filter_map(|v| v.as_str().map(String::from))
            .collect())
    }
    async fn models(&mut self, provider: &Value) -> Result<Vec<Value>> {
        Ok(model_options(
            self.pages("model/list", json!({"modelProvider":provider}))
                .await?,
        ))
    }
}
pub async fn list(cfg: &Config) -> Result<Vec<Info>> {
    let mut c = Client::open(cfg).await?;
    let loaded = c.loaded().await?;
    let mut out = vec![];
    let mut seen = HashSet::new();
    if !loaded.is_empty() {
        let ids = &loaded;
        let rows = c.pages("thread/list", json!({"cwd":cfg.project})).await?;
        for t in rows {
            let id = t["id"].as_str().context("BAD_THREAD")?;
            if !user_thread(&t)
                || !ids.iter().any(|s| s == id)
                || !same_dir(&t["cwd"], &cfg.project)
            {
                continue;
            }
            ensure!(seen.insert(id.to_string()), "AMBIGUOUS");
            let busy = t["status"]["type"] == "active";
            let ops = if !c.certified {
                vec!["history"]
            } else if busy {
                vec!["history", "models", "steer", "interrupt", "observe"]
            } else {
                vec![
                    "history",
                    "send",
                    "models",
                    "send_with_model",
                    "review",
                    "compact",
                    "rename",
                    "observe",
                ]
            };
            out.push(Info::new(
                "codex",
                &c.instance,
                id,
                ops,
                if busy { "active" } else { "idle" },
            ));
        }
    }
    Ok(out)
}
// codex-tui 0.177.4 can advertise source=vscode on a shared server.
fn user_thread(t: &Value) -> bool {
    t["source"] == "cli" || (t["source"] == "vscode" && t["originator"] == "codex-tui")
}
fn active(t: &Value) -> Option<String> {
    t["turns"]
        .as_array()?
        .iter()
        .rev()
        .find(|x| x["status"] == "inProgress")?["id"]
        .as_str()
        .map(str::to_owned)
}
fn native_tool(i: &Value, id: &Value, label: &Value, status: &str) -> Value {
    let mut fields = json!({});
    for k in [
        "command",
        "cwd",
        "arguments",
        "query",
        "changes",
        "path",
        "server",
        "tool",
        "action",
        "prompt",
    ] {
        if !i[k].is_null() {
            fields[k] = i[k].clone();
        }
    }
    let mut meta = json!({});
    for k in [
        "durationMs",
        "exitCode",
        "exit_code",
        "duration_ms",
        "status",
    ] {
        if !i[k].is_null() {
            meta[k] = i[k].clone();
        }
    }
    let mut e = detail(tool(id, label, status), "input", &fields);
    for k in [
        "aggregatedOutput",
        "aggregated_output",
        "result",
        "error",
        "output",
        "contentItems",
        "content_items",
    ] {
        if !i[k].is_null() {
            e = detail(e, "output", &i[k]);
        }
    }
    native(detail(e, "meta", &meta), i)
}
pub(super) fn item(rows: &mut Vec<Value>, i: &Value) {
    let name = i["type"].as_str().unwrap_or_default();
    match name {
        "userMessage" => {
            for b in i["content"].as_array().into_iter().flatten() {
                if let Some(s) = b["text"].as_str() {
                    push(rows, text_event("user", s))
                }
            }
        }
        "agentMessage" => {
            if let Some(s) = i["text"].as_str() {
                push(rows, text_event("assistant", s))
            }
        }
        "mcpToolCall"
        | "dynamicToolCall"
        | "commandExecution"
        | "fileChange"
        | "webSearch"
        | "collabAgentToolCall"
        | "imageView"
        | "imageGeneration" => {
            let status = match i["status"].as_str() {
                Some("completed") => "done",
                Some("failed") => "failed",
                Some("inProgress") => "running",
                Some("declined") => "denied",
                _ => "unknown",
            };
            let label = if i["tool"].is_string() {
                i["tool"].clone()
            } else {
                json!(name)
            };
            push(rows, native_tool(i, &i["id"], &label, status));
        }
        "plan" | "reasoning" | "contextCompaction" | "enteredReviewMode" | "exitedReviewMode" => {
            if let Some(s) = i["text"].as_str() {
                push(
                    rows,
                    text_event(if name == "plan" { "plan" } else { "system" }, s),
                );
            }
            if name == "contextCompaction" {
                push(rows, text_event("system", "已压缩上下文"))
            }
            for s in i["summary"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                push(rows, text_event("summary", s));
            }
        }
        _ => {}
    }
}
fn history(t: &Value) -> Value {
    let mut rows = vec![];
    let mut partial = false;
    for turn in t["turns"].as_array().into_iter().flatten() {
        for i in turn["items"].as_array().into_iter().flatten() {
            if rows.len() == 128 {
                partial = true
            }
            item(&mut rows, i);
        }
    }
    let mut view = snapshot(rows, active(t), partial);
    view["name"] = t["name"].clone();
    view["model_provider"] = t["modelProvider"].clone();
    if let Some(last) = t["turns"].as_array().and_then(|turns| turns.last()) {
        view["last_turn"] = json!({"id":last["id"],"status":last["status"]});
    }
    view
}
pub(super) fn control(
    id: &str,
    command: &str,
    argument: &Option<String>,
) -> Result<(&'static str, Value)> {
    Ok(match command {
        "compact" => ("thread/compact/start", json!({"threadId":id})),
        "review" => (
            "review/start",
            json!({"threadId":id,"target":{"type":"uncommittedChanges"},"delivery":"inline"}),
        ),
        "rename" => ("thread/name/set", json!({"threadId":id,"name":argument})),
        _ => bail!("UNSUPPORTED"),
    })
}
pub async fn run(cfg: &Config, op: &Op, marker: &str) -> Result<Value> {
    let mut c = Client::open(cfg).await?;
    let id = c
        .loaded()
        .await?
        .into_iter()
        .find(|s| Some(binding("codex", &c.instance, s).as_str()) == op.target())
        .context("STALE_BINDING")?;
    let meta = c
        .call("thread/read", json!({"threadId":id,"includeTurns":true}))
        .await?;
    let t = &meta["thread"];
    ensure!(
        t["id"] == id && same_dir(&t["cwd"], &cfg.project) && user_thread(t),
        "STALE_BINDING"
    );
    if matches!(op, Op::History { .. }) {
        return Ok(history(t));
    }
    ensure!(c.certified, "UNSUPPORTED_VERSION");
    if matches!(op, Op::Models { .. }) {
        let options = c.models(&t["modelProvider"]).await?;
        return Ok(
            json!({"models":options.iter().map(|m| &m["id"]).collect::<Vec<_>>(),"options":options,"scope":"this_and_following"}),
        );
    }
    if let Op::Control {
        command, argument, ..
    } = op
    {
        let (method, params) = control(&id, command, argument)?;
        let joined = c.join_loaded(cfg, &id).await?;
        ensure!(
            active(&joined).is_none() && joined["status"]["type"] != "active",
            "BUSY"
        );
        c.call(method, params).await?;
        return Ok(json!({"state":"accepted","detail":command}));
    }
    if let Op::Interrupt { turn, .. } = op {
        ensure!(active(t).as_ref() == Some(turn), "STALE_TURN");
        let joined = c.join_loaded(cfg, &id).await?;
        ensure!(active(&joined).as_ref() == Some(turn), "STALE_TURN");
        c.call("turn/interrupt", json!({"threadId":id,"turnId":turn}))
            .await?;
        return Ok(json!({"state":"accepted","detail":turn}));
    }
    let (_, text) = op.message().context("UNSUPPORTED")?;
    let mut p =
        json!({"threadId":id,"clientUserMessageId":marker,"input":[{"type":"text","text":text}]});
    let method = match op {
        Op::Send { model, effort, .. } => {
            if let Some(m) = model {
                let models = c.models(&t["modelProvider"]).await?;
                let chosen = models.iter().find(|v| v["id"] == *m).context("BAD_MODEL")?;
                if let Some(e) = effort {
                    ensure!(
                        chosen["efforts"]
                            .as_array()
                            .is_some_and(|es| es.contains(&json!(e))),
                        "BAD_EFFORT"
                    );
                    p["effort"] = json!(e);
                }
                p["model"] = json!(m);
            }
            "turn/start"
        }
        Op::Steer { turn, .. } => {
            p["expectedTurnId"] = json!(turn);
            "turn/steer"
        }
        _ => bail!("UNSUPPORTED"),
    };
    let joined = c.join_loaded(cfg, &id).await?;
    let t = &joined;
    match op {
        Op::Steer { turn, .. } => ensure!(active(t).as_ref() == Some(turn), "STALE_TURN"),
        _ => ensure!(
            active(t).is_none() && t["status"]["type"] != "active",
            "BUSY"
        ),
    }
    let r = c.call(method, p).await?;
    let turn = r
        .get("turnId")
        .unwrap_or(&r["turn"]["id"])
        .as_str()
        .context("UNKNOWN_RESULT")?;
    Ok(json!({"state":"accepted","detail":turn}))
}

pub(super) async fn options(cfg: &Config) -> Result<Vec<Value>> {
    let mut c = Client::open(cfg).await?;
    ensure!(c.certified, "UNSUPPORTED_VERSION");
    let items = c.pages("model/list", json!({})).await?;
    Ok(model_options(items))
}
pub(super) fn model_options(items: Vec<Value>) -> Vec<Value> {
    items
        .into_iter()
        .filter(|v| v["hidden"] != true)
        .filter_map(|m| {
            let id = m["id"].as_str()?;
            let efforts = m["supportedReasoningEfforts"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|v| v["reasoningEffort"].as_str())
                .collect::<Vec<_>>();
            Some(json!({"id":id,"efforts":efforts}))
        })
        .collect()
}

pub(super) fn record(v: &Value, rows: &mut Vec<Value>) {
    let p = &v["payload"];
    if v["type"] == "event_msg" {
        if p["type"] == "turn_aborted" {
            push(rows, text_event("system", "本轮已中断"))
        }
        return;
    }
    if v["type"] != "response_item" {
        return;
    }
    match p["type"].as_str().unwrap_or_default() {
        "message" => {
            if let Some(role @ ("assistant" | "user")) = p["role"].as_str() {
                for content in p["content"].as_array().into_iter().flatten() {
                    if let Some(s) = content["text"].as_str() {
                        if role == "user"
                            && (s.starts_with("<environment_context>")
                                || s.starts_with("# AGENTS.md instructions"))
                        {
                            continue;
                        }
                        push(rows, text_event(role, s))
                    }
                }
            }
        }
        "function_call" | "custom_tool_call" => {
            let input = p.get("arguments").unwrap_or(&p["input"]);
            let parsed = input
                .as_str()
                .and_then(|s| serde_json::from_str::<Value>(s).ok());
            push(
                rows,
                native(
                    detail(
                        tool(&p["call_id"], &p["name"], "running"),
                        "input",
                        parsed.as_ref().unwrap_or(input),
                    ),
                    p,
                ),
            )
        }
        "function_call_output" | "custom_tool_call_output" => {
            let output = &p["output"];
            let failed =
                output["exit_code"].as_i64().is_some_and(|v| v != 0) || output["is_error"] == true;
            push(
                rows,
                native(
                    detail(
                        tool(
                            &p["call_id"],
                            &Value::Null,
                            if failed { "failed" } else { "done" },
                        ),
                        "output",
                        output,
                    ),
                    p,
                ),
            )
        }
        "web_search_call" => push(
            rows,
            native(
                detail(
                    tool(&p["id"], &json!("web_search"), "done"),
                    "input",
                    &p["action"],
                ),
                p,
            ),
        ),
        "reasoning" => {
            for item in p["summary"].as_array().into_iter().flatten() {
                if let Some(text) = item["text"].as_str() {
                    push(rows, text_event("summary", text))
                }
            }
        }
        _ => {}
    }
}

// Opt-in subscription. Never send a negative answer on timeout to a shared TUI.
use tokio::sync::{Mutex, oneshot};
#[derive(Default)]
pub struct Observers(Mutex<std::collections::HashMap<String, oneshot::Sender<()>>>);
impl Observers {
    pub async fn active(&self, key: &str) -> bool {
        self.0.lock().await.get(key).is_some_and(|s| !s.is_closed())
    }
    pub async fn change(
        &self,
        cfg: &Config,
        key: &str,
        command: &str,
        decisions: decision::Decisions,
    ) -> Result<Value> {
        if command == "detach" {
            if let Some(stop) = self.0.lock().await.remove(key) {
                let _ = stop.send(());
            }
            return Ok(json!({"state":"accepted","detail":command}));
        }
        ensure!(!self.active(key).await, "BUSY");
        let mut c = Client::open(cfg).await?;
        ensure!(c.certified, "UNSUPPORTED_VERSION");
        let id = c
            .loaded()
            .await?
            .into_iter()
            .find(|id| binding("codex", &c.instance, id) == key)
            .context("STALE_BINDING")?;
        c.join_loaded(cfg, &id).await?;
        let (stop, mut done) = oneshot::channel();
        let (requests, mut replies) = decisions.channel(key);
        {
            let mut all = self.0.lock().await;
            all.retain(|_, s| !s.is_closed());
            ensure!(all.len() < 32, "BUSY");
            all.insert(key.into(), stop);
        }
        tokio::spawn(async move {
            let until = tokio::time::sleep(std::time::Duration::from_secs(900));
            tokio::pin!(until);
            loop {
                tokio::select! {
                    _=&mut done=>break,
                    _=&mut until=>break,
                    Some(reply)=replies.recv()=>{
                        if c.ws.send(Message::text(reply.body.to_string())).await.is_err(){break}
                        let _=reply.ack.send(());
                    }
                    msg=c.ws.next()=>{
                        let Some(Ok(frame))=msg else{break};
                        let Message::Text(s)=frame else{continue};
                        let Ok(v)=serde_json::from_str::<Value>(&s) else{break};
                        if v["params"]["threadId"]!=id{continue}
                        match v["method"].as_str(){
                            Some("serverRequest/resolved")=>requests.clear(Some(&v["params"]["requestId"])).await,
                            Some("turn/completed")=>requests.clear(None).await,
                            Some("thread/closed")=>break,
                            Some(_ ) if !v["id"].is_null()=>{requests.offer(&v).await;}
                            _=>{}
                        }
                    }
                }
            }
            requests.clear(None).await;
        });
        Ok(json!({"state":"accepted","detail":command}))
    }
}
