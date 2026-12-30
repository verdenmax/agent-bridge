//! Guide: docs/components/edge.md
//! The wire only accepts business operations. Native paths/roles/RPC are never supplied by peers.
use anyhow::{Context, Result, ensure};
use clap::Subcommand;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
#[cfg(target_os = "linux")]
use std::os::unix::fs::MetadataExt;
use std::path::Path;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt};

pub const MAX_ATTACHMENTS: usize = 8;
pub const MAX_REQUEST: u64 = 64 * 1024;
pub const MAX_REPLY: usize = 4 * 1024 * 1024;
pub const LOCAL: &str = "owner-local";

// Never deserialized. Keep local presentation metadata separate from the
// native payload, and share large encoded images across the dispatch queue.
#[derive(Clone, Debug)]
pub struct PreparedPart {
    pub input: std::sync::Arc<Value>,
    pub file: Value,
}

#[derive(Subcommand, Debug, Serialize, Deserialize, Clone)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Op {
    /// Enumerate live sessions in explicitly allowed projects.
    List,
    /// Upload a chunk of a message attachment. The returned token is scoped to this grant.
    Upload {
        session: String,
        name: String,
        data: String,
        #[arg(long)]
        token: Option<String>,
        #[arg(long, default_value_t = 0)]
        #[serde(default)]
        offset: usize,
        #[arg(long)]
        #[serde(default)]
        finish: bool,
    },
    /// Discover global locations approved for this device.
    FileRoots,
    /// Browse one authorized directory, optionally filtered and ordered.
    Files {
        #[arg(long)]
        #[serde(skip_serializing_if = "Option::is_none")]
        sort: Option<String>,
        #[arg(long)]
        #[serde(skip_serializing_if = "Option::is_none")]
        query: Option<String>,
        #[arg(long, conflicts_with_all=["root","project"])]
        #[serde(skip_serializing_if = "Option::is_none")]
        session: Option<String>,
        #[arg(long, conflicts_with = "project")]
        #[serde(skip_serializing_if = "Option::is_none")]
        root: Option<String>,
        #[arg(long)]
        #[serde(skip_serializing_if = "Option::is_none")]
        project: Option<String>,
        #[arg(long)]
        folder: Option<String>,
        /// Resume after the last entry of a previous directory page.
        #[arg(long)]
        #[serde(skip_serializing_if = "Option::is_none")]
        after: Option<String>,
        /// Validate a previously listed, sorted directory before reusing its pages.
        #[arg(long, requires = "sort", conflicts_with = "after")]
        #[serde(skip_serializing_if = "Option::is_none")]
        listing_base: Option<String>,
    },
    /// Show a file in the local desktop file manager. Never opens the file itself.
    RevealFile {
        #[arg(long, conflicts_with_all=["root","project"])]
        #[serde(skip_serializing_if = "Option::is_none")]
        session: Option<String>,
        #[arg(long, conflicts_with = "project")]
        #[serde(skip_serializing_if = "Option::is_none")]
        root: Option<String>,
        #[arg(long)]
        #[serde(skip_serializing_if = "Option::is_none")]
        project: Option<String>,
        path: String,
    },
    /// Read a bounded text or image preview from the active project.
    ReadFile {
        #[arg(long, conflicts_with_all=["root","project"])]
        #[serde(skip_serializing_if = "Option::is_none")]
        session: Option<String>,
        #[arg(long, conflicts_with = "project")]
        #[serde(skip_serializing_if = "Option::is_none")]
        root: Option<String>,
        #[arg(long)]
        #[serde(skip_serializing_if = "Option::is_none")]
        project: Option<String>,
        path: String,
    },
    /// Read immutable content previously shown in an authorized conversation.
    Attachment {
        session: String,
        id: String,
        #[arg(long, default_value_t = 0)]
        #[serde(default)]
        offset: usize,
        /// Maximum bytes to return. Zero requests metadata only.
        #[arg(long)]
        #[serde(skip_serializing_if = "Option::is_none")]
        length: Option<usize>,
    },
    /// Download one version-checked chunk of a project file.
    FileChunk {
        #[arg(long, conflicts_with_all=["root","project"])]
        #[serde(skip_serializing_if = "Option::is_none")]
        session: Option<String>,
        #[arg(long, conflicts_with = "project")]
        #[serde(skip_serializing_if = "Option::is_none")]
        root: Option<String>,
        path: String,
        #[arg(long)]
        project: Option<String>,
        #[arg(long, default_value_t = 0)]
        #[serde(default)]
        offset: usize,
        #[arg(long)]
        version: Option<String>,
        /// Maximum bytes to return. Zero requests metadata only.
        #[arg(long)]
        #[serde(skip_serializing_if = "Option::is_none")]
        length: Option<usize>,
        /// Read a virtual stream from a pinned archive. Zero selects its JSON directory.
        #[arg(long)]
        #[serde(skip_serializing_if = "Option::is_none")]
        archive_entry: Option<usize>,
        /// Render this version of a Word document or presentation for viewing.
        #[arg(long, conflicts_with = "archive_entry")]
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        office_pdf: bool,
    },
    /// Subscribe to live Codex items or managed Antigravity replies.
    Stream {
        session: String,
        #[arg(long)]
        since: Option<String>,
    },
    /// Wait for an authorized decision, without reading its contents.
    Alerts {
        #[arg(long)]
        since: Option<String>,
    },
    /// Read a page from the full native tool record.
    ToolDetail {
        session: String,
        call: String,
        #[arg(long)]
        offset: Option<usize>,
        #[arg(long)]
        before: Option<u64>,
        #[serde(default)]
        #[arg(long)]
        raw: bool,
    },
    /// Answer a pending single-use permission request or question.
    Resolve {
        session: String,
        request: String,
        decision: String,
        #[serde(default)]
        #[arg(long = "answer")]
        answers: Vec<String>,
        #[arg(long)]
        id: String,
    },
    /// Invoke a supported engine operation without forwarding shell text.
    Control {
        session: String,
        command: String,
        #[arg(long)]
        argument: Option<String>,
        #[arg(long)]
        id: String,
    },
    /// Pin or unpin a visible conversation on this computer. No engine write.
    Pin {
        session: String,
        #[arg(long,action=clap::ArgAction::Set)]
        pinned: bool,
    },
    /// Read account quota for one harness without starting a turn.
    Quota {
        harness: String,
        /// Bypass an earlier observation, sharing any live probe already in flight.
        #[arg(long)]
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        refresh: bool,
    },
    /// Available engines, per-model effort options and project defaults.
    Catalog {
        /// Refresh access without probing engines or scanning projects.
        #[arg(long)]
        #[serde(default)]
        scope_only: bool,
        /// Ask for Codex models later if this workspace defaults to another engine.
        #[arg(long, conflicts_with_all = ["scope_only", "project"])]
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        defer_models: bool,
        /// Read Codex options for a new task without changing the defaults scope.
        #[arg(long, conflicts_with = "scope_only")]
        #[serde(skip_serializing_if = "Option::is_none")]
        project: Option<String>,
    },
    /// Set defaults for this authority. Omitted model/effort use the native defaults.
    Configure {
        harness: String,
        #[arg(long)]
        model: Option<String>,
        #[arg(long)]
        effort: Option<String>,
        /// Require the defaults revision returned by catalog for this workspace.
        #[arg(long)]
        #[serde(skip_serializing_if = "Option::is_none")]
        if_revision: Option<String>,
    },
    /// Allocate one task. Supply an idempotency key, then send to its session.
    Create {
        #[arg(long)]
        #[serde(skip_serializing_if = "Option::is_none")]
        project: Option<String>,
        #[arg(long)]
        fork: Option<String>,
        /// Attach an existing native conversation by its library key. Never a path.
        #[arg(long, conflicts_with_all = ["project", "fork", "harness", "model", "effort"])]
        #[serde(skip_serializing_if = "Option::is_none")]
        resume: Option<String>,
        #[arg(long)]
        id: String,
        #[arg(long)]
        harness: Option<String>,
        #[arg(long)]
        model: Option<String>,
        #[arg(long)]
        effort: Option<String>,
    },
    /// Search this account's local transcripts, most recent first.
    Library {
        /// Return local rows immediately and let the next poll collect ACP history.
        #[arg(long)]
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        defer_acp: bool,
        /// Direct subagent threads of this authorized thread_ref.
        #[arg(long)]
        parent: Option<String>,
        /// Order the whole result before pagination.
        #[arg(long)]
        sort: Option<String>,
        #[arg(long)]
        project: Option<String>,
        #[arg(long)]
        query: Option<String>,
        #[arg(long)]
        offset: Option<usize>,
    },
    /// Page through the user's messages without downloading responses or tool records.
    Outline {
        session: String,
        #[arg(long)]
        before: Option<u64>,
        #[arg(long)]
        query: Option<String>,
    },
    /// Verify a selected outline entry and read its transcript window.
    Around {
        session: String,
        target: String,
        #[arg(long)]
        before: Option<u64>,
    },
    /// Page backwards through a read-only transcript.
    Transcript {
        session: String,
        #[arg(long)]
        before: Option<u64>,
        /// Request event prefix reuse. Pass "0" for the initial page.
        #[arg(long)]
        #[serde(skip_serializing_if = "Option::is_none")]
        event_base: Option<String>,
        /// Preferred number of messages per file-backed log page (1–96).
        #[arg(long)]
        #[serde(skip_serializing_if = "Option::is_none")]
        tail_messages: Option<u8>,
    },
    /// Explicitly enable or disable workspace access for a paired device.
    Scope {
        #[arg(long)]
        file_mode: Option<String>,
        #[arg(long = "file-root")]
        #[serde(default)]
        file_roots: Vec<String>,
        #[arg(long)]
        #[serde(default)]
        hidden_files: bool,
        #[arg(long)]
        #[serde(default)]
        preview_only: bool,
        peer: String,
        /// Require the grant revision shown in this owner device snapshot.
        #[arg(long)]
        if_revision: Option<String>,
        /// Allow Codex permission presets on a trusted whole-machine grant.
        #[serde(default)]
        #[arg(long)]
        sandbox: bool,
        #[serde(default)]
        #[arg(long)]
        decide: bool,
        #[serde(default)]
        #[arg(long)]
        files: bool,
        #[arg(long)]
        workspace: bool,
    },
    /// Return a normalized recent snapshot. Compare revision to poll for changes.
    History {
        session: String,
    },
    /// Return a new full snapshot or a short heartbeat after the prior cursor.
    Watch {
        /// Exclude tentative text when a separate stream already provides it.
        #[serde(default)]
        #[arg(long)]
        settled: bool,
        session: String,
        #[arg(long)]
        since: Option<String>,
        #[arg(long)]
        #[serde(skip_serializing_if = "Option::is_none")]
        event_base: Option<String>,
        /// Preferred number of messages in the latest file-backed log page (1–96).
        #[arg(long)]
        #[serde(skip_serializing_if = "Option::is_none")]
        tail_messages: Option<u8>,
    },
    Models {
        session: String,
    },
    /// Choose the message ID before sending; reuse it only for identical input.
    Send {
        #[arg(long = "attachment")]
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        attachments: Vec<String>,
        #[arg(skip)]
        #[serde(skip)]
        parts: Vec<PreparedPart>,
        #[arg(long)]
        #[serde(skip_serializing_if = "Option::is_none")]
        reviewer: Option<String>,
        /// Explicit Codex preset. Unlike reviewer, also sets sandbox and approval policy.
        #[arg(long, conflicts_with = "reviewer")]
        #[serde(skip_serializing_if = "Option::is_none")]
        permission: Option<String>,
        #[arg(long)]
        #[serde(skip_serializing_if = "Option::is_none")]
        effort: Option<String>,
        session: String,
        text: String,
        #[arg(long)]
        id: String,
        #[arg(long)]
        model: Option<String>,
    },
    /// Append to a specific active Codex or supported ACP turn.
    Steer {
        #[arg(long = "attachment")]
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        attachments: Vec<String>,
        #[arg(skip)]
        #[serde(skip)]
        parts: Vec<PreparedPart>,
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
    /// Start a private Antigravity ACP child. Resume only stopped sessions. A known external writer returns WRITER_BUSY.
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
    /// Authorize a verified owner endpoint. Defaults to one read-only session.
    Grant {
        #[arg(long, conflicts_with_all=["session","machine"])]
        project: Option<String>,
        #[arg(long, conflicts_with = "session")]
        #[serde(default)]
        machine: bool,
        /// Explicit owner opt-in. Defaults to the bounded timeout.
        #[serde(default)]
        #[arg(long, conflicts_with = "seconds")]
        persistent: bool,
        peer: String,
        #[serde(default)]
        #[arg(long)]
        workspace: bool,
        #[serde(default)]
        #[arg(long)]
        decide: bool,
        #[serde(default)]
        #[arg(long)]
        files: bool,
        /// Omit only for a workspace grant with no single-session fallback.
        #[arg(required_unless_present_any = ["workspace","project","machine"])]
        session: Option<String>,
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
        /// Revoke only the grant shown in the original device list.
        #[arg(long)]
        if_revision: Option<String>,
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
            Self::Create { .. } => Some("@create"),
            Self::Files { session, .. }
            | Self::RevealFile { session, .. }
            | Self::ReadFile { session, .. }
            | Self::FileChunk { session, .. } => session.as_deref(),
            Self::Pin { session, .. }
            | Self::Upload { session, .. }
            | Self::Attachment { session, .. }
            | Self::ToolDetail { session, .. }
            | Self::Resolve { session, .. }
            | Self::Control { session, .. }
            | Self::Outline { session, .. }
            | Self::Around { session, .. }
            | Self::Transcript { session, .. }
            | Self::History { session }
            | Self::Stream { session, .. }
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
            Self::Control { id, .. }
            | Self::Resolve { id, .. }
            | Self::Interrupt { id, .. }
            | Self::Create { id, .. } => Some(id),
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
    pub fn attachments(&self) -> &[String] {
        match self {
            Self::Send { attachments, .. } | Self::Steer { attachments, .. } => attachments,
            _ => &[],
        }
    }
    pub fn parts(&self) -> &[PreparedPart] {
        match self {
            Self::Send { parts, .. } | Self::Steer { parts, .. } => parts,
            _ => &[],
        }
    }
    pub fn input(&self) -> Vec<Value> {
        let mut items: Vec<_> = self
            .parts()
            .iter()
            .map(|part| (*part.input).clone())
            .collect();
        if let Some((_, text)) = self.message()
            && !text.trim().is_empty()
        {
            items.push(json!({"type":"text","text":text}))
        }
        items
    }
    pub fn permission(&self) -> Option<&str> {
        if let Self::Send { permission, .. } = self {
            permission.as_deref()
        } else {
            None
        }
    }
    pub fn reviewer(&self) -> Option<&str> {
        if let Some(mode) = self.permission() {
            return Some(if mode == "auto_review" {
                "auto_review"
            } else {
                "user"
            });
        }
        if let Self::Send { reviewer, .. } = self {
            reviewer.as_deref()
        } else {
            None
        }
    }
    pub fn validate(&self) -> Result<()> {
        if let Self::Pin { session, .. } = self {
            ensure!(identifier(session), "BAD_SESSION");
        }
        if let Some(mode) = self.permission() {
            ensure!(
                matches!(mode, "user" | "auto_review" | "full_access")
                    && !matches!(
                        self,
                        Self::Send {
                            reviewer: Some(_),
                            ..
                        }
                    ),
                "BAD_PERMISSION"
            );
        }
        if let Some(review) = self.reviewer() {
            ensure!(matches!(review, "user" | "auto_review"), "BAD_REVIEWER");
        }
        if let Self::Alerts {
            since: Some(cursor),
        }
        | Self::Stream {
            since: Some(cursor),
            ..
        } = self
        {
            ensure!(cursor.len() <= 64, "BAD_CURSOR");
        }
        if let Self::Resolve {
            request,
            decision,
            answers,
            ..
        } = self
        {
            ensure!(
                identifier(request)
                    && matches!(decision.as_str(), "approve" | "deny" | "answer" | "cancel")
                    && answers.len() <= 32
                    && answers.iter().all(|s| s.len() <= 4096),
                "BAD_INPUT"
            );
        }
        if let Self::Control {
            session,
            command,
            argument,
            ..
        } = self
        {
            ensure!(
                (matches!(
                    command.as_str(),
                    "compact" | "rename" | "review" | "observe" | "detach"
                ) || (command == "mode" && session.starts_with("agy-")))
                    && argument.as_ref().is_none_or(|s| !s.trim().is_empty()
                        && s.len() <= 500
                        && !s.chars().any(char::is_control)),
                "BAD_INPUT"
            );
            ensure!(
                matches!(command.as_str(), "rename" | "mode") == argument.is_some(),
                "BAD_INPUT"
            );
        }
        if let Self::Send {
            effort: Some(s),
            model,
            ..
        } = self
        {
            ensure!(model.is_some() && identifier(s), "BAD_EFFORT");
        }
        if let Self::Create {
            resume: Some(key),
            project,
            fork,
            harness,
            model,
            effort,
            ..
        } = self
        {
            ensure!(
                key.starts_with("log-")
                    && identifier(key)
                    && project.is_none()
                    && fork.is_none()
                    && harness.is_none()
                    && model.is_none()
                    && effort.is_none(),
                "BAD_INPUT"
            );
        }
        if let Self::Library {
            parent,
            project,
            query,
            sort,
            ..
        } = self
        {
            ensure!(
                matches!(
                    sort.as_deref(),
                    None | Some("recent" | "oldest" | "title" | "project")
                ),
                "BAD_INPUT"
            );
            ensure!(
                parent
                    .as_ref()
                    .is_none_or(|s| s.starts_with("ref-") && identifier(s))
                    && project.as_ref().is_none_or(|s| s.len() <= 4096)
                    // Match the browser's maxlength, including non-ASCII titles.
                    && query.as_ref().is_none_or(|s| s.encode_utf16().count() <= 256),
                "BAD_INPUT"
            );
        }
        if let Self::Configure { model, effort, .. } | Self::Create { model, effort, .. } = self {
            ensure!(
                model.as_deref().is_none_or(|s| s.is_empty() || model_id(s)),
                "BAD_MODEL"
            );
            ensure!(
                effort
                    .as_deref()
                    .is_none_or(|s| s.is_empty() || identifier(s)),
                "BAD_EFFORT"
            );
        }
        if let Self::Watch {
            tail_messages: Some(n),
            ..
        }
        | Self::Transcript {
            tail_messages: Some(n),
            ..
        } = self
        {
            ensure!((1..=96).contains(n), "BAD_CURSOR");
        }
        if let Self::Watch {
            event_base: Some(base),
            ..
        }
        | Self::Transcript {
            event_base: Some(base),
            ..
        } = self
        {
            ensure!(base.len() <= 76, "BAD_CURSOR");
        }
        if let Self::Files {
            listing_base: Some(s),
            after,
            sort,
            ..
        } = self
        {
            ensure!(
                after.is_none()
                    && sort.is_some()
                    && s.len() == 64
                    && s.bytes().all(|b| b.is_ascii_hexdigit()),
                "BAD_CURSOR"
            );
        }
        if let Self::Outline { query: Some(q), .. } = self {
            ensure!(q.len() <= 512, "BAD_INPUT");
        }
        if let Self::Watch { since: Some(s), .. } | Self::Around { target: s, .. } = self {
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
                (!text.trim().is_empty() || !self.attachments().is_empty())
                    && self.attachments().len() <= MAX_ATTACHMENTS
                    && self.attachments().iter().all(|id| identifier(id))
                    && text.len() <= 32 * 1024,
                "BAD_INPUT"
            );
        }
        if let Self::Send { model: Some(m), .. } = self {
            ensure!(model_id(m), "BAD_MODEL")
        }
        if let Self::New { resume: Some(id) } = self {
            ensure!(identifier(id), "BAD_SESSION")
        }
        Ok(())
    }
}
// A model alias can include a context window, e.g. opus[1m]. Keep the
// command, attachment, turn and session identifier grammar separate.
pub(crate) fn model_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 160
        && !s.starts_with('-')
        && s.bytes()
            .all(|x| x.is_ascii_alphanumeric() || b"-_.:/[]".contains(&x))
}
pub(crate) fn identifier(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 160
        && s.bytes()
            .all(|x| x.is_ascii_alphanumeric() || b"-_.:/".contains(&x))
}
pub fn digest(data: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(data.as_ref()))
}

