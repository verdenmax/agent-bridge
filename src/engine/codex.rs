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
    async fn models(&mut self, provider: &Value) -> Result<Vec<String>> {
        let rows = self
            .pages("model/list", json!({"modelProvider":provider}))
            .await?;
        Ok(rows
            .iter()
            .filter(|m| m["hidden"] != true)
            .filter_map(|m| m["id"].as_str().map(str::to_owned))
            .collect())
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
                vec!["history", "models", "steer", "interrupt"]
            } else {
                vec!["history", "send", "models", "send_with_model"]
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
fn history(t: &Value) -> Value {
    let mut rows = vec![];
    let mut partial = false;
    for turn in t["turns"].as_array().into_iter().flatten() {
        for i in turn["items"].as_array().into_iter().flatten() {
            if rows.len() == 128 {
                partial = true
            }
            let name = i["type"].as_str().unwrap_or_default();
            match name {
                "userMessage" => {
                    for b in i["content"].as_array().into_iter().flatten() {
                        if let Some(s) = b["text"].as_str() {
                            push(&mut rows, text_event("user", s))
                        }
                    }
                }
                "agentMessage" => {
                    if let Some(s) = i["text"].as_str() {
                        push(&mut rows, text_event("assistant", s))
                    }
                }
                "mcpToolCall" | "dynamicToolCall" | "commandExecution" | "fileChange"
                | "webSearch" => {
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
                    push(&mut rows, tool(&i["id"], &label, status));
                }
                _ => {}
            }
        }
    }
    let mut view = snapshot(rows, active(t), partial);
    if let Some(last) = t["turns"].as_array().and_then(|turns| turns.last()) {
        view["last_turn"] = json!({"id":last["id"],"status":last["status"]});
    }
    view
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
        return Ok(
            json!({"models":c.models(&t["modelProvider"]).await?,"scope":"this_and_following"}),
        );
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
        Op::Send { model, .. } => {
            if let Some(m) = model {
                ensure!(
                    c.models(&t["modelProvider"]).await?.contains(m),
                    "BAD_MODEL"
                );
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
