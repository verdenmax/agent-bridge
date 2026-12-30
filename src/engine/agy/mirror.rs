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

    fn page(&mut self, row: &saved::Saved, before: Option<u64>) -> Result<Value> {
        let end = before.unwrap_or(self.stamp.len);
        ensure!(end <= self.stamp.len, "BAD_CURSOR");
        let start = end.saturating_sub(WINDOW);
        self.file.seek(SeekFrom::Start(start))?;
        let mut data = vec![0u8; (end - start) as usize];
        self.file.read_exact(&mut data)?;
        let after = platform::path_stamp(&self.path)?;
        // An append leaves the captured prefix valid. The next watch will
        // observe its new length. Do not follow a replacement or truncation.
        ensure!(
            after == self.stamp
                || (after.dev == self.stamp.dev
                    && after.ino == self.stamp.ino
                    && after.len > self.stamp.len),
            "STALE_BINDING"
        );
        if before.is_some() {
            ensure!(data.ends_with(b"\n"), "BAD_CURSOR");
        }
        // Keep one whole step and its embedded calls together. Cursors are
        // absolute byte boundaries in this log, separate from live memory IDs.
        let mut steps = Vec::new();
        let mut position = end;
        let mut cost = 0;
        let mut missing = false;
        let mut next = None;
        let mut newer = if before.is_none() {
            Some(self.expected)
        } else {
            None
        };
        for line in data.split_inclusive(|b| *b == b'\n').rev() {
            let offset = position - line.len() as u64;
            if offset == start && start != 0 {
                missing = true;
                if position < end {
                    next = Some(position);
                }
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
            let calls = step["tool_calls"].as_array().map_or(0, Vec::len);
            let weight = 1 + calls.min(32);
            if cost + weight > MAX_ROWS || steps.len() >= 64 {
                next = Some(position);
                break;
            }
            missing |= calls > 32 || newer.is_some_and(|v| v > n.saturating_add(1));
            newer = Some(n);
            steps.push((offset, step));
            cost += weight;
            position = offset;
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
            next = Some(steps[last].0);
        }
        if next.is_none() && newer.is_some_and(|v| v > 0) {
            missing = true;
        }
        let mut history = History::default();
        for (offset, step) in steps.into_iter().rev() {
            history.add(&row.key, offset, &step);
        }
        let mut page = json!({"writer_busy":true,"history_source":"local","mirror_format":2,"events":history.rows,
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
) -> Result<Value> {
    let row = row.clone();
    let since = since.map(str::to_owned);
    tokio::task::spawn_blocking(move || {
        let mut mirror = Mirror::open(&row).ok();
        let revision = mirror.as_ref().map(Mirror::revision).unwrap_or_default();
        let cursor = digest(format!("{base}:{revision}"));
        if since.as_ref() == Some(&cursor) {
            return Ok(json!({"cursor":cursor}));
        }
        let mut page = match &mut mirror {
            Some(m) => m.page(&row, before)?,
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

impl History {
    fn add(&mut self, key: &str, offset: u64, step: &Value) {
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
                let mut message = text_event("user", user_body(text));
                content::mirror_media(&mut message, &step["media"]);
                self.rows.push(message);
            }
            "PLANNER_RESPONSE" | "MODEL_RESPONSE" => {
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
                    let id = binding("tool", key, &format!("{index}:{i}"));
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
                    .unwrap_or_else(|| json!(binding("tool", key, &format!("result:{index}"))));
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
                // Never export free-form engine diagnostics or local paths.
                self.rows
                    .push(text_event("system", prompt_failure(&step["error"])));
            }
            "CHECKPOINT" | "CONTEXT_CHECKPOINT" => {
                self.rows.push(text_event("system", "已压缩上下文"))
            }
            "SYSTEM_MESSAGE" => (),
            _ => (),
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