// Called only after authorization, projection and attachment issuance. Control
// state and pagination always travel fresh, even for a fully reusable page.
pub fn page_delta(page: &mut Value, base: &str, grant: &str, session: &str, before: Option<u64>) {
    let Some(events) = page.get_mut("events").and_then(Value::as_array_mut) else {
        return;
    };
    let stamp = |slice: &[Value]| {
        let hash = digest(serde_json::to_vec(&(grant, session, before, slice)).unwrap());
        format!("{}:{hash}", slice.len())
    };
    let version = stamp(events);
    let count = if base == version {
        events.len()
    } else {
        base.split_once(':')
            .and_then(|(n, _)| n.parse::<usize>().ok())
            .filter(|&n| n > 0 && n < events.len() && stamp(&events[..n]) == base)
            .unwrap_or(0)
    };
    if count > 0 {
        events.drain(..count);
        page["reused_events"] = json!(count);
    }
    page["event_version"] = json!(version);
    page["grant_revision"] = json!(digest(grant));
}
// Project identity remains authoritative for scoped grants and media metadata.
// Whole-machine readers can additionally match the engine's directory-independent reference.
pub struct PinIdentity {
    pub scoped: String,
    pub reference: String,
}
impl PinIdentity {
    pub fn new(project: &str, reference: &str) -> Self {
        Self {
            scoped: pin_key(project, reference),
            reference: reference.into(),
        }
    }
    pub fn matches(&self, keys: &std::collections::HashSet<String>) -> bool {
        keys.contains(&self.scoped) || keys.contains(&self.reference)
    }
}
pub fn pin_key(project: &str, reference: &str) -> String {
    binding("pin", project, reference)
}
pub fn binding(family: &str, instance: &str, id: &str) -> String {
    format!("{family}-{}", &digest(format!("{instance}\0{id}"))[..32])
}
#[cfg(target_os = "linux")]
pub fn uid() -> Result<u32> {
    Ok(std::fs::metadata("/proc/self")?.uid())
}
#[cfg(target_os = "linux")]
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
#[cfg(target_os = "linux")]
pub fn identity(pid: u32) -> Result<String> {
    Ok(format!(
        "{}:{pid}:{}",
        std::fs::read_to_string("/proc/sys/kernel/random/boot_id")?.trim(),
        process(pid)?
    ))
}
#[cfg(target_os = "macos")]
pub fn uid() -> Result<u32> {
    // SAFETY: geteuid has no preconditions.
    Ok(unsafe { libc::geteuid() })
}

