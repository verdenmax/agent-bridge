//! Guide: docs/components/tasks.md
//! Windows-only inventory. Package paths come from the current user's registered
//! families. WSL is a separate execution boundary, probed only by local request.
use super::identity::wide;
use crate::platform::engines::{Inventory, InventoryCache, Layout};
use anyhow::{Context, Result, ensure};
use futures_util::{StreamExt, stream};
use serde_json::{Value, json};
use std::{
    env,
    ffi::{OsStr, OsString},
    os::windows::ffi::OsStringExt,
    path::{Path, PathBuf},
    ptr::null_mut,
    sync::Arc,
    time::Duration,
};
use tokio::{process::Command, time::timeout};
use windows_sys::Win32::{
    Storage::Packaging::Appx::{GetPackagePathByFullName, GetPackagesByPackageFamily},
    System::SystemInformation::GetSystemDirectoryW,
};

#[derive(Default)]
pub struct Installations {
    cache: InventoryCache,
}

impl Installations {
    #[cfg(test)]
    pub async fn fixture(layout: Layout) -> Self {
        let installations = Self::default();
        installations
            .cache
            .read(None, move || layout)
            .await
            .unwrap();
        installations
    }

    // Create, resume and later turns can run long after the form was opened.
    // Re-resolve only before spawning. A launch is never retried on another CLI.
    pub async fn program(&self, agy: &Path, name: &str) -> Result<PathBuf> {
        self.read(agy, Some(name))
            .await?
            .get(name)
            .context("BAD_HARNESS")?
            .program()
    }

    // An explicit inventory request (no launch target) always reads current
    // installations. Scope polls never call this method.
    pub async fn read(&self, agy: &Path, required: Option<&str>) -> Result<Arc<Inventory>> {
        let agy = agy.to_owned();
        self.cache.read(required, move || layout(agy)).await
    }
}

fn layout(agy: PathBuf) -> Layout {
    let mut dirs = Layout::default();
    for (key, name) in [
        ("codex", "BRIDGE_CODEX_EXE"),
        ("claude", "BRIDGE_CLAUDE_EXE"),
    ] {
        if let Some(value) = env::var_os(name) {
            dirs.overrides.insert(key, value.into());
        }
    }
    if agy != Path::new("agy") {
        dirs.overrides.insert("antigravity", agy);
    }
    if let Some(path) = env::var_os("PATH") {
        dirs.search
            .extend(env::split_paths(&path).filter(|p| p.is_absolute()));
    }
    let home = PathBuf::from(super::home());
    dirs.search.extend([
        home.join(".local/bin"),
        home.join(".codex/bin"),
        home.join(".antigravity/bin"),
    ]);
    if let Some(prefix) = env::var_os("npm_config_prefix") {
        dirs.npm.push(prefix.into());
    }
    if let Some(appdata) = env::var_os("APPDATA") {
        dirs.npm.push(PathBuf::from(appdata).join("npm"));
    }
    if let Some(local) = env::var_os("LOCALAPPDATA") {
        let local = PathBuf::from(local);
        dirs.search.push(local.join("Microsoft/WinGet/Links"));
        let programs = local.join("Programs");
        for name in ["Codex", "ChatGPT"] {
            let dir = programs.join(name);
            if dir.join(format!("{name}.exe")).is_file()
                || dir.join("resources/codex.exe").is_file()
            {
                dirs.desktop.push(dir);
            }
        }
    }
    for name in ["Codex", "ChatGPT", "ChatGPT-Desktop", "CodexBeta"] {
        let family = format!("OpenAI.{name}_2p2nqsd0c76g0");
        dirs.desktop
            .extend(packages(&family).into_iter().map(|p| p.join("app")));
    }
    dirs
}

