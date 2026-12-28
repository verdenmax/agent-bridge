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

    pub fn filter(&self, instance: &str, actions: &mut Vec<&str>) {
        let missing = self.0.lock().unwrap();
        if missing.instance != instance || missing.methods.is_empty() {
            return;
        }
        let has = |key: &str| !missing.methods.contains(key);
        actions.retain(|action| {
            let method = match *action {
                "models" => return has("model/list"),
                "send_with_model" => {
                    return has("thread/resume") && has("turn/start") && has("model/list");
                }
                "send" => "turn/start",
                "steer" => "turn/steer",
                "interrupt" => "turn/interrupt",
                "observe" => "thread/resume",
                "compact" => "thread/compact/start",
                "review" => "review/start",
                "rename" => "thread/name/set",
                _ => return true,
            };
            has("thread/resume")
                && has(method)
                && (!matches!(*action, "steer" | "interrupt") || has("thread/turns/list"))
        });
    }
}