#[cfg(target_os = "macos")]
pub fn mac_start(pid: u32) -> Result<std::time::Duration> {
    use std::mem::{MaybeUninit, size_of};
    ensure!((2..=i32::MAX as u32).contains(&pid), "BAD_PID");
    let mut storage = MaybeUninit::<libc::proc_bsdinfo>::uninit();
    let len = size_of::<libc::proc_bsdinfo>() as i32;
    // SAFETY: the buffer matches PROC_PIDTBSDINFO. A short read never gets used.
    let rc = unsafe {
        libc::proc_pidinfo(
            pid as i32,
            libc::PROC_PIDTBSDINFO,
            0,
            storage.as_mut_ptr().cast(),
            len,
        )
    };
    ensure!(rc == len, "BAD_PID");
    // SAFETY: the kernel returned the exact size of the requested structure.
    let info = unsafe { storage.assume_init() };
    ensure!(
        info.pbi_pid == pid && info.pbi_uid == uid()? && info.pbi_ruid == uid()?,
        "WRONG_OWNER"
    );
    ensure!(
        info.pbi_start_tvsec > 0 && info.pbi_start_tvusec < 1_000_000,
        "BAD_PID"
    );
    Ok(std::time::Duration::new(
        info.pbi_start_tvsec,
        (info.pbi_start_tvusec * 1000) as u32,
    ))
}

