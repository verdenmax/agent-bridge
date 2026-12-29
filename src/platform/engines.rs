//! Guide: docs/components/tasks.md
//! Evidence of installation is separate from a launchable program and login.
use serde_json::{Value, json};
use std::{collections::BTreeMap, path::PathBuf};

pub(super) const COMMANDS: [(&str, &str); 3] = [
    ("codex", "codex"),
    ("claude", "claude"),
    ("antigravity", "agy"),
];
pub type Inventory = BTreeMap<&'static str, Engine>;

#[cfg(any(windows, test))]
mod windows;
#[cfg(any(windows, test))]
pub use windows::*;

#[derive(Default)]
pub struct Engine {
    executable: Option<PathBuf>,
    selected: Option<&'static str>,
    sources: Vec<&'static str>,
    denied: bool,
}

impl Engine {
    fn note(&mut self, source: &'static str) {
        if !self.sources.contains(&source) {
            self.sources.push(source);
        }
    }

    pub fn program(&self) -> anyhow::Result<PathBuf> {
        if let Some(path) = &self.executable {
            return Ok(path.clone());
        }
        anyhow::bail!(if self.denied {
            "HARNESS_DENIED"
        } else if self.sources.contains(&"configured") {
            "HARNESS_BAD_PATH"
        } else if self.sources.contains(&"desktop") {
            "HARNESS_DESKTOP_ONLY"
        } else if !self.sources.is_empty() {
            "HARNESS_WRAPPER_ONLY"
        } else {
            "HARNESS_UNAVAILABLE"
        })
    }

    pub fn report(&self, local: bool) -> Value {
        let status = if self.executable.is_some() {
            "found"
        } else if self.denied {
            "denied"
        } else if self.sources.is_empty() {
            "not_found"
        } else {
            "incomplete"
        };
        let mut result = json!({"status":status, "selected":self.selected, "sources":self.sources});
        #[cfg(unix)]
        {
            result["platform"] = json!("unix");
        }
        if local {
            result["path"] = json!(self.executable.as_ref().map(|p| p.to_string_lossy()));
        }
        result
    }
}

#[cfg(unix)]
impl Engine {
    // Resolve exactly the absolute search path inherited by the child.
    // Only an explicit --agy path may contain a directory component.
    pub(super) fn unix(program: &std::path::Path, search: &[PathBuf]) -> Self {
        let mut engine = Self::default();
        if program.parent().is_some_and(|p| !p.as_os_str().is_empty()) {
            engine.note("configured");
            engine.unix_candidate("configured", program.into());
        } else {
            for dir in search {
                engine.unix_candidate("path", dir.join(program));
                if engine.executable.is_some() {
                    break;
                }
            }
        }
        engine
    }

    fn unix_candidate(&mut self, source: &'static str, path: PathBuf) {
        match path.metadata() {
            Ok(meta) if meta.is_file() => {
                if rustix::fs::access(&path, rustix::fs::Access::EXEC_OK).is_ok() {
                    self.note(source);
                    self.selected = Some(source);
                    self.executable = Some(path);
                } else {
                    self.denied = true;
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => self.denied = true,
            _ => (),
        }
    }
}
