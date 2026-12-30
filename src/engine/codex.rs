//! Guide: docs/components/codex.md
//! A short-lived second client of an *already loaded* thread. Never starts a daemon.
use super::*;
use crate::platform;
use futures_util::{SinkExt, StreamExt};
use std::collections::{BTreeSet, HashSet};
use tokio_tungstenite::{
    WebSocketStream, client_async_with_config,
    tungstenite::{Message, protocol::WebSocketConfig},
};

/// An idle turn may still have an exclusive rollout writer in a different app-server.
/// The file can outlive the writer. Never create it, wait for it or remove it.
pub(crate) fn writer_busy(cfg: &Config, id: &str) -> bool {
    use std::fs::TryLockError;
    let Ok(id) = uuid::Uuid::parse_str(id) else {
        return false;
    };
    let path = cfg
        .codex
        .join("thread-writer-locks")
        .join(format!("{id}.lock"));
    let Ok(file) = platform::checked(&path) else {
        return false;
    };
    file.metadata().is_ok_and(|m| m.is_file())
        && matches!(file.try_lock_shared(), Err(TryLockError::WouldBlock))
}

// Native refusal is authoritative even when a writer arrived after our probe.
// Never relay upstream error text (may contain local paths or account details).
pub(super) fn rpc_refusal(method: &str, error: &Value) -> &'static str {
    if method == "account/rateLimits/read" && error["code"] == 403 {
        return "CODEX_QUOTA_DENIED";
    }
    refusal(error)
}
pub(super) fn refusal(error: &Value) -> &'static str {
    if error["code"] == -32601 {
        return "UNSUPPORTED";
    }
    let msg = error["message"]
        .as_str()
        .unwrap_or_default()
        .to_ascii_lowercase();
    if msg.contains("already has an active writer") {
        "WRITER_BUSY"
    } else if error["code"] == 401 || login_required(&msg) || msg.contains("invalid api key") {
        "CODEX_AUTH_REQUIRED"
    } else if msg.contains("model")
        && [
            "not available",
            "not supported",
            "does not exist",
            "model_not_found",
        ]
        .iter()
        .any(|needle| msg.contains(needle))
    {
        "CODEX_MODEL_UNAVAILABLE"
    } else {
        "NATIVE_REJECTED"
    }
}

pub(super) fn turn_refusal(error: &Value) -> &'static str {
    if error["code"] == -32600 {
        "STALE_TURN"
    } else {
        refusal(error)
    }
}

// A successful RPC is evidence of delivery only for the requested turn.
pub(super) fn turn_id<'a>(result: &'a Value, expected: Option<&str>) -> Result<&'a str> {
    let id = match expected {
        Some(expected) => result["turnId"].as_str().filter(|id| *id == expected),
        None => result["turn"]["id"].as_str(),
    };
    id.filter(|id| !id.trim().is_empty())
        .context("UNKNOWN_RESULT")
}

enum Channel {
    Normal,
    Media,
    Observer,
}

