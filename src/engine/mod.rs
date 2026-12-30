//! Guide: docs/architecture.md
use crate::wire::*;
use anyhow::{Context, Result, bail, ensure};
use serde::Serialize;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

pub mod agy;
pub mod claude;
pub mod codex;
mod compat;
pub mod decision;
pub mod files;
mod forms;
pub mod library;
pub mod live;
pub mod quota;
pub mod shared;
pub mod task;

#[derive(Clone)]
pub struct Config {
    pub project: PathBuf,
    pub codex: PathBuf,
    pub claude: PathBuf,
    pub agy: PathBuf,
    pub installations: std::sync::Arc<crate::platform::Installations>,
}
impl Config {
    pub async fn engine_report(&self, local: bool) -> Result<Value> {
        let items = self.installations.read(&self.agy, None).await?;
        Ok(Value::Object(
            items
                .iter()
                .map(|(id, e)| ((*id).into(), e.report(local)))
                .collect(),
        ))
    }
    pub async fn program(&self, name: &str) -> Result<PathBuf> {
        self.installations.program(&self.agy, name).await
    }
}
// All CLI launches, including catalog probes and local joins, get the same
// child environment. Never modify the environment of the running host.
fn engine_command(program: impl AsRef<std::ffi::OsStr>) -> tokio::process::Command {
    #[cfg(unix)]
    {
        let program = Path::new(program.as_ref());
        let mut command = tokio::process::Command::new(program);
        command.env("PATH", crate::platform::engine_path(Some(program)));
        command
    }
    #[cfg(windows)]
    tokio::process::Command::new(program)
}
// Match a short diagnostic only. A transport problem contacting a login
// server and a "log index" failure do not mean the user must sign in.
fn login_required(message: &str) -> bool {
    message
        .chars()
        .take(512)
        .collect::<String>()
        .to_ascii_lowercase()
        .split(['\n', '.', ';', '。', '；'])
        .any(login_diagnostic)
}

fn login_diagnostic(message: &str) -> bool {
    let words: Vec<_> = message
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '/')
        .filter(|word| !word.is_empty())
        .collect();
    // HTTP 407/511 challenges concern the network, not the CLI account.
    // Keep this exclusion local to a diagnostic, not the entire stderr stream.
    if words.contains(&"proxy")
        || message.contains("代理")
        || message.contains("不需要登录")
        || words.windows(2).any(|pair| {
            matches!(
                pair,
                [
                    "no" | "network",
                    "authentication" | "auth" | "login" | "sign" | "log"
                ] | ["required", "false"]
                    | ["access", "network"]
            )
        })
    {
        return false;
    }
    if ["未登录", "请登录", "请先登录", "需要登录", "请重新登录"]
        .iter()
        .any(|needle| message.contains(needle))
    {
        return true;
    }
    words.contains(&"unauthenticated")
        || words.windows(2).any(|pair| {
            matches!(
                pair,
                ["authentication" | "auth" | "login", "required"]
                    | ["not", "authenticated"]
                    | ["please", "login"]
            )
        })
        || words.windows(3).any(|phrase| {
            matches!(
                phrase,
                ["please", "log" | "sign", "in"]
                    | ["please", "run", "/login"]
                    | ["not", "logged" | "signed", "in"]
                    | ["sign" | "log", "in", "required"]
            )
        })
}

#[test]
fn login_diagnostics_distinguish_account_and_transport() {
    for message in [
        "Proxy Authentication Required",
        "Network Authentication Required",
        "No sign-in required",
        "Authentication required: false",
        "代理服务器需要登录",
        "不需要登录",
        "401",
        "Cannot reach /login",
        "Please run /login/check",
    ] {
        assert!(!login_required(message), "{message}");
    }
    for message in [
        "Please run `/login`",
        "Login required",
        "proxy unavailable\nNot signed in",
        "请先登录",
    ] {
        assert!(login_required(message), "{message}");
    }
}

