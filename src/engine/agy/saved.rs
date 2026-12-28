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

pub(crate) async fn directory(cfg: &Config) -> Result<Vec<Saved>> {
    let (mut pipe, init) = Pipe::start(cfg).await?;
    let caps = &init["agentCapabilities"]["sessionCapabilities"];
    ensure!(
        init["agentInfo"]["version"] == "1.6.4"
            && managed_version(&init)
            && caps["list"].is_object()
            && (caps["load"].is_object() || init["agentCapabilities"]["loadSession"] == true),
        "UNSUPPORTED"
    );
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
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or("Antigravity"),
            )
            .chars()
            .take(110)
            .collect();
            let key = binding("log-agy", &project.to_string_lossy(), id);
            entries.insert(
                id.to_owned(),
                Saved {
                    key,
                    id: id.into(),
                    project,
                    stamp,
                    title,
                    fork: caps["fork"].is_object(),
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
                if u["sessionUpdate"] == "user_message_chunk" {
                    step += 1;
                    view.active = Some(format!("replay-{step}"));
                }
                view.update(u);
            },
        )
        .await?;
    ensure!(
        data.is_object() && data.get("sessionId").is_none_or(|r| r == id),
        "STALE_BINDING"
    );
    view.replaying = false;
    view.active = None;
    view.events.replying = false;
    view.options = Options::read(&data);
    Ok(view)
}

// A transient reader has no writer route, approval channel, or prompt operation.
pub(crate) async fn transcript(cfg: &Config, record: &Saved, before: Option<u64>) -> Result<Value> {
    let (mut pipe, init) = Pipe::start(cfg).await?;
    ensure!(
        managed_version(&init) && init["agentInfo"]["version"] == "1.6.4",
        "AGY_UNSUPPORTED_VERSION"
    );
    ensure!(
        init["agentCapabilities"]["loadSession"] == true
            || init["agentCapabilities"]["sessionCapabilities"]["load"].is_object(),
        "UNSUPPORTED"
    );
    let view = replay(&mut pipe, cfg, &record.id).await?;
    view.page(before)
}
