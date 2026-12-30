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
            .env("PATH", engine_path(None))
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
        // ShowItems can focus an existing window and select the file. Send
        // one encoded URI as a typed array, never a shell or GVariant string.
        if let Ok(uri) = reqwest::Url::from_file_path(&file)
            && let Ok(mut request) = launch(
                "busctl",
                &[
                    "--user".as_ref(),
                    "call".as_ref(),
                    "org.freedesktop.FileManager1".as_ref(),
                    "/org/freedesktop/FileManager1".as_ref(),
                    "org.freedesktop.FileManager1".as_ref(),
                    "ShowItems".as_ref(),
                    "ass".as_ref(),
                    "1".as_ref(),
                    uri.as_str().as_ref(),
                    "".as_ref(),
                ],
            )
        {
            // Only fall back on a definite failure, never on a slow reply.
            let Ok(status) = timeout(Duration::from_secs(2), request.wait()).await else {
                return Ok(());
            };
            if status?.success() {
                return Ok(());
            }
        }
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

// Respect a deliberately isolated PATH (e.g. an owner running just a set
// of private binaries). Do not add machine-wide installations to it.
pub(super) fn system_search(dirs: &[PathBuf]) -> bool {
    dirs.iter()
        .any(|d| d == Path::new("/usr/bin") || d == Path::new("/bin"))
}

// Desktop launchers and user services need not inherit a login shell.
// Keep absolute PATH entries first. Empty and relative entries must not
// cause tools from the selected project to run. Build this per launch.
fn search_dirs() -> Vec<PathBuf> {
    let inherited = std::env::var_os("PATH").unwrap_or_else(|| "/usr/bin:/bin".into());
    let mut dirs: Vec<_> = std::env::split_paths(&inherited)
        .filter(|p| p.is_absolute())
        .collect();
    let system = system_search(&dirs);
    let home = PathBuf::from(home());
    let mut add = |dir: PathBuf| {
        // A colon in an installation prefix must not inject another PATH entry.
        if dir.is_absolute() && std::env::join_paths([&dir]).is_ok() && !dirs.contains(&dir) {
            dirs.push(dir);
        }
    };
    for suffix in engines::USER_BINS {
        add(home.join(suffix));
    }
    // Prefer the active manager prefixes to old installs in their default
    // locations. An active Node can differ from the 'current' symlink.
    if let Some(bin) = engines::absolute_dir("NVM_BIN") {
        add(bin);
    }
    let nvm = engines::absolute_dir("NVM_DIR");
    if let Some(root) = &nvm {
        add(root.join("current/bin"));
    }
    for key in [
        "npm_config_prefix",
        "NPM_CONFIG_PREFIX",
        "VOLTA_HOME",
        "BUN_INSTALL",
        "HOMEBREW_PREFIX",
    ] {
        if let Some(root) = engines::absolute_dir(key) {
            add(root.join("bin"));
        }
    }
    if let Some(root) = engines::absolute_dir("PNPM_HOME") {
        add(root.join("bin"));
        add(root);
    }
    for suffix in engines::PACKAGE_BINS {
        add(home.join(suffix));
    }
    if nvm.is_none() {
        add(home.join(".nvm/current/bin"));
    }
    #[cfg(target_os = "macos")]
    {
        add(home.join("Library/pnpm/bin"));
        add(home.join("Library/pnpm"));
    }
    if system {
        #[cfg(target_os = "macos")]
        add("/opt/homebrew/bin".into());
        add("/usr/local/bin".into());
        #[cfg(target_os = "linux")]
        {
            add("/home/linuxbrew/.linuxbrew/bin".into());
            add("/snap/bin".into());
        }
    }
    // An empty Unix PATH searches the current directory.
    if dirs.is_empty() {
        dirs.extend([PathBuf::from("/usr/bin"), PathBuf::from("/bin")]);
    }
    dirs
}