fn spawn_engine(command: &mut tokio::process::Command) -> Result<tokio::process::Child> {
    use std::io::ErrorKind;
    match command.spawn() {
        Ok(child) => Ok(child),
        Err(e) if e.kind() == ErrorKind::PermissionDenied => bail!("HARNESS_DENIED"),
        // ENOENT can also mean an interpreter, loader or working directory
        // is missing. Only report a missing CLI if the program disappeared.
        Err(e)
            if e.kind() == ErrorKind::NotFound
                && !Path::new(command.as_std().get_program()).is_file() =>
        {
            bail!("HARNESS_UNAVAILABLE")
        }
        Err(_) => bail!("HARNESS_START_FAILED"),
    }
}

// Keep partial bytes across select! cancellation. Windows launchers may add
// empty CRLF lines or a UTF-8 BOM, but never skip non-JSON diagnostics.
async fn read_frame(
    reader: &mut (impl tokio::io::AsyncBufRead + Unpin),
    buf: &mut Vec<u8>,
    limit: usize,
) -> Result<Value> {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt};
    loop {
        ensure!(buf.len() <= limit, "ENGINE_OVERSIZE");
        let n = reader
            .take((limit + 1 - buf.len()) as u64)
            .read_until(b'\n', buf)
            .await?;
        ensure!(buf.len() <= limit, "ENGINE_OVERSIZE");
        ensure!(n > 0 || !buf.is_empty(), "ENGINE_EOF");
        ensure!(buf.last() == Some(&b'\n'), "ENGINE_TRUNCATED");
        let line = buf.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(buf);
        if !line.iter().all(u8::is_ascii_whitespace) {
            let value = serde_json::from_slice(line).context("ENGINE_INVALID_JSON")?;
            buf.clear();
            // Long-lived drivers should not retain a full attachment echo.
            if buf.capacity() > 8 << 20 {
                *buf = Vec::new();
            }
            return Ok(value);
        }
        buf.clear();
    }
}

pub fn check_project(path: &Path) -> Result<()> {
    ensure!(
        path.is_absolute()
            && crate::platform::canonical_project(path).is_ok_and(|p| p == path)
            && path.is_dir(),
        "PROJECT_UNAVAILABLE"
    );
    Ok(())
}
// Observations only. Never deserialize a saved transcript as a send option or grant.
#[derive(Default, Serialize, Clone)]
pub(super) struct EngineSettings {
    model: Option<String>,
    effort: Option<String>,
    reviewer: Option<String>,
    approval_policy: Option<String>,
    sandbox: Option<String>,
    permission_mode: Option<String>,
}
fn setting(value: &Value) -> Option<String> {
    value.as_str().filter(|s| identifier(s)).map(String::from)
}
// Display evidence only. Never expose the parent ID or use a hint to route a request.
#[derive(Clone, Copy, Serialize)]
struct ThreadOrigin {
    created_at: u64,
    forked: bool,
}
#[derive(Serialize)]
pub struct Info {
    #[serde(skip_serializing_if = "Option::is_none")]
    thread_origin: Option<ThreadOrigin>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project: Option<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_started_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    // The first prompt helps a second client find an unnamed managed task.
    // It never takes precedence over an engine title or a later rename.
    #[serde(skip_serializing_if = "Option::is_none")]
    message_preview: Option<String>,
    pub session: String,
    pub managed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thread_ref: Option<String>,
    pub engine: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub readonly_reason: Option<&'static str>,
    pub actions: Vec<&'static str>,
    pub state: String,
}
impl Info {
    // A terminal can keep its process and thread while changing cwd. The
    // scoped handle also has to be resolvable by the local claude-join CLI.
    pub fn project_session(&self, project: &Path) -> Result<String> {
        Ok(binding(
            self.engine,
            &self.session,
            project.to_str().context("PROJECT_UNAVAILABLE")?,
        ))
    }

    fn new(
        engine: &'static str,
        instance: &str,
        id: &str,
        actions: Vec<&'static str>,
        state: &str,
    ) -> Self {
        Self {
            project: None,
            title: None,
            message_preview: None,
            thread_origin: None,
            updated: None,
            turn_started_at: None,
            reply_at: None,
            session: binding(engine, instance, id),
            managed: false,
            thread_ref: Some(binding("ref", engine, id)),
            engine,
            readonly_reason: None,
            actions,
            state: state.into(),
        }
    }
}

