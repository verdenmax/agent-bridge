//! Guide: docs/components/files.md
//! Untrusted phone bytes never become a host path. Host reads use a separate capability.
use super::*;
use crate::store::Access;
use base64::{Engine, engine::general_purpose::STANDARD};
#[cfg(unix)]
use rustix::fs::{Dir, FileType, Mode, OFlags, open, openat};
use std::sync::Arc;
use std::{collections::HashMap, io::Read, path::Path, time::Instant};
use tokio::sync::Mutex;
use uuid::Uuid;

const MAX: usize = 8 * 1024 * 1024;
const PREVIEW: usize = 1024 * 1024;
fn image(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else {
        None
    }
}
fn content(bytes: &[u8]) -> Result<Value> {
    if let Some(mime) = image(bytes) {
        Ok(json!({"type":"image","url":format!("data:{mime};base64,{}",STANDARD.encode(bytes))}))
    } else {
        ensure!(!bytes.contains(&0), "BAD_ATTACHMENT");
        Ok(json!({"type":"text","text":std::str::from_utf8(bytes).context("BAD_ATTACHMENT")?}))
    }
}
struct Upload {
    owner: String,
    revision: String,
    session: String,
    name: String,
    data: Arc<Vec<u8>>,
    finished: bool,
    updated: Instant,
}
impl Upload {
    fn permits(&self, a: &Access, session: &str) -> bool {
        self.owner == a.peer
            && self.revision == a.revision
            && self.session == session
            && self.updated.elapsed().as_secs() < 900
    }
}
#[derive(Default)]
pub struct Uploads(Mutex<HashMap<String, Upload>>);
impl Uploads {
    pub async fn append(&self, a: &Access, op: &Op) -> Result<Value> {
        let Op::Upload {
            session,
            name,
            data,
            token,
            offset,
            finish,
        } = op
        else {
            bail!("UNSUPPORTED")
        };
        ensure!(
            session.starts_with("codex-") || session.starts_with("task-"),
            "UNSUPPORTED"
        );
        ensure!(
            !name.trim().is_empty()
                && name.len() <= 240
                && !name
                    .chars()
                    .any(|c| c.is_control() || matches!(c, '/' | '\\')),
            "BAD_ATTACHMENT"
        );
        let chunk = STANDARD.decode(data).context("BAD_ATTACHMENT")?;
        ensure!(
            !chunk.is_empty() && chunk.len() <= 36 * 1024,
            "BAD_ATTACHMENT"
        );
        let mut entries = self.0.lock().await;
        entries.retain(|_, u| u.updated.elapsed().as_secs() < 900);
        ensure!(
            entries.values().map(|u| u.data.len()).sum::<usize>() + chunk.len() <= 48 * 1024 * 1024,
            "BUSY"
        );
        let id = if let Some(id) = token {
            id.clone()
        } else {
            ensure!(*offset == 0 && entries.len() < 128, "BAD_ATTACHMENT");
            let id = Uuid::new_v4().to_string();
            entries.insert(
                id.clone(),
                Upload {
                    owner: a.peer.clone(),
                    revision: a.revision.clone(),
                    session: session.clone(),
                    name: name.clone(),
                    data: Arc::default(),
                    finished: false,
                    updated: Instant::now(),
                },
            );
            id
        };
        let u = entries.get_mut(&id).context("BAD_ATTACHMENT")?;
        ensure!(
            u.permits(a, session)
                && !u.finished
                && u.name == *name
                && u.data.len() == *offset
                && u.data.len() + chunk.len() <= MAX,
            "BAD_ATTACHMENT"
        );
        Arc::make_mut(&mut u.data).extend_from_slice(&chunk);
        u.updated = Instant::now();
        if *finish {
            if image(&u.data).is_none()
                && (u.data.len() > 256 * 1024
                    || u.data.contains(&0)
                    || std::str::from_utf8(&u.data).is_err())
            {
                entries.remove(&id);
                bail!("BAD_ATTACHMENT");
            }
            u.finished = true;
        }
        Ok(json!({"token":id,"offset":u.data.len(),"finished":finish}))
    }
    pub async fn prepare(&self, a: &Access, op: &Op) -> Result<Op> {
        let mut files = Vec::new();
        let mut size = 0;
        let entries = self.0.lock().await;
        for id in op.attachments() {
            let u = entries.get(id).context("BAD_ATTACHMENT")?;
            size += u.data.len();
            ensure!(
                u.finished && u.permits(a, op.target().unwrap_or("")) && size <= MAX,
                "BAD_ATTACHMENT"
            );
            files.push((u.name.clone(), u.data.clone()));
        }
        drop(entries);
        // Encoding a large image should not hold the upload lock or occupy an async worker.
        let mut prepared = op.clone();
        tokio::task::spawn_blocking(move || {
            let (Op::Send { parts, .. } | Op::Steer { parts, .. }) = &mut prepared else {
                bail!("UNSUPPORTED")
            };
            for (name, data) in files {
                let mut part = content(&data)?;
                if let Some(text) = part["text"].as_str() {
                    part["text"] = json!(format!("附件 {name}\n{text}"))
                }
                parts.push(part);
            }
            Ok(prepared)
        })
        .await?
    }
}

