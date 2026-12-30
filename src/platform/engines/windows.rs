//! Guide: docs/components/tasks.md
//! Discover Windows installations without running shims or searching a project.
use super::{Engine, Inventory};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};

impl Engine {
    fn candidate(&mut self, source: &'static str, path: PathBuf) {
        // Keep looking for evidence of other sources, but no later match
        // of the selected kind can change the choice.
        if self.selected == Some(source)
            || !path.is_absolute()
            || !path
                .extension()
                .is_some_and(|s| s.eq_ignore_ascii_case("exe"))
        {
            return;
        }
        match path.metadata() {
            Ok(meta) if meta.is_file() => {
                self.note(source);
                if super::claude_npm_launcher(&path)
                    && !super::binary_header(&path, true).unwrap_or(false)
                {
                    self.note("wrapper");
                    return;
                }
                if self.executable.is_none() {
                    self.selected = Some(source);
                    self.executable = Some(path);
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => self.denied = true,
            _ => {}
        }
    }
}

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
            && !super::claude_npm_launcher(path)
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
    pub native: Vec<(&'static str, PathBuf)>,
    pub npm: Vec<PathBuf>,
    pub desktop: Vec<PathBuf>,
    pub overrides: BTreeMap<&'static str, PathBuf>,
}

// Compare installer, PATH and package-manager spellings without resolving
// links or probing directories a second time. Keep the original launch path.
fn directory_key(dir: &Path) -> PathBuf {
    #[cfg(windows)]
    let dir = dir
        .to_str()
        .map(crate::platform::native_path)
        .map(Path::new)
        .unwrap_or(dir);
    dir.as_os_str().to_ascii_lowercase().into()
}

enum NpmLocation<'a> {
    Binary(PathBuf),
    Prefix(&'a Path),
}

impl Layout {
    // Some installers only update the next login's PATH. Search the visible
    // commands, not private update caches or other executables beside them.
    pub fn add_user_paths(&mut self, home: &Path, dir: impl Fn(&str) -> Option<PathBuf>) {
        let local = dir("LOCALAPPDATA").unwrap_or_else(|| home.join("AppData/Local"));
        let roaming = dir("APPDATA").unwrap_or_else(|| home.join("AppData/Roaming"));
        let programs = local.join("Programs");
        if let Some(bin) = dir("CODEX_INSTALL_DIR") {
            self.native.push(("codex", bin.join("codex.exe")));
        }
        self.native.extend([
            ("codex", programs.join("OpenAI/Codex/bin/codex.exe")),
            ("antigravity", local.join("agy/bin/agy.exe")),
        ]);
        self.search.extend([
            home.join(".local/bin"),
            home.join(".codex/bin"),
            home.join(".antigravity/bin"),
            local.join("Microsoft/WinGet/Links"),
        ]);
        for root in ["VOLTA_HOME", "BUN_INSTALL"].into_iter().filter_map(&dir) {
            self.search.push(root.join("bin"));
        }
        let bun = home.join(".bun/bin");
        if let Some(pnpm) = dir("PNPM_HOME") {
            self.search.extend([pnpm.join("bin"), pnpm, bun]);
        } else {
            self.search
                .extend([bun, local.join("pnpm/bin"), local.join("pnpm")]);
        }
        for root in ["ProgramFiles", "ProgramFiles(x86)"]
            .into_iter()
            .filter_map(&dir)
        {
            self.search.push(root.join("WinGet/Links"));
        }
        self.npm.extend(dir("npm_config_prefix"));
        self.npm.extend(dir("NVM_SYMLINK"));
        self.npm.push(roaming.join("npm"));
        for name in ["Codex", "ChatGPT"] {
            let app = programs.join(name);
            if app.is_absolute()
                && (app.join(format!("{name}.exe")).is_file()
                    || app.join("resources/codex.exe").is_file())
            {
                self.desktop.push(app);
            }
        }
    }

    // PATH can contain either the GUI directory or its bundled CLI directory.
    // Registered installs are known even while app.asar is being replaced.
    fn codex_desktop<'a>(dir: &'a Path, registered: &BTreeSet<PathBuf>) -> Option<&'a Path> {
        let root = if dir.file_name()?.eq_ignore_ascii_case("resources") {
            dir.parent()?
        } else {
            dir
        };
        if registered.contains(&directory_key(root)) {
            return Some(root);
        }
        (root.join("resources/app.asar").is_file()
            && ["Codex.exe", "ChatGPT.exe", "resources/codex.exe"]
                .iter()
                .any(|file| root.join(file).is_file()))
        .then_some(root)
    }

    pub fn inspect(&self) -> Inventory {
        let registered: BTreeSet<_> = self.desktop.iter().map(|p| directory_key(p)).collect();
        let prefixes: BTreeSet<_> = self.npm.iter().map(|p| directory_key(p)).collect();
        let mut seen = BTreeSet::new();
        let mut distinct = |dir: &&PathBuf| dir.is_absolute() && seen.insert(directory_key(dir));
        let search: Vec<_> = self
            .search
            .iter()
            .filter(&mut distinct)
            .map(|dir| (dir, prefixes.contains(&directory_key(dir))))
            .collect();
        let extra: Vec<_> = self.npm.iter().filter(distinct).collect();
        super::COMMANDS
            .into_iter()
            .map(|(key, name)| {
                let mut found = Engine::default();
                if let Some(path) = self.overrides.get(key) {
                    // An explicitly configured but broken path must never silently fall back.
                    found.note("configured");
                    found.candidate("configured", path.clone());
                    return (key, found);
                }
                // Keep PATH order within npm (wrapper and direct vendor bin
                // alike). An old default prefix must not mask the active one.
                let mut npm = Vec::new();
                let mut desktop = Vec::new();
                for &(dir, known_prefix) in &search {
                    if name == "codex"
                        && let Some(root) = Self::codex_desktop(dir, &registered)
                    {
                        // app/Codex.exe is the GUI, not the CLI.
                        desktop.push(root);
                        continue;
                    }
                    let exe = dir.join(format!("{name}.exe"));
                    if dir
                        .components()
                        .any(|c| c.as_os_str().eq_ignore_ascii_case("node_modules"))
                    {
                        npm.push(NpmLocation::Binary(exe));
                    } else {
                        found.candidate("native", exe);
                    }
                    let shim = wrapper(dir, name);
                    if shim {
                        found.note("wrapper");
                    }
                    if shim || known_prefix {
                        npm.push(NpmLocation::Prefix(dir));
                    }
                }
                for (engine, exe) in &self.native {
                    if *engine == key {
                        found.candidate("native", exe.clone());
                    }
                }
                for &prefix in &extra {
                    if wrapper(prefix, name) {
                        found.note("wrapper");
                    }
                    npm.push(NpmLocation::Prefix(prefix));
                }
                for location in npm {
                    let prefix = match location {
                        NpmLocation::Binary(exe) => {
                            found.candidate("npm", exe);
                            continue;
                        }
                        NpmLocation::Prefix(prefix) => prefix,
                    };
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
                                base.join(format!(
                                    "@anthropic-ai/claude-code-win32-{ARCH}/claude.exe"
                                )),
                            );
                        }
                        // The current npm installer also publishes this bin
                        // after installing the architecture-specific payload.
                        found.candidate("npm", pkg.join("bin/claude.exe"));
                    }
                }
                if name == "codex" {
                    let mut checked = BTreeSet::new();
                    for dir in desktop
                        .into_iter()
                        .chain(self.desktop.iter().map(PathBuf::as_path))
                        .filter(|dir| checked.insert(directory_key(dir)))
                    {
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
