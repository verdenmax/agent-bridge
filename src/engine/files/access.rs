//! Guide: docs/components/files.md
//! A root ID only selects a location from the current grant. It is not a bearer token.
use super::*;
use serde::Deserialize;
use std::path::{Component, PathBuf};

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Mode {
    #[default]
    Project,
    Custom,
    Machine,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct FilePolicy {
    mode: Mode,
    roots: Vec<PathBuf>,
    pub hidden: bool,
    preview_only: bool,
}

impl FilePolicy {
    pub fn local() -> Self {
        Self {
            mode: Mode::Machine,
            ..Default::default()
        }
    }
    pub fn global(&self) -> bool {
        self.mode != Mode::Project
    }
    pub fn describes(&self, root: &Path) -> bool {
        self.mode != Mode::Custom || self.roots.iter().any(|r| root.starts_with(r))
    }
    pub fn descriptor(&self, grant: &Access) -> Value {
        let mut policy = json!({"mode": self.mode, "hidden": self.hidden, "preview_only": self.preview_only,
            "revision": digest(&grant.revision), "ranges": true, "archive_entries": true,"office_pdf":super::office::available()});
        // Let a client hide unavailable task folders without probing every task.
        // The host independently checks each read against the current grant.
        if self.mode == Mode::Custom {
            policy["roots"] = json!(self.roots);
        }
        policy
    }
    pub fn from_scope(
        enabled: bool,
        mode: Option<&str>,
        paths: &[String],
        hidden: bool,
        preview_only: bool,
    ) -> Result<Option<Self>> {
        if !enabled {
            ensure!(
                paths.is_empty() && mode.is_none() && !hidden && !preview_only,
                "BAD_GRANT"
            );
            return Ok(None);
        }
        let mode = match mode.unwrap_or("project") {
            "project" => Mode::Project,
            "custom" => Mode::Custom,
            "machine" => Mode::Machine,
            _ => bail!("BAD_GRANT"),
        };
        ensure!(
            paths.len() <= 16 && (mode == Mode::Custom) != paths.is_empty(),
            "BAD_GRANT"
        );
        let mut roots = Vec::new();
        for path in paths {
            ensure!(
                path.len() <= 2048 && !path.chars().any(char::is_control),
                "BAD_GRANT"
            );
            let root = project_path(path).to_owned();
            check_project(&root)?;
            check_root(&root).context("BAD_GRANT")?;
            ensure!(
                root.parent().is_some() && !roots.contains(&root),
                "BAD_GRANT"
            );
            // Validation is against the original path. Store the component
            // spelling used by Path::starts_with, including Windows separators.
            roots.push(root.components().collect::<PathBuf>());
        }
        Ok(Some(Self {
            mode,
            roots,
            hidden,
            preview_only,
        }))
    }
    fn locations(&self) -> Vec<(String, PathBuf)> {
        if self.mode == Mode::Custom {
            return self
                .roots
                .iter()
                .map(|p| {
                    (
                        p.file_name()
                            .unwrap_or_default()
                            .to_string_lossy()
                            .into_owned(),
                        p.clone(),
                    )
                })
                .collect();
        }
        if self.mode != Mode::Machine {
            return vec![];
        }
        let home = PathBuf::from(crate::platform::home());
        let mut roots = vec![("主目录".into(), home.clone())];
        for (name, dir) in [
            ("桌面", "Desktop"),
            ("下载", "Downloads"),
            ("文档", "Documents"),
            ("图片", "Pictures"),
        ] {
            roots.push((name.into(), home.join(dir)));
        }
        #[cfg(unix)]
        roots.push(("文件系统".into(), PathBuf::from("/")));
        #[cfg(windows)]
        for path in crate::platform::local_drives() {
            roots.push((path.display().to_string(), path));
        }
        roots
    }
}
fn location_id(a: &Access, path: &Path) -> String {
    binding("root", &a.revision, &path.to_string_lossy())
}
pub fn roots(a: &Access) -> Result<Value> {
    ensure!(a.files && a.file_policy.global(), "DENIED");
    let rows: Vec<_> = a
        .file_policy
        .locations()
        .into_iter()
        .filter_map(|(name, path)| {
            check_root(&path).ok()?;
            check_project(&path).ok()?;
            Some(json!({
                "id": location_id(a, &path),
                "name": name,
                "path": path,
                "volume": path.parent().is_none()
            }))
        })
        .collect();
    Ok(json!({"roots":rows}))
}
pub fn location(a: &Access, id: &str) -> Result<PathBuf> {
    ensure!(a.files, "DENIED");
    a.file_policy
        .locations()
        .into_iter()
        .map(|(_, p)| p)
        .find(|p| location_id(a, p) == id)
        .context("DENIED")
}
// This check also applies to the chosen root itself, including legacy project selectors.
pub(super) fn check_root(path: &Path) -> Result<()> {
    ensure!(
        path.is_absolute()
            && path.components().all(|c| match c {
                Component::Normal(name) => name.to_str().is_some_and(|name| !sensitive(name)),
                Component::ParentDir | Component::CurDir => false,
                _ => true,
            }),
        "DENIED"
    );
    #[cfg(unix)]
    ensure!(
        !["/proc", "/sys", "/dev", "/run"]
            .iter()
            .any(|p| path.starts_with(p)),
        "DENIED"
    );
    Ok(())
}
pub(super) fn sensitive(name: &str) -> bool {
    let lower = name.to_lowercase();
    matches!(
        lower.as_str(),
        "." | ".."
            | ".git"
            | ".ssh"
            | ".gnupg"
            | ".aws"
            | ".azure"
            | ".kube"
            | ".docker"
            | ".config"
            | ".local"
            | ".mozilla"
            | ".cache"
            | ".pki"
            | ".passwords"
            | ".codex"
            | ".claude"
            | ".npmrc"
            | ".pypirc"
            | ".netrc"
            | ".git-credentials"
            | ".bash_history"
            | ".zsh_history"
            | ".password-store"
            | "keychains"
            | "mobile documents"
            | "application support"
            | "login.keychain-db"
            | "key4.db"
            | "logins.json"
            | "appdata"
            | "login data"
            | "cookies"
            | "private keys"
            | "auth.json"
            | "credentials.json"
            | "id_rsa"
            | "id_ed25519"
            | "id_ecdsa"
            | "id_dsa"
            | "credentials"
            | "node_modules"
            | "target"
    ) || lower.starts_with(".env")
        || lower.starts_with("bridge.db")
        || [
            ".key",
            ".pem",
            ".p12",
            ".pfx",
            ".jks",
            ".keystore",
            ".env",
            ".sqlite",
            ".db",
            ".kdbx",
        ]
        .iter()
        .any(|s| lower.ends_with(s))
}