fn packages(family: &str) -> Vec<PathBuf> {
    let family = wide(OsStr::new(family));
    let (mut count, mut size) = (0, 0);
    // Windows fills the pointer array with NUL-terminated names in our buffer.
    unsafe {
        GetPackagesByPackageFamily(
            family.as_ptr(),
            &mut count,
            null_mut(),
            &mut size,
            null_mut(),
        )
    };
    if !(1..=128).contains(&count) || !(1..=65536).contains(&size) {
        return vec![];
    }
    let mut names = vec![null_mut(); count as usize];
    let mut buffer = vec![0u16; size as usize];
    if unsafe {
        GetPackagesByPackageFamily(
            family.as_ptr(),
            &mut count,
            names.as_mut_ptr(),
            &mut size,
            buffer.as_mut_ptr(),
        )
    } != 0
    {
        return vec![];
    }
    let mut roots = vec![];
    for name in names
        .into_iter()
        .take(count as usize)
        .filter(|p| !p.is_null())
    {
        let mut path = vec![0u16; 32768];
        let mut len = path.len() as u32;
        // The buffer backing name stays alive throughout this call.
        if unsafe { GetPackagePathByFullName(name, &mut len, path.as_mut_ptr()) } == 0 && len > 1 {
            roots.push(PathBuf::from(OsString::from_wide(
                &path[..len as usize - 1],
            )));
        }
    }
    roots
}

fn system_wsl() -> Result<PathBuf> {
    let mut buf = [0u16; 1024];
    let n = unsafe { GetSystemDirectoryW(buf.as_mut_ptr(), buf.len() as u32) } as usize;
    ensure!(n > 0 && n < buf.len(), "WSL_UNAVAILABLE");
    Ok(PathBuf::from(OsString::from_wide(&buf[..n])).join("wsl.exe"))
}

async fn wsl(exe: &Path, args: &[&str]) -> Result<Vec<u8>> {
    let mut cmd = Command::new(exe);
    cmd.args(args)
        .creation_flags(0x08000000)
        .kill_on_drop(true)
        .env_remove("WSLENV")
        .env_remove("BRIDGE_FORWARD_ADDR")
        .env_remove("BRIDGE_STATE")
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    let out = timeout(Duration::from_secs(5), cmd.output())
        .await
        .context("WSL_TIMEOUT")??;
    ensure!(
        out.status.success() && out.stdout.len() <= 65536,
        "WSL_UNAVAILABLE"
    );
    Ok(out.stdout)
}

// Non-login shell, no user arguments, no inherited Windows commands or CLI startup.
// Checking an inactive distribution can start it. Never run this in a catalog poll.
const CHECK: &str = r#"for c in codex claude agy; do
 for d in "$HOME/.local/bin" "$HOME/.codex/bin" "$HOME/.npm-global/bin" "$HOME/.nvm/versions/node/"*/bin "$HOME/.volta/bin" "$HOME/.local/share/pnpm" /usr/local/bin /usr/bin /opt/homebrew/bin /snap/bin; do
  if [ -f "$d/$c" ] && [ -x "$d/$c" ]; then printf '%s\n' "$c"; break; fi
 done
done"#;
pub async fn check_wsl() -> Result<Value> {
    let exe = system_wsl()?;
    let raw = wsl(&exe, &["--list", "--quiet"])
        .await
        .context("WSL_UNAVAILABLE")?;
    let names = super::super::engines::distributions(&raw);
    // At most two cold starts at a time, within the owner IPC request deadline.
    let partial = names.len() > 8;
    let rows: Vec<_> = stream::iter(names.into_iter().take(8))
        .map(move |name| {
            let exe = exe.clone();
            async move {
                let result = wsl(
                    &exe,
                    &["--distribution", &name, "--exec", "/bin/sh", "-c", CHECK],
                )
                .await;
                let tools = result.ok().map(|bytes| {
                    String::from_utf8_lossy(&bytes)
                        .lines()
                        .filter_map(|v| match v.trim() {
                            "codex" => Some("codex"),
                            "claude" => Some("claude"),
                            "agy" => Some("antigravity"),
                            _ => None,
                        })
                        .collect::<Vec<_>>()
                });
                json!({"distribution":name,"harnesses":tools})
            }
        })
        .buffered(2)
        .collect()
        .await;
    Ok(json!({"items":rows,"partial":partial}))
}