struct Client {
    ws: WebSocketStream<platform::Control>,
    seq: u64,
    instance: String,
    methods: compat::Methods,
    legacy_review: bool,
}
impl Client {
    async fn open(cfg: &Config) -> Result<Self> {
        Self::connect(cfg, Channel::Normal).await
    }
    async fn connect(cfg: &Config, channel: Channel) -> Result<Self> {
        let (sock, instance) =
            platform::codex(&cfg.codex.join("app-server-control/app-server-control.sock")).await?;
        // Keep normal paging small. Only a single item, a send with attachments
        // or a live observer can need a full native attachment echo.
        let config = (!matches!(channel, Channel::Normal))
            .then(|| WebSocketConfig::default().max_frame_size(Some(files::MEDIA_FRAME)));
        let (ws, _) = client_async_with_config("ws://localhost/", sock, config).await?;
        let mut c = Self {
            ws,
            seq: 0,
            instance,
            methods: compat::Methods::default(),
            legacy_review: false,
        };

        let mut params =
            json!({"clientInfo":{"name":"agent_bridge","version":env!("CARGO_PKG_VERSION")}});
        if matches!(channel, Channel::Observer) {
            // Only the observer needs thread/settings/updated from other clients.
            params["capabilities"] = json!({"experimentalApi":true});
        }
        let init = c.call("initialize", params).await?;
        // Narrow workaround for a released server bug, never a compatibility gate.
        c.legacy_review = compat::codex(&init)?
            .split_whitespace()
            .any(|word| word.rsplit_once('/').is_some_and(|(_, v)| v == "0.177.4"));
        c.ws.send(Message::text(r#"{"method":"initialized"}"#))
            .await?;
        Ok(c)
    }
    async fn call(&mut self, method: &str, params: Value) -> Result<Value> {
        ensure!(self.methods.allows(&self.instance, method), "UNSUPPORTED");
        self.seq += 1;
        let req = json!({"id":self.seq,"method":method,"params":params});
        self.ws.send(Message::text(req.to_string())).await?;
        while let Some(frame) = self.ws.next().await {
            let Message::Text(s) = frame? else { continue };
            let mut v: Value = serde_json::from_str(&s)?;
            if v.get("method").is_some() {
                continue;
            }
            if v["id"] != self.seq {
                ensure!(method != "initialize", "INVALID_RESPONSE");
                continue;
            }
            if let Some(e) = v.get("error") {
                ensure!(
                    e.is_object() && v.get("result").is_none(),
                    "INVALID_RESPONSE"
                );
                if e["code"] == -32601 {
                    self.methods.reject(&self.instance, method);
                    bail!("UNSUPPORTED")
                }
                if matches!(method, "turn/steer" | "turn/interrupt") {
                    bail!(turn_refusal(e))
                }
                bail!(rpc_refusal(method, e))
            }
            return v
                .get_mut("result")
                .map(Value::take)
                .context("INVALID_RESPONSE");
        }
        bail!("DISCONNECTED")
    }
    // Only requests preceding a user command may report certain non-delivery.
    // Never pass turn/start, steer, interrupt or a control through this path.
    async fn preflight(&mut self, method: &str, params: Value) -> Result<Value> {
        self.call(method, params).await.map_err(|err| {
            if err.is::<tokio_tungstenite::tungstenite::Error>()
                || err.is::<serde_json::Error>()
                || matches!(
                    err.to_string().as_str(),
                    "DISCONNECTED" | "INVALID_RESPONSE"
                )
            {
                anyhow::anyhow!("CODEX_PREFLIGHT_FAILED")
            } else {
                err
            }
        })
    }
    async fn metadata(&mut self, cfg: &Config, id: &str) -> Result<Value> {
        let meta = self
            .preflight("thread/read", json!({"threadId":id,"includeTurns":false}))
            .await?;
        let t = &meta["thread"];
        ensure!(
            t["id"] == id && same_dir(&t["cwd"], &cfg.project) && user_thread(t),
            "STALE_BINDING"
        );
        Ok(meta)
    }
    // A capacity error closes the socket. Revalidate the complete binding before
    // reusing an opaque history cursor. This path never resumes or writes a turn.
    async fn reopen_reader(&mut self, cfg: &Config, t: &Value, channel: Channel) -> Result<()> {
        let id = t["id"].as_str().context("STALE_BINDING")?;
        let mut fresh = Self::connect(cfg, channel).await?;
        ensure!(
            fresh.instance == self.instance && fresh.loaded().await?.iter().any(|s| s == id),
            "STALE_BINDING"
        );
        let meta = fresh.metadata(cfg, id).await?;
        ensure!(
            meta["thread"]["historyMode"] == t["historyMode"],
            "STALE_BINDING"
        );
        fresh.methods = self.methods.clone();
        *self = fresh;
        Ok(())
    }
    async fn turn_metadata(&mut self, id: &str, limit: u32) -> Result<Vec<Value>> {
        let mut page = self
            .preflight(
                "thread/turns/list",
                json!({
                    "threadId":id, "sortDirection":"desc", "limit":limit, "itemsView":"notLoaded"
                }),
            )
            .await?;
        match page["data"].take() {
            Value::Array(rows) => Ok(rows),
            _ => bail!("CODEX_PREFLIGHT_FAILED"),
        }
    }
    async fn latest_turn(&mut self, id: &str) -> Result<Value> {
        Ok(self
            .turn_metadata(id, 1)
            .await?
            .into_iter()
            .next()
            .unwrap_or(Value::Null))
    }
    // A server without turn metadata may still expose paginated items or
    // a validated local transcript. Neither source can attest a running turn.
    async fn history_turn(&mut self, id: &str) -> Result<Value> {
        match self.latest_turn(id).await {
            Err(e) if e.to_string() == "UNSUPPORTED" => Ok(Value::Null),
            other => other,
        }
    }
    async fn check_ready(
        &mut self,
        cfg: &Config,
        original: &Value,
        thread: &Value,
        observers: &Observers,
        session: &str,
    ) -> Result<()> {
        let id = original["id"].as_str().context("STALE_BINDING")?;
        // 0.177.4 can keep resume active after inline review. Require our own
        // review receipt, the exact final root turn and two idle reads.
        if self.legacy_review
            && original["status"] == json!({"type":"idle"})
            && thread["status"] == json!({"type":"active","activeFlags":[]})
        {
            let root = observers
                .reviews
                .lock()
                .await
                .iter()
                .find(|(key, _)| key == session)
                .map(|(_, turn)| turn.clone())
                .context("BUSY")?;
            let last = self.latest_turn(id).await?;
            ensure!(
                last["id"] == root
                    && last["rootTurnId"] == root
                    && matches!(last["status"].as_str(), Some("completed" | "interrupted"))
                    && self.metadata(cfg, id).await?["thread"]["status"] == original["status"],
                "BUSY"
            );
            return Ok(());
        }
        ensure!(ready(original) && ready(thread), "BUSY");
        if original["status"]["type"] == "systemError" || thread["status"]["type"] == "systemError"
        {
            // A stale failure must not mask a new turn. Do not guess if the
            // newest turn is missing or uses an unfamiliar protocol state.
            match self.latest_turn(id).await?["status"].as_str() {
                Some("completed" | "interrupted" | "failed") => (),
                Some("inProgress") => bail!("BUSY"),
                _ => bail!("CODEX_PREFLIGHT_FAILED"),
            }
        }
        Ok(())
    }
    async fn check_turn(&mut self, thread: &Value, expected: &str) -> Result<()> {
        ensure!(thread["status"]["type"] == "active", "STALE_TURN");
        let id = thread["id"].as_str().context("STALE_BINDING")?;
        let last = self.latest_turn(id).await?;
        ensure!(
            last["status"] == "inProgress" && last["id"] == expected,
            "STALE_TURN"
        );
        Ok(())
    }
    async fn join_turn(&mut self, cfg: &Config, thread: &Value, expected: &str) -> Result<()> {
        self.check_turn(thread, expected).await?;
        let id = thread["id"].as_str().context("STALE_BINDING")?;
        let joined = self.join_loaded(cfg, id).await?;
        self.check_turn(&joined, expected).await
    }
    async fn join_loaded(&mut self, cfg: &Config, id: &str) -> Result<Value> {
        ensure!(
            self.loaded().await?.iter().any(|s| s == id),
            "STALE_BINDING"
        );
        let mut joined = self
            .preflight("thread/resume", json!({"threadId":id,"excludeTurns":true}))
            .await?;
        let t = joined["thread"].take();
        ensure!(
            t["id"] == id && same_dir(&t["cwd"], &cfg.project) && user_thread(&t),
            "STALE_BINDING"
        );
        let mut t = t;
        for key in [
            "model",
            "approvalsReviewer",
            "reasoningEffort",
            "approvalPolicy",
            "sandbox",
        ] {
            t[key] = joined[key].take();
        }
        Ok(t)
    }
    async fn pages(&mut self, method: &str, mut p: Value) -> Result<Vec<Value>> {
        let mut items = vec![];
        for _ in 0..64 {
            let page = self.preflight(method, p.clone()).await?;
            items.extend(
                page["data"]
                    .as_array()
                    .context("CODEX_PREFLIGHT_FAILED")?
                    .iter()
                    .cloned(),
            );
            if page["nextCursor"].is_null() {
                return Ok(items);
            }
            ensure!(
                page["nextCursor"].is_string() && page["nextCursor"] != p["cursor"],
                "CODEX_PREFLIGHT_FAILED"
            );
            p["cursor"] = page["nextCursor"].clone();
        }
        bail!("CODEX_PREFLIGHT_FAILED")
    }
    async fn loaded(&mut self) -> Result<Vec<String>> {
        // Unknown row shapes cannot prove a session has no live owner.
        self.pages("thread/loaded/list", json!({}))
            .await?
            .into_iter()
            .map(|v| {
                v.as_str()
                    .filter(|id| !id.trim().is_empty())
                    .map(str::to_owned)
                    .context("CODEX_PREFLIGHT_FAILED")
            })
            .collect()
    }
    async fn models(&mut self, provider: &Value) -> Result<Vec<Value>> {
        Ok(model_options(
            self.pages("model/list", json!({"modelProvider":provider}))
                .await?,
        ))
    }
}
pub(super) async fn attached(cfg: &Config, id: &str) -> Result<Option<Info>> {
    let mut client = match Client::open(cfg).await {
        Ok(c) => c,
        Err(e)
            if e.downcast_ref::<std::io::Error>().is_some_and(|e| {
                matches!(
                    e.kind(),
                    std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused
                )
            }) =>
        {
            return Ok(None);
        }
        Err(_) => bail!("OFFLINE_OR_BUSY"),
    };
    if !client.loaded().await?.iter().any(|live| live == id) {
        return Ok(None);
    }
    let key = binding("codex", &client.instance, id);
    // A loaded non-interactive or unsupported instance must not fall through to a second writer.
    let info = list(cfg, None)
        .await?
        .into_iter()
        // Return the actual cwd. The host checks both the historical grant and
        // this live target before attaching. A moved writer is still a writer.
        .find(|row| row.session == key)
        .context("READ_ONLY")?;
    Ok(Some(info))
}
// systemError reports the preceding turn's failure on a still-loaded
// thread. Only known resting states may accept a new turn.
pub(super) fn ready(thread: &Value) -> bool {
    matches!(
        thread["status"]["type"].as_str(),
        Some("idle" | "systemError")
    )
}

pub async fn list(cfg: &Config, observers: Option<&Observers>) -> Result<Vec<Info>> {
    let mut c = Client::open(cfg).await?;
    if let Some(observers) = observers {
        c.methods = observers.methods.clone();
    }
    let loaded = c.loaded().await?;
    let mut out = vec![];
    let mut seen = HashSet::new();
    // Probe only loaded IDs. Enumerating the full account history on every poll is unbounded.
    for key in loaded {
        let Ok(meta) = c
            .call("thread/read", json!({"threadId":key,"includeTurns":false}))
            .await
        else {
            continue;
        };
        let t = &meta["thread"];
        let Some(cwd) = t["cwd"].as_str().map(|path| {
            #[cfg(windows)]
            let path = platform::native_path(path);
            PathBuf::from(path)
        }) else {
            continue;
        };
        // codex-tui also preloads a spare, unnamed idle thread with no user turns.
        let spare = t["status"]["type"] == "idle"
            && ["preview", "name"]
                .iter()
                .all(|k| t[*k].as_str().is_none_or(str::is_empty));
        if spare
            || t["status"]["type"] == "notLoaded"
            || t["ephemeral"] == true
            || !user_thread(t)
            || t["id"] != key
            || !cwd.is_absolute()
        {
            continue;
        }
        let id = key.as_str();
        ensure!(seen.insert(id.to_string()), "AMBIGUOUS");
        let busy = t["status"]["type"] == "active";
        let unavailable = !busy && !ready(t);
        let mut ops = if unavailable {
            vec!["history"]
        } else if busy {
            vec![
                "history",
                "models",
                "steer",
                "interrupt",
                "observe",
                "fork",
                "rename",
            ]
        } else {
            vec![
                "history",
                "send",
                "models",
                "send_with_model",
                "review",
                "compact",
                "rename",
                "fork",
                "observe",
            ]
        };
        c.methods
            .filter(&c.instance, &mut ops, t["status"]["type"] == "systemError");
        let mut info = Info::new(
            "codex",
            &c.instance,
            id,
            ops,
            if busy {
                "active"
            } else if unavailable {
                "unknown"
            } else {
                "idle"
            },
        );
        info.readonly_reason = unavailable.then_some("READ_ONLY");
        info.project = Some(cwd);
        info.title = t["name"].as_str().and_then(thread_name).or_else(|| {
            let preview = files::title_preview(t["preview"].as_str()?.trim());
            thread_name(preview).map(|s| s.chars().take(110).collect())
        });
        info.updated = t["updatedAt"].as_u64().and_then(|t| t.checked_mul(1000));
        info.thread_origin = thread_origin(t);
        out.push(info);
    }
    Ok(out)
}
pub(super) fn thread_origin(t: &Value) -> Option<ThreadOrigin> {
    // Older servers can omit the field entirely. Do not guess from a title.
    let forked = match t.get("forkedFromId")? {
        Value::Null => false,
        Value::String(id) if !id.is_empty() => true,
        _ => return None,
    };
    Some(ThreadOrigin {
        forked,
        created_at: t["createdAt"].as_u64()?.checked_mul(1000)?,
    })
}
pub(super) fn thread_name(raw: &str) -> Option<String> {
    // Only a generated preview is abbreviated. Search, list and watch
    // use the same explicit name, including its distinguishing suffix.
    let title = clean(raw.trim());
    (!title.trim().is_empty()).then_some(title)
}
// codex-tui 0.177.4 can advertise source=vscode on a shared server.
fn user_thread(t: &Value) -> bool {
    t["ephemeral"] != true
        && t["parentThreadId"].is_null()
        && !matches!(
            t["threadSource"].as_str(),
            Some("subagent" | "guardian_review" | "memory_consolidation")
        )
        && (t["source"] == "cli" || (t["source"] == "vscode" && t["originator"] == "codex-tui"))
}
// A spawn result is only a hint. The reader still needs an authorized, unique
// direct child from library(parent). Never infer identity from an agent name.
fn child_reference(event: &mut Value, id: &Value) {
    if let Some(id) = id.as_str().filter(|s| uuid::Uuid::parse_str(s).is_ok()) {
        event["_agent_ref"] = json!(binding("ref", "codex", id));
    }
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
        "savedPath",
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
        if !(i[k].is_null() || k == "result" && i["type"] == "imageGeneration") {
            e = detail(e, "output", &i[k]);
        }
    }
    native(detail(e, "meta", &meta), i)
}
// Async questions are delivered as ordinary assistant messages. They have
// no server request id. Only the typed envelope can create a reply card.
fn followup(item: &Value) -> Option<Value> {
    if item["delivery"] != "async" {
        return None;
    }
    let id = item["id"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 512)?;
    let qs = item["questions"].as_array()?;
    if qs.is_empty() || qs.len() > 32 || serde_json::to_vec(qs).ok()?.len() > 8192 {
        return None;
    }
    let mut questions = vec![];
    let mut lines = vec![];
    for q in qs {
        if q["isSecret"] == true {
            return None;
        }
        let title = clean(q["title"].as_str()?);
        if title.trim().is_empty() {
            return None;
        }
        lines.push(title.clone());
        let mut options = vec![];
        if !q["options"].is_null() {
            for option in q["options"].as_array()? {
                let label = clean(option.as_str()?);
                if label.trim().is_empty() || options.len() >= 32 {
                    return None;
                }
                lines.push(format!("- {label}"));
                options.push(json!({"label":label}));
            }
        }
        questions.push(json!({"question":title,"options":options}));
    }
    let mut event = text_event(
        "assistant",
        item["text"].as_str().unwrap_or(&lines.join("\n")),
    );
    event["followup"] = json!({"id":id,"questions":questions});
    Some(event)
}
// A turn may stream several independent messages and plans.
pub(super) fn item_ref(family: &str, turn: &str, id: &str) -> Option<String> {
    (identifier(turn) && !id.is_empty() && id.len() <= 256).then(|| binding(family, turn, id))
}
pub(super) fn item(rows: &mut Vec<Value>, i: &Value, turn: Option<&str>) {
    let name = i["type"].as_str().unwrap_or_default();
    match name {
        "userMessage" => {
            if let Some(blocks) = i["content"].as_array() {
                let e = files::user_message(blocks);
                if e["text"] != "" || e["attachments"].is_array() {
                    push(rows, e);
                }
            }
        }
        "agentMessage" => {
            let mut event = if let Some(event) = followup(i) {
                event
            } else if let Some(s) = i["text"].as_str() {
                let mut event = text_event("assistant", s);
                let cwd = &i["fileEnvironment"]["cwd"];
                if !cwd.is_null() {
                    // An invalid base must not silently resolve names from the project root.
                    event["cwd"] = json!(files::literal_path(cwd).unwrap_or("[已隐藏]"));
                }
                event
            } else {
                return;
            };
            if let (Some(turn), Some(id)) = (turn, i["id"].as_str())
                && let Some(key) = item_ref("message", turn, id)
            {
                event["message_ref"] = json!(key);
            }
            push(rows, event)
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
            let mut event = native_tool(i, &i["id"], &label, status);
            if name == "collabAgentToolCall"
                && let Some([receiver]) = i["receiverThreadIds"].as_array().map(Vec::as_slice)
            {
                child_reference(&mut event, receiver);
            }
            if name == "imageGeneration"
                && let Some(file) = i["result"].as_str().and_then(files::photo)
            {
                event["attachments"] = json!([file]);
            }
            push(rows, event);
        }
        "plan" | "reasoning" | "contextCompaction" | "enteredReviewMode" | "exitedReviewMode" => {
            if let Some(s) = i["text"].as_str() {
                let mut event = text_event(if name == "plan" { "plan" } else { "system" }, s);
                if name == "plan"
                    && let (Some(turn), Some(id)) = (turn, i["id"].as_str())
                    && let Some(key) = item_ref("plan", turn, id)
                {
                    event["id"] = json!(key);
                }
                push(rows, event);
            }
            if name == "contextCompaction" && i["text"] != "已压缩上下文" {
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
// Anchor an older page to the first visible item, never to a distance from the
// moving tail. 13 hex digits remain exactly representable in a JS number.
fn position(turn: &Value, index: impl std::fmt::Display, part: usize) -> u64 {
    let key = digest(format!("{turn}:{index}:{part}"));
    u64::from_str_radix(&key[..13], 16).unwrap()
}
// Flags are evidence of a wait, never an actionable request or an authorization.
fn waiting_on(t: &Value) -> Option<&'static str> {
    let status = &t["status"];
    if status["type"] != "active" {
        return None;
    }
    let flags = status["activeFlags"].as_array()?;
    match (
        flags.iter().any(|s| s == "waitingOnApproval"),
        flags.iter().any(|s| s == "waitingOnUserInput"),
    ) {
        (true, true) => Some("both"),
        (true, false) => Some("approval"),
        (false, true) => Some("question"),
        _ => None,
    }
}
// Correlate the live reader with a delayed log index without publishing
// a native turn handle on a read-only history row.
pub(super) fn reply_ref(turn: &Value) -> Option<String> {
    turn.as_str()
        .filter(|id| identifier(id))
        .map(|id| binding("reply", "codex", id))
}
#[derive(Default)]
struct Recent {
    rows: Vec<Value>,
    visible_reply_refs: BTreeSet<String>,
    interrupted: HashSet<String>,
    media_bytes: usize,
    seek: Option<u64>,
    more: bool,
    last: Option<Value>,
    active: Option<String>,
}
impl Recent {
    fn latest(&mut self, turn: &Value) {
        if turn["status"] == "interrupted"
            && let Some(id) = turn["id"].as_str().filter(|id| identifier(id))
        {
            self.interrupted.insert(id.to_owned());
        }
        if self.last.is_none() {
            self.last = Some(json!({"id":turn["id"],"status":turn["status"]}));
            if turn["status"] == "inProgress" {
                self.active = turn["id"].as_str().map(str::to_owned);
            }
        }
    }
    fn entry(
        &mut self,
        turn: &Value,
        i: &Value,
        key: impl std::fmt::Display,
        start: &Value,
        end: &Value,
    ) {
        let bytes = match i["type"].as_str() {
            Some("userMessage") => i["content"]
                .as_array()
                .into_iter()
                .flatten()
                .map(files::media_len)
                .sum(),
            Some("imageGeneration") => i["result"].as_str().map_or(0, str::len),
            _ => 0,
        };
        if bytes > 0 {
            // Both media item types emit a single row. Seeking and probing
            // for a next page must not evict the images in the current one.
            if let Some(seek) = self.seek {
                if seek == position(turn, &key, 0) {
                    // This row and any trailing notice are on the newer page.
                    if let Some(id) = turn.as_str() {
                        self.interrupted.remove(id);
                    }
                    self.seek = None;
                }
                return;
            }
            // Always accept the first row, even if its encoded form is larger.
            if !self.rows.is_empty()
                && (self.rows.len() == 128 || self.media_bytes + bytes > files::PAGE_MEDIA_BYTES)
            {
                self.more = true;
                return;
            }
            self.media_bytes += bytes;
        }
        let mut batch = Vec::new();
        item(&mut batch, i, turn.as_str());
        // Traverse newest first. Bind the end to the last visible item,
        // so a newer turn arriving after the metadata read stays separate.
        if !batch.is_empty() && turn.as_str().is_some_and(|id| self.interrupted.remove(id)) {
            if self.rows.len() >= 127 {
                self.more = true;
                return;
            }
            batch.push(interruption());
        }
        for (part, mut event) in batch.into_iter().enumerate().rev() {
            let pos = position(turn, &key, part);
            if let Some(seek) = self.seek {
                if seek == pos {
                    self.seek = None;
                }
                continue;
            }
            if self.rows.len() == 128 {
                self.more = true;
                return;
            }
            // After a stop the last turn cannot attest to a completed reply.
            // A reader can still match its own receipt against older answers
            // on this page. Never include the cursor, overflow or partial turn.
            if let Some(last) = &self.last
                && matches!(last["status"].as_str(), Some("interrupted" | "failed"))
                && last["id"].as_str().is_some_and(identifier)
                && turn != &last["id"]
                && event["role"] == "assistant"
                && event["text"].as_str().is_some_and(|s| !s.trim().is_empty())
                && event["followup"].is_null()
                && i["streaming"] != true
                && let Some(key) = reply_ref(turn)
            {
                self.visible_reply_refs.insert(key);
            }
            event["position"] = json!(pos);
            if let Some(id) = turn.as_str() {
                event["turn"] = json!(clean(id));
                if event["kind"] == "tool"
                    && let Some(raw) = event["id"].as_str().filter(|s| !s.is_empty())
                {
                    event["id"] = json!(binding("tool", id, raw));
                }
            }
            if event["notice"] == "turn_aborted" {
                self.rows.push(stamped(event, end, "turn"));
                continue;
            }
            let time = if event["role"] == "assistant" && end.is_number() {
                end
            } else {
                start
            };
            self.rows
                .push(match i.get("timestamp").or_else(|| i.get("createdAt")) {
                    Some(at) => stamped(event, at, "native"),
                    None => stamped(event, time, "turn"),
                });
        }
    }
    fn finish(self, t: &Value) -> Result<Value> {
        ensure!(self.seek.is_none(), "BAD_CURSOR");
        let mut rows = Vec::with_capacity(self.rows.len());
        for event in self.rows.into_iter().rev() {
            push(&mut rows, event);
        }
        let mut view = snapshot(rows, self.active, self.more);
        if self.more {
            view["before"] = view["events"][0]["position"].clone();
        }
        if let Some(kind) = waiting_on(t) {
            view["waiting_on"] = json!(kind);
        }
        view["name"] = json!(t["name"].as_str().and_then(thread_name));
        view["model_provider"] = t["modelProvider"].clone();
        if let Some(last) = self.last {
            if last["status"] == "completed"
                && let Some(key) = reply_ref(&last["id"])
            {
                view["reply_ref"] = json!(key);
            }
            view["last_turn"] = last;
        }
        if !self.visible_reply_refs.is_empty() {
            view["visible_reply_refs"] = json!(self.visible_reply_refs);
        }
        Ok(view)
    }
}
// A hint only skips newer native batches. It contains no events, is scoped to
// one process/thread binding, and never replaces finding the exact event again.
struct PageHint {
    session: String,
    position: u64,
    cursor: String,
}
async fn recent(
    c: &mut Client,
    cfg: &Config,
    t: &Value,
    session: &str,
    before: Option<u64>,
    observers: &Observers,
) -> Result<Value> {
    let mut window = Recent {
        seek: before,
        ..Default::default()
    };
    let mut cursor = match before {
        Some(position) => observers
            .pages
            .lock()
            .await
            .iter()
            .rev()
            .find(|p| p.session == session && p.position == position)
            .map_or(Value::Null, |p| json!(p.cursor)),
        None => Value::Null,
    };
    let by_item = t["historyMode"] == "paginated";
    if by_item {
        // One bounded metadata read for display, even after another reply.
        // Control preflights still request only the head. Never request items
        // through the turns API when the native history is paginated.
        let id = t["id"].as_str().context("BAD_PAGE")?;
        match c.turn_metadata(id, 64).await {
            Ok(turns) => {
                for turn in turns.iter().take(64) {
                    window.latest(turn);
                }
            }
            Err(e) if e.to_string() == "UNSUPPORTED" => {}
            Err(e) => return Err(e),
        }
    }
    let mut limit = if by_item { 64u32 } else { 4 };
    let mut anchor = Value::Null;
    for batch in 1..=64 {
        let mut params =
            json!({"threadId":t["id"],"sortDirection":"desc","cursor":cursor,"limit":limit});
        let method = if by_item {
            "thread/items/list"
        } else {
            params["itemsView"] = json!("full");
            "thread/turns/list"
        };
        let page = match c.call(method, params).await {
            Err(e)
                if matches!(
                    e.downcast_ref::<tokio_tungstenite::tungstenite::Error>(),
                    Some(tokio_tungstenite::tungstenite::Error::Capacity(_))
                ) =>
            {
                ensure!(limit > 1 && batch < 64, "CODEX_HISTORY_OVERSIZE");
                limit /= 4;
                c.reopen_reader(
                    cfg,
                    t,
                    if limit == 1 {
                        Channel::Media
                    } else {
                        Channel::Normal
                    },
                )
                .await?;
                continue;
            }
            other => other?,
        };
        let previous = window.rows.len();
        for entry in page["data"].as_array().context("BAD_PAGE")? {
            if by_item {
                let item = &entry["item"];
                ensure!(
                    entry["turnId"].is_string() && item["id"].is_string(),
                    "BAD_PAGE"
                );
                window.entry(
                    &entry["turnId"],
                    item,
                    &item["id"],
                    &entry["startedAtMs"],
                    &entry["completedAtMs"],
                );
            } else {
                ensure!(entry["itemsView"] == "full", "BAD_PAGE");
                window.latest(entry);
                for (index, item) in entry["items"]
                    .as_array()
                    .context("BAD_PAGE")?
                    .iter()
                    .enumerate()
                    .rev()
                {
                    window.entry(
                        &entry["id"],
                        item,
                        index,
                        &entry["startedAt"],
                        &entry["completedAt"],
                    );
                    if window.more {
                        break;
                    }
                }
            }
            if window.more {
                break;
            }
        }
        // The extra item proving there is more may be in a different batch.
        if window.rows.len() > previous {
            anchor = cursor.clone();
        }
        if window.more || page["nextCursor"].is_null() {
            break;
        }
        ensure!(
            page["nextCursor"].is_string() && cursor != page["nextCursor"],
            "BAD_CURSOR"
        );
        if batch == 64 {
            ensure!(!window.rows.is_empty(), "TOO_MANY_PAGES");
            window.more = true;
        }
        cursor = page["nextCursor"].clone();
    }
    let view = window.finish(t)?;
    if let (Some(position), Some(cursor)) = (view["before"].as_u64(), anchor.as_str())
        && cursor.len() <= 2048
    {
        let mut pages = observers.pages.lock().await;
        pages.retain(|p| p.session != session || p.position != position);
        if pages.len() == 256 {
            pages.pop_front();
        }
        pages.push_back(PageHint {
            session: session.to_owned(),
            position,
            cursor: cursor.to_owned(),
        });
    }
    Ok(view)
}
pub(super) fn rename(id: &str, name: &str) -> (&'static str, Value) {
    ("thread/name/set", json!({"threadId":id,"name":name.trim()}))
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
        "rename" => rename(id, argument.as_deref().context("BAD_INPUT")?),
        _ => bail!("UNSUPPORTED"),
    })
}
pub async fn run(
    cfg: &Config,
    source: &str,
    op: &Op,
    marker: &str,
    observers: &Observers,
    library: &library::Library,
    machine: bool,
) -> Result<Value> {
    // Failure to establish the shared control channel precedes all user writes.
    let channel = if op.parts().is_empty() {
        Channel::Normal
    } else {
        Channel::Media
    };
    let mut c = Client::connect(cfg, channel)
        .await
        .map_err(|e| match e.to_string().as_str() {
            "INVALID_RESPONSE" => anyhow::anyhow!("CODEX_INVALID_RESPONSE"),
            "UNSUPPORTED" => e,
            _ => anyhow::anyhow!("OFFLINE_OR_BUSY"),
        })?;
    c.methods = observers.methods.clone();
    let id = c
        .loaded()
        .await?
        .into_iter()
        .find(|s| binding("codex", &c.instance, s) == source)
        .context("STALE_BINDING")?;
    let read = matches!(op, Op::History { .. } | Op::Transcript { .. });
    let meta = c.metadata(cfg, &id).await?;
    let t = &meta["thread"];
    if read {
        let before = if let Op::Transcript { before, .. } = op {
            *before
        } else {
            None
        };
        // Native positions use 52 bits. Keep file offsets in a separate JS-safe
        // namespace, so a retry cannot reinterpret a native cursor as a byte offset.
        let offset = before.and_then(|pos| pos.checked_sub(MEMORY_BASE));
        if offset.is_none() {
            match recent(
                &mut c,
                cfg,
                t,
                op.target().context("STALE_BINDING")?,
                before,
                observers,
            )
            .await
            {
                Err(e)
                    if before.is_none()
                        && matches!(
                            e.to_string().as_str(),
                            "NATIVE_REJECTED"
                                | "UNSUPPORTED"
                                | "BAD_PAGE"
                                | "CODEX_HISTORY_OVERSIZE"
                        ) => {}
                result => return result,
            }
        }
        // A rejected or oversized first page must never trigger an even larger
        // full-history read. Validate the local source using the same rules as resume.
        let local = library.codex_history(cfg, &id, machine).await?;
        let mut page = match offset {
            Some(offset) => local.origin.older(offset).await?,
            None => local.page,
        };
        let active = if t["status"]["type"] == "active"
            && c.methods.allows(&c.instance, "thread/turns/list")
        {
            // Capacity errors close the socket. Only the original server can attest a live turn.
            c.reopen_reader(cfg, t, Channel::Normal).await?;
            let last = c.history_turn(&id).await?;
            if last["status"] == "inProgress" {
                last["id"].as_str().map(str::to_owned)
            } else {
                None
            }
        } else {
            None
        };
        let mut view = snapshot(serde_json::from_value(page["events"].take())?, active, true);
        view["before"] = json!(page["before"].as_u64().map(|v| v + MEMORY_BASE));
        if let Some(kind) = waiting_on(t) {
            view["waiting_on"] = json!(kind);
        }
        view["name"] = json!(t["name"].as_str().and_then(thread_name));
        view["model_provider"] = t["modelProvider"].clone();
        return Ok(view);
    }
    if matches!(op, Op::Models { .. }) {
        let options = c.models(&t["modelProvider"]).await?;
        return Ok(
            json!({"models":options.iter().map(|m| &m["id"]).collect::<Vec<_>>(),"options":options,"scope":"this_and_following"}),
        );
    }
    let session = op.target().context("STALE_BINDING")?;
    if let Op::Control {
        command, argument, ..
    } = op
    {
        let (method, params) = control(&id, command, argument)?;
        ensure!(c.methods.allows(&c.instance, method), "UNSUPPORTED");
        let joined = c.join_loaded(cfg, &id).await?;
        let renameable =
            |t: &Value| matches!(t["status"]["type"].as_str(), Some("idle" | "active"));
        if command != "rename" || !renameable(t) || !renameable(&joined) {
            c.check_ready(cfg, t, &joined, observers, session).await?;
        }
        let result = c.call(method, params).await?;
        if command == "rename" {
            ensure!(result.is_object(), "INVALID_RESPONSE");
        }
        if command == "review" {
            ensure!(result["reviewThreadId"] == id, "UNKNOWN_RESULT");
            let root = turn_id(&result, None)?;
            if c.legacy_review {
                observers.set_review(session, Some(root)).await;
            }
        }
        return Ok(json!({"state":"accepted","detail":command}));
    }
    if let Op::Interrupt { turn, .. } = op {
        c.join_turn(cfg, t, turn).await?;
        c.call("turn/interrupt", json!({"threadId":id,"turnId":turn}))
            .await?;
        return Ok(json!({"state":"accepted","detail":turn}));
    }
    op.message().context("UNSUPPORTED")?;
    let mut p = json!({"threadId":id,"clientUserMessageId":marker,"input":op.input()});
    let mut preset = op.permission().map(Preset::new);
    if let Some(profile) = preset.as_mut().filter(|p| p.needs_readiness()) {
        let readiness = c
            .preflight("windowsSandbox/readiness", Value::Null)
            .await
            .context("CODEX_PERMISSION_UNCONFIRMED")?;
        profile.check_windows(&readiness)?;
    }
    apply_permission(&mut p, op.reviewer(), preset.as_ref());
    let method = match op {
        Op::Send { model, effort, .. } => {
            if let Some(m) = model {
                let models = c.models(&t["modelProvider"]).await?;
                ensure!(!models.is_empty(), "CODEX_MODELS_FAILED");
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
    let expected = if let Op::Steer { turn, .. } = op {
        c.join_turn(cfg, t, turn).await?;
        Some(turn.as_str())
    } else {
        let joined = c.join_loaded(cfg, &id).await?;
        c.check_ready(cfg, t, &joined, observers, session).await?;
        None
    };
    let r = c.call(method, p).await?;
    let turn = turn_id(&r, expected)?;
    if c.legacy_review && expected.is_none() {
        observers.set_review(session, None).await;
    }
    if op.reviewer().is_some() || matches!(op, Op::Send { model: Some(_), .. }) {
        // A successful write cannot be reported as failed if the optional read-back fails.
        let confirmed = tokio::time::timeout(Duration::from_millis(900), c.join_loaded(cfg, &id))
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or(Value::Null);
        if let Some(sub) = observers.subscriptions.lock().await.get(session) {
            sub.feed.settings(&confirmed);
        }
    }
    Ok(json!({"state":"accepted","detail":turn}))
}

pub(super) async fn quota(cfg: &Config) -> Result<Value> {
    let mut c = Client::open(cfg).await?;
    c.call("account/rateLimits/read", json!({})).await
}

pub(super) async fn options(cfg: &Config) -> Result<Vec<Value>> {
    let mut c = Client::open(cfg).await?;
    // New tasks have no thread to supply a provider. Resolve the target
    // project on the same connection. Never expose or retain its config.
    // A server lacking this read falls back to stdio in the target cwd.
    let provider = {
        let response = c
            .call(
                "config/read",
                json!({
                    "cwd":cfg.project,"includeLayers":false,"excludeOrigins":true
                }),
            )
            .await?;
        ensure!(response["config"].is_object(), "CODEX_MODELS_FAILED");
        let id = &response["config"]["model_provider"];
        ensure!(
            id.is_null() || id.as_str().is_some_and(identifier),
            "CODEX_MODELS_FAILED"
        );
        id.clone()
    };
    c.models(&provider).await
}
pub(super) fn model_options(items: Vec<Value>) -> Vec<Value> {
    items
        .into_iter()
        .filter(|v| v["hidden"] != true)
        .filter_map(|m| {
            let id = m["id"].as_str().filter(|id| model_id(id))?;
            let mut seen = HashSet::new();
            let efforts = m["supportedReasoningEfforts"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|v| v["reasoningEffort"].as_str())
                .filter(|e| identifier(e) && seen.insert(*e))
                .collect::<Vec<_>>();
            Some(json!({"id":id,"name":m["displayName"].as_str().map(clean),"is_default":m["isDefault"]==true,"efforts":efforts,"default_effort":setting(&m["defaultReasoningEffort"])}))
        })
        .collect()
}

// A legacy reviewer request must never change sandbox policy. Explicit presets
// are authorized separately by the owner and apply only to a new turn.
pub(crate) fn apply_permission(
    params: &mut Value,
    reviewer: Option<&str>,
    preset: Option<&Preset>,
) {
    if let Some(who) = reviewer {
        params["approvalsReviewer"] = json!(who);
    }
    if let Some(preset) = preset {
        params["approvalPolicy"] = json!(preset.approval);
        params["sandboxPolicy"] = json!({"type":preset.policy});
        if preset.policy != "dangerFullAccess" {
            params["sandboxPolicy"]["networkAccess"] = json!(false);
        }
    }
}

// Thread startup and turn/start use different wire spellings. A managed
// process starts anew each turn, so pass only the current, authorized choice.
pub(crate) struct Preset {
    mode: &'static str,
    policy: &'static str,
    approval: &'static str,
}
impl Preset {
    pub fn new(permission: &str) -> Self {
        if permission == "full_access" {
            Self {
                mode: "danger-full-access",
                policy: "dangerFullAccess",
                approval: "never",
            }
        } else {
            Self {
                mode: "workspace-write",
                policy: "workspaceWrite",
                approval: "on-request",
            }
        }
    }
    pub fn needs_readiness(&self) -> bool {
        cfg!(windows) && self.policy == "workspaceWrite"
    }
    // Resolve once before opening the thread or starting a turn. Never
    // request workspace write again after Windows has limited it to read-only.
    pub fn check_windows(&mut self, readiness: &Value) -> Result<()> {
        ensure!(
            self.policy == "workspaceWrite",
            "CODEX_PERMISSION_UNCONFIRMED"
        );
        match readiness["status"].as_str() {
            Some("ready") => (),
            Some("notConfigured" | "updateRequired") => {
                self.mode = "read-only";
                self.policy = "readOnly";
            }
            _ => bail!("CODEX_PERMISSION_UNCONFIRMED"),
        }
        Ok(())
    }
    pub fn open(&self, params: &mut Value) {
        params["sandbox"] = json!(self.mode);
        params["approvalPolicy"] = json!(self.approval);
    }
    pub fn confirmed(&self, result: &Value) -> bool {
        result["sandbox"]["type"] == self.policy
            && result["approvalPolicy"] == self.approval
            && (self.policy == "dangerFullAccess"
                || ["networkAccess", "network_access"]
                    .iter()
                    .all(|key| result["sandbox"].get(key).is_none_or(|v| v == false)))
    }
}
// Some app servers omit the reviewer on open. If echoed, every spelling
// must agree with the requested reviewer before the first user payload.
pub(crate) fn reviewer_compatible(result: &Value, requested: &str) -> bool {
    ["approvalsReviewer", "approvals_reviewer"]
        .iter()
        .all(|key| {
            result.get(key).is_none_or(|v| {
                v == requested || (requested == "auto_review" && v == "guardian_subagent")
            })
        })
}
pub(super) fn settings(v: &Value) -> EngineSettings {
    EngineSettings {
        model: setting(&v["model"]),
        effort: setting(&v["effort"]).or_else(|| setting(&v["reasoningEffort"])),
        reviewer: setting(&v["approvals_reviewer"]).or_else(|| setting(&v["approvalsReviewer"])),
        sandbox: ["sandbox_policy", "sandboxPolicy", "sandbox"]
            .into_iter()
            .find_map(|key| setting(&v[key]["type"]).or_else(|| setting(&v[key]))),
        approval_policy: setting(&v["approval_policy"]).or_else(|| setting(&v["approvalPolicy"])),
        ..Default::default()
    }
}
pub(super) fn interruption() -> Value {
    let mut event = text_event("system", "本轮已中断");
    event["notice"] = json!("turn_aborted");
    event
}
pub(crate) fn record(v: &Value, rows: &mut Vec<Value>) {
    let mut batch = Vec::new();
    decode_record(v, &mut batch);
    for e in batch {
        push(rows, stamped(e, &v["timestamp"], "native"))
    }
}
fn decode_record(v: &Value, rows: &mut Vec<Value>) {
    let p = &v["payload"];
    if v["type"] == "event_msg" {
        if p["type"] == "item_completed"
            && p["item"]["type"] == "AgentMessage"
            && let Some(event) = followup(&p["item"])
        {
            push(rows, event)
        }
        if p["type"] == "turn_aborted" {
            push(rows, interruption())
        }
        return;
    }
    if v["type"] != "response_item" {
        return;
    }
    match p["type"].as_str().unwrap_or_default() {
        "message" => {
            if let Some(blocks) = p["content"].as_array() {
                if p["role"] == "user" {
                    let event = files::user_message(blocks);
                    if event["text"] != "" || event["attachments"].is_array() {
                        push(rows, event);
                    }
                } else if p["role"] == "assistant" {
                    for block in blocks {
                        if let Some(s) = block["text"].as_str() {
                            push(rows, text_event("assistant", s))
                        }
                    }
                }
            }
        }
        "image_generation_call" => {
            if let Some(file) = p["result"].as_str().and_then(files::photo) {
                let mut event = text_event("assistant", "");
                event["attachments"] = json!([file]);
                push(rows, event)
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
            let result = tool(
                &p["call_id"],
                &Value::Null,
                if failed { "failed" } else { "done" },
            );
            let mut event = detail(result, "output", output);
            // Archives pair the call and result later, in either order.
            if let Some(s) = output
                .as_str()
                .filter(|s| s.len() <= 8192 && s.contains("\"agent_id\""))
                && let Ok(value) = serde_json::from_str::<Value>(s)
            {
                child_reference(&mut event, &value["agent_id"]);
            } else {
                child_reference(&mut event, &output["agent_id"]);
            }
            push(rows, native(event, p))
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

// Live viewers share one socket. Explicit approval subscriptions survive a hidden or
// disconnected phone, while accepted operations still require the caller's current grant.
use crate::store::{Access, Store};
use std::sync::Arc;
use tokio::{
    sync::{Mutex, oneshot},
    time::{Duration, Instant},
};
struct Subscription {
    thread_ref: String,
    feed: live::Feed,
    owner: Arc<Mutex<Option<Access>>>,
    seen: Arc<Mutex<Instant>>,
    stop: oneshot::Sender<()>,
}
#[derive(Default)]
pub struct Observers {
    methods: compat::Methods,
    subscriptions: Mutex<std::collections::HashMap<String, Subscription>>,
    pages: Mutex<std::collections::VecDeque<PageHint>>,
    reviews: Mutex<std::collections::VecDeque<(String, String)>>,
}
impl Observers {
    async fn set_review(&self, session: &str, turn: Option<&str>) {
        let mut reviews = self.reviews.lock().await;
        reviews.retain(|(key, _)| key != session);
        if let Some(turn) = turn {
            reviews.push_back((session.to_owned(), turn.to_owned()));
            if reviews.len() > 32 {
                reviews.pop_front();
            }
        }
    }
    // A missing row may just be a failed probe. Only a positive observation
    // of a replacement binding invalidates the old feed and its decision owner.
    pub async fn reconcile(&self, live: &[Info]) {
        self.subscriptions.lock().await.retain(|key, sub| {
            !live.iter().any(|row| {
                row.engine == "codex"
                    && row.thread_ref.as_ref() == Some(&sub.thread_ref)
                    && row.session != *key
            })
        });
    }
    pub async fn subscription(&self, key: &str, caller: &Access) -> Option<&'static str> {
        let all = self.subscriptions.lock().await;
        let sub = all.get(key)?;
        if sub.stop.is_closed() {
            return None;
        }
        let owner = sub.owner.lock().await;
        let owner = owner.as_ref()?;
        Some(if caller.peer == LOCAL || caller.peer == owner.peer {
            "detach"
        } else {
            "receiving"
        })
    }
    pub async fn detach(&self, key: &str, a: &Access) -> Result<()> {
        let mut all = self.subscriptions.lock().await;
        if let Some(s) = all.get(key) {
            ensure!(
                a.peer == LOCAL
                    || s.owner
                        .lock()
                        .await
                        .as_ref()
                        .is_none_or(|o| o.peer == a.peer),
                "DENIED"
            );
        }
        if let Some(s) = all.remove(key) {
            let _ = s.stop.send(());
        }
        Ok(())
    }
    pub async fn subscribe(
        &self,
        cfg: &Config,
        key: &str,
        source: &str,
        decisions: decision::Decisions,
        db: Store,
        owner: Option<Access>,
    ) -> Result<live::Feed> {
        {
            let mut all = self.subscriptions.lock().await;
            all.retain(|_, s| !s.stop.is_closed());
            if let Some(sub) = all.get(key) {
                *sub.seen.lock().await = Instant::now();
                if let Some(a) = owner {
                    let mut guard = sub.owner.lock().await;
                    if guard.as_ref().is_none_or(|old| old.peer == a.peer) || a.peer == LOCAL {
                        *guard = Some(a)
                    }
                }
                return Ok(sub.feed.clone());
            }
            ensure!(all.len() < 32, "BUSY");
        }
        let mut c = Client::connect(cfg, Channel::Observer).await?;
        c.methods = self.methods.clone();
        let id = c
            .loaded()
            .await?
            .into_iter()
            .find(|id| binding("codex", &c.instance, id) == source)
            .context("STALE_BINDING")?;
        c.metadata(cfg, &id).await?;
        let joined = c.join_loaded(cfg, &id).await?;
        let (stop, mut done) = oneshot::channel();
        let (requests, mut replies) = decisions.channel(key);
        let feed = live::Feed::default();
        feed.settings(&joined);
        let seen = Arc::new(Mutex::new(Instant::now()));
        let owner = Arc::new(Mutex::new(owner));
        {
            let mut all = self.subscriptions.lock().await;
            if let Some(other) = all.get(key)
                && !other.stop.is_closed()
            {
                let mut guard = other.owner.lock().await;
                if guard.is_none() {
                    *guard = owner.lock().await.clone();
                }
                return Ok(other.feed.clone());
            }
            ensure!(all.len() < 32, "BUSY");
            all.insert(
                key.into(),
                Subscription {
                    thread_ref: binding("ref", "codex", &id),
                    feed: feed.clone(),
                    owner: owner.clone(),
                    seen: seen.clone(),
                    stop,
                },
            );
        }
        let updates = feed.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(3));
            loop {
                tokio::select! {
                    biased;
                    _=&mut done=>break,
                    _=tick.tick()=>{
                        let a=owner.lock().await.clone();
                        if let Some(a)=a{
                            if db.check(&a).await.is_err(){break}
                        }else if seen.lock().await.elapsed()>Duration::from_secs(20){break}
                    }
                    Some(reply)=replies.recv()=>{
                        if c.ws.send(Message::text(reply.body.to_string())).await.is_err(){break}
                        let _=reply.ack.send(());
                    }
                    msg=c.ws.next()=>{
                        let Some(Ok(frame))=msg else{break};
                        let Message::Text(s)=frame else{continue};
                        let Ok(v)=serde_json::from_str::<Value>(&s) else{break};
                        if !decision::same_thread(&v,&id){continue}
                        let Some(method)=v["method"].as_str() else{continue};
                        updates.ingest(method,&v["params"]);
                        match method{
                            "serverRequest/resolved"=>requests.clear(Some(&v["params"]["requestId"])).await,
                            "turn/completed"=>requests.clear(None).await,
                            "thread/closed"=>break,
                            _ if !v["id"].is_null() && owner.lock().await.is_some()=>{requests.offer(&v).await;}
                            _=>{}
                        }
                    }
                }
            }
            requests.clear(None).await;
            updates.reset();
        });
        Ok(feed)
    }
}