// Managed engines can only replay events we retained. Keep the hot window small and
// charge evictions to a bounded scrollback, with a separate namespace for file offsets.
const MEMORY_BASE: u64 = 1 << 52;

// Managed readers share a cursor, but only a tool-detail request needs
// the native record. Never materialize all native outputs for a heartbeat.
enum Records<'a> {
    Summary,
    Call(&'a str),
    Replay,
}
pub(crate) struct TimelinePage<'a> {
    before: Option<u64>,
    records: Records<'a>,
}
impl<'a> TimelinePage<'a> {
    pub(crate) fn summary(before: Option<u64>) -> Self {
        Self {
            before,
            records: Records::Summary,
        }
    }
    pub(crate) fn request(op: &'a Op) -> Option<Self> {
        match op {
            Op::History { .. } => Some(Self::summary(None)),
            Op::Transcript { before, .. } => Some(Self::summary(*before)),
            Op::ToolDetail { before, call, .. } => Some(Self {
                before: *before,
                records: Records::Call(call),
            }),
            _ => None,
        }
    }

    fn row(&self, event: &mut Value) -> Value {
        if event["kind"] != "tool"
            || event.get("_native").is_none()
            || matches!(self.records, Records::Replay)
            || matches!(self.records, Records::Call(id) if event["id"]==id)
        {
            return event.clone();
        }
        // The single writer invalidates this fingerprint on merge. Its lifetime
        // is the row's, including across eviction from the hot window.
        if !event["record"].is_string() {
            event["record"] = json!(digest(serde_json::to_vec(&event["_native"]).unwrap()));
        }
        let row = event.as_object().unwrap();
        Value::Object(
            row.iter()
                .filter(|(k, _)| *k != "_native")
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect(),
        )
    }
}

#[derive(Default)]
pub(crate) struct Timeline {
    // Written once at dispatch, never inferred from the evictable message tail.
    turn_started_at: u64,
    // Independent of updates to the title, streaming text and tool rows.
    reply_at: Option<u64>,
    replying: bool,
    first_prompt: Option<String>,
    tail: Vec<Value>,
    older: std::collections::VecDeque<(Value, usize)>,
    // Only live, turn-scoped tools have an index. Imported history is immutable.
    tools: std::collections::HashMap<String, u64>,
    bytes: usize,
    first: u64,
    origin: Option<(library::Origin, u64)>,
}
impl Timeline {
    fn message_preview(&self, title: Option<&str>) -> Option<String> {
        if title.is_some() {
            return None;
        }
        self.first_prompt.clone()
    }

