//! Guide: docs/components/edge.md
use super::*;
use crate::wire::{identity, uid};
use std::os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, OpenOptionsExt};
use tokio::net::{UnixListener, UnixStream};
pub fn home() -> OsString {
    std::env::var_os("HOME").expect("HOME")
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