fn allowed(name: &str) -> bool {
    let lower = name.to_lowercase();
    !name.is_empty()
        && name.len() <= 255
        && !name.starts_with('.')
        && !name
            .chars()
            .any(|c| c.is_control() || matches!(c, '/' | '\\'))
        && !matches!(
            lower.as_str(),
            "id_rsa" | "id_ed25519" | "id_ecdsa" | "credentials" | "node_modules" | "target"
        )
        && ![
            ".key",
            ".pem",
            ".p12",
            ".pfx",
            ".jks",
            ".keystore",
            ".env",
            ".sqlite",
            ".db",
        ]
        .iter()
        .any(|suffix| lower.ends_with(suffix))
}
pub fn browse(root: &Path, op: &Op) -> Result<Value> {
    let (path, is_file) = match op {
        Op::Files { folder, .. } => (folder.as_deref().unwrap_or(""), false),
        Op::ReadFile { path, .. } => (path.as_str(), true),
        _ => bail!("UNSUPPORTED"),
    };
    ensure!(
        path.len() <= 2048 && (!is_file || !path.is_empty()),
        "DENIED"
    );
    if !path.is_empty() {
        ensure!(path.split('/').all(allowed), "DENIED");
    }
    #[cfg(unix)]
    let (mut rows, file) = unix_browse(root, path, is_file)?;
    #[cfg(windows)]
    let (mut rows, file) =
        crate::platform::browse(root, path, is_file, allowed).context("DENIED")?;
    if let Some(f) = file {
        ensure!(f.metadata()?.len() <= PREVIEW as u64, "DENIED");
        let mut data = vec![];
        f.take(PREVIEW as u64 + 1).read_to_end(&mut data)?;
        ensure!(data.len() <= PREVIEW, "DENIED");
        return content(&data);
    }
    rows.sort();
    let more = rows.len() > 500;
    let items: Vec<_> = rows
        .into_iter()
        .take(500)
        .map(|(file, name)| json!({"name":name,"directory":!file}))
        .collect();
    Ok(json!({"items":items,"partial":more}))
}

pub type Listing = (Vec<(bool, String)>, Option<std::fs::File>);
#[cfg(unix)]
fn unix_browse(root: &Path, path: &str, is_file: bool) -> Result<Listing> {
    use std::{fs::File, os::unix::fs::MetadataExt};
    let flags = OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK;
    let mut fd = open(root, flags | OFlags::DIRECTORY, Mode::empty()).context("DENIED")?;
    if !path.is_empty() {
        let mut names = path.split('/').peekable();
        while let Some(name) = names.next() {
            let dir = names.peek().is_some() || !is_file;
            fd = openat(
                &fd,
                name,
                if dir {
                    flags | OFlags::DIRECTORY
                } else {
                    flags
                },
                Mode::empty(),
            )
            .context("DENIED")?;
        }
    }
    if is_file {
        let f = File::from(fd);
        let m = f.metadata()?;
        ensure!(m.is_file() && m.uid() == uid()? && m.nlink() == 1, "DENIED");
        return Ok((vec![], Some(f)));
    }
    let mut rows = vec![];
    for item in Dir::read_from(fd)? {
        let item = item?;
        let Ok(name) = item.file_name().to_str() else {
            continue;
        };
        if !allowed(name)
            || !matches!(
                item.file_type(),
                FileType::Directory | FileType::RegularFile
            )
        {
            continue;
        }
        rows.push((item.file_type() != FileType::Directory, name.to_string()));
        if rows.len() > 500 {
            break;
        }
    }
    Ok((rows, None))
}
