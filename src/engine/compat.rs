//! Guide: docs/architecture.md
//! Wire contracts for the current connection. Product versions are diagnostics.
//! Identity, consent and task state are checked separately at dispatch.
use super::*;

pub(super) struct Acp {
    pub name: Option<String>,
    pub version: Option<String>,
    pub load: bool,
    pub list: bool,
    pub resume: bool,
    pub fork: bool,
    pub images: bool,
    pub steer: bool,
}

impl Acp {
    pub fn negotiate(reply: &Value) -> Result<Self> {
        ensure!(
            reply.is_object() && reply["protocolVersion"].is_u64(),
            "AGY_INVALID_RESPONSE"
        );
        ensure!(reply["protocolVersion"] == 1, "AGY_UNSUPPORTED_PROTOCOL");
        let caps = &reply["agentCapabilities"];
        ensure!(caps.is_object(), "AGY_INVALID_RESPONSE");
        let sessions = &caps["sessionCapabilities"];
        let info = &reply["agentInfo"];
        // ACP v1 has no steering bit. Concurrent prompts are documented for
        // Google's ACP profile only. Never test this by sending a second turn.
        let google = &caps["_meta"]["antigravity"];
        let steer = info["name"] == "Antigravity ACP Server"
            && google.is_object()
            && google.get("steer").is_none_or(|v| v == true);
        Ok(Self {
            name: info["name"].as_str().map(str::to_owned),
            version: info["version"].as_str().map(str::to_owned),
            load: caps["loadSession"] == true || sessions["load"].is_object(),
            list: sessions["list"].is_object(),
            resume: sessions["resume"].is_object(),
            fork: sessions["fork"].is_object(),
            images: caps["promptCapabilities"]["image"] == true,
            steer,
        })
    }

    pub fn history(&self) -> bool {
        self.load && self.list
    }
}

/// App-server has no exhaustive server method list. Both transports must
/// complete the same initialize exchange before accepting a thread identity.
pub(super) fn codex(reply: &Value) -> Result<&str> {
    reply["userAgent"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .context("INVALID_RESPONSE")
}

/// Learn only from an explicit JSON-RPC method-not-found on a matched request.
/// No trial writes, no inferences from timeouts, model errors or permission denials.
/// Each Host connects to one local shared daemon. Restarting it resets evidence.
#[derive(Default, Clone)]
pub(super) struct Methods(std::sync::Arc<std::sync::Mutex<Missing>>);

#[derive(Default)]
struct Missing {
    instance: String,
    methods: std::collections::HashSet<String>,
}

impl Methods {
    pub fn reject(&self, instance: &str, method: &str) {
        let mut missing = self.0.lock().unwrap();
        if missing.instance != instance {
            missing.instance = instance.to_owned();
            missing.methods.clear();
        }
        missing.methods.insert(method.to_owned());
    }

    pub fn allows(&self, instance: &str, method: &str) -> bool {
        let missing = self.0.lock().unwrap();
        missing.instance != instance || !missing.methods.contains(method)
    }

    pub fn filter(&self, instance: &str, actions: &mut Vec<&str>, recovering: bool) {
        let missing = self.0.lock().unwrap();
        if missing.instance != instance || missing.methods.is_empty() {
            return;
        }
        let has = |key: &str| !missing.methods.contains(key);
        actions.retain(|action| {
            let method = match *action {
                "models" => return has("model/list"),
                "observe" => return has("thread/resume"),
                "send_with_model" if !has("model/list") => return false,
                "send" | "send_with_model" => "turn/start",
                "steer" => "turn/steer",
                "interrupt" => "turn/interrupt",
                "compact" => "thread/compact/start",
                "review" => "review/start",
                "rename" => "thread/name/set",
                _ => return true,
            };
            // All writes from systemError need positive evidence that the last
            // turn ended. Ordinary idle writes do not depend on that method.
            let needs_turn = recovering || matches!(*action, "steer" | "interrupt");
            has("thread/resume") && has(method) && (!needs_turn || has("thread/turns/list"))
        });
    }
}

// Hash on negotiation, not on each history poll. The watch response needs
// only this change signal, never a copy of the full model catalog.
pub(super) fn model_revision(rows: &[Value]) -> String {
    digest(serde_json::to_vec(rows).expect("JSON model options"))
}

// The SDK can end a run with a startup failure even before initialize
// receives an ACK. Never infer authentication from a normal reply's text.
pub(super) fn claude_login_result(frame: &Value) -> bool {
    match frame["subtype"].as_str() {
        Some("error_during_execution") => match frame["startup_failure_reason"].as_str() {
            Some(reason) => matches!(reason, "org_signin_ended" | "gateway_signin_required"),
            None => frame["errors"]
                .as_array()
                .into_iter()
                .flatten()
                .take(8)
                .filter_map(Value::as_str)
                .any(login_required),
        },
        Some("success") if frame["is_error"] == true => {
            frame["api_error_status"] == 401
                || (frame["api_error_status"].is_null()
                    && frame["result"].as_str().is_some_and(login_required))
        }
        _ => false,
    }
}

/// Match only the one pending SDK request. Never retain account, MCP or other
/// private initialization fields. An absent catalog leaves the cold aliases.
pub(super) fn claude(reply: &Value, id: &str) -> Result<Option<Vec<Value>>> {
    if reply["type"] == "result" && claude_login_result(reply) {
        bail!("CLAUDE_AUTH_REQUIRED");
    }
    let response = &reply["response"];
    ensure!(
        reply["type"] == "control_response" && response["request_id"] == id,
        "CLAUDE_UNSUPPORTED_PROTOCOL"
    );
    if response["subtype"] == "error" {
        if response["error"].as_str().is_some_and(login_required) {
            bail!("CLAUDE_AUTH_REQUIRED");
        }
        bail!("CLAUDE_INIT_FAILED");
    }
    ensure!(
        response["subtype"] == "success" && response["response"].is_object(),
        "CLAUDE_UNSUPPORTED_PROTOCOL"
    );
    let Some(models) = response["response"].get("models") else {
        return Ok(None);
    };
    let mut options = Vec::new();
    for row in models.as_array().context("CLAUDE_UNSUPPORTED_PROTOCOL")? {
        let Some(id) = row["value"]
            .as_str()
            .filter(|id| *id != "default" && model_id(id))
        else {
            continue;
        };
        if options.len() >= 256 {
            break;
        }
        if options.iter().any(|m: &Value| m["id"] == id) {
            continue;
        }
        let mut efforts = Vec::new();
        for effort in row["supportedEffortLevels"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .filter(|e| {
                row["supportsEffort"] != false
                    && matches!(*e, "low" | "medium" | "high" | "xhigh" | "max")
            })
        {
            if !efforts.contains(&effort) {
                efforts.push(effort);
            }
        }
        options.push(json!({"id":id,"efforts":efforts}));
    }
    Ok(Some(options))
}
