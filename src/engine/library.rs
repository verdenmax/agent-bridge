//! Guide: docs/components/tasks.md
//! Files are discovered by the host. A caller can never supply a path to open.
mod rollout;
use super::*;
use crate::platform::{self, Stamp, checked, file_stamp, path_stamp};
use rollout::Log;
use std::{
    collections::{BTreeSet, HashMap, HashSet},
    fs::{self, File},
    io::{BufRead, BufReader, Read, Seek, SeekFrom},
    path::Path,
    sync::{Arc, Weak},
    time::{Duration, Instant},
};
use tokio::sync::Mutex;
const INDEX_TTL: Duration = Duration::from_secs(15);
const BLOCK: u64 = 4 * 1024 * 1024;
const RECORD_LIMIT: u64 = 3 * BLOCK;
const LIFECYCLE_BLOCKS: u64 = 8;
#[derive(Clone)]
struct Entry {
    summary: Summary,
    inherited: Option<u64>,
    base: Option<Arc<rollout::Bookmark>>,
    path: PathBuf,
    version: Stamp,
    scanned_recent: bool,
    prefix: Arc<rollout::Prefix>,
}
impl Entry {
    fn same_source(&self, other: &Self) -> bool {
        self.engine == other.engine
            && self.native == other.native
            && self.project == other.project
            && self.subagent == other.subagent
            && self.parent == other.parent
            && self.inherited == other.inherited
            && self.base.as_deref().map(rollout::Bookmark::identity)
                == other.base.as_deref().map(rollout::Bookmark::identity)
    }
    fn inherit(&mut self, previous: &Self) {
        self.summary.key.clone_from(&previous.key);
        self.base.clone_from(&previous.base);
    }
    fn same_file(&self, other: &Self) -> bool {
        self.version.dev == other.version.dev
            && self.version.ino == other.version.ino
            && self.same_source(other)
    }

    // A materialized Codex log keeps its previous key only after the index
    // has verified every byte of the original compressed transcript.
    fn current(&self, entries: &Entries) -> Result<Self> {
        // A native archive move preserves file identity. A format change
        // retains this key only after the index has verified its contents.
        let row = entries
            .get(&self.path)
            .or_else(|| entries.values().find(|e| e.key == self.key))
            .context("CORRUPT_HISTORY")?;
        ensure!(
            row.key == self.key && row.same_source(self),
            "STALE_BINDING"
        );
        Ok(row.clone())
    }
}
impl std::ops::Deref for Entry {
    type Target = Summary;
    fn deref(&self) -> &Summary {
        &self.summary
    }
}
#[derive(Clone)]
struct Summary {
    reference: String,
    key: String,
    native: String,
    subagent: bool,
    parent: Option<String>,
    turn: ObservedTurn,
    project: String,
    engine: &'static str,
    title: String,
    native_name: Option<NativeName>,
    thread_origin: Option<ThreadOrigin>,
    stamp: u64,
    can_fork: bool,
    archived: bool,
}
// A Desktop transcript is an observation, never an app-server binding or a turn handle.
fn recent(stamp: u64) -> bool {
    let Ok(now) = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) else {
        return false;
    };
    (now.as_millis() as u64)
        .checked_sub(stamp)
        .is_some_and(|age| age < 120_000)
}
#[derive(Clone, PartialEq)]
struct ReplyReceipt {
    at: u64,
    reference: Option<String>,
}
#[derive(Clone, PartialEq)]
enum ObservedTurn {
    Unknown,
    Running { at: Option<u64> },
    Completed(Option<ReplyReceipt>),
    Stopped(Option<ReplyReceipt>),
}
impl ObservedTurn {
    fn receipt(&self) -> Option<&ReplyReceipt> {
        match self {
            Self::Completed(reply) | Self::Stopped(reply) => reply.as_ref(),
            _ => None,
        }
    }
}
// The index can lag an accepted rename. A new line for another thread
// must not overwrite the acknowledged value with our own old name.
#[derive(Clone, PartialEq, Eq)]
struct NativeName {
    edits: usize,
    text: String,
}
impl Summary {
    // A metadata-only log must not rename a live task to a display placeholder.
    fn known_title(&self) -> Option<&str> {
        self.native_name
            .as_ref()
            .map(|n| n.text.as_str())
            .or_else(|| (!self.title.is_empty()).then_some(self.title.as_str()))
    }
    fn title(&self) -> &str {
        self.known_title().unwrap_or("未命名任务")
    }
    fn acp(row: &agy::saved::Saved) -> Self {
        Self {
            key: row.key.clone(),
            native: row.id.clone(),
            reference: binding("ref", "antigravity", &row.id),
            engine: "antigravity",
            project: row.project.to_string_lossy().into_owned(),
            title: row.title.clone(),
            native_name: None,
            thread_origin: None,
            turn: ObservedTurn::Unknown,
            parent: None,
            subagent: false,
            stamp: row.stamp,
            can_fork: row.fork,
            archived: false,
        }
    }
    fn resumable(&self) -> bool {
        !self.archived
            && !self.subagent
            && uuid::Uuid::parse_str(&self.native).is_ok()
            && Path::new(&self.project).is_absolute()
    }
    fn forkable(&self, cfg: &Config, machine: bool, writable: bool) -> bool {
        self.can_fork
            && writable
            && self.resumable()
            && (self.engine == "codex" || !self.desktop_running())
            && (machine || Path::new(&self.project) == cfg.project)
    }
    fn describe(&self, cfg: &Config, machine: bool, writable: bool, pinned: bool) -> Value {
        let local = Path::new(&self.project) == cfg.project;
        let mut row = json!({
            "engine": self.engine, "project": self.project, "session": self.key,
            "thread_ref": self.reference, "title": self.title(),
            "desktop_running": self.desktop_running(), "subagent": self.subagent,
            "updated": self.stamp, "state": "history", "actions": ["transcript"],
            "can_fork": self.forkable(cfg, machine, writable),
            "can_resume": self.resumable(), "same_project": local, "pinned": pinned,
            "can_pin": writable && !self.subagent && (machine || local)
        });
        if self.known_title().is_none() {
            row["untitled"] = json!(true);
        }
        if let Some(origin) = self.thread_origin {
            row["thread_origin"] = json!(origin);
        }
        if self.archived {
            row["archived"] = json!(true);
        }
        if let Some(at) = self.turn_start()
            && self.desktop_running()
        {
            row["turn_started_at"] = json!(at);
        }
        if self.subagent {
            row["agent_status"] = json!(self.agent_status());
        } else {
            self.reply(&mut row);
        }
        row
    }
    fn agent_status(&self) -> &'static str {
        match self.turn {
            ObservedTurn::Running { .. } if recent(self.stamp) => "running",
            ObservedTurn::Completed(_) => "completed",
            ObservedTurn::Stopped(_) => "stopped",
            _ => "unknown",
        }
    }

    fn pin(&self) -> PinIdentity {
        PinIdentity::new(&self.project, &self.reference)
    }
    fn reply(&self, view: &mut Value) {
        if let Some(reply) = self.turn.receipt() {
            view["reply_at"] = json!(reply.at);
            if let Some(key) = &reply.reference {
                view["reply_ref"] = json!(key);
            }
        }
    }
    fn turn_start(&self) -> Option<u64> {
        match self.turn {
            ObservedTurn::Running { at } => at,
            _ => None,
        }
    }
    fn desktop_running(&self) -> bool {
        !self.subagent && matches!(self.turn, ObservedTurn::Running { .. }) && recent(self.stamp)
    }
}
fn event_time(v: &Value) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(v.as_str()?)
        .ok()
        .map(|d| d.timestamp_millis())
}
// Metadata writes (including renames) can follow a completed turn. Only the
// native event carries its time. Never advance a receipt from a file mtime.
fn completed(event: &Value) -> ObservedTurn {
    let payload = &event["payload"];
    let silent = payload
        .get("last_agent_message")
        .is_some_and(|text| text.as_str().is_none_or(str::is_empty));
    let at = event_time(&event["timestamp"])
        .filter(|_| !silent)
        .and_then(|t| t.try_into().ok());
    ObservedTurn::Completed(at.map(|at| ReplyReceipt {
        at,
        reference: codex::reply_ref(&payload["turn_id"]),
    }))
}
fn claude_turn(mut file: File, size: u64, native: &str) -> Result<ObservedTurn> {
    let start = size.saturating_sub(64 * 1024);
    file.seek(SeekFrom::Start(start))?;
    let mut reader = BufReader::new(file.take(size - start));
    if start > 0 {
        reader.skip_until(b'\n')?;
    }
    let mut tail = Vec::new();
    reader.read_to_end(&mut tail)?;
    Ok(claude_completion(&tail, size, native).map_or(ObservedTurn::Unknown, |(_, turn)| turn))
}
// Keep byte offsets exact, including the terminator and an incomplete final
// record. Long tool results need a byte search, not a predicate per byte.
fn newest_lines(mut bytes: &[u8]) -> impl Iterator<Item = &[u8]> {
    std::iter::from_fn(move || {
        let last = bytes.len().checked_sub(1)?;
        let start = memchr::memrchr(b'\n', &bytes[..last]).map_or(0, |i| i + 1);
        let (rest, line) = bytes.split_at(start);
        bytes = rest;
        Some(line)
    })
}
// An end_turn attests to the prefix ending on its own complete line,
// never to later partial output, metadata, or another thread's turn.
fn claude_completion(tail: &[u8], size: u64, native: &str) -> Option<(u64, ObservedTurn)> {
    let mut cursor = size;
    for line in newest_lines(tail) {
        let end = cursor;
        cursor -= line.len() as u64;
        if !line.ends_with(b"\n") {
            continue;
        }
        let Ok(v) = serde_json::from_slice::<Value>(line) else {
            continue;
        };
        if v["sessionId"] != native || v["isSidechain"] == true {
            continue;
        }
        if v["type"] == "assistant" && v["message"]["stop_reason"] == "end_turn" {
            return Some((end, completed(&v)));
        }
    }
    None
}
fn observed_turn(
    mut file: Log,
    fork_time: Option<i64>,
    inherited: Option<u64>,
    fresh: bool,
) -> Result<ObservedTurn> {
    // Never use an inherited turn as evidence of a worker's own activity.
    // Bound indexing work even when the prefix spans a large parent log.
    let size = file.len;
    let block = if fresh { BLOCK } else { 64 * 1024 };
    let mut floor = 0;
    let mut since = fork_time;
    if let Some(n) = inherited {
        floor = file.prefix_len(size.min(block), n)?;
        if floor < block || floor == size {
            since = None;
        } else if since.is_none() {
            return Ok(ObservedTurn::Unknown);
        } else {
            // The ordinal exceeds our scan budget. Use complete timestamped lines.
            floor = 0;
        }
    }
    // Tool-heavy turns can span several normal transcript pages. Scan in
    // bounded chunks and overlap only the split line at the boundary.
    let mut end = size;
    let mut latest = ObservedTurn::Unknown;
    // Most completed turns end in the last few KiB. A miss must still use
    // the original full scan budget (including its split-line handling).
    if fresh && end - floor > 64 * 1024 {
        let mut tail = Vec::new();
        file.append(end - 64 * 1024, end, &mut tail)?;
        if scan_lifecycle(&tail, false, since, &mut latest) {
            return Ok(latest);
        }
        latest = ObservedTurn::Unknown;
    }
    for _ in 0..LIFECYCLE_BLOCKS {
        let start = end.saturating_sub(block).max(floor);
        let mut tail = Vec::new();
        file.append(start, end, &mut tail)?;
        if scan_lifecycle(&tail, start == floor, since, &mut latest) {
            break;
        }
        if start == floor || !fresh {
            break;
        }
        let overlap = tail
            .iter()
            .position(|b| *b == b'\n')
            .map_or(0, |i| (i + 1).min(8192));
        end = start + overlap as u64;
    }
    Ok(latest)
}
// Return true once both activity and the last provable answer are settled.
// A stop closes the turn but need not be the last answer in the same log.
fn scan_lifecycle(
    tail: &[u8],
    at_head: bool,
    fork_time: Option<i64>,
    latest: &mut ObservedTurn,
) -> bool {
    // Ignore a partial first line and an unfinished append. Plain message/tool text is not evidence.
    let offset = if at_head {
        0
    } else {
        tail.iter()
            .position(|b| *b == b'\n')
            .map_or(tail.len(), |i| i + 1)
    };
    for line in newest_lines(&tail[offset..]) {
        if !line.ends_with(b"\n") {
            continue;
        }
        // Check the enclosing record before validating large tool payloads.
        if memchr::memmem::find(line, b"event_msg").is_none()
            && memchr::memmem::find(line, br"\u").is_none()
        {
            continue;
        }
        let Ok(text) = std::str::from_utf8(line) else {
            continue;
        };
        if ![
            "task_started",
            "turn_started",
            "task_complete",
            "turn_complete",
            "turn_aborted",
            "shutdown_complete",
            "thread_rolled_back",
        ]
        .iter()
        .any(|marker| text.contains(marker))
        {
            continue;
        }
        let Ok(event) = serde_json::from_str::<Value>(text) else {
            continue;
        };
        if event["type"] != "event_msg" {
            continue;
        }
        let p = &event["payload"];
        let state = match p["type"].as_str() {
            Some("task_started" | "turn_started")
                if p["turn_id"].as_str().is_some_and(identifier) =>
            {
                ObservedTurn::Running {
                    at: event_time(&event["timestamp"]).and_then(|t| t.try_into().ok()),
                }
            }
            Some("task_complete" | "turn_complete") => completed(&event),
            Some("turn_aborted" | "shutdown_complete" | "thread_rolled_back") => {
                ObservedTurn::Stopped(None)
            }
            Some("task_started" | "turn_started") => ObservedTurn::Unknown,
            _ => continue,
        };
        if fork_time.is_some_and(|start| event_time(&event["timestamp"]).is_none_or(|t| t < start))
        {
            return true;
        }
        match (&mut *latest, state) {
            (_, ObservedTurn::Stopped(_)) => {
                *latest = ObservedTurn::Stopped(None);
                if p["type"] == "thread_rolled_back" {
                    return true;
                }
            }
            (ObservedTurn::Stopped(prior), ObservedTurn::Completed(receipt)) => {
                *prior = receipt;
                return true;
            }
            (ObservedTurn::Stopped(_), _) => continue,
            (_, state) => {
                *latest = state;
                return true;
            }
        }
    }
    false
}
fn discover(dir: &Path, level: u8, codex: bool, paths: &mut Vec<PathBuf>) {
    if !platform::owned_dir(dir) {
        return;
    }
    let Ok(files) = fs::read_dir(dir) else { return };
    for f in files.flatten() {
        let Ok(t) = f.file_type() else { continue };
        if level > 0 && t.is_dir() {
            discover(&f.path(), level - 1, codex, paths)
        } else if t.is_file() && rollout::candidate(&f.path(), codex) {
            paths.push(f.path())
        }
    }
}
enum Scan<'a> {
    Discover { warm: bool },
    Latest,
    Page { entry: &'a Entry, older: bool },
}