#[cfg(target_os = "macos")]
pub fn identity(pid: u32) -> Result<String> {
    Ok(format!("darwin:{pid}:{}", mac_start(pid)?.as_micros()))
}

// Match the spelling used by canonical_project without resolving links
// or accepting a new project before the host checks the caller's scope.
pub fn project_path(s: &str) -> &Path {
    #[cfg(windows)]
    let s = crate::platform::native_path(s);
    Path::new(s)
}
pub fn same_dir(p: &Value, project: &Path) -> bool {
    p.as_str().is_some_and(|s| project_path(s) == project)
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
// Native timestamps are immutable. Only managed, live events can use host receipt time.
pub fn stamped(mut event: Value, at: &Value, source: &str) -> Value {
    if at.as_u64().is_some_and(|n| n > 0)
        || at
            .as_str()
            .is_some_and(|s| s.len() <= 48 && s.starts_with(|c: char| c.is_ascii_digit()))
    {
        event["timestamp"] = at.clone();
        event["time_source"] = json!(source);
    }
    event
}
pub fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
pub fn received(event: Value) -> Value {
    stamped(event, &json!(now_millis()), "received")
}
pub fn text_event(role: &str, s: &str) -> Value {
    let mut v =
        json!({"kind":"text","role":role,"text":clean(s),"truncated":s.chars().count()>4096});
    if v["truncated"] == true {
        v["_text"] = json!(
            s.chars()
                .filter(|ch| !ch.is_control() || matches!(ch, '\n' | '\t'))
                .collect::<String>()
        );
    }
    v
}
pub fn tool(id: &Value, name: &Value, status: &str) -> Value {
    let name = name.as_str().map(clean);
    let Some(id) = id.as_str().filter(|id| !id.is_empty()) else {
        return json!({"kind":"tool","name":name,"status":"unknown"});
    };
    json!({"kind":"tool","id":clean(id),"name":name,"status":status})
}
/// Limit the view before it reaches any transport. Never expose credential fields.
fn scrub(v: &Value, depth: u8) -> Value {
    if depth > 120 {
        return json!("…");
    }
    match v {
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(k, v)| {
                    let name = k.to_ascii_lowercase().replace(['_', '-'], "");
                    // Inline tool output has a dedicated attachment reader.
                    // Keep its payload out of both previews and normal detail.
                    let media = v.is_string()
                        && matches!(name.as_str(), "data" | "blob")
                        && (map.contains_key("mimeType")
                            || map.contains_key("mime_type")
                            || matches!(
                                map.get("type").and_then(Value::as_str),
                                Some("image" | "audio" | "video")
                            ));
                    let hidden = media
                        || [
                            "token",
                            "password",
                            "apikey",
                            "auth",
                            "cookie",
                            "secret",
                            "privatekey",
                            "credential",
                            "headers",
                            "environment",
                        ]
                        .iter()
                        .any(|s| name.contains(s))
                        || name == "env";
                    (
                        clean(k),
                        if hidden {
                            json!("[已隐藏]")
                        } else {
                            scrub(v, depth + 1)
                        },
                    )
                })
                .collect(),
        ),
        Value::Array(list) => Value::Array(list.iter().map(|v| scrub(v, depth + 1)).collect()),
        Value::String(text)
            if depth < 8
                && text.trim_start().starts_with(['{', '['])
                && let Ok(nested) = serde_json::from_str::<Value>(text) =>
        {
            json!(scrub(&nested, depth + 1).to_string())
        }
        Value::String(text) => json!(
            text.lines()
                .map(|l| {
                    let lower = l.to_ascii_lowercase();
                    if [
                        "bearer ",
                        "api_key",
                        "apikey=",
                        "api-key",
                        "authorization:",
                        "secret=",
                        "password=",
                        "token=",
                        "private key",
                        "sk-ant-",
                        "sk-proj-",
                    ]
                    .iter()
                    .any(|s| lower.contains(s))
                    {
                        "[已隐藏]"
                    } else {
                        l
                    }
                })
                .collect::<Vec<_>>()
                .join("\n")
        ),
        _ => v.clone(),
    }
}
// A tool preview must never redirect a card to another file by stripping
// characters from its path. Leave unrelated tools and outputs untouched.
fn tool_paths<'a>(
    name: &Value,
    input: &'a Value,
    safe: &mut Value,
) -> Option<(Option<&'a str>, Vec<&'a str>)> {
    fn path<'a>(raw: &'a Value, shown: &mut Value, key: &str) -> Option<&'a str> {
        let value = shown.get_mut(key)?;
        if raw.get(key) != Some(&*value)
            || value
                .as_str()
                .is_some_and(|s| s.chars().any(char::is_control))
        {
            *value = json!("[已隐藏]");
            return None;
        }
        raw[key].as_str().filter(|s| {
            !s.is_empty()
                && s.len() <= 4096
                && s.encode_utf16().count() <= 2048
                && !s.contains("[已隐藏]")
        })
    }
    let mut paths = vec![];
    match name.as_str()? {
        "fileChange" => {
            let changes = safe.get_mut("changes")?.as_array_mut()?;
            for (index, change) in changes.iter_mut().take(12).enumerate() {
                if let Some(p) = path(&input["changes"][index], change, "path")
                    && !paths.contains(&p)
                {
                    paths.push(p);
                }
            }
        }
        "imageView" | "imageGeneration" => {
            let saved = path(input, safe, "savedPath");
            let original = path(input, safe, "path");
            paths.extend(if safe["savedPath"].is_null() || safe["savedPath"] == "" {
                original
            } else {
                saved
            });
        }
        "view_image" => paths.extend(path(input, safe, "path")),
        "NotebookEdit" => paths.extend(path(input, safe, "notebook_path")),
        "Read" | "Write" | "Edit" | "MultiEdit" => paths.extend(path(input, safe, "file_path")),
        _ => return None,
    }
    let cwd = path(input, safe, "cwd");
    if !safe["cwd"].is_null() && cwd.is_none() {
        return None;
    }
    let mut room = 4096 - cwd.map_or(0, str::len);
    paths.retain(|s| {
        if s.len() > room {
            return false;
        }
        room -= s.len();
        true
    });
    (!paths.is_empty()).then_some((cwd, paths))
}
pub fn detail(mut event: Value, key: &str, v: &Value) -> Value {
    if v.is_null() || v == "" || v.as_object().is_some_and(|m| m.is_empty()) {
        return event;
    }
    let mut safe = scrub(v, 0);
    let paths = if key == "input" {
        tool_paths(&event["name"], v, &mut safe)
    } else {
        None
    };
    let text = if let Some(s) = safe.as_str() {
        s.to_owned()
    } else {
        serde_json::to_string_pretty(&safe).unwrap_or_default()
    };
    let mut value = String::new();
    for ch in text
        .chars()
        .filter(|ch| !ch.is_control() || matches!(ch, '\n' | '\t'))
    {
        if value.len() + ch.len_utf8() > 4500 {
            if let Some((cwd, paths)) = paths {
                let files = paths.iter().map(|p| json!({"path":p})).collect::<Vec<_>>();
                event["_tool_paths"] = json!({"cwd":cwd, "attachments":files});
            }
            event["truncated"] = json!(true);
            break;
        }
        value.push(ch);
    }
    event[key] = json!(value);
    event
}
// Locations are independent of (possibly clipped) input. Missing updates keep
// the last list, an explicit empty list clears it. Apply the same grants at projection.
pub fn tool_locations(event: &mut Value, locations: &[Value]) {
    let mut files = Vec::new();
    let mut room = 4096;
    for item in locations.iter().take(12) {
        let Some(path) = item["path"].as_str() else {
            continue;
        };
        if path.len() > room
            || !std::path::Path::new(path).is_absolute()
            || path.encode_utf16().count() > 2048
            || path.chars().any(char::is_control)
            || path.contains("[已隐藏]")
            || scrub(&item["path"], 0) != path
            || files.iter().any(|f: &Value| f["path"] == path)
        {
            continue;
        }
        room -= path.len();
        let mut file = json!({"path":path});
        if let Some(line @ 1..=99_999_999) = item["line"].as_u64() {
            file["line"] = json!(line);
        }
        files.push(file);
    }
    event["_locations"] = json!({"attachments":files});
}

