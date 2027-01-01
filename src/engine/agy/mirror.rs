//! Guide: docs/components/antigravity.md
//! A mirror is a projection of an already authorized ACP record, never a binding.
use super::*;
use crate::platform::{self, Stamp};
use rusqlite::{Connection, OpenFlags};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};

const WINDOW: u64 = 16 << 20;
const MAX_ROWS: usize = 128;

fn profile() -> Option<PathBuf> {
    let root = if let Some(dir) =
        std::env::var_os("ANTIGRAVITY_CLI_CONFIG_DIR").filter(|v| !v.is_empty())
    {
        PathBuf::from(dir)
    } else {
        let dir = PathBuf::from(platform::home()).join(".gemini");
        if !platform::owned_dir(&dir) {
            return None;
        }
        dir.join("antigravity-cli")
    };
    (root.is_absolute() && platform::owned_dir(&root)).then_some(root)
}

// Don't open databases through redirects, create sidecars or force checkpoints.
// A live WAL needs its existing shared-memory index. Immutable readers ignore WAL.
fn database(path: &Path) -> Result<Connection> {
    let stamp = platform::path_stamp(path)?;
    ensure!(
        stamp == platform::file_stamp(&platform::checked(path)?)?,
        "UNSAFE_FILE"
    );
    let mut uri = reqwest::Url::from_file_path(path)
        .ok()
        .context("BAD_PATH")?;
    let wal = path.with_extension("db-wal");
    if wal.try_exists()? {
        platform::checked(&wal)?;
        platform::checked(&path.with_extension("db-shm"))?;
    } else {
        ensure!(!path.with_extension("db-journal").try_exists()?, "BUSY");
        uri.set_query(Some("immutable=1"));
    }
    let db = Connection::open_with_flags(
        uri.as_str(),
        OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_URI
            | OpenFlags::SQLITE_OPEN_NOFOLLOW
            | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    db.busy_timeout(Duration::ZERO)?;
    db.execute_batch("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF;")?;
    ensure!(stamp == platform::path_stamp(path)?, "STALE_BINDING");
    Ok(db)
}

fn summary(root: &Path, row: &saved::Saved) -> Result<u64> {
    let db = database(&root.join("conversation_summaries.db"))?;
    let mut stmt = db.prepare(
        "SELECT substr(workspace_uris,1,16385),step_count FROM conversation_summaries
         WHERE conversation_id=?1 LIMIT 2",
    )?;
    let mut rows = stmt.query([&row.id])?;
    let first = rows.next()?.context("NO_HISTORY")?;
    let uris: String = first.get(0)?;
    let count = first.get::<_, u64>(1)?;
    ensure!(
        rows.next()?.is_none() && uris.len() <= 16384,
        "AMBIGUOUS_HISTORY"
    );
    let paths = serde_json::from_str::<Vec<String>>(&uris)?;
    let [uri] = paths.as_slice() else {
        bail!("DENIED")
    };
    let url = reqwest::Url::parse(uri)?;
    ensure!(
        url.scheme() == "file"
            && url.host().is_none()
            && url.query().is_none()
            && url.fragment().is_none(),
        "DENIED"
    );
    let path = url
        .to_file_path()
        .map_err(|_| anyhow::anyhow!("BAD_PATH"))?;
    ensure!(path == row.project, "DENIED");
    Ok(count)
}

// Step payloads are not a stable text format. Use only the native high-water
// mark to detect a missing tail, never turn private binary data into messages.
fn step_count(root: &Path, id: &str) -> Option<u64> {
    let folder = root.join("conversations");
    if !platform::owned_dir(&folder) {
        return None;
    }
    let db = database(&folder.join(format!("{id}.db"))).ok()?;
    let last: u64 = db
        .query_row("SELECT idx FROM steps ORDER BY idx DESC LIMIT 1", [], |r| {
            r.get(0)
        })
        .ok()?;
    last.checked_add(1)
}

// Keep opaque continuations in the host. An offset inside a huge line is
// only valid in skip mode, never as a user-supplied JSON record boundary.
pub(crate) const CURSOR_BASE: u64 = 1 << 51;
#[derive(Clone, Default)]
pub(crate) struct Cursors(Arc<std::sync::Mutex<std::collections::VecDeque<Continuation>>>);

struct Continuation {
    token: u64,
    scope: String,
    stamp: Stamp,
    end: u64,
    skipping: bool,
    newer: Option<u64>,
}

fn unchanged_prefix(old: Stamp, now: Stamp) -> bool {
    old == now || (old.dev == now.dev && old.ino == now.ino && old.len < now.len)
}

impl Cursors {
    fn resume(&self, token: u64, scope: &str, stamp: Stamp) -> Result<(u64, bool, Option<u64>)> {
        let entries = self.0.lock().unwrap();
        entries
            .iter()
            .rev()
            .find(|c| c.token == token && c.scope == scope && unchanged_prefix(c.stamp, stamp))
            .map(|c| (c.end, c.skipping, c.newer))
            .context("BAD_CURSOR")
    }

    fn issue(
        &self,
        scope: &str,
        stamp: Stamp,
        end: u64,
        skipping: bool,
        newer: Option<u64>,
    ) -> u64 {
        // Stable, decreasing and exactly representable by a JS Number. The
        // number alone never authorizes a read, even on a prefix collision.
        let token = CURSOR_BASE
            + u64::from_str_radix(&scope[..12], 16).unwrap()
            + end * 2
            + u64::from(skipping);
        let mut entries = self.0.lock().unwrap();
        if !entries
            .iter()
            .rev()
            .any(|c| c.token == token && c.scope == scope && unchanged_prefix(c.stamp, stamp))
        {
            if entries.len() >= 4096 {
                entries.pop_front();
            }
            entries.push_back(Continuation {
                token,
                scope: scope.into(),
                stamp,
                end,
                skipping,
                newer,
            });
        }
        token
    }
}

struct Mirror {
    file: File,
    stamp: Stamp,
    path: PathBuf,
    expected: u64,
}
impl Mirror {
    fn open(row: &saved::Saved) -> Result<Self> {
        let mut path = profile().context("NO_HISTORY")?;
        let expected = summary(&path, row)?.max(step_count(&path, &row.id).unwrap_or_default());
        for component in ["brain", &row.id, ".system_generated", "logs"] {
            path.push(component);
            ensure!(platform::owned_dir(&path), "UNSAFE_FILE");
        }
        path.push("transcript_full.jsonl");
        let file = platform::checked(&path)?;
        let stamp = platform::file_stamp(&file)?;
        ensure!(
            stamp == platform::path_stamp(&path)? && stamp.len < (1 << 46),
            "UNSAFE_FILE"
        );
        Ok(Self {
            file,
            stamp,
            path,
            expected,
        })
    }

    fn revision(&self) -> String {
        let s = self.stamp;
        digest(format!(
            "{}:{}:{}:{:?}:{:?}:{}",
            s.dev, s.ino, s.len, s.changed, s.modified, self.expected
        ))
    }

    fn page(
        &mut self,
        row: &saved::Saved,
        before: Option<u64>,
        cursors: &Cursors,
        scope: &str,
    ) -> Result<Value> {
        let (end, skipping, mut newer) = match before {
            Some(token) => cursors.resume(token, scope, self.stamp)?,
            None => (self.stamp.len, false, None),
        };
        let start = end.saturating_sub(WINDOW);
        let begin = start.saturating_sub(1);
        self.file.seek(SeekFrom::Start(begin))?;
        let mut buf = vec![0u8; (end - begin) as usize];
        self.file.read_exact(&mut buf)?;
        ensure!(
            unchanged_prefix(self.stamp, platform::path_stamp(&self.path)?),
            "STALE_BINDING"
        );
        let aligned = start == 0 || buf[0] == b'\n';
        let mut data = &buf[(start - begin) as usize..];
        let mut steps = Vec::new();
        let mut cost = 0;
        let mut missing = skipping;
        let mut conflict = false;
        let mut next = None;
        let mut previous = None;
        if skipping {
            // Consume only the remainder of the discarded line. An empty
            // page still advances, with at most one window read per request.
            let edge = data.iter().rposition(|b| *b == b'\n').map_or(0, |i| i + 1);
            data = &data[..edge];
            if edge == 0 && start > 0 {
                next = Some((start, !aligned));
            }
        } else if before.is_some() {
            ensure!(data.ends_with(b"\n"), "BAD_CURSOR");
        }
        let mut position = start + data.len() as u64;
        for line in data.split_inclusive(|b| *b == b'\n').rev() {
            let offset = position - line.len() as u64;
            if offset == start && !aligned {
                missing = true;
                next = Some(if position < end {
                    (position, false)
                } else {
                    (start, true)
                });
                break;
            }
            let parsed = serde_json::from_slice::<Value>(line)
                .ok()
                .filter(|v| v["step_index"].is_u64());
            let Some(step) = parsed else {
                missing = true;
                position = offset;
                continue;
            };
            ensure!(
                step.get("conversation_id").is_none_or(|id| id == &row.id),
                "STALE_BINDING"
            );
            let n = step["step_index"].as_u64().unwrap();
            // Compare even the first excluded candidate, before both
            // page budgets. The native index can lag a live append.
            let raw = line.strip_suffix(b"\n").unwrap_or(line);
            let raw = raw.strip_suffix(b"\r").unwrap_or(raw);
            if let Some(next_index) = newer {
                missing |= n.checked_add(1) != Some(next_index);
                if n == next_index && previous == Some(raw) {
                    position = offset;
                    continue;
                }
                conflict |= n >= next_index;
            } else if before.is_none() {
                missing |= n.saturating_add(1) < self.expected;
            }
            let calls = step["tool_calls"].as_array().map_or(0, Vec::len);
            let weight = 1 + calls.min(32);
            if cost + weight > MAX_ROWS || steps.len() >= 64 {
                next = Some((position, false));
                break;
            }
            missing |= calls > 32;
            newer = Some(n);
            previous = Some(raw);
            steps.push((offset, step));
            cost += weight;
            position = offset;
        }
        // A window can align exactly with a record. There are still earlier
        // bytes, and the next page must compare its first step with this one.
        if next.is_none() && start > 0 {
            next = Some((start, false));
        }
        // Don't separate a result run from its planner at the page boundary.
        // Move the run into the older page only when this one still advances.
        if next.is_some()
            && let Some(last) = steps.iter().rposition(|(_, s)| {
                !matches!(
                    s["type"].as_str(),
                    Some("GENERIC" | "CORTEX_STEP_TYPE_GENERIC")
                )
            })
            && last + 1 < steps.len()
        {
            steps.truncate(last + 1);
            next = Some((steps[last].0, false));
        }
        if next.is_none()
            && (newer.is_some_and(|v| v > 0)
                || (before.is_none() && steps.is_empty() && self.expected > 0))
        {
            missing = true;
        }
        let edge = steps
            .last()
            .and_then(|(_, step)| step["step_index"].as_u64());
        let next = next.map(|(at, skip)| cursors.issue(scope, self.stamp, at, skip, edge));
        let mut history = History::default();
        for (offset, step) in steps.into_iter().rev() {
            if conflict {
                history.pending.clear();
            }
            history.add(&row.key, scope, offset, &step);
        }
        missing |= history.unsupported;
        let mut page = json!({"history_unrecognized":history.unsupported,"history_state":history.state.unwrap_or("unknown"),"mirror_id":scope,"writer_busy":true,"history_source":"local","mirror_format":2,"events":history.rows,
            "before":next,"partial":missing || next.is_some(),"history_incomplete":missing});
        if let Some(usage) = history.usage {
            page["usage"] = usage;
        }
        Ok(page)
    }
}

// Even an unchanged ACP updatedAt can have new local steps. Check the small
// identity records on watch, but don't parse the JSONL unless the cursor moved.
pub(crate) async fn busy(
    row: &saved::Saved,
    base: String,
    since: Option<&str>,
    before: Option<u64>,
    cursors: Cursors,
    reader: &str,
) -> Result<Value> {
    let row = row.clone();
    let reader = reader.to_owned();
    let since = since.map(str::to_owned);
    tokio::task::spawn_blocking(move || {
        let mut mirror = Mirror::open(&row).ok();
        let revision = mirror.as_ref().map(Mirror::revision).unwrap_or_default();
        let cursor = digest(format!("{base}:{revision}"));
        if since.as_ref() == Some(&cursor) {
            return Ok(json!({"cursor":cursor}));
        }
        let mut page = match &mut mirror {
            Some(m) => {
                let scope = digest(format!(
                    "{}:{}:{}:{}",
                    reader, row.key, m.stamp.dev, m.stamp.ino
                ));
                m.page(&row, before, &cursors, &scope)?
            }
            None if before.is_some() => bail!("BAD_CURSOR"),
            None => json!({
                "writer_busy":true, "events":[], "partial":true, "history_source":"unavailable"
            }),
        };
        page["observation"] = json!(cursor);
        Ok(page)
    })
    .await?
}

#[derive(Default)]
struct History {
    unsupported: bool,
    // This is a bounded projection of the last known native step. It never
    // includes tool arguments or engine diagnostics, and unknown structures
    // remain unknown instead of being guessed as an active turn.
    state: Option<&'static str>,
    rows: Vec<Value>,
    pending: Vec<(u64, Option<String>, usize)>,
    usage: Option<Value>,
}

fn user_body(s: &str) -> &str {
    if let Some((_, rest)) = s.split_once("<USER_REQUEST>")
        && let Some((request, _)) = rest.rsplit_once("</USER_REQUEST>")
    {
        return request.trim();
    }
    s
}

fn step_status(step: &Value) -> &'static str {
    if step["exit_code"].as_i64().is_some_and(|code| code != 0) {
        return "failed";
    }
    match step["status"]
        .as_str()
        .unwrap_or_default()
        .trim_start_matches("CORTEX_STEP_STATUS_")
    {
        "DONE" | "COMPLETED" => "done",
        "ERROR" | "FAILED" | "CANCELLED" | "CANCELED" => "failed",
        "RUNNING" | "PENDING" => "running",
        _ => "unknown",
    }
}

