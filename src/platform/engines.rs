//! Guide: docs/components/tasks.md
//! Evidence of installation is separate from a launchable program and login.
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

pub(super) const COMMANDS: [(&str, &str); 3] = [
    ("codex", "codex"),
    ("claude", "claude"),
    ("antigravity", "agy"),
];
// Shared by the Unix launcher and the read-only WSL inventory on Windows.
pub(super) const USER_BINS: &[&str] = &[".local/bin", ".codex/bin", ".antigravity/bin"];
pub(super) const PACKAGE_BINS: &[&str] = &[
    ".npm-global/bin",
    ".volta/bin",
    ".local/share/pnpm",
    ".local/share/pnpm/bin",
    ".bun/bin",
    ".yarn/bin",
    ".cargo/bin",
];

// Claude Code's npm tarball ships a text placeholder at this exact location.
// The postinstall step replaces it with a platform binary, including on Unix.
fn claude_npm_launcher(path: &Path) -> bool {
    let mut actual = path.iter().rev();
    Path::new("@anthropic-ai/claude-code/bin/claude.exe")
        .iter()
        .rev()
        .all(|part| {
            actual
                .next()
                .is_some_and(|name| name.eq_ignore_ascii_case(part))
        })
}

fn binary_header(path: &Path, windows: bool) -> std::io::Result<bool> {
    use std::io::Read;
    let mut magic = [0; 4];
    std::fs::File::open(path)?.read_exact(&mut magic)?;
    Ok(if windows {
        magic.starts_with(b"MZ")
    } else {
        // ELF, 64-bit Mach-O or a universal macOS binary.
        matches!(
            &magic,
            b"\x7fELF" | b"\xcf\xfa\xed\xfe" | b"\xca\xfe\xba\xbe" | b"\xca\xfe\xba\xbf"
        )
    })
}

pub type Inventory = BTreeMap<&'static str, Engine>;

// Explicit configuration belongs to the owner process, never a task or a
// remote request. Keep a broken override visible instead of choosing another CLI.
pub(super) fn configured(name: &str, agy: &Path) -> Option<PathBuf> {
    let var = match name {
        "codex" => "BRIDGE_CODEX_EXE",
        "claude" => "BRIDGE_CLAUDE_EXE",
        "antigravity" if agy != Path::new("agy") => return Some(agy.into()),
        "antigravity" => "BRIDGE_AGY_EXE",
        _ => return None,
    };
    std::env::var_os(var).map(PathBuf::from)
}

pub(super) fn absolute_dir(name: &str) -> Option<PathBuf> {
    std::env::var_os(name)
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
}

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
    pub(super) fn unix<'a>(
        name: &str,
        command: &str,
        agy: &Path,
        search: &[PathBuf],
        node_bin: impl FnOnce() -> Option<&'a Path>,
    ) -> Self {
        let mut engine = Self::default();
        // --agy also accepts a command name. Files from environment overrides
        // must be absolute, and a broken override never falls back to PATH.
        let custom_name = name == "antigravity"
            && agy != Path::new("agy")
            && agy.file_name() == Some(agy.as_os_str());
        let program = if custom_name { agy } else { Path::new(command) };
        if !custom_name && let Some(path) = configured(name, agy) {
            engine.note("configured");
            if path.is_absolute() {
                engine.unix_candidate("configured", path);
            }
            return engine;
        }
        for dir in search {
            engine.unix_candidate("path", dir.join(program));
            if engine.executable.is_some() {
                return engine;
            }
        }
        if name == "codex"
            && let Some(dir) = absolute_dir("CODEX_INSTALL_DIR")
        {
            engine.unix_candidate("path", dir.join(program));
        }
        if engine.executable.is_none()
            && let Some(dir) = node_bin()
        {
            engine.unix_candidate("path", dir.join(program));
        }
        #[cfg(target_os = "macos")]
        if name == "codex" && engine.executable.is_none() {
            let user_apps = PathBuf::from(super::home()).join("Applications");
            let shared_apps = super::system_search(search).then(|| PathBuf::from("/Applications"));
            for root in std::iter::once(user_apps).chain(shared_apps) {
                for app in ["Codex.app", "ChatGPT.app"] {
                    if root.is_absolute() {
                        engine.unix_candidate(
                            "desktop",
                            root.join(app).join("Contents/Resources/codex"),
                        );
                        if engine.executable.is_some() {
                            return engine;
                        }
                    }
                }
            }
        }
        engine
    }

    fn unix_candidate(&mut self, source: &'static str, path: PathBuf) {
        match path.metadata() {
            Ok(meta) if meta.is_file() => {
                if (claude_npm_launcher(&path)
                    || ((source == "configured" || path.ends_with("claude"))
                        && path.canonicalize().is_ok_and(|p| claude_npm_launcher(&p))))
                    && !binary_header(&path, false).unwrap_or(false)
                {
                    self.note("wrapper");
                    return;
                }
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