fn node_home() -> Option<PathBuf> {
    let root =
        engines::absolute_dir("NVM_DIR").unwrap_or_else(|| PathBuf::from(home()).join(".nvm"));
    root.is_absolute().then_some(root)
}

fn node_versions() -> Option<PathBuf> {
    Some(node_home()?.join("versions/node"))
}

fn usable_node(bin: &Path) -> bool {
    let node = bin.join("node");
    node.is_file() && rustix::fs::access(&node, rustix::fs::Access::EXEC_OK).is_ok()
}

fn node_version(name: &std::ffi::OsStr) -> bool {
    name.to_str()
        .and_then(|s| s.strip_prefix('v'))
        .is_some_and(|version| version.split('.').all(|n| n.parse::<u32>().is_ok()))
}

fn launcher_bin(program: &Path) -> Option<PathBuf> {
    let bin = program.parent()?;
    if bin
        .parent()
        .and_then(Path::parent)
        .is_some_and(|root| root.ends_with("versions/node"))
        || bin.ends_with(".nvm/current/bin")
        || engines::absolute_dir("NVM_BIN").as_deref() == Some(bin)
        || engines::absolute_dir("NVM_DIR").is_some_and(|root| root.join("current/bin") == bin)
    {
        return Some(bin.to_owned());
    }
    // A stable alias can resolve through bin/codex to the script inside
    // lib/node_modules. Only infer a sibling bin in the owner's nvm tree.
    // The link can also be an ancestor (e.g. ~/.local/bin), with a
    // regular launcher below it. Skip resolving the program without nvm.
    let root = node_versions()?.canonicalize().ok()?;
    let target = program.canonicalize().ok()?;
    let relative = target.strip_prefix(&root).ok()?;
    let name = relative.iter().next()?;
    let script = relative.strip_prefix(name).ok()?;
    if !node_version(name) || !(script.starts_with("lib/node_modules") || script.starts_with("bin"))
    {
        return None;
    }
    let bin = root.join(name).join("bin");
    usable_node(&bin).then_some(bin)
}

pub fn engine_path(program: Option<&Path>) -> OsString {
    let mut dirs = search_dirs();
    // An npm launcher from nvm needs its matching interpreter, even when
    // another Node appears before this bin in the service's PATH.
    if let Some(bin) = program.and_then(launcher_bin)
        && bin.is_absolute()
        && std::env::join_paths([&bin]).is_ok()
    {
        dirs.retain(|d| *d != bin);
        dirs.insert(0, bin);
    }
    std::env::join_paths(dirs).expect("absolute PATH components")
}

// No shell startup, alias evaluation or arbitrary choice between Node versions.
// Bound the scan and run it only when normal lookup missed a CLI.
fn single_node_bin() -> Option<PathBuf> {
    let versions = node_versions()?;
    std::env::join_paths([&versions]).ok()?;
    let mut only = None;
    for (i, entry) in fs::read_dir(versions).ok()?.enumerate() {
        if i >= 64 {
            return None;
        }
        let entry = entry.ok()?;
        if !node_version(&entry.file_name()) {
            continue;
        }
        let bin = entry.path().join("bin");
        if usable_node(&bin) {
            if only.is_some() {
                return None;
            }
            only = Some(bin);
        }
    }
    only
}

// Directory order is fixed by the service environment. Recheck the actual
// files on every launch and inventory read, including after an installation.
pub struct Installations(pub std::sync::Arc<[PathBuf]>);

impl Default for Installations {
    fn default() -> Self {
        Self(search_dirs().into())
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
            let node = std::cell::LazyCell::new(single_node_bin);
            let engines = engines::COMMANDS
                .into_iter()
                .filter(|(name, _)| required.as_deref().is_none_or(|id| id == *name))
                .map(|(name, command)| {
                    let engine =
                        engines::Engine::unix(name, command, &agy, &paths, || node.as_deref());
                    (name, engine)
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