    fn finish_reply(&mut self, completed: bool) {
        if std::mem::take(&mut self.replying) && completed {
            self.reply_at = Some(now_millis());
        }
    }
    fn trim(&mut self) {
        while self.bytes > 4 * 1024 * 1024 || self.older.len() > 1024 {
            let position = self.first - self.older.len() as u64;
            let (row, size) = self.older.pop_front().unwrap();
            self.bytes -= size;
            if let Some(id) = row["id"].as_str()
                && self.tools.get(id) == Some(&position)
            {
                self.tools.remove(id);
            }
        }
    }
    fn tool_name(&self, id: &str) -> Option<&Value> {
        let &position = self.tools.get(id)?;
        let row = if position >= self.first {
            self.tail.get((position - self.first) as usize)?
        } else {
            let start = self.first - self.older.len() as u64;
            &self.older.get((position - start) as usize)?.0
        };
        row.get("name").filter(|s| s.is_string())
    }
    fn next_position(&self) -> u64 {
        self.first + self.tail.len() as u64
    }
    fn live_row(&mut self, position: u64) -> Option<&mut Value> {
        let index = usize::try_from(position.checked_sub(self.first)?).ok()?;
        self.tail.get_mut(index)
    }
    pub(crate) fn append(&mut self, event: Value) {
        // Store a bounded display hint once. Polling list must not scan a
        // transcript or start showing a different prompt after eviction.
        if self.first_prompt.is_none()
            && event["role"] == "user"
            && event["kind"] == "text"
            && let Some(text) = event["text"].as_str()
        {
            let text = files::title_preview(text.trim_start());
            let label = clean(text).split_whitespace().collect::<Vec<_>>().join(" ");
            if !label.is_empty() {
                self.first_prompt = Some(label.chars().take(44).collect());
            }
        }
        if event["role"] == "assistant" && event["text"].as_str().is_some_and(|s| !s.is_empty()) {
            self.replying = true;
        }
        let n = self.tail.len();
        if event["kind"] == "tool"
            && let Some(id) = event["id"].as_str()
        {
            if let Some(&position) = self.tools.get(id) {
                if position >= self.first {
                    merge_tool(&mut self.tail[(position - self.first) as usize], &event);
                    return;
                }
                let start = self.first - self.older.len() as u64;
                let (row, size) = &mut self.older[(position - start) as usize];
                merge_tool(row, &event);
                self.bytes -= *size;
                *size = serde_json::to_vec(row).unwrap().len();
                self.bytes += *size;
                self.trim();
                if self.tools.contains_key(id) {
                    return;
                }
                // The updated row itself exceeded the scrollback budget.
                // Keep the new observation even though its start was evicted.
            }
            self.tools.insert(id.to_owned(), self.first + n as u64);
        }
        self.import(event);
    }
    // Persisted events have already been paired by the archive reader.
    // They cannot complete the managed driver's current reply or tool.
    fn import(&mut self, event: Value) {
        if self.tail.len() == 128 {
            let evicted = self.tail.remove(0);
            let size = serde_json::to_vec(&evicted).unwrap().len();
            self.older.push_back((evicted, size));
            self.bytes += size;
            self.first += 1;
            self.trim();
        }
        self.tail.push(event);
    }
    pub(crate) fn view(
        &mut self,
        active: Option<String>,
        partial: bool,
        streaming: &str,
        page: TimelinePage,
    ) -> Result<Value> {
        let before = page.before;
        let start = self.first - self.older.len() as u64;
        let mut end = self.next_position();
        if let Some(at) = before {
            end = at.checked_sub(MEMORY_BASE).context("BAD_CURSOR")?;
            ensure!(end > start && end <= self.next_position(), "BAD_CURSOR");
        }
        let mut begin = start.max(end.saturating_sub(
            if streaming.is_empty() || before.is_some() {
                128
            } else {
                127
            },
        ));
        let mut rows: Vec<_> = self
            .older
            .iter_mut()
            .map(|(v, _)| v)
            .chain(&mut self.tail)
            .skip((begin - start) as usize)
            .take((end - begin) as usize)
            .enumerate()
            .map(|(i, v)| {
                let mut e = page.row(v);
                e["position"] = json!(MEMORY_BASE + begin + i as u64);
                e
            })
            .collect();
        // Keep an interruption with the preceding call on the older page.
        // Positions remain absolute, so the next cursor returns it once.
        if begin > start
            && rows
                .first()
                .is_some_and(|e| e["notice"] == "turn_aborted" && e["turn_boundary"] != true)
        {
            rows.remove(0);
            begin += 1;
        }
        if before.is_none() && !streaming.is_empty() {
            let mut e = text_event("assistant", streaming);
            e["streaming"] = json!(true);
            rows.push(e);
        }
        let cursor = if begin > start {
            Some(MEMORY_BASE + begin)
        } else if start == 0 {
            self.origin.as_ref().map(|(_, at)| *at)
        } else {
            None
        };
        // project_view computes the revision after file labels and grants.
        let mut view =
            json!({"active_turn":active,"partial":partial || begin > 0 || cursor.is_some()});
        view["events"] = Value::Array(rows);
        if before.is_none()
            && let Some(at) = self.reply_at
        {
            view["reply_at"] = json!(at);
        }
        view["before"] = json!(cursor);
        Ok(view)
    }
}