fn indexed(
    path: PathBuf,
    engine: &'static str,
    m: &Stamp,
    scan: Scan<'_>,
) -> Result<Option<Entry>> {
    let stamp = m
        .modified
        .duration_since(std::time::UNIX_EPOCH)?
        .as_millis() as u64;
    let mut file = checked(&path)?;
    let actual = file_stamp(&file)?;
    ensure!(actual.dev == m.dev && actual.ino == m.ino, "STALE_BINDING");
    // Start records only in the first 512 KiB. A first user message can be
    // much larger, with Claude's only project evidence or a trailing caption
    // after embedded images. Finish that one record within the replay limit.
    let compressed = engine == "codex" && rollout::packed(&path);
    let mut input = BufReader::with_capacity(32 * 1024, rollout::reader(&mut file, compressed)?);
    let mut scanned = 0;
    let mut line = Vec::new();
    let mut project = None;
    let mut title = None;
    let mut native = None;
    let mut forked = false;
    let mut thread_origin = None;
    let mut fork_time = None;
    let mut subagent = false;
    let mut observe = false;
    let mut parent = None;
    let mut inherited = None;
    let mut base = None;
    let mut agent_name = None;
    while scanned < 512 * 1024 {
        line.clear();
        // Claude may put cwd and the first user message on the same line.
        let limit = if engine == "claude" {
            files::MEDIA_FRAME as u64
        } else {
            RECORD_LIMIT
        };
        let read = input.by_ref().take(limit).read_until(b'\n', &mut line)?;
        if read == 0 || (!line.ends_with(b"\n") && (engine == "claude" || read as u64 == limit)) {
            break;
        }
        scanned += read;
        let Ok(v) = serde_json::from_slice::<Value>(&line) else {
            continue;
        };
        if engine == "codex" {
            let p = &v["payload"];
            // Codex forks prepend their own session_meta, then replay ancestor headers.
            // Never let inherited metadata replace this file’s identity or working directory.
            if v["type"] == "session_meta" && native.is_none() {
                native = Some(p["id"].as_str().context("CORRUPT_HISTORY")?.to_string());
                project = p["cwd"].as_str().map(String::from);
                forked = p["forked_from_id"].is_string();
                let spawn = &p["source"]["subagent"]["thread_spawn"];
                // Internal approval reviews can also carry a parent_thread_id.
                subagent = p["thread_source"] == "subagent" || spawn.is_object();
                let created = event_time(&p["timestamp"]).or_else(|| event_time(&v["timestamp"]));
                if forked || subagent {
                    fork_time = created;
                }
                // Forks can replay ancestor headers. Use only this rollout's first header.
                if !subagent && (forked || p["forked_from_id"].is_null()) {
                    thread_origin = created.and_then(|at| {
                        Some(ThreadOrigin {
                            created_at: at.try_into().ok()?,
                            forked,
                        })
                    });
                }
                if matches!(
                    p["thread_source"].as_str(),
                    Some("guardian_review" | "memory_consolidation")
                ) || p["source"].get("internal").is_some()
                    || (!p["source"]["subagent"].is_null() && !spawn.is_object())
                {
                    return Ok(None);
                }
                if subagent {
                    parent = p["parent_thread_id"]
                        .as_str()
                        .or_else(|| spawn["parent_thread_id"].as_str())
                        .or_else(|| p["forked_from_id"].as_str())
                        .map(|id| binding("ref", "codex", id));
                    agent_name = p["agent_path"]
                        .as_str()
                        .or_else(|| spawn["agent_path"].as_str())
                        .and_then(|s| s.rsplit('/').next())
                        .filter(|s| !s.is_empty())
                        .or_else(|| p["agent_nickname"].as_str())
                        .map(clean);
                    // A paginated base lives in another file and must not be skipped twice.
                    let base = p["history_base"]["end_ordinal_exclusive"]
                        .as_u64()
                        .unwrap_or(0);
                    inherited = p["subagent_history_start_ordinal"]
                        .as_u64()
                        .map(|n| n.saturating_sub(base));
                    // An explicit ordinal is stronger evidence than a wall clock.
                    observe = !forked || inherited.is_some() || fork_time.is_some();
                    break;
                }
                // Paginated forks reference an immutable prefix of another rollout.
                // Subagents above deliberately expose only their own work.
                if forked && !p["history_base"].is_null() {
                    let bookmark = &p["history_base"];
                    base = Some(Arc::new(rollout::Bookmark::new(
                        bookmark["thread_id"]
                            .as_str()
                            .context("CORRUPT_HISTORY")?
                            .to_owned(),
                        bookmark["end_byte_offset"]
                            .as_u64()
                            .context("CORRUPT_HISTORY")?,
                    )));
                }
                // The creator may change or be absent. Observe every visible root
                // with its own lifecycle evidence, including application-defined features.
                observe = !forked || fork_time.is_some();
            }
            if v["type"] == "event_msg" && p["type"] == "user_message" {
                title = files::title(&p["message"]);
            }
            if v["type"] == "response_item" && p["role"] == "user" && title.is_none() {
                title =
                    files::title(&p["content"]).filter(|s| !s.trim_start().starts_with(['<', '#']));
            }
        } else {
            if v["isSidechain"] == true {
                continue;
            }
            if let Some(s) = v["sessionId"].as_str()
                && path.file_stem().is_some_and(|f| f == s)
            {
                native = Some(s.to_owned());
                if project.is_none() {
                    project = v["cwd"].as_str().map(String::from);
                }
                if v["type"] == "user" && v["isMeta"] != true {
                    let body = &v["message"]["content"];
                    title = files::title(body);
                }
            }
        }
        if project.is_some() && title.is_some() {
            break;
        }
    }
    drop(input);
    let native = native.context("NO_HISTORY")?;
    // An index refresh must not let an old log key follow a rewritten inode
    // into another project or turn a formerly read-only child into a writer.
    let project = project.unwrap_or_else(|| "未记录项目".into());
    #[cfg(windows)]
    let project = platform::native_path(&project).to_owned();
    let key = binding(
        "log",
        &format!(
            "{engine}{}:{}:{}:{subagent}:{project}",
            if compressed { ".zst" } else { "" },
            m.dev,
            m.ino
        ),
        &native,
    );
    let title = title
        .map(|s| s.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|s| !s.is_empty())
        .unwrap_or_default();
    let active_root = path
        .ancestors()
        .take(5)
        .find(|dir| dir.ends_with("sessions") || dir.ends_with("archived_sessions"));
    let archived =
        engine == "codex" && active_root.is_some_and(|dir| dir.ends_with("archived_sessions"));
    let fresh = recent(stamp);
    let latest = matches!(scan, Scan::Latest | Scan::Page { older: false, .. });
    let check_reply = latest || matches!(scan, Scan::Discover { warm: true });
    // A copied cold log can have a recent mtime. Don't traverse its full
    // stream at startup. Codex always appends to the plain sibling.
    let scan_tail = if compressed {
        fresh && latest
    } else {
        fresh || subagent || check_reply
    };
    let turn = if let Scan::Page { entry: old, older } = scan
        && (older || fresh && old.scanned_recent)
        && old.version == *m
        && actual == *m
    {
        old.turn.clone()
    } else if engine == "claude" && (fresh || check_reply) {
        claude_turn(file, m.len, &native)?
    } else if observe && scan_tail && active_root.is_some_and(|dir| dir.ends_with("sessions")) {
        // This dedicated reader scans up to eight blocks backwards. Retain
        // that bounded suffix once instead of replaying Zstd for each block.
        let log = Log::open(file, &path, m.len, BLOCK * LIFECYCLE_BLOCKS, None)?;
        observed_turn(log, fork_time, inherited, fresh)?
    } else {
        ObservedTurn::Unknown
    };
    Ok(Some(Entry {
        path,
        inherited,
        base,
        version: *m,
        scanned_recent: fresh && !compressed && actual == *m,
        prefix: Default::default(),
        summary: Summary {
            turn,
            key,
            reference: binding("ref", engine, &native),
            native,
            project,
            engine,
            parent,
            subagent,
            can_fork: true,
            archived,
            native_name: None,
            thread_origin,
            title: if subagent {
                format!(
                    "子 Agent · {}",
                    agent_name
                        .unwrap_or_else(|| if title.is_empty() {
                            "未命名任务".into()
                        } else {
                            title
                        })
                        .chars()
                        .take(90)
                        .collect::<String>()
                )
            } else if forked && !title.is_empty() {
                format!(
                    "分支 · {}",
                    clean(&title).chars().take(90).collect::<String>()
                )
            } else {
                clean(&title).chars().take(100).collect()
            },
            stamp,
        },
    }))
}
pub struct Conversation {
    pub cfg: Config,
    pub engine: &'static str,
    pub native: String,
    pub title: Option<String>,
    pub page: Value,
    pub running: bool,
    pub origin: Origin,
}
/// A resumed binding stays tied to the same native thread, file and project across turns.
#[derive(Clone)]
pub struct Origin {
    entry: Entry,
    // Logical bytes of this rollout only. Ancestors have frozen fork offsets.
    end: u64,
    library: Library,
    config: Config,
}
impl Origin {
    pub(super) fn thread_origin(&self) -> Option<ThreadOrigin> {
        self.entry.thread_origin
    }
    pub(super) fn title(&self) -> &str {
        self.entry.title()
    }
    pub(super) fn named(&self) -> bool {
        self.entry.native_name.is_some()
    }
    pub(super) fn same_binding(&self, other: &Self) -> bool {
        self.entry.key == other.entry.key && self.entry.same_source(&other.entry)
    }
    pub fn native(&self) -> &str {
        &self.entry.native
    }
    pub async fn older(&self, before: u64) -> Result<Value> {
        let entries = self.library.entries(&self.config, false).await?;
        let (entry, entries) = self
            .library
            .selected(&self.config, entries, &self.entry)
            .await?;
        tokio::task::spawn_blocking(move || {
            let page = read_page(&entry, Some(before), &entries)?;
            verify_page(&entry, Some(before))?;
            Ok(page)
        })
        .await?
    }
    pub async fn verify(&self) -> Result<()> {
        let entries = self.library.entries(&self.config, true).await?;
        let entry = self.entry.current(&entries)?;
        tokio::task::spawn_blocking(move || {
            let page = read_page(&entry, None, &entries)?;
            let fresh = verify_identity(&entry)?;
            check_source(&fresh, &entries)?;
            ensure!(!fresh.desktop_running(), "BUSY");
            ensure!(page["resume_error"].is_null(), "CORRUPT_HISTORY");
            Ok(())
        })
        .await?
    }
}
// Only import a verified extension written while the managed driver was
// absent. The driver's own events, including failures, stay in memory.
pub(super) struct Extension {
    pub next: Origin,
    pub observed: Option<Value>,
    pub rename: Option<String>,
    pub events: Vec<Value>,
    pub reply_at: Option<u64>,
    pub partial: bool,
}
impl Origin {
    pub(super) fn edits(&self) -> usize {
        self.entry.native_name.as_ref().map_or(0, |n| n.edits)
    }

