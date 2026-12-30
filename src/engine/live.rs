//! Guide: docs/components/live.md
//! Short-lived rendering state only. Completed items and authorization remain owned by Host.
use super::*;
use std::collections::VecDeque;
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
    // Keep offsets, never copies of the transcript. Stale cursors get one full refresh.
    recent: VecDeque<Checkpoint>,
    settings: EngineSettings,
    cursor: String,
}
struct Checkpoint {
    cursor: String,
    lengths: Vec<(Uuid, usize)>,
}
impl Frame {
    fn delta(
        &mut self,
        kind: &'static str,
        id: &str,
        delta: &str,
        turn: Option<&str>,
        refs: impl FnOnce() -> (Option<String>, Option<String>),
    ) -> bool {
        if id.len() > 256 || delta.is_empty() {
            return false;
        }
        if !self
            .items
            .iter()
            .any(|part| part.id == id && part.kind == kind)
        {
            if self.items.len() >= 12 {
                self.items.remove(0);
            }
            let (history_id, message_ref) = refs();
            self.items.push(Part {
                generation: Uuid::new_v4(),
                id: id.to_owned(),
                history_id,
                turn: turn.map(str::to_owned),
                message_ref,
                kind,
                text: String::new(),
                clipped: false,
            });
        }
        let part = self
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
            part.generation = Uuid::new_v4();
        }
        self.publish();
        true
    }

    fn publish(&mut self) {
        self.cursor = Uuid::new_v4().to_string();
        if self.recent.len() >= 64 {
            self.recent.pop_front();
        }
        self.recent.push_back(Checkpoint {
            cursor: self.cursor.clone(),
            lengths: self
                .items
                .iter()
                .map(|p| (p.generation, p.text.len()))
                .collect(),
        });
    }
}
struct Part {
    generation: Uuid,
    id: String,
    history_id: Option<String>,
    turn: Option<String>,
    message_ref: Option<String>,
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
    pub(super) fn assistant(&self, turn: &str, key: &str, text: &str) {
        self.0.send_if_modified(|frame| {
            frame.delta("assistant", key, text, Some(turn), || {
                (None, Some(key.to_owned()))
            })
        });
    }
    pub fn observed(&self) -> Option<Value> {
        let frame = self.0.borrow();
        frame.settings.model.as_ref().map(|_| json!(frame.settings))
    }
    pub fn settings(&self, v: &Value) {
        self.0.send_modify(|f| {
            f.settings = codex::settings(v);
            f.publish();
        });
    }
    pub fn ingest(&self, method: &str, p: &Value) {
        self.ingest_for_turn(method, p, None);
    }
    pub(super) fn ingest_for_turn(&self, method: &str, p: &Value, managed_turn: Option<&str>) {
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
                    let turn = managed_turn.or_else(|| p["turnId"].as_str());
                    return f.delta(kind, id, delta, turn.filter(|t| identifier(t)), || {
                        // Keep the native ID for later deltas and item/completed.
                        match (kind, turn) {
                            ("command" | "patch", Some(t)) => {
                                (Some(binding("tool", t, &clean(id))), None)
                            }
                            ("plan", Some(t)) => (codex::item_ref("plan", t, id), None),
                            ("assistant", Some(t)) => (None, codex::item_ref("message", t, id)),
                            _ => (None, None),
                        }
                    });
                }
            }
            f.publish();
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
        let prior = frame
            .recent
            .iter()
            .find(|r| Some(r.cursor.as_str()) == since);
        let items = frame
            .items
            .iter()
            .filter(|p| details || !matches!(p.kind, "command" | "patch"))
            .map(|p| {
                let offset=prior.and_then(|r|r.lengths.iter().find(|(id,_)|id==&p.generation)).map(|(_,n)|*n).unwrap_or(0);
                let id = p.history_id.as_deref().unwrap_or(&p.id);
                let mut part = json!({"id":id,"role":p.kind,"text":&p.text[offset..],"clipped":p.clipped,"append":offset>0});
                if let Some(turn) = &p.turn {
                    part["turn"] = json!(turn);
                }
                if let Some(key) = &p.message_ref {
                    part["message_ref"] = json!(key);
                }
                part
            })
            .collect::<Vec<_>>();
        let mut data = json!(frame.settings);
        data["cursor"] = json!(frame.cursor);
        data["parts"] = Value::Array(items);
        data
    }
}
