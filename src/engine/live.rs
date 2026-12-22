//! Guide: docs/components/live.md
//! Short-lived rendering state only. Completed items and authorization remain owned by Host.
use super::*;
use tokio::{
    sync::watch,
    time::{Duration, timeout},
};
use uuid::Uuid;

#[derive(Clone, Default)]
pub struct Feed(watch::Sender<Frame>);
#[derive(Default)]
struct Frame {
    items: Vec<Part>,
    reviewer: Option<String>,
    model: Option<String>,
    cursor: String,
}
struct Part {
    id: String,
    kind: &'static str,
    text: String,
    clipped: bool,
}
impl Feed {
    pub fn reset(&self) {
        self.0.send_replace(Frame {
            cursor: Uuid::new_v4().to_string(),
            ..Frame::default()
        });
    }
    pub fn settings(&self, v: &Value) {
        self.0.send_modify(|f| {
            f.reviewer = v["approvalsReviewer"].as_str().map(String::from);
            f.model = v["model"].as_str().map(String::from);
            f.cursor = Uuid::new_v4().to_string();
        });
    }
    pub fn ingest(&self, method: &str, p: &Value) {
        if method == "thread/settings/updated" {
            self.settings(&p["threadSettings"]);
            return;
        }
        self.0.send_if_modified(|f| {
            match method {
                "turn/started" | "turn/completed" | "thread/closed" => f.items.clear(),
                "item/completed" => {
                    f.items.retain(|part| p["item"]["id"] != part.id);
                }
                _ => {
                    let kind = match method {
                        "item/agentMessage/delta" => "assistant",
                        "item/plan/delta" => "plan",
                        "item/reasoning/summaryTextDelta" => "summary",
                        "item/commandExecution/outputDelta" => "command",
                        "item/fileChange/outputDelta" => "patch",
                        _ => return false,
                    };
                    let (Some(id), Some(delta)) = (p["itemId"].as_str(), p["delta"].as_str())
                    else {
                        return false;
                    };
                    if id.len() > 256 || delta.is_empty() {
                        return false;
                    }
                    if !f
                        .items
                        .iter()
                        .any(|part| part.id == id && part.kind == kind)
                    {
                        if f.items.len() >= 12 {
                            f.items.remove(0);
                        }
                        f.items.push(Part {
                            id: id.to_owned(),
                            kind,
                            text: String::new(),
                            clipped: false,
                        });
                    }
                    let part = f
                        .items
                        .iter_mut()
                        .find(|part| part.id == id && part.kind == kind)
                        .unwrap();
                    for ch in delta
                        .chars()
                        .filter(|ch| !ch.is_control() || matches!(ch, '\n' | '\t'))
                    {
                        part.text.push(ch);
                    }
                    // Keep the tail of long output. The finalized tool record has an independent reader.
                    if part.text.len() > 65536 {
                        let mut n = part.text.len() - 49152;
                        while !part.text.is_char_boundary(n) {
                            n += 1
                        }
                        part.text.drain(..n);
                        part.clipped = true;
                    }
                }
            }
            f.cursor = Uuid::new_v4().to_string();
            true
        });
    }
    pub async fn poll(&self, since: Option<&str>, details: bool) -> Value {
        let mut rx = self.0.subscribe();
        if since == Some(rx.borrow_and_update().cursor.as_str())
            && timeout(Duration::from_secs(4), rx.changed()).await.is_err()
        {
            return json!({"cursor":since});
        }
        let frame = rx.borrow();
        let items = frame
            .items
            .iter()
            .filter(|p| details || !matches!(p.kind, "command" | "patch"))
            .map(|p| json!({"id":p.id,"role":p.kind,"text":p.text,"clipped":p.clipped}))
            .collect::<Vec<_>>();
        json!({"cursor":frame.cursor,"parts":items,"reviewer":frame.reviewer,"model":frame.model})
    }
}