    // After our own turn the in-memory events already cover these bytes.
    // A different file (including materialized zstd) requires fresh discovery.
    pub(super) fn after_turn(&self) -> Option<Self> {
        if rollout::packed(&self.entry.path) {
            return None;
        }
        let stamp = path_stamp(&self.entry.path).ok()?;
        let old = self.entry.version;
        if stamp.dev != old.dev || stamp.ino != old.ino || stamp.len < self.end {
            return None;
        }
        let mut next = self.clone();
        next.end = stamp.len;
        Some(next)
    }

    pub(super) async fn extension(
        &self,
        writing: bool,
        late: Option<String>,
    ) -> Result<Option<Extension>> {
        let entries = if writing {
            self.library.entries(&self.config, true).await?
        } else {
            self.library
                .view_entries(&self.config, &self.entry.key)
                .await?
        };
        let mut entry = self.entry.current(&entries)?;
        // A missing or ambiguous index supplies no new name. Preserve this
        // binding's last observation without writing into the shared index.
        if entry.native_name.is_none() {
            entry
                .summary
                .native_name
                .clone_from(&self.entry.native_name);
        }
        let renamed = late.is_some() || entry.native_name != self.entry.native_name;
        if !writing
            && !renamed
            && entry.version == self.entry.version
            && entry.path == self.entry.path
        {
            return Ok(None);
        }
        let mut next = self.clone();
        tokio::task::spawn_blocking(move || {
            let fresh = verify_identity(&entry)?;
            // Archiving blocks writes. A bound reader can still follow a
            // native rename and refresh its proof after the file moved.
            check_record(&fresh, &entries)?;
            ensure!(!writing || !fresh.archived, "ARCHIVED");
            // An external writer can rename during a turn. Publish metadata
            // now, keeping the byte boundary until the turn has finished.
            if fresh.desktop_running() {
                ensure!(!writing && late.is_none(), "BUSY");
                if !renamed {
                    return Ok(None);
                }
                next.entry.summary.native_name = entry.native_name.clone();
                return Ok(Some(Extension {
                    next,
                    observed: None,
                    rename: entry.native_name.as_ref().map(|n| n.text.clone()),
                    events: Vec::new(),
                    reply_at: None,
                    partial: false,
                }));
            }
            let mut files = history_files(&entry, &entries)?;
            let (current, parents) = files.split_last_mut().context("CORRUPT_HISTORY")?;
            if let Some(turn) = late {
                next.end = current.after_turn(&turn)?;
            }
            let mut end = current.len;
            ensure!(end >= next.end, "STALE_BINDING");
            let from = parents.iter().map(|part| part.len).sum::<u64>() + next.end;
            let mut pages = vec![];
            let mut before = None;
            let mut partial = false;
            if writing || (end <= BLOCK && entry.version != next.entry.version) {
                // Appending valid bytes cannot repair damage just before the
                // old boundary. Use the same bounded check as a fresh resume.
                // For small changed files also retain the new format proof.
                let page = read_window(&mut files, &entry, None)?;
                ensure!(page["resume_error"].is_null(), "CORRUPT_HISTORY");
            }
            // The general Claude index scans only 64 KiB. For a changed
            // binding, check a bounded suffix of the new bytes so a long
            // final message can still complete the observed turn.
            let mut turn = fresh.summary.turn;
            if entry.engine == "claude" && end > next.end {
                let current = files.last_mut().context("CORRUPT_HISTORY")?;
                let start = end.saturating_sub(RECORD_LIMIT + 1).max(next.end);
                let mut tail = Vec::new();
                current.file.append(start, end, &mut tail)?;
                let lines = if start == next.end {
                    &tail[..]
                } else {
                    tail.splitn(2, |c| *c == b'\n').nth(1).unwrap_or_default()
                };
                (end, turn) = claude_completion(lines, end, &entry.native)
                    .unwrap_or((next.end, ObservedTurn::Unknown));
                current.len = end;
            }
            // At most one complete in-memory scrollback (12 × 96 events).
            let mut observed = None;
            if end > next.end {
                for _ in 0..12 {
                    let mut page = read_since(&mut files, &entry, before, from, None)?;
                    ensure!(page["resume_error"].is_null(), "CORRUPT_HISTORY");
                    if observed.is_none() && page["engine_settings"]["model"].is_string() {
                        observed = Some(page["engine_settings"].take());
                    }
                    let events = page["events"].take();
                    pages.push(serde_json::from_value::<Vec<Value>>(events)?);
                    before = page["before"].as_u64();
                    partial = page["partial"] == true;
                    if before.is_none() {
                        break;
                    }
                }
            }
            let events = pages.into_iter().rev().flatten().collect();
            let reply_at = turn.receipt().filter(|_| end > next.end).map(|r| r.at);
            let rename = entry
                .native_name
                .as_ref()
                .filter(|_| renamed)
                .map(|n| n.text.clone());
            next.entry = entry;
            next.end = end;
            Ok(Some(Extension {
                next,
                observed,
                rename,
                events,
                reply_at,
                partial,
            }))
        })
        .await?
    }
}
type Entries = HashMap<PathBuf, Entry>;
#[derive(Default)]
struct Index {
    entries: Arc<Entries>,
    names_stamp: Option<Stamp>,
    archive_stamp: Option<std::time::SystemTime>,
    // A matching stamp with no visible entry denotes a verified internal thread.
    // Transient IO or parse errors are never memoized.
    stamps: HashMap<PathBuf, Stamp>,
}
fn archive_stamp(codex: &Path) -> Option<std::time::SystemTime> {
    // This directory change signal is only a cache hint. Discovery still
    // verifies every directory and file before exposing any record.
    fs::symlink_metadata(codex.join("archived_sessions"))
        .ok()?
        .modified()
        .ok()
}
impl Index {
    // Compression can give a file an alias different from its inode-derived
    // key. Carry that alias across a subsequent native archive move, but
    // never across ambiguous links, UUID matches or a change of file.
    fn archive_moves(&mut self, old: &Index) {
        let mut removed = HashMap::new();
        for row in old.entries.values() {
            if row.engine == "codex" && !self.entries.contains_key(&row.path) {
                removed
                    .entry((row.version.dev, row.version.ino))
                    .and_modify(|candidate| *candidate = None)
                    .or_insert(Some(row));
            }
        }
        if removed.is_empty() {
            return;
        }
        for row in Arc::make_mut(&mut self.entries).values_mut() {
            if row.engine == "codex"
                && !old.entries.contains_key(&row.path)
                && let Some(Some(previous)) = removed.get(&(row.version.dev, row.version.ino))
                && row.archived != previous.archived
                && row.path.file_name() == previous.path.file_name()
                && row.same_file(previous)
            {
                row.inherit(previous);
            }
        }
    }
    // A native rename touches only session_index.jsonl. Never discover or
    // authorize a session from that account-wide file. An ambiguous ID must
    // not carry a private name from one project into another.
    fn names(&mut self, path: &Path) -> Result<()> {
        let file = checked(path)?;
        let stamp = file_stamp(&file)?;
        let mut targets = HashMap::new();
        for entry in Arc::make_mut(&mut self.entries).values_mut() {
            if entry.engine == "codex"
                && let Ok(id) = uuid::Uuid::parse_str(&entry.native)
            {
                let target = (!entry.subagent).then_some(&mut entry.summary.native_name);
                targets
                    .entry(id)
                    .and_modify(|slot| *slot = None)
                    .or_insert(target);
            }
        }
        // A bounded line buffer also lets us skip malformed or oversized
        // records without losing the rest of a long-lived account index.
        let mut input = BufReader::new(file.take(stamp.len));
        let mut line = Vec::new();
        loop {
            line.clear();
            let read = input
                .by_ref()
                .take(64 * 1024)
                .read_until(b'\n', &mut line)?;
            if read == 0 {
                break;
            }
            if !line.ends_with(b"\n") && read == 64 * 1024 {
                input.skip_until(b'\n')?;
                continue;
            }
            let Ok(row) = serde_json::from_slice::<Value>(&line) else {
                continue;
            };
            let Some(id) = row["id"]
                .as_str()
                .and_then(|s| uuid::Uuid::parse_str(s).ok())
            else {
                continue;
            };
            if let Some(Some(target)) = targets.get_mut(&id)
                && let Some(name) = row["thread_name"].as_str().and_then(codex::thread_name)
            {
                let edits = target.as_ref().map_or(1, |n| n.edits + 1);
                **target = Some(NativeName { text: name, edits });
            }
        }
        self.names_stamp = Some(stamp);
        Ok(())
    }
    fn visit(
        &mut self,
        old: &Index,
        path: PathBuf,
        engine: &'static str,
        pending: &mut HashMap<PathBuf, Entry>,
    ) -> Result<()> {
        let stamp = path_stamp(&path)?;
        let entry = if old.stamps.get(&path) == Some(&stamp) {
            old.entries.get(&path).cloned().map(|mut entry| {
                entry.summary.native_name = None;
                entry
            })
        } else {
            indexed(
                path.clone(),
                engine,
                &stamp,
                Scan::Discover {
                    warm: !old.stamps.is_empty(),
                },
            )?
        };
        self.stamps.insert(path.clone(), stamp);
        if let Some(mut e) = entry {
            if let Some(previous) = old.entries.get(&path) {
                if e.same_file(previous) {
                    e.inherit(previous);
                    // A watch may already have read this exact new version before
                    // the periodic index caught up. Never reuse a stale digest.
                    if previous.prefix.confirmed(e.version) {
                        e.prefix.clone_from(&previous.prefix);
                    }
                }
            } else if engine == "codex"
                && let Some(packed) = old.entries.get(&rollout::sibling(&path))
                && packed.same_source(&e)
            {
                // On a round trip the returning file may still have the original
                // inode. Never let that alias bypass the prefix check.
                if e.key == packed.key {
                    e.summary.key = binding("log", &uuid::Uuid::new_v4().to_string(), &e.native);
                }
                pending.insert(path.clone(), packed.clone());
            }
            Arc::make_mut(&mut self.entries).insert(path, e);
        }
        Ok(())
    }
}
// Discovery and name disambiguation are complete here. Only incoming Codex
// files still need the (potentially large) original prefix checked.
struct Verifying {
    at: Instant,
    names: Option<Stamp>,
    rows: Arc<Entries>,
    pending: HashMap<PathBuf, Entry>,
}
impl Verifying {
    // A fork may depend on a parent whose identity is still being checked.
    fn independent(&self, key: &str) -> Option<(Arc<Entries>, Option<Stamp>)> {
        let entry = self.rows.values().find(|e| e.key == key)?;
        (self.at.elapsed() < INDEX_TTL
            && entry.base.is_none()
            && !self.pending.contains_key(&entry.path))
        .then(|| (self.rows.clone(), self.names))
    }
    fn verified_files(&self) -> Vec<(PathBuf, Entry)> {
        self.pending
            .iter()
            .filter(|(path, old)| old.prefix.matches(&self.rows[*path]).unwrap_or(false))
            .map(|(path, old)| (path.clone(), old.clone()))
            .collect()
    }
}
type CachedIndex = Option<(Instant, Arc<Index>)>;
#[derive(Clone, Default)]
pub struct Library {
    files: Arc<Mutex<CachedIndex>>,
    // The single writer owns the snapshot only while checking prefixes.
    verifying: tokio::sync::watch::Sender<Weak<Verifying>>,
    saved: agy::saved::Directory,
    mirror: agy::mirror::Cursors,
}
#[derive(Default)]
pub struct Pins {
    pub reader: String,
    pub identities: HashSet<String>,
    pub writable: bool,
}
impl Library {
    pub async fn saved_record(
        &self,
        cfg: &Config,
        key: &str,
        machine: bool,
        refresh: bool,
    ) -> Result<agy::saved::Saved> {
        let rows = self.saved.verified(cfg, refresh).await?;
        let row = rows.iter().find(|r| r.key == key).context("NO_HISTORY")?;
        row.config(cfg, machine)?;
        Ok(row.clone())
    }
    async fn saved_page(
        &self,
        cfg: &Config,
        session: &str,
        machine: bool,
        pins: &Pins,
        since: Option<&str>,
        before: Option<u64>,
    ) -> Result<Value> {
        // The native writer can change without a new ACP updatedAt. Checking
        // its status is read-only. Never load the session to test ownership.
        let mut row = self
            .saved_record(cfg, session, machine, since.is_none())
            .await?;
        let mut project = row.config(cfg, machine)?;
        let busy = !row.idle(&project).await?;
        let cursor = |row: &agy::saved::Saved| {
            let fork = Summary::acp(row).forkable(cfg, machine, pins.writable);
            digest(format!("{}:{}:{busy}:{fork}", row.key, row.stamp))
        };
        if !busy && let Some(previous) = since {
            if previous == cursor(&row) {
                return Ok(json!({"cursor":previous}));
            }
            // Before replaying a changed or just-released session, confirm
            // that its ID still uniquely belongs to the original project.
            row = self.saved_record(cfg, session, machine, true).await?;
            project = row.config(cfg, machine)?;
        }
        let mut page = if busy {
            let page = agy::mirror::busy(
                &row,
                cursor(&row),
                since,
                before,
                self.mirror.clone(),
                &pins.reader,
            )
            .await?;
            if page["cursor"].is_string() {
                return Ok(page);
            }
            page
        } else {
            ensure!(
                before.is_none_or(|n| n < agy::mirror::CURSOR_BASE),
                "BAD_CURSOR"
            );
            let mut page = agy::saved::transcript(&project, &row, before).await?;
            page["observation"] = json!(cursor(&row));
            page
        };
        let summary = Summary::acp(&row);
        page["can_resume"] = json!(summary.resumable());
        page["can_fork"] = json!(summary.forkable(cfg, machine, pins.writable));
        page["updated"] = json!(row.stamp);
        page["_media_scope"] = json!(summary.pin().scoped);
        Ok(page)
    }
    async fn entries(&self, cfg: &Config, refresh: bool) -> Result<Arc<Entries>> {
        let mut slot = self.files.clone().lock_owned().await;
        let names = cfg.codex.join("session_index.jsonl");
        if let Some((at, data)) = &*slot
            && !refresh
            && !data.entries.is_empty()
            && at.elapsed() < INDEX_TTL
        {
            let path = names.clone();
            let codex = cfg.codex.clone();
            if tokio::task::spawn_blocking(move || (path_stamp(&path).ok(), archive_stamp(&codex)))
                .await?
                == (data.names_stamp, data.archive_stamp)
            {
                return Ok(data.entries.clone());
            }
        }
        let old = slot.as_ref().map(|(_, v)| v.clone()).unwrap_or_default();
        let cfg = cfg.clone();
        let verifying = self.verifying.clone();
        // The blocking task keeps the writer lock even if its caller disconnects.
        tokio::task::spawn_blocking(move || {
            let mut index = Index {
                archive_stamp: archive_stamp(&cfg.codex),
                ..Index::default()
            };
            let mut pending = HashMap::new();
            for (folder, engine, depth) in [
                (cfg.codex.join("sessions"), "codex", 3),
                (cfg.codex.join("archived_sessions"), "codex", 3),
                (cfg.claude.join("projects"), "claude", 1),
            ] {
                let mut paths = vec![];
                discover(&folder, depth, engine == "codex", &mut paths);
                for path in paths {
                    let _ = index.visit(&old, path, engine, &mut pending);
                }
            }
            if old.stamps == index.stamps
                && old.names_stamp == path_stamp(&names).ok()
                && old.archive_stamp == index.archive_stamp
            {
                *slot = Some((Instant::now(), old.clone()));
                return old.entries.clone();
            }
            index.archive_moves(&old);
            // Names are optional metadata. Failure must not hide readable threads.
            let _ = index.names(&names);
            let at = Instant::now();
            if !pending.is_empty() {
                let snapshot = Arc::new(Verifying {
                    at,
                    names: index.names_stamp,
                    rows: index.entries.clone(),
                    pending,
                });
                verifying.send_replace(Arc::downgrade(&snapshot));
                let matches = snapshot.verified_files();
                drop(snapshot);
                for (path, previous) in matches {
                    if let Some(entry) = Arc::make_mut(&mut index.entries).get_mut(&path) {
                        entry.inherit(&previous);
                    }
                }
                if path_stamp(&names).ok() != index.names_stamp {
                    index.names_stamp = None;
                    for row in Arc::make_mut(&mut index.entries).values_mut() {
                        row.summary.native_name = None;
                    }
                    let _ = index.names(&names);
                }
            }
            let rows = index.entries.clone();
            *slot = Some((at, Arc::new(index)));
            rows
        })
        .await
        .map_err(Into::into)
    }
    async fn view_entries(&self, cfg: &Config, session: &str) -> Result<Arc<Entries>> {
        // Also wake the read that initiated the refresh, without cancelling
        // the single writer or making pending file keys available for use.
        let mut updates = self.verifying.subscribe();
        let independent = async {
            loop {
                let preview = updates
                    .borrow_and_update()
                    .upgrade()
                    .and_then(|v| v.independent(session));
                if let Some((rows, stamp)) = preview {
                    let names = cfg.codex.join("session_index.jsonl");
                    if tokio::task::spawn_blocking(move || path_stamp(&names).ok()).await? == stamp
                    {
                        return Ok(rows);
                    }
                }
                updates.changed().await?;
            }
        };
        tokio::select! {
            rows = self.entries(cfg, false) => rows,
            rows = independent => rows,
        }
    }
    // Compression and native restoration can both happen between two
    // observations. Recheck only the selected source before serving a cached
    // cursor. Re-indexing alone never authorizes a different session key.
    async fn selected(
        &self,
        cfg: &Config,
        mut entries: Arc<Entries>,
        original: &Entry,
    ) -> Result<(Entry, Arc<Entries>)> {
        let entry = original.current(&entries)?;
        if entry.engine == "codex" {
            let root = entry.clone();
            let rows = entries.clone();
            let changed=tokio::task::spawn_blocking(move || {
                std::iter::successors(Some(&root), |row| row.base.as_ref()?.parent(&rows))
                    .take(64)
                    .any(|row| {
                        if rollout::packed(&row.path) {
                            !rollout::candidate(&row.path,true)
                        } else {
                            matches!(fs::symlink_metadata(&row.path),Err(err) if err.kind()==std::io::ErrorKind::NotFound)
                        }
                    })
            }).await?;
            if changed {
                entries = self.entries(cfg, true).await?;
                return Ok((entry.current(&entries)?, entries));
            }
        }
        Ok((entry, entries))
    }
    // A list projection is advisory. The write path always checks the
    // current source again before a turn starts or a fork is created.
    pub async fn archived_threads(&self, cfg: &Config) -> HashSet<String> {
        if !tokio::fs::try_exists(cfg.codex.join("archived_sessions"))
            .await
            .unwrap_or(false)
        {
            return HashSet::new();
        }
        self.entries(cfg, false)
            .await
            .map(|entries| {
                entries
                    .values()
                    .filter(|e| e.archived && !e.subagent)
                    .map(|e| e.pin().scoped)
                    .collect()
            })
            .unwrap_or_default()
    }
    // Only the local owner can close. Never select a lookalike by title or list position.
    pub async fn closed_history(
        &self,
        cfg: &Config,
        project: &Path,
        reference: &str,
        pins: &HashSet<String>,
        engine: &str,
    ) -> Option<Value> {
        if engine == "antigravity" {
            let rows = self.saved.verified(cfg, true).await.ok()?;
            let entry = rows
                .iter()
                .find(|r| r.project == project && binding("ref", engine, &r.id) == reference)?;
            let entry = Summary::acp(entry);
            return Some(entry.describe(cfg, true, true, entry.pin().matches(pins)));
        }
        let data = self.entries(cfg, true).await.ok()?;
        let mut matches = data.values().filter(|e| {
            !e.subagent && Path::new(&e.project) == project && e.reference == reference
        });
        let entry = matches.next()?;
        if matches.next().is_some() {
            return None;
        }
        Some(entry.describe(cfg, true, true, entry.pin().matches(pins)))
    }
    /// Re-read the indexed metadata before creating a writable binding. Never accept a client path.
    pub async fn conversation(&self, cfg: &Config, key: &str, owner: bool) -> Result<Conversation> {
        self.matching(cfg, (!owner).then_some("DENIED"), |e| e.key == key)
            .await
    }
    pub(super) async fn codex_history(
        &self,
        cfg: &Config,
        native: &str,
        machine: bool,
    ) -> Result<Conversation> {
        self.managed_history(cfg, "codex", native, machine).await
    }
    pub(super) async fn managed_history(
        &self,
        cfg: &Config,
        engine: &str,
        native: &str,
        machine: bool,
    ) -> Result<Conversation> {
        self.matching(cfg, (!machine).then_some("STALE_BINDING"), |e| {
            e.engine == engine && e.native == native
        })
        .await
    }
    async fn matching(
        &self,
        cfg: &Config,
        project_error: Option<&'static str>,
        matches: impl Fn(&Entry) -> bool,
    ) -> Result<Conversation> {
        let data = self.entries(cfg, true).await?;
        let entry = data
            .values()
            .find(|e| matches(e))
            .context("NO_HISTORY")?
            .clone();
        if let Some(reason) = project_error {
            ensure!(Path::new(&entry.project) == cfg.project, reason);
        }
        let library = self.clone();
        let mut config = cfg.clone();
        tokio::task::spawn_blocking(move || {
            let fresh = verify_identity(&entry)?;
            check_source(&fresh, &data)?;
            config.project = PathBuf::from(&entry.project);
            let mut files = history_files(&entry, &data)?;
            let page = read_window(&mut files, &entry, None)?;
            let last = files.last_mut().context("CORRUPT_HISTORY")?;
            let mut end = last.len;
            // The Claude reader skips unterminated input. Keep its first
            // byte in the next refresh instead of consuming half a JSON line.
            if entry.engine == "claude" && end > 0 {
                let mut tail = Vec::new();
                last.file.append(end - 1, end, &mut tail)?;
                if tail != b"\n" {
                    tail.clear();
                    let start = end.saturating_sub(RECORD_LIMIT + 1);
                    last.file.append(start, end, &mut tail)?;
                    let at = tail
                        .iter()
                        .rposition(|c| *c == b'\n')
                        .context("CORRUPT_HISTORY")?;
                    end = start + at as u64 + 1;
                }
            }
            ensure!(page["resume_error"].is_null(), "CORRUPT_HISTORY");
            Ok(Conversation {
                running: fresh.desktop_running(),
                origin: Origin {
                    end,
                    entry: entry.clone(),
                    library,
                    config: config.clone(),
                },
                cfg: config,
                engine: entry.engine,
                title: entry.known_title().map(str::to_owned),
                native: entry.summary.native,
                page,
            })
        })
        .await?
    }
    pub async fn fork(
        &self,
        cfg: &Config,
        key: &str,
        engine: &str,
        source_ref: Option<&str>,
    ) -> Result<Origin> {
        let source = self
            .matching(cfg, Some("STALE_BINDING"), |e| match source_ref {
                Some(reference) => e.engine == engine && e.reference == reference,
                None => e.key == key,
            })
            .await?;
        ensure!(source.engine == engine, "STALE_BINDING");
        // Native thread/fork snapshots published history without resuming the parent.
        ensure!(engine == "codex" || !source.running, "BUSY");
        Ok(source.origin)
    }
    // A managed task can acquire a native ID after creation. Its next launch
    // must also respect work started by a client outside the shared server.
    pub async fn check_idle(&self, cfg: &Config, id: &str) -> Result<()> {
        let entries = self.entries(cfg, true).await?;
        if let Some(e) = entries
            .values()
            .find(|e| e.engine == "codex" && e.native == id)
        {
            ensure!(Path::new(&e.project) == cfg.project, "STALE_BINDING");
            let fresh = verify_identity(e)?;
            check_source(&fresh, &entries)?;
            ensure!(!fresh.desktop_running(), "BUSY");
        }
        Ok(())
    }
    // A recent local observation can fill in for an unavailable Codex control socket.
    // Only inspect a few indexed tails, without trusting file names or scanning the full history.
    pub(super) async fn codex_limits(
        &self,
        cfg: &Config,
        report: impl Fn(i64, &Value) -> Option<Value> + Send + 'static,
    ) -> Result<Option<Value>> {
        let entries = self.entries(cfg, false).await?;
        let cfg_path = cfg.codex.join("sessions");
        Ok(tokio::task::spawn_blocking(move || {
            let mut logs = entries
                .values()
                .filter(|e| e.engine == "codex" && !e.subagent && e.path.starts_with(&cfg_path))
                .collect::<Vec<_>>();
            logs.sort_unstable_by_key(|e| std::cmp::Reverse(e.stamp));
            let tails = logs.into_iter().take(4).filter_map(|entry| {
                let f = checked(&entry.path).ok()?;
                let meta = file_stamp(&f).ok()?;
                if meta.dev != entry.version.dev || meta.ino != entry.version.ino {
                    return None;
                }
                let mut log = Log::open(f, &entry.path, meta.len, 512 * 1024, None).ok()?;
                let mut bytes = vec![];
                log.append(log.len.saturating_sub(512 * 1024), log.len, &mut bytes)
                    .ok()?;
                Some(bytes)
            });
            let mut samples = Vec::new();
            for bytes in tails {
                samples.extend(bytes.split(|b| *b == b'\n').filter_map(|line| {
                    if !line.windows(13).any(|v| v == b"\"rate_limits\"") {
                        return None;
                    }
                    let mut row: Value = serde_json::from_slice(line).ok()?;
                    let p = &row["payload"];
                    if row["type"] != "event_msg"
                        || p["type"] != "token_count"
                        || !p["rate_limits"].is_object()
                    {
                        return None;
                    }
                    let stamp = event_time(&row["timestamp"])?;
                    Some((stamp, row["payload"]["rate_limits"].take()))
                }));
            }
            // Validate newest first, after reading the tails. A window can reset during I/O.
            samples.sort_by_key(|(stamp, _)| *stamp);
            samples
                .into_iter()
                .rev()
                .find_map(|(stamp, limits)| report(stamp / 1000, &limits))
        })
        .await?)
    }
    pub async fn file_project(&self, cfg: &Config, key: &str, machine: bool) -> Result<PathBuf> {
        if key.starts_with("log-agy-") {
            return Ok(self.saved_record(cfg, key, machine, false).await?.project);
        }
        let entries = self.entries(cfg, false).await?;
        let row = entries
            .values()
            .find(|e| e.key == key)
            .context("NO_HISTORY")?;
        ensure!(machine || Path::new(&row.project) == cfg.project, "DENIED");
        Ok(PathBuf::from(&row.project))
    }
    pub async fn pin_identity(
        &self,
        cfg: &Config,
        key: &str,
        machine: bool,
    ) -> Result<PinIdentity> {
        if key.starts_with("log-agy-") {
            return Ok(Summary::acp(&self.saved_record(cfg, key, machine, true).await?).pin());
        }
        let entries = self.entries(cfg, false).await?;
        let row = entries
            .values()
            .find(|e| e.key == key)
            .context("NO_HISTORY")?
            .clone();
        ensure!(machine || Path::new(&row.project) == cfg.project, "DENIED");
        let (row, _) = self.selected(cfg, entries, &row).await?;
        tokio::task::spawn_blocking(move || {
            let fresh = verify_identity(&row)?;
            ensure!(!fresh.subagent, "READ_ONLY");
            Ok(fresh.pin())
        })
        .await?
    }
    pub async fn projects(&self, cfg: &Config) -> Result<BTreeSet<PathBuf>> {
        let mut projects: BTreeSet<_> = self
            .entries(cfg, false)
            .await?
            .values()
            .map(|e| PathBuf::from(&e.project))
            .filter(|p| p.is_absolute())
            .collect();
        projects.extend(self.saved.cached().iter().map(|r| r.project.clone()));
        Ok(projects)
    }
    pub async fn run(
        &self,
        cfg: &Config,
        op: &Op,
        limit: Option<&Path>,
        machine: bool,
        pins: Pins,
    ) -> Result<Value> {
        let allowed = |e: &Summary| limit.is_none_or(|root| Path::new(&e.project) == root);
        match op {
            Op::Library {
                parent,
                project,
                query,
                sort,
                offset,
                defer_acp,
            } => {
                let (data, (saved, issue)) = tokio::join!(self.entries(cfg, false), async {
                    if parent.is_none() {
                        self.saved.list(cfg, *defer_acp).await
                    } else {
                        Default::default()
                    }
                });
                let data = data?;
                let parents = data
                    .values()
                    .filter(|e| {
                        e.engine == "codex"
                            && parent.as_ref().is_none_or(|key| key == &e.reference)
                            && allowed(e)
                    })
                    .map(|e| (e.reference.as_str(), e.project.as_str()))
                    .collect::<BTreeSet<_>>();
                let acp: Vec<_> = saved
                    .iter()
                    .filter(|r| limit.is_none_or(|p| p == r.project))
                    .map(Summary::acp)
                    .collect();
                let all = || data.values().map(|e| &e.summary).chain(acp.iter());
                let projects = all()
                    .filter(|e| allowed(e))
                    .map(|e| e.project.as_str())
                    .collect::<BTreeSet<_>>();
                let q = query.as_deref().unwrap_or("").trim().to_lowercase();
                let marker = q.strip_prefix('#').filter(|id| id.len() >= 8);
                let mut selected = all()
                    .filter(|e| allowed(e))
                    .filter(|e| match parent {
                        Some(key) => {
                            e.parent.as_ref() == Some(key)
                                && parents.contains(&(key.as_str(), e.project.as_str()))
                        }
                        None => {
                            !q.is_empty()
                                || !e.parent.as_ref().is_some_and(|key| {
                                    parents.contains(&(key.as_str(), e.project.as_str()))
                                })
                        }
                    })
                    .filter(|e| {
                        project
                            .as_ref()
                            .is_none_or(|p| p.is_empty() || *p == e.project)
                            && (q.is_empty()
                                || e.key.contains(&q)
                                || marker.is_some_and(|id| {
                                    e.key.starts_with(id)
                                        || e.key
                                            .rsplit('-')
                                            .next()
                                            .is_some_and(|s| s.starts_with(id))
                                })
                                || e.engine.contains(&q)
                                || (e.engine == "claude" && "claude code".contains(&q))
                                || e.title().to_lowercase().contains(&q)
                                || e.project.to_lowercase().contains(&q))
                    })
                    .collect::<Vec<_>>();
                selected.sort_unstable_by(|a, b| {
                    let order = match sort.as_deref() {
                        Some("title") => a.title().cmp(b.title()),
                        Some("oldest") => a.stamp.cmp(&b.stamp),
                        Some("project") => a.project.cmp(&b.project),
                        _ => b.stamp.cmp(&a.stamp),
                    };
                    order
                        .then_with(|| b.stamp.cmp(&a.stamp))
                        .then_with(|| a.key.cmp(&b.key))
                });
                let pinned =
                    |e: &Summary| !pins.identities.is_empty() && e.pin().matches(&pins.identities);
                // Stable partition across the whole result, before pagination.
                if !pins.identities.is_empty() {
                    selected.sort_by_cached_key(|e| !pinned(e));
                }
                let start = offset.unwrap_or_default().min(selected.len());
                let describe = |e: &&Summary| e.describe(cfg, machine, pins.writable, pinned(e));
                let page = selected
                    .iter()
                    .skip(start)
                    .take(60)
                    .map(describe)
                    .collect::<Vec<_>>();
                // Promote activity even when the requested history page is sorted by title.
                // The source stays a log binding and inherits the same filters as the page.
                let mut active: Vec<_> = selected
                    .iter()
                    .copied()
                    .filter(|e| e.desktop_running())
                    .collect();
                // Select the newest turns before the activity cap. Neither a
                // history sort nor another tool write should displace a turn.
                active.sort_by_cached_key(|e| {
                    (!pinned(e), std::cmp::Reverse(e.turn_start()), &e.key)
                });
                let desktop_tasks = active.iter().take(60).map(describe).collect::<Vec<_>>();
                let desktop_active: Vec<_> = active.iter().map(|e| &e.key).collect();
                let next = start + page.len();
                let mut result = json!({"items":page,"desktop_active":desktop_active,"desktop_tasks":desktop_tasks,"projects":projects,"total":selected.len(),"next":(next<selected.len()).then_some(next)});
                // A rename outside this page can enter an empty search or move
                // a row across a sort boundary. Compare only names in scope,
                // independently of the current filter, file order and messages.
                let names = data
                    .values()
                    .filter(|e| allowed(e))
                    .filter_map(|e| e.native_name.as_ref().map(|name| (&e.key, &name.text)))
                    .collect::<std::collections::BTreeMap<_, _>>();
                result["names_revision"] = json!(digest(serde_json::to_vec(&names)?));
                // An unnamed rollout can enter an empty search or move between
                // pages. Compare the visible index across filters, independent
                // of iteration order. Never include out-of-scope sessions.
                if parent.is_none() {
                    let mut items = all()
                        .filter(|e| allowed(e))
                        .map(|e| (&e.key, e.stamp, e.known_title(), e.archived))
                        .collect::<Vec<_>>();
                    items.sort_unstable();
                    result["items_revision"] = json!(digest(serde_json::to_vec(&(&items, issue))?));
                    if let Some(issue) = issue {
                        result["antigravity_history"] = json!(issue);
                    }
                }
                if parent.is_some() {
                    result["agent_running"] = json!(
                        selected
                            .iter()
                            .filter(|e| e.agent_status() == "running")
                            .count()
                    );
                }
                Ok(result)
            }
            Op::Transcript { session, .. } | Op::Watch { session, .. }
                if session.starts_with("log-agy-") =>
            {
                let (since, before) = match op {
                    Op::Watch { since, .. } => (since.as_deref(), None),
                    Op::Transcript { before, .. } => (None, *before),
                    _ => unreachable!(),
                };
                // Allow directory verification, writer status and ACP replay
                // to finish under the same ceiling as a managed continuation.
                tokio::time::timeout(
                    Duration::from_secs(25),
                    self.saved_page(cfg, session, machine, &pins, since, before),
                )
                .await
                .context("TIMEOUT")?
            }
            Op::Transcript { session, .. } | Op::Watch { session, .. } => {
                let data = self.view_entries(cfg, session).await?;
                let entry = data
                    .values()
                    .find(|e| &e.key == session)
                    .context("NO_HISTORY")?
                    .clone();
                ensure!(allowed(&entry), "DENIED");
                let (entry, data) = self.selected(cfg, data, &entry).await?;
                let (before, watch, messages) = match op {
                    Op::Transcript {
                        before,
                        tail_messages,
                        ..
                    } => (*before, None, *tail_messages),
                    Op::Watch {
                        since,
                        tail_messages,
                        ..
                    } => (None, Some(since.clone()), *tail_messages),
                    _ => unreachable!(),
                };
                let messages = messages.map(usize::from);
                let cfg = cfg.clone();
                tokio::task::spawn_blocking(move || {
                    let stamp = file_stamp(&checked(&entry.path).context("UNAVAILABLE")?)?;
                    ensure!(
                        stamp.dev == entry.version.dev && stamp.ino == entry.version.ino,
                        "STALE_BINDING"
                    );
                    let updated = stamp
                        .modified
                        .duration_since(std::time::UNIX_EPOCH)?
                        .as_millis() as u64;
                    let writer_busy =
                        entry.engine == "codex" && codex::writer_busy(&cfg, &entry.native);
                    // The working directory and other copies of this thread
                    // may appear or disappear without touching this log.
                    let readiness = check_source(&entry, &data).err().map(|err| err.to_string());
                    let cursor = digest(format!(
                        "{}:{}:{}:{}:{}:{writer_busy}:{}:{}:{}:{readiness:?}:{messages:?}",
                        entry.key,
                        stamp.len,
                        stamp.changed.0,
                        stamp.changed.1,
                        recent(updated),
                        entry.title(),
                        entry.archived,
                        pins.writable
                    ));
                    if let Some(Some(since)) = &watch
                        && *since == cursor
                        && unchanged_parents(&entry, &data)
                    {
                        return Ok(json!({"cursor":cursor}));
                    }
                    // Read current settings first. Decoding the latest images
                    // after an older page can evict the very files it advertises.
                    let mut files = history_files(&entry, &data)?;
                    let mut page = read_since(&mut files, &entry, None, 0, messages)?;
                    if before.is_some() {
                        let settings = page["engine_settings"].take();
                        let resume_error = page["resume_error"].take();
                        drop(page);
                        page = read_since(&mut files, &entry, before, 0, messages)?;
                        page["engine_settings"] = settings;
                        page["resume_error"] = resume_error;
                    }
                    // Authorize the live source before returning any bytes. A cached key
                    // cannot authorize a replacement even if it reused the same inode.
                    let fresh = verify_page(&entry, before)?;
                    page["_media_scope"] = json!(fresh.pin().scoped);
                    page["desktop_running"] = json!(fresh.desktop_running());
                    if entry.engine == "codex" {
                        page["writer_busy"] = json!(writer_busy);
                        page["can_resume"] = json!(fresh.resumable());
                        page["can_fork"] = json!(fresh.forkable(&cfg, machine, pins.writable));
                        if !entry.subagent {
                            page["name"] = json!(entry.title());
                        }
                    }
                    if let Err(err) = check_source(&fresh, &data) {
                        page["resume_error"] = json!(err.to_string());
                    }
                    if before.is_none() {
                        fresh.reply(&mut page);
                        page["observation"] = json!(cursor);
                        page["updated"] = json!(updated);
                    }
                    Ok(page)
                })
                .await?
            }
            _ => bail!("UNSUPPORTED"),
        }
    }
}
// A preview may be readable even if its original working directory has disappeared.
fn check_source(entry: &Entry, entries: &Entries) -> Result<()> {
    check_record(entry, entries)?;
    ensure!(!entry.archived, "ARCHIVED");
    Ok(())
}
// A child's own stamp cannot attest to the frozen prefixes it displays.
fn unchanged_parents<'a>(mut row: &'a Entry, entries: &'a Entries) -> bool {
    for _ in 0..64 {
        let Some(base) = &row.base else { return true };
        let Some(parent) = base.parent(entries) else {
            return false;
        };
        if parent.project != row.project
            || check_record(parent, entries).is_err()
            || !base.confirmed(parent)
        {
            return false;
        }
        row = parent;
    }
    false
}
fn check_record(entry: &Entry, entries: &Entries) -> Result<()> {
    ensure!(!entry.subagent, "READ_ONLY");
    ensure!(
        entries.get(&entry.path).is_some_and(|e| e.key == entry.key)
            && !entries.values().any(|e| e.path != entry.path
                && e.engine == entry.engine
                && e.native == entry.native),
        "AMBIGUOUS_HISTORY"
    );
    verify_project(entry)
}
fn verify_identity(entry: &Entry) -> Result<Entry> {
    verify_indexed(entry, Scan::Latest)
}
fn verify_page(entry: &Entry, before: Option<u64>) -> Result<Entry> {
    verify_indexed(
        entry,
        Scan::Page {
            entry,
            older: before.is_some(),
        },
    )
}
// Reread identity and project on every path. A read-only page can reuse
// activity from a matching index generation. Resume and fork never do.
fn verify_indexed(entry: &Entry, scan: Scan<'_>) -> Result<Entry> {
    let mut fresh = indexed(
        entry.path.clone(),
        entry.engine,
        &path_stamp(&entry.path).context("CORRUPT_HISTORY")?,
        scan,
    )
    .and_then(|e| e.context("INTERNAL_THREAD"))
    .map_err(|_| anyhow::anyhow!("CORRUPT_HISTORY"))?;
    ensure!(fresh.same_file(entry), "STALE_BINDING");
    fresh.summary.key = entry.key.clone();
    Ok(fresh)
}
fn verify_project(entry: &Entry) -> Result<()> {
    ensure!(
        uuid::Uuid::parse_str(&entry.native).is_ok_and(|id| id.to_string() == entry.native),
        "CORRUPT_HISTORY"
    );
    check_project(Path::new(&entry.project))
}
struct HistoryFile {
    file: Log,
    stamp: Stamp,
    len: u64,
    inherited_scope: Option<String>,
}