pub fn project_view(mut view: Value, details: bool, files: bool) -> Value {
    if let Some(events) = view["events"].as_array_mut() {
        // Expand recent text while preserving room for outstanding decisions and transport metadata.
        const TEXT_BUDGET: usize = 640 * 1024;
        let mut extra = TEXT_BUDGET;
        for event in events.iter_mut().rev().filter(|e| e["kind"] == "text") {
            if !details {
                event.as_object_mut().unwrap().remove("cwd");
                if let Some(files) = event.get_mut("attachments").and_then(Value::as_array_mut) {
                    for file in files.iter_mut().filter(|f| f["path"].is_string()) {
                        *file = json!({"unavailable":true});
                    }
                }
            }
            if let Some(Value::String(text)) = event.as_object_mut().and_then(|e| e.remove("_text"))
                && details
                && text.len() <= TEXT_BUDGET
            {
                // One record can alternate between its full and short forms as
                // newer replies consume the budget. Never identify hidden text
                // for peers restricted to the short form.
                event["text_revision"] = json!(blake3::hash(text.as_bytes()).to_hex().as_str());
                if text.len() <= extra {
                    let size = serde_json::to_vec(&text).unwrap().len();
                    if size > extra {
                        continue;
                    }
                    event["text"] = Value::String(text);
                    event["truncated"] = json!(false);
                    extra -= size;
                }
            }
        }
        for e in events.iter_mut().filter(|e| e["kind"] == "tool") {
            if let Some(obj) = e.as_object_mut() {
                if let Some(reference) = obj.remove("_agent_ref")
                    && details
                    && matches!(
                        obj.get("name").and_then(Value::as_str),
                        Some("spawn_agent" | "spawnAgent")
                    )
                    && obj.get("status").is_some_and(|v| v == "done")
                {
                    obj.insert("agent_ref".into(), reference);
                }
                if let Some(raw) = obj.remove("_native")
                    && details
                    && !obj.contains_key("record")
                {
                    obj.insert(
                        "record".into(),
                        json!(digest(serde_json::to_vec(&raw).unwrap())),
                    );
                }
                let locations = obj
                    .remove("_locations")
                    .filter(|v| v["attachments"][0].is_object());
                if let Some(mut hints) = locations.or(obj.remove("_tool_paths"))
                    && details
                    && files
                {
                    if hints["cwd"].is_string() {
                        obj.insert("cwd".into(), hints["cwd"].take());
                    }
                    if let Some(existing) = obj.get_mut("attachments").and_then(Value::as_array_mut)
                    {
                        existing.append(hints["attachments"].as_array_mut().unwrap());
                    } else {
                        obj.insert("attachments".into(), hints["attachments"].take());
                    }
                }
                if !details {
                    obj.retain(|k, _| {
                        matches!(
                            k.as_str(),
                            "kind"
                                | "id"
                                | "name"
                                | "status"
                                | "position"
                                | "turn"
                                | "turn_boundary"
                                | "timestamp"
                                | "time_source"
                        )
                    });
                }
            }
        }
        view["revision"] = json!(digest(
            serde_json::to_vec(&(&view["events"], &view["active_turn"], &view["partial"])).unwrap()
        ));
    }
    view
}
pub fn native(mut event: Value, source: &Value) -> Value {
    event["_native"] = json!([source]);
    event
}
pub fn tool_page(view: &Value, call: &str, offset: usize, raw: bool) -> Result<Value> {
    let record = &view["events"]
        .as_array()
        .and_then(|list| list.iter().find(|v| v["kind"] == "tool" && v["id"] == call))
        .ok_or_else(|| anyhow::anyhow!("NO_HISTORY"))?["_native"];
    ensure!(!record.is_null(), "NO_HISTORY");
    let text = if raw {
        serde_json::to_string_pretty(record)?
    } else {
        serde_json::to_string_pretty(&scrub(record, 0))?
    };
    ensure!(text.is_char_boundary(offset), "BAD_CURSOR");
    let mut end = (offset + 32768).min(text.len());
    while !text.is_char_boundary(end) {
        end -= 1
    }
    Ok(
        json!({"text":&text[offset..end],"next":(end<text.len()).then_some(end),"revision":digest(&text)}),
    )
}
/// The caller has matched a tool ID. Output-only updates carry no new status.
pub fn merge_tool(old: &mut Value, event: &Value) {
    if let Some(extra) = event["_native"].as_array() {
        old.as_object_mut().unwrap().remove("record");
        if !old["_native"].is_array() {
            old["_native"] = json!([])
        }
        old["_native"]
            .as_array_mut()
            .unwrap()
            .extend(extra.iter().cloned());
    }
    if !event["input"].is_null() {
        if !event["_tool_paths"].is_null()
            && (old["name"].is_null() || old["name"] == event["name"])
        {
            old["_tool_paths"] = event["_tool_paths"].clone();
        } else {
            old.as_object_mut().unwrap().remove("_tool_paths");
        }
    }
    for key in [
        "input",
        "output",
        "meta",
        "truncated",
        "attachments",
        "_agent_ref",
        "_locations",
    ] {
        if !event[key].is_null() {
            old[key] = event[key].clone();
        }
    }
    if old["name"].is_null() {
        old["name"] = event["name"].clone();
    }
    if matches!(old["status"].as_str(), Some("running" | "unknown")) && event["status"] != "unknown"
    {
        old["status"] = event["status"].clone();
    }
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
        merge_tool(old, &event);
        return;
    }
    rows.push(event);
    if rows.len() > 128 {
        rows.remove(0);
    }
}

