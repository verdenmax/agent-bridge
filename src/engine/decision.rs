//! Guide: docs/components/tasks.md
//! One open transport owns each native request. Only a matching single-use answer goes back.
use super::*;
use std::sync::Arc;
use tokio::sync::{Mutex, mpsc, oneshot};
use tokio::time::{Duration, timeout};
use uuid::Uuid;

#[derive(Clone, Default)]
pub struct Decisions(Arc<Mutex<Vec<Pending>>>, Arc<tokio::sync::Notify>);
pub struct Reply {
    pub body: Value,
    pub ack: oneshot::Sender<()>,
}
pub struct Channel {
    hub: Decisions,
    session: String,
    pub(super) managed_turn: Option<String>,
    tx: mpsc::Sender<Reply>,
}
struct Pending {
    session: String,
    key: String,
    view: Value,
    frame: Value,
    tx: mpsc::Sender<Reply>,
}
impl Decisions {
    pub fn channel(&self, session: &str) -> (Channel, mpsc::Receiver<Reply>) {
        let (tx, rx) = mpsc::channel(16);
        (
            Channel {
                hub: self.clone(),
                session: session.into(),
                managed_turn: None,
                tx,
            },
            rx,
        )
    }
    pub async fn alerts(&self, since: Option<&str>, visible: impl Fn(&str) -> bool) -> Value {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(12);
        loop {
            let change = self.1.notified();
            tokio::pin!(change);
            change.as_mut().enable();
            let rows: Vec<_> = self
                .0
                .lock()
                .await
                .iter()
                .filter(|p| !p.tx.is_closed() && visible(&p.session))
                .map(|p| json!({"session":p.session,"request":p.key,"kind":p.view["kind"]}))
                .collect();
            let cursor = digest(serde_json::to_vec(&rows).unwrap());
            if Some(cursor.as_str()) != since || tokio::time::Instant::now() >= deadline {
                return json!({"cursor":cursor,"items":rows});
            }
            let _ = timeout(
                deadline.saturating_duration_since(tokio::time::Instant::now()),
                change,
            )
            .await;
        }
    }
    pub async fn count(&self, session: &str) -> usize {
        self.0
            .lock()
            .await
            .iter()
            .filter(|p| p.session == session && !p.tx.is_closed())
            .count()
    }
    pub async fn list(&self, session: &str) -> Vec<Value> {
        let mut list = self.0.lock().await;
        list.retain(|p| !p.tx.is_closed());
        list.iter()
            .filter(|p| p.session == session)
            .map(|p| p.view.clone())
            .collect()
    }
    pub async fn resolve(&self, op: &Op) -> Result<Value> {
        let Op::Resolve {
            session,
            request,
            decision,
            answers,
            ..
        } = op
        else {
            bail!("UNSUPPORTED")
        };
        let (ack, rx) = oneshot::channel();
        {
            let mut list = self.0.lock().await;
            let idx = list
                .iter()
                .position(|p| p.key == *request && p.session == *session)
                .context("STALE_REQUEST")?;
            let body = answer(&list[idx].frame, decision, answers)?;
            list.remove(idx)
                .tx
                .try_send(Reply { body, ack })
                .map_err(|_| anyhow::anyhow!("STALE_REQUEST"))?;
        }
        self.1.notify_waiters();
        rx.await.context("UNKNOWN_RESULT")?;
        Ok(json!({"state":"submitted","detail":request}))
    }
}
fn native_id(v: &Value) -> &Value {
    v.get("request_id").unwrap_or(&v["id"])
}
fn claude(v: &Value) -> bool {
    v["type"] == "control_request"
}
fn questions(v: &Value) -> &Value {
    if claude(v) {
        &v["request"]["input"]["questions"]
    } else {
        &v["params"]["questions"]
    }
}
// Legacy approval frames identify the thread by conversationId. No other
// request can use the legacy key to bypass a missing or foreign threadId.
pub(super) fn same_thread(v: &Value, thread: &str) -> bool {
    if thread.is_empty() {
        return false;
    }
    let p = &v["params"];
    if matches!(
        v["method"].as_str(),
        Some("applyPatchApproval" | "execCommandApproval")
    ) {
        p["conversationId"] == thread && (p["threadId"].is_null() || p["threadId"] == thread)
    } else {
        p["threadId"] == thread
    }
}
pub(super) fn unavailable() -> Value {
    received(text_event(
        "system",
        "引擎请求了不支持或需保密的交互，Bridge 未授权。请在原客户端检查。",
    ))
}
fn prompt(v: &Value) -> Option<Value> {
    if forms::is_form(v) {
        return forms::prompt(v);
    }
    let p = &v["params"];
    let mut info = if claude(v) {
        let r = &v["request"];
        if r["subtype"] != "can_use_tool" || !r["tool_name"].is_string() || !r["input"].is_object()
        {
            return None;
        }
        json!({"title":r["tool_name"],"arguments":r["input"],"reason":r["description"]})
    } else {
        match v["method"].as_str()? {
            "session/request_permission" => {
                // The reply contains just the ID. A collision with allow_always
                // would make a one-time grant ambiguous, even for a denial.
                let options = p["options"].as_array()?;
                let mut ids = std::collections::HashSet::new();
                for option in options {
                    let id = option["optionId"].as_str()?;
                    if id.trim().is_empty() || !ids.insert(id) {
                        return None;
                    }
                }
                if !options.iter().any(|x| x["kind"] == "allow_once") {
                    return None;
                }
                json!({"title":p["toolCall"]["title"],"arguments":p["toolCall"]["rawInput"]})
            }
            "execCommandApproval" => {
                if !p["command"].is_array() {
                    return None;
                }
                json!({"title":"执行命令","arguments":p["command"],"cwd":p["cwd"],"reason":p["reason"]})
            }
            "applyPatchApproval" => {
                if !p["fileChanges"].is_object() {
                    return None;
                }
                json!({"title":"修改文件","arguments":p["fileChanges"],"root":p["grantRoot"],"reason":p["reason"]})
            }
            "item/commandExecution/requestApproval" => {
                if !p["command"].is_string() && !p["networkApprovalContext"].is_object() {
                    return None;
                }
                let title = match p["kind"].as_str() {
                    Some("writeStdin") => "向终端写入内容",
                    Some("humanCommand") => "需要人工确认命令",
                    _ if p["networkApprovalContext"].is_object() => "访问网络",
                    _ => "执行命令",
                };
                let mut view = json!({"title":title,"arguments":p["command"],"cwd":p["cwd"],"reason":p["reason"],"network":p["networkApprovalContext"],"permissions":p["additionalPermissions"]});
                // A cancelled approval interrupts the turn. Never treat it as a decline.
                if !p["availableDecisions"].is_null() {
                    let offered = p["availableDecisions"].as_array()?;
                    let allowed: Vec<_> = offered
                        .iter()
                        .filter_map(|choice| match choice.as_str()? {
                            "decline" => Some("deny"),
                            "accept" => Some("approve"),
                            "cancel" => Some("cancel"),
                            _ => None,
                        })
                        .collect();
                    if allowed.is_empty() {
                        return None;
                    }
                    view["decisions"] = json!(allowed);
                }
                view
            }
            "item/fileChange/requestApproval" => {
                json!({"title":"修改文件","reason":p["reason"],"root":p["grantRoot"],"item":p["itemId"]})
            }
            "item/permissions/requestApproval" => {
                if !p["permissions"].is_object() {
                    return None;
                }
                json!({"title":"本轮额外权限","reason":p["reason"],"arguments":p["permissions"],"cwd":p["cwd"]})
            }
            "item/tool/requestUserInput" => json!({"title":"需要你补充信息"}),
            _ => return None,
        }
    };
    if !info["title"].is_string() {
        info["title"] = json!("工具请求")
    }
    if (!claude(v) && v["method"] == "item/tool/requestUserInput")
        || (claude(v) && v["request"]["tool_name"] == "AskUserQuestion")
    {
        let qs = questions(v).as_array()?;
        if qs.is_empty()
            || qs.len() > 32
            || qs
                .iter()
                .any(|q| q["isSecret"] == true || !q["question"].is_string())
        {
            return None;
        }
        let mut ids = std::collections::HashSet::new();
        for q in qs {
            let id = if claude(v) {
                q["question"].as_str()?
            } else {
                q["id"].as_str()?
            };
            if id.is_empty()
                || !ids.insert(id)
                || (!q["options"].is_null()
                    && q["options"]
                        .as_array()?
                        .iter()
                        .any(|o| !o["label"].is_string()))
            {
                return None;
            }
        }
        info["kind"] = json!("question");
        info["questions"] = json!(qs);
    } else {
        info["kind"] = json!("approval")
    }
    Some(info)
}
fn answer(frame: &Value, decision: &str, answers: &[String]) -> Result<Value> {
    let accept = decision == "approve";
    let decline = decision == "deny";
    let view = prompt(frame).context("UNSUPPORTED")?;
    let question = view["kind"] == "question";
    let id = native_id(frame);
    if let Some(choices) = view["decisions"].as_array() {
        ensure!(choices.iter().any(|c| c == decision), "BAD_DECISION");
        if decision == "cancel" {
            ensure!(answers.is_empty(), "BAD_DECISION");
            return Ok(json!({"id":id,"result":{"decision":"cancel"}}));
        }
    }
    ensure!(
        decline || (decision == "answer" && question) || (accept && !question),
        "BAD_DECISION"
    );
    if forms::is_form(frame) {
        let result = forms::result(frame, decline, answers)?;
        return Ok(if claude(frame) {
            json!({"type":"control_response","response":{"subtype":"success","request_id":id,"response":result}})
        } else if frame["method"] == "elicitation/create" {
            json!({"jsonrpc":"2.0","id":id,"result":result})
        } else {
            json!({"id":id,"result":result})
        });
    }
    let mut map = serde_json::Map::new();
    if !decline && question {
        let qs = questions(frame).as_array().context("BAD_DECISION")?;
        ensure!(answers.len() == qs.len(), "BAD_DECISION");
        for (q, a) in qs.iter().zip(answers) {
            ensure!(!a.trim().is_empty(), "BAD_DECISION");
            let key = if claude(frame) {
                &q["question"]
            } else {
                &q["id"]
            };
            map.insert(
                key.as_str().context("BAD_DECISION")?.into(),
                if claude(frame) {
                    json!(a)
                } else {
                    json!({"answers":[a]})
                },
            );
        }
    } else {
        ensure!(answers.is_empty(), "BAD_DECISION")
    }
    if claude(frame) {
        let mut input = frame["request"]["input"].clone();
        if question {
            input["answers"] = Value::Object(map);
        }
        let result = if decline {
            json!({"behavior":"deny","message":"Denied by owner"})
        } else {
            json!({"behavior":"allow","updatedInput":input})
        };
        return Ok(
            json!({"type":"control_response","response":{"subtype":"success","request_id":id,"response":result}}),
        );
    }
    let p = &frame["params"];
    let result = match frame["method"].as_str() {
        Some("applyPatchApproval" | "execCommandApproval") => {
            if accept {
                json!({"decision":"approved"})
            } else {
                json!({"decision":{"denied":{"rejection":"Denied by owner"}}})
            }
        }
        Some("item/tool/requestUserInput") => json!({"answers":map}),
        Some("item/permissions/requestApproval") => {
            json!({"permissions":if accept {p["permissions"].clone()}else{json!({})},"scope":"turn"})
        }
        Some("session/request_permission") => {
            let kind = if accept { "allow_once" } else { "reject_once" };
            let choice = p["options"].as_array().and_then(|opts| {
                opts.iter()
                    .find(|o| o["kind"] == kind && o["optionId"].is_string())
            });
            let outcome = match choice {
                Some(item) => json!({"outcome":"selected","optionId":item["optionId"]}),
                None if decline => json!({"outcome":"cancelled"}),
                None => bail!("BAD_DECISION"),
            };
            return Ok(json!({"jsonrpc":"2.0","id":id,"result":{"outcome":outcome}}));
        }
        _ => json!({"decision":if accept{"accept"}else{"decline"}}),
    };
    Ok(json!({"id":id,"result":result}))
}
impl Channel {
    pub async fn offer(&self, frame: &Value) -> bool {
        let id = native_id(frame);
        if id.is_null() {
            return false;
        }
        let view = prompt(frame)
            .filter(|v| frame.to_string().len() <= 64000 && v.to_string().len() <= 64000);
        let mut list = self.hub.0.lock().await;
        list.retain(|p| !p.tx.is_closed());
        if let Some(index) = list
            .iter()
            .position(|p| p.session == self.session && native_id(&p.frame) == id)
        {
            // Only an exact retransmission can share the pending answer.
            if list[index].frame == *frame {
                return true;
            }
            list.remove(index);
            self.hub.1.notify_waiters();
            return false;
        }
        let Some(mut view) = view else {
            return false;
        };
        // A file approval links to a displayed row. Leave the native frame
        // intact for retransmission checks and the eventual decision.
        if let Some(item) = view["item"].as_str() {
            let turn = self
                .managed_turn
                .as_deref()
                .or_else(|| frame["params"]["turnId"].as_str());
            view["item"] = json!(turn.map(|turn| binding("tool", turn, &clean(item))));
        }
        if list.iter().filter(|p| p.session == self.session).count() >= 12 {
            return false;
        }
        let key = Uuid::new_v4().to_string();
        view["request"] = json!(key);
        list.push(Pending {
            session: self.session.clone(),
            tx: self.tx.clone(),
            key,
            view,
            frame: frame.clone(),
        });
        self.hub.1.notify_waiters();
        true
    }
    pub async fn clear(&self, id: Option<&Value>) {
        self.hub.0.lock().await.retain(|p| {
            !p.tx.same_channel(&self.tx) || id.is_some_and(|id| native_id(&p.frame) != id)
        });
        self.hub.1.notify_waiters();
    }
    // Resolve removes the card and enqueues its answer under this same lock.
    // A concurrent local cancel must also withdraw answers not yet written.
    pub(super) async fn withdraw_acp(&self, replies: &mut mpsc::Receiver<Reply>) -> Vec<Value> {
        let mut list = self.hub.0.lock().await;
        let mut frames: Vec<_> = list
            .extract_if(.., |p| p.tx.same_channel(&self.tx))
            .map(|p| agy::cancelled(&p.frame))
            .collect();
        while let Ok(reply) = replies.try_recv() {
            frames.push(agy::cancelled(&reply.body));
        }
        self.hub.1.notify_waiters();
        frames
    }
}
