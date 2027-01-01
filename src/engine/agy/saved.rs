//! Guide: docs/components/antigravity.md
//! Account discovery returns metadata only. Never choose a continuation by title.
use super::*;
use std::collections::{HashMap, HashSet};

#[derive(Clone)]
pub(crate) struct Saved {
    pub key: String,
    pub id: String,
    pub project: PathBuf,
    pub title: String,
    pub stamp: u64,
    pub fork: bool,
}

impl Saved {
    pub fn config(&self, cfg: &Config, machine: bool) -> Result<Config> {
        ensure!(machine || cfg.project == self.project, "DENIED");
        check_project(&self.project)?;
        Ok(Config {
            project: self.project.clone(),
            ..cfg.clone()
        })
    }
    pub async fn idle(&self, cfg: &Config) -> Result<bool> {
        let exe = cfg.program("antigravity").await?;
        shared::idle(&exe, &self.id).await
    }
}

const DIRECTORY_TIMEOUT: Duration = Duration::from_secs(15);
// A forced verification may arrive immediately after another request has
// completed the same ACP scan. Joining this short window removes duplicate
// cold starts without turning the directory into an unchecked cache. The
// selected session still performs its own native idle check before any write.
const VERIFICATION_JOIN_WINDOW: Duration = Duration::from_secs(5);
type Rows = Arc<Vec<Saved>>;

#[derive(Clone)]
struct Snapshot {
    rows: Rows,
    checked: std::time::Instant,
    until: std::time::Instant,
    issue: Option<&'static str>,
}

#[derive(Clone, Default)]
pub(crate) struct Directory {
    snapshot: tokio::sync::watch::Sender<Option<Snapshot>>,
    writer: Arc<Mutex<()>>,
}

impl Directory {
    pub fn cached(&self) -> Rows {
        self.snapshot
            .borrow()
            .as_ref()
            .map(|s| s.rows.clone())
            .unwrap_or_default()
    }

    fn recent(&self) -> Option<Snapshot> {
        self.snapshot
            .borrow()
            .clone()
            .filter(|s| std::time::Instant::now() < s.until)
    }

    // Only a complete list, including a genuine empty one, replaces the index.
    // A stale listing never proves a session identity for replay or continuation.
    async fn scan(&self, cfg: &Config) -> Result<Rows> {
        let result = timeout(DIRECTORY_TIMEOUT, directory(cfg))
            .await
            .context("TIMEOUT")
            .and_then(|r| r)
            .map(Arc::new);
        let (rows, issue, ttl) = match &result {
            Ok(rows) => (rows.clone(), None, 45),
            Err(e)
                if matches!(
                    e.to_string().as_str(),
                    "AUTH_REQUIRED" | "HARNESS_UNAVAILABLE" | "UNSUPPORTED"
                ) =>
            {
                (Rows::default(), Some("unavailable"), 45)
            }
            Err(_) => {
                let rows = self.cached();
                let issue = if rows.is_empty() { "retrying" } else { "stale" };
                (rows, Some(issue), 5)
            }
        };
        self.snapshot.send_replace(Some(Snapshot {
            rows,
            checked: std::time::Instant::now(),
            issue,
            until: std::time::Instant::now() + Duration::from_secs(ttl),
        }));
        result
    }

    pub async fn verified(&self, cfg: &Config, refresh: bool) -> Result<Rows> {
        // Only a caller that arrived while another scan held the lock may
        // join its fresh result. A later independent refresh must observe
        // directory removal, logout, or a changed project immediately.
        let joined_in_flight = self.writer.clone().try_lock_owned().is_err();
        let _writer = self.writer.lock().await;
        if let Some(s) = self.recent()
            && can_reuse_verification(&s, refresh, joined_in_flight)
        {
            return Ok(s.rows);
        }
        self.scan(cfg).await
    }

    pub async fn list(&self, cfg: &Config, defer: bool) -> (Rows, Option<&'static str>) {
        if let Some(s) = self.recent() {
            return (s.rows, s.issue);
        }
        if defer {
            // Roster polls must not queue behind ACP. The next index revision
            // incorporates the completed scan, even for an empty search.
            if let Ok(writer) = self.writer.clone().try_lock_owned()
                && self.recent().is_none()
            {
                let (cache, cfg) = (self.clone(), cfg.clone());
                tokio::spawn(async move {
                    let _writer = writer;
                    let _ = cache.scan(&cfg).await;
                });
            }
        } else {
            let _writer = self.writer.lock().await;
            if self.recent().is_none() {
                let _ = self.scan(cfg).await;
            }
        }
        self.recent()
            .map(|s| (s.rows, s.issue))
            .unwrap_or_else(|| (self.cached(), Some("pending")))
    }
}

