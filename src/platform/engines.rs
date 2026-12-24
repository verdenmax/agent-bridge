//! Guide: docs/components/tasks.md
//! Discover Windows installations without running shims or searching a project.
//! Keep source evidence separate from the executable used for managed tasks.
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};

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

    fn candidate(&mut self, source: &'static str, path: PathBuf) {
        if !path.is_absolute()
            || !path
                .extension()
                .is_some_and(|s| s.eq_ignore_ascii_case("exe"))
        {
            return;
        }
        match path.metadata() {
            Ok(meta) if meta.is_file() => {
                self.note(source);
                if self.executable.is_none() {
                    self.selected = Some(source);
                    self.executable = Some(path);
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => self.denied = true,
            _ => {}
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
        if local {
            result["path"] = json!(self.executable.as_ref().map(|p| p.to_string_lossy()));
        }
        result
    }
}

pub type Inventory = BTreeMap<&'static str, Engine>;

#[derive(Default)]
pub struct InventoryCache(tokio::sync::Mutex<Option<(Instant, Arc<Inventory>)>>);

impl InventoryCache {
    // A catalog or manual refresh needs a new snapshot. Before launching, a
    // cached selection is usable only while the executable is still a file.
    pub async fn read(
        &self,
        launch: Option<&str>,
        capture: impl FnOnce() -> Layout + Send + 'static,
    ) -> anyhow::Result<Arc<Inventory>> {
        let mut slot = self.0.lock().await;
        if let Some(name) = launch
            && let Some((time, data)) = &*slot
            && time.elapsed() < Duration::from_secs(30)
            && let Some(path) = data.get(name).and_then(|entry| entry.executable.as_ref())
            && tokio::fs::metadata(path).await.is_ok_and(|m| m.is_file())
        {
            return Ok(data.clone());
        }
        let data = tokio::task::spawn_blocking(move || Arc::new(capture().inspect())).await?;
        *slot = Some((Instant::now(), data.clone()));
        Ok(data)
    }
}

#[derive(Clone, Default)]
pub struct Layout {
    pub search: Vec<PathBuf>,
    pub npm: Vec<PathBuf>,
    pub desktop: Vec<PathBuf>,
    pub overrides: BTreeMap<&'static str, PathBuf>,
}
impl Layout {
    pub fn inspect(&self) -> Inventory {
        [
            ("codex", "codex"),
            ("claude", "claude"),
            ("antigravity", "agy"),
        ]
        .into_iter()
        .map(|(key, name)| {
            let mut found = Engine::default();
            if let Some(path) = self.overrides.get(key) {
                // An explicitly configured but broken path must never silently fall back.
                found.note("configured");
                found.candidate("configured", path.clone());
                return (key, found);
            }
            let mut prefixes = self.npm.clone();
            let mut desktop = Vec::new();
            for dir in self.search.iter().filter(|d| d.is_absolute()) {
                if name == "codex"
                    && dir.join("resources/app.asar").is_file()
                    && ["Codex.exe", "ChatGPT.exe", "resources/codex.exe"]
                        .iter()
                        .any(|file| dir.join(file).is_file())
                {
                    // app/Codex.exe is the GUI, not the CLI.
                    desktop.push(dir);
                    continue;
                }
                let exe = dir.join(format!("{name}.exe"));
                found.candidate(
                    if dir
                        .components()
                        .any(|c| c.as_os_str().eq_ignore_ascii_case("node_modules"))
                    {
                        "npm"
                    } else {
                        "native"
                    },
                    exe,
                );
                if wrapper(dir, name) {
                    found.note("wrapper");
                    if !prefixes.contains(dir) {
                        prefixes.push(dir.clone());
                    }
                }
            }
            for prefix in prefixes.iter().filter(|d| d.is_absolute()) {
                if !self.search.contains(prefix) && wrapper(prefix, name) {
                    found.note("wrapper");
                }
                let modules = prefix.join("node_modules");
                if name == "codex" {
                    codex_npm(&mut found, &modules);
                } else if name == "claude" {
                    let pkg = modules.join("@anthropic-ai/claude-code");
                    if pkg.join("package.json").is_file() {
                        found.note("npm");
                    }
                    found.candidate("npm", pkg.join("claude.exe"));
                    for base in [pkg.join("node_modules"), modules] {
                        found.candidate(
                            "npm",
                            base.join(format!("@anthropic-ai/claude-code-win32-{ARCH}/claude.exe")),
                        );
                    }
                }
            }
            if name == "codex" {
                for dir in desktop.into_iter().chain(&self.desktop) {
                    found.note("desktop");
                    found.candidate("desktop", dir.join("resources/codex.exe"));
                }
            }
            (key, found)
        })
        .collect()
    }
}

fn wrapper(dir: &Path, name: &str) -> bool {
    ["cmd", "ps1"]
        .iter()
        .any(|ext| dir.join(format!("{name}.{ext}")).is_file())
}

const ARCH: &str = if cfg!(target_arch = "aarch64") {
    "arm64"
} else {
    "x64"
};
fn codex_npm(found: &mut Engine, modules: &Path) {
    let package = modules.join("@openai/codex");
    if package.join("package.json").is_file() {
        found.note("npm");
    }
    let platform = format!("@openai/codex-win32-{ARCH}");
    let triple = if ARCH == "arm64" {
        "aarch64-pc-windows-msvc"
    } else {
        "x86_64-pc-windows-msvc"
    };
    // npm can nest or hoist the optional platform dependency. Older versions
    // carried the vendor directory in the CLI package itself.
    for base in [
        package.join("node_modules").join(&platform),
        modules.join(&platform),
        package,
    ] {
        let vendor = base.join("vendor").join(triple);
        for relative in ["bin/codex.exe", "codex/codex.exe"] {
            found.candidate("npm", vendor.join(relative));
        }
    }
}

// wsl.exe writes UTF-16LE in a redirected console on older Windows versions.
pub fn distributions(raw: &[u8]) -> Vec<String> {
    let text = if raw.contains(&0) || raw.starts_with(&[255, 254]) {
        String::from_utf16_lossy(
            &raw.chunks_exact(2)
                .map(|b| u16::from_le_bytes([b[0], b[1]]))
                .collect::<Vec<_>>(),
        )
    } else {
        String::from_utf8_lossy(raw).into_owned()
    };
    text.trim_start_matches('\u{feff}')
        .lines()
        .map(str::trim)
        .filter(|s| {
            !s.is_empty()
                && s.len() <= 128
                && !s.starts_with('-')
                && !s.chars().any(char::is_control)
                && !s.to_ascii_lowercase().starts_with("docker-desktop")
        })
        .map(str::to_owned)
        .collect()
}