impl HistoryFile {
    // The first rollout may become visible only after the driver exits.
    // On explicit resume import only rows following our own completion.
    fn after_turn(&mut self, turn: &str) -> Result<u64> {
        let start = self.len.saturating_sub(BLOCK);
        let mut tail = Vec::new();
        self.file.append(start, self.len, &mut tail)?;
        let mut at = start;
        let mut found = None;
        for line in tail.split_inclusive(|b| *b == b'\n') {
            let partial = at == start && start > 0;
            at += line.len() as u64;
            if partial || !line.ends_with(b"\n") {
                continue;
            }
            if let Ok(record) = serde_json::from_slice::<Value>(line)
                && record["type"] == "event_msg"
                && record["payload"]["turn_id"] == turn
                && matches!(
                    record["payload"]["type"].as_str(),
                    Some("task_complete" | "turn_complete")
                )
            {
                ensure!(found.is_none(), "AMBIGUOUS_HISTORY");
                found = Some(at);
            }
        }
        found.context("STALE_BINDING")
    }
}

// Build a logical byte stream from verified, same-project prefixes. Never resolve
// client-supplied paths or follow a parent beyond Codex's frozen fork offset.
fn history_files(e: &Entry, entries: &Entries) -> Result<Vec<HistoryFile>> {
    let mut files = vec![];
    let mut seen = BTreeSet::new();
    let mut row = e;
    let mut boundary: Option<&rollout::Bookmark> = None;
    loop {
        ensure!(
            files.len() < 64 && seen.insert(&row.native),
            "CORRUPT_HISTORY"
        );
        let f = checked(&row.path)?;
        let meta = file_stamp(&f)?;
        ensure!(
            meta.dev == row.version.dev && meta.ino == row.version.ino,
            "STALE_BINDING"
        );
        // Keep a single recent window, not a full tail per ancestor.
        let mut f = Log::open(
            f,
            &row.path,
            meta.len,
            if boundary.is_some() { 0 } else { BLOCK },
            (meta == row.version).then_some(row.prefix.as_ref()),
        )?;
        let end = match boundary {
            Some(bookmark) => bookmark.check(&mut f, meta)?,
            None => f.len,
        };
        files.push(HistoryFile {
            file: f,
            stamp: meta,
            len: end,
            inherited_scope: boundary.map(|_| row.pin().scoped),
        });
        let Some(bookmark) = &row.base else {
            break;
        };
        row = bookmark.parent(entries).context("MISSING_HISTORY_BASE")?;
        ensure!(
            row.project == e.project && !row.subagent,
            "MISSING_HISTORY_BASE"
        );
        // A frozen parent is read-only input even when Codex archived it.
        check_record(&verify_identity(row)?, entries)?;
        boundary = Some(bookmark);
    }
    files.reverse();
    Ok(files)
}
fn read_page(e: &Entry, before: Option<u64>, entries: &Entries) -> Result<Value> {
    read_window(&mut history_files(e, entries)?, e, before)
}
fn claude_entry(path: PathBuf, sid: &str) -> Result<Entry> {
    let meta = path_stamp(&path)?;
    let entry =
        indexed(path, "claude", &meta, Scan::Discover { warm: false })?.context("NO_HISTORY")?;
    ensure!(entry.native == sid, "STALE_BINDING");
    Ok(entry)
}
pub(super) fn claude_tail(path: PathBuf, sid: &str, project: &Path) -> Result<Vec<u8>> {
    let entry = claude_entry(path, sid)?;
    ensure!(Path::new(&entry.project) == project, "STALE_BINDING");
    let HistoryFile { mut file, len, .. } = history_files(&entry, &Entries::new())?
        .pop()
        .context("NO_HISTORY")?;
    let start = len.saturating_sub(512 * 1024 + 1);
    let mut tail = Vec::new();
    file.append(start, len, &mut tail)?;
    if start > 0 {
        let skip = tail
            .iter()
            .position(|b| *b == b'\n')
            .map_or(tail.len(), |n| n + 1);
        tail.drain(..skip);
    }
    Ok(tail)
}
// A live Claude registration proves the process directory. The transcript
// selected by UUID must independently be in scope for this caller.
pub(super) fn claude_page(
    path: PathBuf,
    sid: &str,
    project: Option<&Path>,
    before: Option<u64>,
) -> Result<Value> {
    let entry = claude_entry(path, sid)?;
    let recorded = Path::new(&entry.project);
    if !recorded.is_absolute() && before.is_none() {
        // A new /bg log may contain only mode records. Trust the verified
        // registration for liveness, never for access to unscoped content.
        return Ok(json!({"events": [], "partial": true}));
    }
    ensure!(
        recorded.is_absolute() && project.is_none_or(|p| p == recorded),
        "STALE_BINDING"
    );
    let mut page = read_page(&entry, before, &Entries::new())?;
    if before.is_none() {
        entry.reply(&mut page);
    }
    Ok(page)
}
// Native call IDs can recur. Walk backwards within a turn, using Claude's
// source message when present, otherwise pairing a result at most once.
#[derive(Default)]
struct ArchiveCalls {
    results: HashSet<String>,
    unlinked: HashMap<(&'static str, String), Option<String>>,
    // Completed unlinked pairs survive a turn boundary, unlike candidates.
    // Resolve the result to its start so appending it preserves the row ID.
    pairs: HashMap<String, String>,
}
impl ArchiveCalls {
    fn clear(&mut self) {
        self.results.clear();
        self.unlinked.clear();
    }
    fn codex(
        &mut self,
        v: &Value,
        offset: u64,
        rows: &mut Vec<Value>,
        following: Option<&mut Value>,
    ) {
        codex::record(v, rows);
        let p = &v["payload"];
        let (family, start) = match (v["type"].as_str(), p["type"].as_str()) {
            (Some("response_item"), Some("function_call")) => ("function", true),
            (Some("response_item"), Some("function_call_output")) => ("function", false),
            (Some("response_item"), Some("custom_tool_call")) => ("custom", true),
            (Some("response_item"), Some("custom_tool_call_output")) => ("custom", false),
            (Some("response_item"), Some("web_search_call")) => ("search", true),
            (Some("turn_context"), _) => return self.clear(),
            (Some("session_meta"), _)
            | (
                Some("event_msg"),
                Some(
                    "task_started" | "turn_started" | "user_message" | "task_complete"
                    | "turn_complete" | "turn_aborted" | "shutdown_complete" | "thread_rolled_back",
                ),
            ) => {
                // A native lifecycle record can be invisible in the transcript.
                // Keep the boundary without exporting a writable turn handle.
                if let Some(first) = following
                    && (first["kind"] == "tool" || first["role"] == "system")
                {
                    first["turn_boundary"] = json!(true);
                }
                return self.clear();
            }
            (Some("response_item"), Some("message")) if p["role"] == "user" => return self.clear(),
            _ => return,
        };
        self.scope(rows, offset, family, start, &Value::Null);
    }
    fn claude(&mut self, v: &Value, offset: u64, rows: &mut Vec<Value>) {
        claude::record(v, rows);
        if rows
            .iter()
            .any(|r| matches!(r["role"].as_str(), Some("user" | "peer")))
        {
            self.clear();
        }
        let start = v["type"] == "assistant";
        let source = if start {
            &v["uuid"]
        } else {
            &v["sourceToolAssistantUUID"]
        };
        self.scope(rows, offset, "claude", start, source);
    }
    fn scope(
        &mut self,
        rows: &mut [Value],
        offset: u64,
        family: &'static str,
        start: bool,
        source: &Value,
    ) {
        for row in rows.iter_mut().filter(|r| r["kind"] == "tool") {
            let Some(id) = row["id"].as_str().filter(|s| !s.is_empty()) else {
                row["id"] = Value::Null;
                continue;
            };
            let scoped = match source.as_str().filter(|s| uuid::Uuid::parse_str(s).is_ok()) {
                Some(uuid) => binding("tool", uuid, id),
                None => binding("tool", &offset.to_string(), id),
            };
            let key = (family, id.to_owned());
            if start {
                if !self.results.remove(&scoped)
                    && let Some(Some(result)) = self.unlinked.get(&key)
                {
                    if self.results.remove(result) {
                        self.pairs.insert(result.clone(), scoped.clone());
                    } else {
                        // Two starts before one result are ambiguous too.
                        self.pairs.remove(result);
                    }
                }
            } else {
                if source.is_null() {
                    let candidate = match self.unlinked.remove(&key) {
                        Some(None) => None,
                        Some(Some(prev)) if self.results.contains(&prev) => None,
                        _ => Some(scoped.clone()),
                    };
                    self.unlinked.insert(key, candidate);
                }
                self.results.insert(scoped.clone());
            }
            row["id"] = json!(scoped);
        }
    }
}

fn read_window(files: &mut [HistoryFile], entry: &Entry, before: Option<u64>) -> Result<Value> {
    read_since(files, entry, before, 0, None)
}
fn read_since(
    files: &mut [HistoryFile],
    entry: &Entry,
    before: Option<u64>,
    after: u64,
    max_messages: Option<usize>,
) -> Result<Value> {
    let engine = entry.engine;
    let native = entry.native.as_str();
    let inherited = entry.inherited;
    let mut size = 0u64;
    let mut sources = vec![];
    for segment in files.iter() {
        size = size.checked_add(segment.len).context("BAD_CURSOR")?;
        if let Some(scope) = segment.inherited_scope.clone() {
            sources.push((size, scope));
        }
    }
    let end = before.unwrap_or(size);
    ensure!(end <= size && size < MEMORY_BASE, "BAD_CURSOR");
    let floor = files[0]
        .file
        .prefix_len(end, inherited.unwrap_or(0))?
        .max(after);
    // Images can occupy more than one normal page. Only widen the window
    // when even the final record would otherwise be lost. Leave room for
    // base64 expansion of a full upload and the preceding line delimiter.
    let mut start = end.saturating_sub(BLOCK).max(floor);
    let mut data = Vec::new();
    loop {
        let mut offset = 0;
        data.clear();
        for HistoryFile { file: f, len, .. } in files.iter_mut() {
            let from = start.saturating_sub(offset);
            let to = end.saturating_sub(offset).min(*len);
            if from < to {
                f.append(from, to, &mut data)?;
            }
            offset += *len;
        }
        ensure!(data.len() as u64 == end - start, "STALE_BINDING");
        if start == floor
            || end - start >= files::MEDIA_FRAME as u64
            || data.strip_suffix(b"\n").unwrap_or(&data).contains(&b'\n')
        {
            break;
        }
        let window = if end - start < RECORD_LIMIT {
            RECORD_LIMIT
        } else {
            files::MEDIA_FRAME as u64
        };
        start = end.saturating_sub(window).max(floor);
    }
    // For an ordinary file use only bytes already in the latest page, never
    // a frozen ancestor or a partial tail. No extra full-file read on open.
    if before.is_none() && entry.engine == "codex" {
        let current = files.last().context("CORRUPT_HISTORY")?;
        entry.prefix.remember(&current.file, current.stamp, &data)?;
    }
    // After the visible page fills, metadata lookup can still reach the
    // left edge of the byte window. Only the pagination cursor freezes.
    let mut scan = end;
    let mut cursor = end;
    let mut blocks: Vec<(u64, Vec<Value>)> = vec![];
    let mut count = 0;
    let mut messages = 0;
    let mut prose_bytes = 0;
    let mut calls = BTreeSet::new();
    let mut tools = ArchiveCalls::default();
    let mut tool_edge = None;
    let mut older_tool = false;
    let mut skipped = false;
    let mut malformed = false;
    let mut settings = EngineSettings::default();
    let mut context_seen = false;
    let mut page_full = false;
    for line in newest_lines(&data) {
        let next = scan - line.len() as u64;
        scan = next;
        if next == start && start > floor {
            // A single oversized line can cross the entire window. It is not proof of damage.
            if cursor == end {
                skipped = true;
                cursor = next;
            }
            break;
        }
        let mut rows = vec![];
        if engine == "claude" && !line.ends_with(b"\n") {
            skipped = true;
            cursor = next;
            continue;
        }
        if let Ok(v) = serde_json::from_slice::<Value>(line)
            && v.is_object()
        {
            if before.is_none() && !context_seen {
                if engine == "codex" && v["type"] == "turn_context" {
                    settings = codex::settings(&v["payload"]);
                    context_seen = true;
                } else if engine == "claude" && v["sessionId"] == native {
                    let mut found = EngineSettings::default();
                    claude::settings(&v, &mut found);
                    if settings.model.is_none() && found.model.is_some() {
                        settings.model = found.model;
                        settings.effort = found.effort;
                    }
                    settings.permission_mode = settings.permission_mode.or(found.permission_mode);
                    context_seen = settings.permission_mode.is_some() && settings.model.is_some();
                }
            }
            if page_full {
                if context_seen {
                    break;
                }
                continue;
            }
            if engine == "claude" {
                if v["sessionId"] == native && v["isSidechain"] != true {
                    tools.claude(&v, next, &mut rows)
                }
            } else {
                let following = blocks.last_mut().and_then(|(_, rows)| rows.first_mut());
                tools.codex(&v, next, &mut rows, following)
            }
        } else if !line.iter().all(u8::is_ascii_whitespace) {
            ensure!(after == 0, "CORRUPT_HISTORY");
            malformed = true;
            skipped = true;
        }
        if page_full {
            // Blank or malformed metadata lines cannot move a settled cut.
            continue;
        }
        // Measure visible rows, not wire fragments. The matching call and result
        // share one slot even when they land exactly at the page boundary.
        let mut added = 0;
        let mut prose = 0;
        for row in &rows {
            if row["kind"] == "tool"
                && let Some(id) = row["id"].as_str()
                && !calls.insert(id.to_owned())
            {
                continue;
            }
            if matches!(row["role"].as_str(), Some("assistant" | "user")) && row["kind"] != "tool" {
                prose += 1;
                prose_bytes += row["text"].as_str().map_or(0, str::len);
            }
            added += 1;
        }
        // Compact views opt into a soft byte budget. Leave enough prose
        // for a cached window to overlap after a burst of new messages.
        // Tool groups, raw detail lookups and internal replay keep their span.
        let dense = max_messages.is_some() && messages >= 32 && prose > 0 && prose_bytes > 8 * 1024;
        let full = messages + prose > max_messages.unwrap_or(96) || dense;
        if count > 0 && (count + added > 96 + tools.pairs.len() || full) {
            older_tool = rows.last().is_some_and(|row| row["kind"] == "tool");
            if before.is_some() || context_seen {
                break;
            }
            // Keep looking for the turn context inside this bounded buffer, without moving the cursor.
            page_full = true;
            continue;
        }
        for (index, event) in rows.iter_mut().enumerate() {
            event["position"] = json!(format!("{next}-{index}"));
            // An inherited line still belongs to the verified prefix that
            // supplied its bytes. Never look up the child's own rows there.
            if event["role"] == "user"
                && event["attachments"].is_array()
                && let Some((_, source)) = sources.iter().find(|(end, _)| next < *end)
            {
                event["_media_scope"] = json!(source);
            }
        }
        messages += prose;
        count += added;
        if !rows.is_empty() {
            if tools.results.is_empty() {
                tool_edge = None;
            } else {
                tool_edge.get_or_insert((cursor, blocks.len()));
            }
            blocks.push((cursor, rows));
        }
        cursor = next;
    }
    // Keep parallel results with their calls on the older page. Always
    // make progress if the tool group itself exceeds a whole window.
    if cursor > floor
        && let Some((edge, kept)) = tool_edge
        && kept > 0
    {
        blocks.truncate(kept);
        cursor = edge;
        older_tool = true;
    }
    // An interruption closes the entire run of calls. If the page cuts
    // between calls, move the visible fragment with its notice. Blocks are
    // newest first; keep at least one to advance past overlong groups.
    if cursor > floor
        && let Some(kept) = blocks.iter().rposition(|(_, rows)| {
            !older_tool || rows[0]["kind"] != "tool" || rows[0]["turn_boundary"] == true
        })
        && kept > 0
        && let (end, rows) = &blocks[kept]
        && rows[0]["notice"] == "turn_aborted"
        && rows[0]["turn_boundary"] != true
    {
        cursor = *end;
        blocks.truncate(kept);
    }
    if cursor <= floor {
        cursor = 0;
    }
    let mut events = vec![];
    for mut v in blocks.into_iter().rev().flat_map(|(_, rows)| rows) {
        if let Some(start) = v["id"].as_str().and_then(|id| tools.pairs.get(id)) {
            v["id"] = json!(start);
        } else if v["kind"] == "tool"
            && v["id"].is_null()
            && v["_native"].is_array()
            && let Some(position) = v["position"].as_str()
        {
            // Give a standalone archive record a read handle only after
            // pairing. A missing call ID never links inputs to outputs.
            let fingerprint = digest(serde_json::to_vec(&v["_native"])?);
            v["id"] = json!(binding("record", position, &fingerprint));
            v["record"] = json!(fingerprint);
        }
        push(&mut events, v)
    }
    let mut page = json!({"session":entry.key,"events":events,"before":(cursor>0).then_some(cursor),"partial":skipped || cursor>0});
    if before.is_none() {
        page["engine_settings"] = json!(settings);
    }
    if malformed && before.is_none() {
        page["resume_error"] = json!("CORRUPT_HISTORY");
    }
    Ok(page)
}