fn can_reuse_verification(snapshot: &Snapshot, refresh: bool, joined_in_flight: bool) -> bool {
    snapshot.issue.is_none()
        && (!refresh || joined_in_flight && snapshot.checked.elapsed() < VERIFICATION_JOIN_WINDOW)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forced_verification_only_joins_a_waiting_request() {
        let now = std::time::Instant::now();
        let snapshot = Snapshot {
            rows: Rows::default(),
            checked: now,
            until: now + Duration::from_secs(45),
            issue: None,
        };
        assert!(can_reuse_verification(&snapshot, false, false));
        assert!(can_reuse_verification(&snapshot, true, true));
        assert!(!can_reuse_verification(&snapshot, true, false));
    }
}

async fn directory(cfg: &Config) -> Result<Vec<Saved>> {
    let (mut pipe, init) = Pipe::start_with_timeout(cfg, DIRECTORY_TIMEOUT).await?;
    ensure!(init.history(), "UNSUPPORTED");
    let mut entries = HashMap::new();
    let mut seen = HashSet::new();
    let mut params = json!({});
    let mut cursors = HashSet::new();
    for _ in 0..64 {
        let page = pipe.rpc("session/list", params).await?;
        for row in page["sessions"].as_array().context("BAD_ACP")? {
            let Some(id) = row["sessionId"]
                .as_str()
                .filter(|s| Uuid::parse_str(s).is_ok_and(|v| v.to_string() == *s))
            else {
                continue;
            };
            ensure!(seen.len() < 10000, "BAD_ACP");
            if !seen.insert(id.to_owned()) {
                entries.remove(id);
                continue;
            }
            let Some(path) = row["cwd"].as_str().filter(|s| s.len() <= 4096) else {
                continue;
            };
            #[cfg(windows)]
            let project = PathBuf::from(crate::platform::native_path(path));
            #[cfg(not(windows))]
            let project = PathBuf::from(path);
            if !project.is_absolute() {
                continue;
            }
            let stamp = row["updatedAt"]
                .as_str()
                .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                .and_then(|d| u64::try_from(d.timestamp_millis()).ok())
                .unwrap_or(0);
            let title = clean(
                row["title"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or_default(),
            );
            let key = binding("log-agy", &project.to_string_lossy(), id);
            entries.insert(
                id.to_owned(),
                Saved {
                    key,
                    id: id.into(),
                    project,
                    stamp,
                    title,
                    fork: init.fork,
                },
            );
        }
        match page["nextCursor"].as_str().filter(|s| !s.is_empty()) {
            Some(cursor) if cursor.len() <= 4096 && cursors.insert(cursor.to_owned()) => {
                params = json!({"cursor":cursor})
            }
            None => return Ok(entries.into_values().collect()),
            _ => bail!("BAD_ACP"),
        }
    }
    bail!("BAD_ACP")
}

pub(super) async fn replay(pipe: &mut Pipe, cfg: &Config, id: &str) -> Result<View> {
    let mut view = View {
        replaying: true,
        ..Default::default()
    };
    let mut step = 0;
    let data = pipe
        .rpc_with(
            "session/load",
            json!({"sessionId":id,"cwd":cfg.project,"mcpServers":[]}),
            |p| {
                if p["sessionId"] != id {
                    return;
                }
                let u = &p["update"];
                if u["sessionUpdate"] == "user_message_chunk" && !view.continuing("user", u) {
                    step += 1;
                    view.active = Some(format!("replay-{step}"));
                }
                view.update(u);
            },
        )
        .await?;
    check_restore(&data, id)?;
    view.replaying = false;
    view.active = None;
    view.events.replying = false;
    view.meta.options.merge_session(&data);
    Ok(view)
}

// A transient reader has no writer route, approval channel, or prompt operation.
pub(crate) async fn transcript(cfg: &Config, record: &Saved, before: Option<u64>) -> Result<Value> {
    let (mut pipe, init) = Pipe::start_with_timeout(cfg, HISTORY_HANDSHAKE).await?;
    ensure!(init.history(), "UNSUPPORTED");
    let mut view = replay(&mut pipe, cfg, &record.id).await?;
    // The library can use this transient page for either projection or tool detail.
    let mut page = view.page(TimelinePage {
        before,
        records: Records::Replay,
    })?;
    if before.is_none() {
        page["model_options"] = json!(view.meta.options.models);
        page["can_upload"] = json!(init.images);
    }
    Ok(page)
}
