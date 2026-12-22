//! Guide: docs/components/edge.md
//! The wire only accepts business operations. Native paths/roles/RPC are never supplied by peers.
use anyhow::{Result, ensure};
use clap::Subcommand;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{os::unix::fs::MetadataExt, path::Path};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt};

pub const MAX_REQUEST: u64 = 64 * 1024;
pub const MAX_REPLY: usize = 4 * 1024 * 1024;
pub const LOCAL: &str = "owner-local";

#[derive(Subcommand, Debug, Serialize, Deserialize, Clone)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Op {
    /// Enumerate live sessions in explicitly allowed projects.
    List,
    /// Return a normalized recent snapshot. Compare revision to poll for changes.
    History {
        session: String,
    },
    /// Return a new full snapshot or a short heartbeat after the prior cursor.
    Watch {
        session: String,
        #[arg(long)]
        since: Option<String>,
    },
    Models {
        session: String,
    },
    /// Choose the message ID before sending; reuse it only for identical input.
    Send {
        session: String,
        text: String,
        #[arg(long)]
        id: String,
        #[arg(long)]
        model: Option<String>,
    },
    /// Append to a specific active Codex turn.
    Steer {
        session: String,
        turn: String,
        text: String,
        #[arg(long)]
        id: String,
    },
    /// Ask a busy Claude peer to redirect immediately with a new instruction.
    Redirect {
        session: String,
        turn: String,
        text: String,
        #[arg(long)]
        id: String,
    },
    /// Interrupt only the observed active turn. Never terminates the CLI process.
    Interrupt {
        session: String,
        turn: String,
        #[arg(long)]
        id: String,
    },
    /// Query an earlier submission without resending it.
    Status {
        id: String,
    },
    /// Start a private Antigravity ACP child. Only use resume with a stopped session.
    New {
        #[arg(long)]
        resume: Option<String>,
    },
    Probe,
    Cancel {
        session: String,
    },
    Close {
        session: String,
    },
    /// Display host endpoint address. It does not confer access.
    Address,
    /// Authorize a verified owner endpoint for exactly one session.
    Grant {
        peer: String,
        session: String,
        #[arg(long)]
        write: bool,
        /// Also allow interruption of a specific turn. Off even for existing writers.
        #[serde(default)]
        #[arg(long, requires = "write")]
        interrupt: bool,
        #[arg(long, default_value_t = 3600)]
        seconds: u64,
    },
    Revoke {
        peer: String,
    },
    /// Same-UID control plane, never accepted on the network.
    Shutdown,
}

