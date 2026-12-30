//! Guide: docs/components/edge.md
use super::*;
use crate::wire::{identity, uid};
use std::os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, OpenOptionsExt};
use tokio::net::{UnixListener, UnixStream};
pub fn home() -> OsString {
    std::env::var_os("HOME").expect("HOME")
}

pub async fn reveal_file(file: PathBuf) -> Result<()> {
    use std::process::Stdio;
    use tokio::{
        process::Command,
        time::{Duration, timeout},
    };

    let launch = |program: &str, args: &[&std::ffi::OsStr]| {
        Command::new(program)
            .args(args)
            .env("PATH", engine_path())
            .current_dir("/")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
    };
    #[cfg(target_os = "macos")]
    let mut child = launch("/usr/bin/open", &["-R".as_ref(), file.as_os_str()])?;
    #[cfg(not(target_os = "macos"))]
    let mut child = {
        // Respect the desktop's directory association. Never give a document
        // or executable to a generic opener, even as a fallback.
        let parent = file.parent().context("DENIED")?.as_os_str();
        match launch("xdg-open", &[parent]) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                launch("gio", &["open".as_ref(), parent])?
            }
            result => result?,
        }
    };
    // Some openers live as long as the window. Report only dispatch, never
    // retry on a late response or terminate the user's file manager.
    if let Ok(status) = timeout(Duration::from_secs(2), child.wait()).await {
        ensure!(status?.success(), "FILE_MANAGER_UNAVAILABLE");
    }
    Ok(())
}
// Desktop launchers and user services need not inherit a login shell.
// Keep absolute PATH entries first. Empty and relative entries must not
// cause tools from the selected project to run. Build this per launch.
pub fn engine_path() -> OsString {
    let inherited = std::env::var_os("PATH").unwrap_or_else(|| "/usr/bin:/bin".into());
    let mut dirs: Vec<_> = std::env::split_paths(&inherited)
        .filter(|p| p.is_absolute())
        .collect();
    let home = PathBuf::from(home());
    if home.is_absolute() && std::env::join_paths([&home]).is_ok() {
        for suffix in [
            ".local/bin",
            ".codex/bin",
            ".antigravity/bin",
            ".npm-global/bin",
            ".volta/bin",
            ".local/share/pnpm",
        ] {
            let dir = home.join(suffix);
            if !dirs.contains(&dir) {
                dirs.push(dir);
            }
        }
    }
    // An empty Unix PATH searches the current directory.
    if dirs.is_empty() {
        return "/usr/bin:/bin".into();
    }
    std::env::join_paths(dirs).expect("absolute PATH components")
}

// Directory order is fixed by the service environment. Recheck the actual
// files on every launch and inventory read, including after an installation.
pub struct Installations(pub std::sync::Arc<[PathBuf]>);

impl Default for Installations {
    fn default() -> Self {
        Self(std::env::split_paths(&engine_path()).collect())
    }
}

impl Installations {
    pub async fn read(
        &self,
        agy: &Path,
        required: Option<&str>,
    ) -> Result<std::sync::Arc<engines::Inventory>> {
        let paths = self.0.clone();
        let agy = agy.to_owned();
        let required = required.map(str::to_owned);
        Ok(tokio::task::spawn_blocking(move || {
            let engines = engines::COMMANDS
                .into_iter()
                .filter(|(name, _)| required.as_deref().is_none_or(|id| id == *name))
                .map(|(name, command)| {
                    let path = if name == "antigravity" {
                        agy.as_path()
                    } else {
                        Path::new(command)
                    };
                    (name, engines::Engine::unix(path, &paths))
                })
                .collect();
            std::sync::Arc::new(engines)
        })
        .await?)
    }

    pub async fn program(&self, agy: &Path, name: &str) -> Result<PathBuf> {
        self.read(agy, Some(name))
            .await?
            .get(name)
            .context("BAD_HARNESS")?
            .program()
    }
}

pub fn default_state() -> PathBuf {
    crate::dir("XDG_STATE_HOME", ".local/state").join("agent-bridge")
}
pub fn canonical_project(path: &Path) -> Result<PathBuf> {
    Ok(path.canonicalize()?)
}
pub fn secure_dir(dir: &Path) -> Result<()> {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)?;
    let md = dir.symlink_metadata()?;
    ensure!(
        md.is_dir() && md.uid() == uid()? && md.mode() & 0o077 == 0,
        "BRIDGE_STATE must be a private directory (0700)"
    );
    Ok(())
}

pub fn state_file(path: &Path, new: bool) -> Result<File> {
    Ok(File::options()
        .write(true)
        .create(true)
        .create_new(new)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)?)
}
pub fn checked(path: &Path) -> Result<File> {
    let f = File::options()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let m = f.metadata()?;
    ensure!(m.is_file() && m.uid() == uid()?, "UNSAFE_FILE");
    Ok(f)
}
pub fn private_key(path: &Path) -> Result<File> {
    let f = checked(path)?;
    ensure!(f.metadata()?.mode() & 0o077 == 0, "UNSAFE_KEY");
    Ok(f)
}
pub fn owned_dir(path: &Path) -> bool {
    path.symlink_metadata()
        .is_ok_and(|m| m.is_dir() && Some(m.uid()) == uid().ok())
}
fn stamp(m: fs::Metadata) -> Result<Stamp> {
    ensure!(m.is_file() && m.uid() == uid()?, "UNSAFE_FILE");
    Ok(Stamp {
        dev: m.dev(),
        ino: m.ino(),
        len: m.len(),
        changed: (m.ctime(), m.ctime_nsec()),
        modified: m.modified()?,
    })
}
pub fn file_stamp(f: &File) -> Result<Stamp> {
    stamp(f.metadata()?)
}
pub fn path_stamp(p: &Path) -> Result<Stamp> {
    stamp(p.symlink_metadata()?)
}

pub struct Owner(UnixListener);
impl Owner {
    pub fn bind(path: &Path) -> Result<Self> {
        if let Ok(m) = path.symlink_metadata() {
            ensure!(
                m.file_type().is_socket() && m.uid() == uid()?,
                "UNSAFE_SOCKET"
            );
            fs::remove_file(path)?;
        }
        let listener = UnixListener::bind(path)?;

        Ok(Self(listener))
    }
    pub async fn accept(&mut self) -> Result<UnixStream> {
        Ok(self.0.accept().await?.0)
    }
    pub fn close(self, path: &Path) -> Result<()> {
        Ok(fs::remove_file(path)?)
    }
}
pub fn trusted(stream: &UnixStream) -> bool {
    stream
        .peer_cred()
        .is_ok_and(|c| Some(c.uid()) == uid().ok())
}
pub async fn connect(path: &Path) -> Result<UnixStream> {
    let stream = UnixStream::connect(path).await?;
    ensure!(trusted(&stream), "WRONG_OWNER");
    Ok(stream)
}
pub type Control = UnixStream;
pub async fn codex(path: &Path) -> Result<(Control, String)> {
    let sock = connect(path).await?;
    let instance = identity(sock.peer_cred()?.pid().context("BAD_PID")? as u32)?;
    Ok((sock, instance))
}