// Index only the already projected page. Tool payloads, hidden text and attachment
// tokens never enter the directory. Re-read the same window to resolve a target.
pub fn navigation(
    mut page: Value,
    grant: &str,
    session: &str,
    before: Option<u64>,
    query: Option<&str>,
    target: Option<&str>,
) -> Result<Value> {
    let events = page["events"].as_array().context("NO_HISTORY")?;
    let query = query.unwrap_or_default().trim().to_lowercase();
    let mut items = Vec::new();
    for (index, e) in events.iter().enumerate() {
        if e["role"] != "user"
            || e["kind"] == "tool"
            || e["streaming"] == true
            || e["delivery"] == "rejected"
        {
            continue;
        }
        let text = e["text"].as_str().unwrap_or_default().trim();
        let attachments = e["attachments"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        if text.is_empty() && attachments.is_empty() {
            continue;
        }
        let start = if query.is_empty() {
            0
        } else {
            let folded = text.to_lowercase();
            let Some(at) = folded.find(&query) else {
                continue;
            };
            folded[..at].chars().count().saturating_sub(42)
        };
        let fallback = e["position"].is_null().then_some((before, index));
        let revision = e.get("text_revision").unwrap_or(&e["text"]);
        let key = digest(serde_json::to_vec(&(
            grant,
            session,
            &e["position"],
            fallback,
            &e["timestamp"],
            revision,
            attachments,
        ))?);
        if let Some(target) = target {
            if target == key {
                return Ok(
                    json!({"events":page["events"].take(),"before":page["before"],"index":index}),
                );
            }
            continue;
        }
        let mut chars = text.chars().skip(start);
        let excerpt: String = chars
            .by_ref()
            .take(200.max(query.chars().count() + 64))
            .collect();
        let images = attachments
            .iter()
            .filter(|v| v["mime"].as_str().is_some_and(|s| s.starts_with("image/")))
            .count();
        items.push(
            json!({"position":e["position"],"index":index,"target":key,"text":excerpt,
            "clipped":chars.next().is_some()||e["truncated"]==true,"prefix":start>0,
            "timestamp":e["timestamp"],"attachments":attachments.len(),"images":images}),
        );
    }
    ensure!(target.is_none(), "STALE_BINDING");
    Ok(json!({"items":items,"before":page["before"],"partial":page["partial"]==true}))
}