/// Serde's unit variants accept extra tagged fields. Check the serialized shape too.
pub fn decode(value: Value) -> Result<Op> {
    let op: Op = serde_json::from_value(value.clone())?;
    let shape = serde_json::to_value(&op)?;
    ensure!(
        value
            .as_object()
            .is_some_and(|o| o.keys().all(|k| shape.get(k).is_some())),
        "BAD_FIELD"
    );
    Ok(op)
}
impl Op {
    pub fn target(&self) -> Option<&str> {
        match self {
            Self::History { session }
            | Self::Watch { session, .. }
            | Self::Models { session }
            | Self::Send { session, .. }
            | Self::Steer { session, .. }
            | Self::Redirect { session, .. }
            | Self::Interrupt { session, .. }
            | Self::Cancel { session }
            | Self::Close { session } => Some(session),
            _ => None,
        }
    }
    pub fn command_id(&self) -> Option<&str> {
        match self {
            Self::Interrupt { id, .. } => Some(id),
            _ => self.message().map(|(id, _)| id),
        }
    }
    pub fn message(&self) -> Option<(&str, &str)> {
        match self {
            Self::Send { id, text, .. }
            | Self::Steer { id, text, .. }
            | Self::Redirect { id, text, .. } => Some((id, text)),
            _ => None,
        }
    }
    pub fn validate(&self) -> Result<()> {
        if let Self::Watch { since: Some(s), .. } = self {
            ensure!(
                s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()),
                "BAD_CURSOR"
            );
        }
        if let Some(id) = self.command_id() {
            ensure!(identifier(id), "BAD_INPUT");
        }
        if let Self::Interrupt { turn, .. } | Self::Redirect { turn, .. } = self {
            ensure!(identifier(turn), "BAD_INPUT");
        }
        if let Some((_, text)) = self.message() {
            ensure!(
                !text.trim().is_empty() && text.len() <= 32 * 1024,
                "BAD_INPUT"
            );
        }
        if let Self::Send { model: Some(m), .. } = self {
            ensure!(identifier(m), "BAD_MODEL")
        }
        if let Self::New { resume: Some(id) } = self {
            ensure!(identifier(id), "BAD_SESSION")
        }
        Ok(())
    }
}
fn identifier(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 160
        && s.bytes()
            .all(|x| x.is_ascii_alphanumeric() || b"-_.:/".contains(&x))
}
pub fn digest(data: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(data.as_ref()))
}
pub fn binding(family: &str, instance: &str, id: &str) -> String {
    format!("{family}-{}", &digest(format!("{instance}\0{id}"))[..32])
}
pub fn uid() -> Result<u32> {
    Ok(std::fs::metadata("/proc/self")?.uid())
}
pub fn process(pid: u32) -> Result<String> {
    ensure!(
        pid > 1 && std::fs::metadata(format!("/proc/{pid}"))?.uid() == uid()?,
        "WRONG_OWNER"
    );
    let s = std::fs::read_to_string(format!("/proc/{pid}/stat"))?;
    Ok(s.rsplit_once(')')
        .and_then(|(_, s)| s.split_whitespace().nth(19))
        .ok_or_else(|| anyhow::anyhow!("BAD_PID"))?
        .to_owned())
}
pub fn identity(pid: u32) -> Result<String> {
    Ok(format!(
        "{}:{pid}:{}",
        std::fs::read_to_string("/proc/sys/kernel/random/boot_id")?.trim(),
        process(pid)?
    ))
}
pub fn same_dir(p: &Value, project: &Path) -> bool {
    p.as_str().is_some_and(|s| Path::new(s) == project)
}
pub async fn line<R: AsyncBufRead + Unpin>(r: &mut R, cap: u64) -> Result<Value> {
    let mut buf = vec![];
    r.take(cap + 1).read_until(b'\n', &mut buf).await?;
    ensure!(
        buf.last() == Some(&b'\n') && buf.len() as u64 <= cap,
        "BAD_FRAME"
    );
    Ok(serde_json::from_slice(&buf)?)
}
pub fn snapshot(events: Vec<Value>, active: Option<String>, partial: bool) -> Value {
    let revision = digest(serde_json::to_vec(&(&events, &active, partial)).unwrap());
    json!({"events":events,"active_turn":active,"revision":revision,"partial":partial})
}
pub fn clean(s: &str) -> String {
    s.chars()
        .filter(|ch| !ch.is_control() || matches!(ch, '\n' | '\t'))
        .take(4096)
        .collect()
}
pub fn text_event(role: &str, s: &str) -> Value {
    json!({"kind":"text","role":role,"text":clean(s),"truncated":s.chars().count()>4096})
}
pub fn tool(id: &Value, name: &Value, status: &str) -> Value {
    if !id.is_string() {
        return json!({"kind":"tool","status":"unknown"});
    }
    json!({"kind":"tool","id":clean(id.as_str().unwrap()),"name":name.as_str().map(clean),"status":status})
}
/// Results can arrive before their tool starts. Never join by text or tool name.
pub fn push(rows: &mut Vec<Value>, event: Value) {
    if event["kind"] == "tool"
        && event["id"].is_string()
        && let Some(old) = rows
            .iter_mut()
            .rev()
            .find(|e| e["kind"] == "tool" && e["id"] == event["id"])
    {
        if old["name"].is_null() {
            old["name"] = event["name"].clone();
        }
        if matches!(old["status"].as_str(), Some("running" | "unknown")) {
            old["status"] = event["status"].clone();
        }
        return;
    }
    rows.push(event);
    if rows.len() > 128 {
        rows.remove(0);
    }
}
