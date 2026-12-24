//! Guide: docs/architecture.md
use crate::wire::*;
use anyhow::{Context, Result, bail, ensure};
use serde::Serialize;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

pub mod agy;
pub mod claude;
pub mod codex;
pub mod decision;
pub mod files;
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
    #[cfg(windows)]
    pub installations: std::sync::Arc<crate::platform::Installations>,
}
impl Config {
    #[cfg(windows)]
    pub async fn engine_report(&self, local: bool, refresh: bool) -> Result<Value> {
        let items = self.installations.read(&self.agy, refresh).await?;
        Ok(Value::Object(
            items
                .iter()
                .map(|(id, e)| ((*id).into(), e.report(local)))
                .collect(),
        ))
    }
    #[cfg(windows)]
    pub async fn check_installation(&self, name: &str) -> Result<()> {
        // An updater might have moved a versioned package since the catalog read.
        if let Ok(path) = self.program(name).await
            && tokio::fs::try_exists(path).await.unwrap_or(false)
        {
            return Ok(());
        }
        let fresh = self.installations.read(&self.agy, true).await?;
        fresh.get(name).context("BAD_HARNESS")?.program()?;
        Ok(())
    }
    #[cfg(windows)]
    pub async fn program(&self, name: &str) -> Result<PathBuf> {
        let items = self.installations.read(&self.agy, false).await?;
        let entry = items.get(name).context("BAD_HARNESS")?;
        entry.program()
    }
    #[cfg(unix)]
    pub async fn program(&self, name: &str) -> Result<PathBuf> {
        match name {
            "codex" | "claude" => Ok(name.into()),
            "antigravity" => Ok(self.agy.clone()),
            _ => bail!("BAD_HARNESS"),
        }
    }
}
fn spawn_error(e: std::io::Error) -> anyhow::Error {
    use std::io::ErrorKind;
    anyhow::anyhow!(match e.kind() {
        ErrorKind::NotFound => "HARNESS_UNAVAILABLE",
        ErrorKind::PermissionDenied => "HARNESS_DENIED",
        _ => "HARNESS_START_FAILED",
    })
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
#[derive(Serialize)]
pub struct Info {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project: Option<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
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
            updated: None,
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
#[derive(Default)]
pub(crate) struct Timeline {
    tail: Vec<Value>,
    older: std::collections::VecDeque<(Value, usize)>,
    bytes: usize,
    first: u64,
    origin: Option<(library::Origin, u64)>,
}
impl Timeline {
    pub(crate) fn append(&mut self, event: Value) {
        let n = self.tail.len();
        let merged = event["kind"] == "tool"
            && event["id"].is_string()
            && self
                .tail
                .iter()
                .any(|row| row["kind"] == "tool" && row["id"] == event["id"]);
        if !merged && n == 128 {
            let evicted = self.tail.remove(0);
            let size = serde_json::to_vec(&evicted).unwrap().len();
            self.older.push_back((evicted, size));
            self.bytes += size;
            self.first += 1;
            while self.bytes > 4 * 1024 * 1024 || self.older.len() > 1024 {
                self.bytes -= self.older.pop_front().unwrap().1;
            }
        }
        push(&mut self.tail, event);
    }
    pub(crate) fn view(
        &self,
        active: Option<String>,
        partial: bool,
        streaming: &str,
        before: Option<u64>,
    ) -> Result<Value> {
        let start = self.first - self.older.len() as u64;
        let mut end = self.first + self.tail.len() as u64;
        if let Some(at) = before {
            end = at.checked_sub(MEMORY_BASE).context("BAD_CURSOR")?;
            ensure!(
                end > start && end <= self.first + self.tail.len() as u64,
                "BAD_CURSOR"
            );
        }
        let begin = start.max(
            end.saturating_sub(if streaming.is_empty() || before.is_some() {
                128
            } else {
                127
            }),
        );
        let mut rows: Vec<_> = self
            .older
            .iter()
            .map(|(v, _)| v)
            .chain(&self.tail)
            .skip((begin - start) as usize)
            .take((end - begin) as usize)
            .enumerate()
            .map(|(i, v)| {
                let mut e = v.clone();
                e["position"] = json!(MEMORY_BASE + begin + i as u64);
                e
            })
            .collect();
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
        let mut view = snapshot(rows, active, partial || begin > 0 || cursor.is_some());
        view["before"] = json!(cursor);
        Ok(view)
    }
}
