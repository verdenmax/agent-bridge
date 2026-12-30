//! Guide: docs/components/antigravity.md
//! ACP content is untrusted. Consume inline bytes only, never follow a resource URI.
use super::*;

fn message_id(v: &Value) -> Option<&str> {
    v["messageId"]
        .as_str()
        .or_else(|| v["responseId"].as_str())
        .filter(|s| !s.is_empty())
}
pub(super) fn timed(row: Value, v: &Value) -> Value {
    let at = v
        .get("timestamp")
        .or_else(|| v.get("createdAt"))
        .unwrap_or(&v["created_at"]);
    stamped(row, at, "engine")
}

fn extend_text(last: &mut Value, t: &str) {
    if t.is_empty() {
        return;
    }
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
    if let Value::Object(fields) = text_event(last["role"].as_str().unwrap(), &format!("{old}{t}"))
    {
        last.as_object_mut().unwrap().extend(fields);
    }
}

impl View {
    pub(super) fn continuing(&self, role: &str, v: &Value) -> bool {
        let id = message_id(v);
        // None is a boundary. An empty key denotes a legacy assistant
        // chunk that was actually appended, never an empty notification.
        (role == "assistant" || id.is_some())
            && self.message.as_deref() == Some(id.unwrap_or_default())
            && self
                .events
                .tail
                .last()
                .is_some_and(|last| last["role"] == role)
    }

    pub(super) fn chunk(&mut self, role: &str, v: &Value) {
        let block = &v["content"];
        let text = block["text"]
            .as_str()
            .or_else(|| block["resource"]["text"].as_str())
            .unwrap_or_default();
        let media = attachment(block);
        let continuing = self.continuing(role, v);
        if !continuing {
            self.settle();
        }
        if text.is_empty() && media.is_none() {
            return;
        }
        let turn = self.active.as_deref().unwrap_or_default();
        if role == "assistant" && !self.replaying && self.active.is_some() {
            let key = self
                .streaming
                .get_or_insert_with(|| Uuid::new_v4().to_string());
            if !text.is_empty() {
                self.feed.assistant(turn, key, text);
                self.events.replying = true;
            }
        }
        if continuing {
            let last = self.events.tail.last_mut().unwrap();
            extend_text(last, text);
            if let Some(part) = media {
                attach(last, part);
            }
        } else {
            self.message = Some(message_id(v).unwrap_or_default().to_owned());
            let mut event = timed(text_event(role, text), v);
            if let Some(id) = message_id(v) {
                event["message_ref"] = json!(binding("msg", turn, id));
            }
            if let Some(part) = media {
                attach(&mut event, part);
            }
            if !self.replaying && event["timestamp"].is_null() {
                event = received(event);
            }
            self.events.append(event);
        }
    }
}

fn attachment(block: &Value) -> Option<Value> {
    let kind = block["type"].as_str().unwrap_or_default();
    let source = if kind == "resource" {
        &block["resource"]
    } else {
        block
    };
    if source["text"].is_string() {
        return None;
    }
    let encoded = source["data"]
        .as_str()
        .or_else(|| source["blob"].as_str())
        .or_else(|| source["inlineData"]["data"].as_str());
    if encoded.is_none()
        && !matches!(
            kind,
            "image" | "audio" | "video" | "resource" | "resource_link"
        )
    {
        return None;
    }
    Some(
        encoded
            .and_then(files::inline_media)
            .unwrap_or_else(|| json!({"unavailable":true})),
    )
}

fn attach(row: &mut Value, part: Value) {
    if !row["attachments"].is_array() {
        row["attachments"] = json!([]);
    }
    let list = row["attachments"].as_array_mut().unwrap();
    if list.len() < 12 {
        list.push(part);
    } else {
        row["truncated"] = json!(true);
    }
}

pub(super) fn media(row: &mut Value, blocks: &Value) {
    collect(row, blocks, false);
}

pub(super) fn mirror_media(row: &mut Value, blocks: &Value) {
    collect(row, blocks, true);
}

fn collect(row: &mut Value, blocks: &Value, mirror: bool) {
    let Some(items) = blocks.as_array() else {
        return;
    };
    if items.len() > 64 {
        row["truncated"] = json!(true);
    }
    for item in items.iter().take(64) {
        let block = if item["type"] == "content" {
            &item["content"]
        } else {
            item
        };
        // The CLI mirror also uses untyped {uri,mime_type} entries.
        // A URI is evidence of an attachment only, never a read capability.
        let link = mirror && block["uri"].as_str().is_some_and(|s| !s.trim().is_empty());
        if let Some(part) = attachment(block).or_else(|| link.then(|| json!({"unavailable":true})))
        {
            attach(row, part);
            if row["truncated"] == true
                && row["attachments"].as_array().is_some_and(|a| a.len() >= 12)
            {
                break;
            }
        }
    }
}

impl Metadata {
    // Only the main prompt has an attributable receipt. Notifications may
    // arrive during replay, steering or after the producing turn has ended.
    pub(super) fn begin_turn(&mut self, marker: &str) {
        let usage = self.usage.get_or_insert_with(|| json!({}));
        usage.as_object_mut().unwrap().remove("last_turn");
        usage["turn_ref"] = json!(marker);
        usage["turn_status"] = json!("pending");
    }
    pub(super) fn account(&mut self, v: &Value, receipt: bool) {
        let mut fields = json!({});
        if !receipt && let (Some(used), Some(size)) = (v["used"].as_u64(), v["size"].as_u64()) {
            fields = json!({"used":used,"size":size});
        }
        let mut tokens = json!({});
        for key in [
            "inputTokens",
            "outputTokens",
            "totalTokens",
            "cachedReadTokens",
            "cachedWriteTokens",
            "thoughtTokens",
        ] {
            if v[key].is_u64() {
                tokens[key] = v[key].clone();
            }
        }
        if receipt {
            fields = tokens;
        } else if !tokens.as_object().unwrap().is_empty() {
            fields["last_tokens"] = tokens;
        }
        if let (Some(amount), Some(currency)) =
            (v["cost"]["amount"].as_f64(), v["cost"]["currency"].as_str())
            && amount >= 0.0
            && currency.len() == 3
            && currency.bytes().all(|b| b.is_ascii_alphabetic())
        {
            fields[if receipt { "cost" } else { "last_cost" }] =
                json!({"amount":amount,"currency":currency});
        }
        let empty = fields.as_object().unwrap().is_empty();
        if !receipt && empty {
            return;
        }
        let usage = self.usage.get_or_insert_with(|| json!({}));
        if receipt {
            if empty {
                usage.as_object_mut().unwrap().remove("last_turn");
                usage["turn_status"] = json!("unreported");
            } else {
                usage["last_turn"] = fields;
                usage["turn_status"] = json!("reported");
            }
        } else {
            usage
                .as_object_mut()
                .unwrap()
                .extend(fields.as_object().unwrap().clone());
        }
    }
}