fn generic_state(step: &Value) -> &'static str {
    if step["exit_code"].as_i64().is_some_and(|code| code != 0) {
        return "failed";
    }
    match step["status"]
        .as_str()
        .unwrap_or_default()
        .trim_start_matches("CORTEX_STEP_STATUS_")
    {
        "PENDING" | "WAITING_CONFIRMATION" | "WAITING_FOR_CONFIRMATION" => "waiting_confirmation",
        "RUNNING" => "running_tool",
        "ERROR" | "FAILED" | "CANCELLED" | "CANCELED" => "failed",
        // A completed tool is followed by another planner/model step in a
        // normal turn. Keep the state active until that step arrives.
        "DONE" | "COMPLETED" => "running",
        _ => "unknown",
    }
}

// A rewritten mirror can reuse a byte offset and even the provider's ID.
// Bind to the call, not the whole file revision, so appends still work.
fn tool_id(scope: &str, offset: u64, slot: Option<usize>, source: &Value) -> String {
    let record = serde_json::to_vec(&(offset, slot, source)).unwrap();
    binding("tool", scope, &digest(record))
}

impl History {
    fn add(&mut self, key: &str, scope: &str, offset: u64, step: &Value) {
        let index = step["step_index"].as_u64().unwrap();
        let kind = step["type"]
            .as_str()
            .unwrap_or_default()
            .trim_start_matches("CORTEX_STEP_TYPE_");
        let text = step["content"].as_str().unwrap_or_default();
        let at = &step["created_at"];
        let base = offset * 64;
        let start = self.rows.len();
        if kind != "GENERIC" {
            self.pending.clear();
        }
        match kind {
            "USER_INPUT"
                if matches!(
                    step["source"].as_str(),
                    None | Some("USER_EXPLICIT" | "USER")
                ) =>
            {
                self.state = Some("running");
                let mut message = text_event("user", user_body(text));
                content::mirror_media(&mut message, &step["media"]);
                self.rows.push(message);
            }
            "PLANNER_RESPONSE" | "MODEL_RESPONSE" => {
                self.state = Some(
                    if step["tool_calls"]
                        .as_array()
                        .is_some_and(|calls| !calls.is_empty())
                    {
                        "running_tool"
                    } else {
                        "completed"
                    },
                );
                let mut usage = json!({});
                for field in [
                    "input_tokens",
                    "output_tokens",
                    "cache_read_tokens",
                    "cache_write_tokens",
                    "context_window",
                ] {
                    if let Some(n) = step[field].as_u64() {
                        usage[field] = json!(n);
                    }
                }
                if !usage.as_object().unwrap().is_empty() {
                    self.usage = Some(usage.clone());
                }
                let mut message = text_event("assistant", text);
                content::mirror_media(&mut message, &step["media"]);
                if !text.is_empty() || message["attachments"].is_array() {
                    let id = step["response_id"]
                        .as_str()
                        .map(str::to_owned)
                        .unwrap_or_else(|| index.to_string());
                    message["message_ref"] = json!(binding("msg", key, &id));
                    self.rows.push(message);
                }
                for (i, call) in step["tool_calls"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .take(32)
                    .enumerate()
                {
                    let id = tool_id(scope, offset, Some(i), call);
                    let args = &call["args"];
                    let input = args
                        .as_str()
                        .and_then(|s| serde_json::from_str::<Value>(s).ok());
                    let event = detail(
                        tool(&json!(id), &call["name"], "unknown"),
                        "input",
                        input.as_ref().unwrap_or(args),
                    );
                    self.pending.push((
                        index.saturating_add(i as u64 + 1),
                        call["id"].as_str().map(str::to_owned),
                        self.rows.len(),
                    ));
                    let mut record = call.clone();
                    if let Some(parsed) = input {
                        record["args"] = parsed;
                    }
                    self.rows.push(native(event, &record));
                }
                if let Some(first) = self.rows.get_mut(start) {
                    if !usage.as_object().unwrap().is_empty() {
                        first["usage"] = usage;
                    }
                    if let Some(model) = step["model"].as_str().filter(|s| s.len() <= 160) {
                        first["model"] = json!(clean(model));
                    }
                }
            }
            "GENERIC" => {
                self.state = Some(generic_state(step));
                let mut matches = self.pending.iter().filter(|(expected, id, _)| {
                    if let Some(actual) = step["tool_call_id"].as_str() {
                        id.as_deref() == Some(actual)
                    } else {
                        *expected == index
                    }
                });
                let paired = matches
                    .next()
                    .filter(|_| matches.next().is_none())
                    .map(|p| p.2);
                let id = paired
                    .map(|i| self.rows[i]["id"].clone())
                    .unwrap_or_else(|| json!(tool_id(scope, offset, None, step)));
                let mut event = detail(
                    tool(&id, &step["tool_name"], step_status(step)),
                    "output",
                    &step["content"],
                );
                if let Some(code) = step["exit_code"].as_i64() {
                    event["exit_code"] = json!(code);
                }
                content::mirror_media(&mut event, &step["media"]);
                // Tool detail is a separate projection. Do not send the original
                // media list (including local URIs) through that channel.
                let mut record = step.clone();
                record.as_object_mut().unwrap().remove("media");
                let event = native(event, &record);
                if let Some(i) = paired {
                    let old = &mut self.rows[i];
                    merge_tool(old, &event);
                    if event["exit_code"].is_number() {
                        old["exit_code"] = event["exit_code"].clone();
                    }
                } else {
                    self.rows.push(event);
                }
            }
            "ERROR" | "ERROR_MESSAGE" => {
                self.state = Some("failed");
                // Never export free-form engine diagnostics or local paths.
                self.rows
                    .push(text_event("system", prompt_failure(&step["error"])));
            }
            "CHECKPOINT" | "CONTEXT_CHECKPOINT" => {
                self.rows.push(text_event("system", "已压缩上下文"))
            }
            "SYSTEM_MESSAGE" | "USER_INPUT" => (),
            _ => {
                self.unsupported = true;
                self.state = Some("unknown");
            }
        }
        for (i, e) in self.rows[start..].iter_mut().enumerate() {
            *e = stamped(e.take(), at, "engine");
            e["position"] = json!(base + i as u64);
        }
    }
}

#[test]
fn read_only_index_follows_committed_workspace_in_wal() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = platform::canonical_project(tmp.path())?.join("对话 #1");
    std::fs::create_dir(&root)?;
    let index = root.join("conversation_summaries.db");
    let row = saved::Saved {
        key: "sample".into(),
        id: Uuid::new_v4().to_string(),
        project: root.clone(),
        title: String::new(),
        stamp: 0,
        fork: false,
    };
    let uri = reqwest::Url::from_file_path(&root).unwrap();
    let mut owner = Connection::open(&index)?;
    owner.execute_batch("PRAGMA journal_mode=WAL;
        CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, workspace_uris TEXT, step_count INTEGER);")?;
    owner.execute(
        "INSERT INTO conversation_summaries VALUES(?1, ?2, 4)",
        [&row.id, &json!([uri.as_str()]).to_string()],
    )?;
    let change = owner.transaction()?;
    change.execute("UPDATE conversation_summaries SET workspace_uris='[]'", [])?;
    assert_eq!(summary(&root, &row)?, 4);
    assert!(
        database(&index)?
            .execute("DELETE FROM conversation_summaries", [])
            .is_err()
    );
    change.commit()?;
    assert!(summary(&root, &row).is_err());
    drop(owner);
    assert!(summary(&root, &row).is_err());
    Ok(())
}
