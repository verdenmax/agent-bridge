//! Guide: docs/components/files.md
//! Untrusted phone bytes never become a host path. Host reads use a separate capability.
use super::*;
mod access;
mod archive;
mod derived;
mod office;
use crate::{store::Access, wire::MAX_ATTACHMENTS};
pub use access::{FilePolicy, location, roots};
use base64::{Engine, engine::general_purpose::STANDARD};
#[cfg(unix)]
use rustix::fs::{Dir, FileType, Mode, OFlags, open, openat};
use std::sync::Arc;
use std::{collections::HashMap, io::Read, path::Path, time::Instant};
use tokio::sync::Mutex;
use uuid::Uuid;

const UPLOAD_FILE: usize = 4 * 1024 * 1024;
const UPLOAD_BATCH: usize = MAX_ATTACHMENTS * UPLOAD_FILE;
// A native echo may include a full batch as base64 plus framing and metadata.
pub(super) const MEDIA_FRAME: usize = 48 * 1024 * 1024;
// Older history and generated images can be larger than a new upload.
const HISTORY_IMAGE: usize = 8 * 1024 * 1024;
const PREVIEW: usize = 1024 * 1024;
const UPLOAD_COUNT: usize = 128;
const UPLOAD_BYTES: usize = 48 * 1024 * 1024;
fn attachment_name(name: &str) -> bool {
    !name.trim().is_empty()
        && name.len() <= 255
        && !name
            .chars()
            .any(|c| c.is_control() || matches!(c, '/' | '\\'))
}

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
    valid_utf8: usize,
    finished: bool,
    submitted: bool,
    updated: Instant,
}
impl Upload {
    fn valid_content(&mut self, finish: bool) -> bool {
        // Wait for the longest supported signature (RIFF + length + WEBP).
        if (!finish && self.data.len() < 12) || image(&self.data).is_some() {
            return true;
        }
        let tail = &self.data[self.valid_utf8..];
        if tail.contains(&0) {
            return false;
        }
        // A chunk may end in the middle of a code point. Recheck only that suffix.
        match std::str::from_utf8(tail) {
            Ok(_) => self.valid_utf8 = self.data.len(),
            Err(e) if !finish && e.error_len().is_none() => self.valid_utf8 += e.valid_up_to(),
            Err(_) => return false,
        }
        true
    }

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
    // Prefer unused tokens over tokens already acknowledged by an engine.
    // Their command receipts and the immutable message cache are independent.
    pub async fn submitted(&self, tokens: &[String]) {
        let mut entries = self.0.lock().await;
        for token in tokens {
            if let Some(u) = entries.get_mut(token) {
                u.submitted = true;
            }
        }
    }
    pub async fn close(&self, session: &str) {
        self.0.lock().await.retain(|_, u| u.session != session);
    }
    pub async fn reclaim_retired(&self, store: &crate::store::Store) -> bool {
        let revisions: std::collections::HashSet<_> = self
            .0
            .lock()
            .await
            .values()
            .filter(|u| !u.revision.is_empty())
            .map(|u| u.revision.clone())
            .collect();
        if !revisions.is_empty()
            && let Ok(retired) = store.retired_grants(revisions).await
            && !retired.is_empty()
        {
            self.0
                .lock()
                .await
                .retain(|_, u| !retired.contains(&u.revision));
            return true;
        }
        false
    }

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
        ensure!(attachment_name(name), "BAD_ATTACHMENT");
        let chunk = STANDARD.decode(data).context("BAD_ATTACHMENT")?;
        ensure!(
            !chunk.is_empty() && chunk.len() <= 36 * 1024,
            "BAD_ATTACHMENT"
        );
        let mut entries = self.0.lock().await;
        entries.retain(|_, u| u.updated.elapsed().as_secs() < 900);
        if let Some(id) = token {
            let u = entries.get(id).context("BAD_ATTACHMENT")?;
            ensure!(
                u.permits(a, session) && !u.finished && u.name == *name && u.data.len() == *offset,
                "BAD_ATTACHMENT"
            );
            // A correctly addressed oversize upload can never finish. Free
            // it without evicting unrelated tokens or growing the buffer.
            if u.data.len() + chunk.len() > UPLOAD_FILE {
                entries.remove(id);
                bail!("BAD_ATTACHMENT");
            }
        } else {
            ensure!(*offset == 0, "BAD_ATTACHMENT");
        }
        let mut bytes = entries.values().map(|u| u.data.len()).sum::<usize>() + chunk.len();
        while bytes > UPLOAD_BYTES || (token.is_none() && entries.len() >= UPLOAD_COUNT) {
            let oldest = entries
                .iter()
                .filter(|(_, u)| u.submitted)
                .min_by_key(|(_, u)| u.updated)
                .map(|(id, _)| id.clone())
                .context("UPLOAD_FULL")?;
            bytes -= entries.remove(&oldest).unwrap().data.len();
        }
        let id = if let Some(id) = token {
            id.clone()
        } else {
            let id = Uuid::new_v4().to_string();
            entries.insert(
                id.clone(),
                Upload {
                    owner: a.peer.clone(),
                    revision: a.revision.clone(),
                    session: session.clone(),
                    name: name.clone(),
                    data: Arc::default(),
                    valid_utf8: 0,
                    finished: false,
                    submitted: false,
                    updated: Instant::now(),
                },
            );
            id
        };
        let u = entries.get_mut(&id).context("BAD_ATTACHMENT")?;
        Arc::make_mut(&mut u.data).extend_from_slice(&chunk);
        u.updated = Instant::now();
        if !u.valid_content(*finish) {
            entries.remove(&id);
            bail!("BAD_ATTACHMENT");
        }
        u.finished = *finish;
        Ok(json!({"token":id,"offset":u.data.len(),"finished":finish}))
    }
    pub async fn prepare(&self, a: &Access, op: &Op) -> Result<(Op, Labels)> {
        ensure!(op.attachments().len() <= MAX_ATTACHMENTS, "BAD_ATTACHMENT");
        let mut files = Vec::new();
        let mut size = 0;
        let entries = self.0.lock().await;
        for id in op.attachments() {
            let u = entries.get(id).context("BAD_ATTACHMENT")?;
            size += u.data.len();
            ensure!(
                u.finished && u.permits(a, op.target().unwrap_or("")) && size <= UPLOAD_BATCH,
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
            let mut ids = vec![];
            let mut names = vec![];
            for (name, data) in files {
                names.push(name.clone());
                let mut part = content(&data)?;
                if let Some(text) = part["text"].as_str() {
                    part["text"] = json!(format!("附件 {name}\n{text}"))
                }
                let mime = image(&data).unwrap_or("text/plain");
                let file = intern(&name, mime, data);
                ids.push(label_id(&file).unwrap());
                parts.push(PreparedPart {
                    input: Arc::new(part),
                    file,
                });
            }
            let text = prepared.message().unwrap().1;
            let full = full_caption(text);
            let signature = signature(&ids, text, full.as_deref());
            Ok((prepared, Labels { signature, names }))
        })
        .await?
    }
}

fn allowed(name: &str, hidden: bool) -> bool {
    !name.is_empty()
        && name.encode_utf16().count() <= 255
        && (hidden || !name.starts_with('.'))
        && !access::sensitive(name)
        && !name
            .chars()
            .any(|c| c.is_control() || matches!(c, '/' | '\\'))
}

// The cursor is a sort position, never a path or a directory handle.
// Reverse the numeric column only, so equal values always sort by name.
const PAGE: usize = 500;
type OrderKey = (bool, std::cmp::Reverse<u64>, String);
#[derive(Default)]
pub struct Listing {
    prefix: usize,
    pub(crate) hidden: bool,
    system_root: bool,
    sort: String,
    query: String,
    after: Option<OrderKey>,
    revision: Option<Box<blake3::Hasher>>,
    rows: std::collections::BTreeMap<OrderKey, (u64, u64)>,
}
impl Listing {
    fn new(root: &Path, folder: &str, op: &Op, access: &Access) -> Result<Self> {
        let hidden = access.file_policy.hidden;
        let mut l = Self {
            prefix: folder.len() + usize::from(!folder.is_empty()),
            hidden,
            system_root: cfg!(unix) && root.parent().is_none() && folder.is_empty(),
            ..Default::default()
        };
        if let Op::Files {
            query,
            sort,
            after,
            session,
            root,
            project,
            ..
        } = op
        {
            l.query = query.as_deref().unwrap_or_default().trim().to_lowercase();
            l.sort = sort.clone().unwrap_or_default();
            ensure!(
                l.query.len() <= 1024
                    && matches!(l.sort.as_str(), "" | "name" | "modified" | "size"),
                "BAD_FIELD"
            );
            // Bind only the public selector, never the resolved private task path.
            // A different enumeration order can cause a miss, never a stale hit.
            if !l.sort.is_empty() {
                let mut hash = Box::new(blake3::Hasher::new());
                hash.update(&serde_json::to_vec(&(
                    "listing-v1",
                    PAGE,
                    &access.revision,
                    session,
                    root,
                    project,
                    folder,
                    &l.sort,
                    &l.query,
                ))?);
                l.revision = Some(hash);
            }
            if let Some(cursor) = after {
                let (kind, rest) = cursor.split_once(':').context("BAD_CURSOR")?;
                let (order, name) = if matches!(l.sort.as_str(), "size" | "modified") {
                    let (n, name) = rest.split_once(':').context("BAD_CURSOR")?;
                    (n.parse::<u64>().context("BAD_CURSOR")?, name)
                } else {
                    (0, rest)
                };
                ensure!(
                    matches!(kind, "d" | "f") && allowed(name, hidden),
                    "BAD_CURSOR"
                );
                l.after = Some((kind == "f", std::cmp::Reverse(order), name.into()));
            }
        }
        Ok(l)
    }
    pub fn consider(
        &mut self,
        file: bool,
        name: &str,
        metadata: impl FnOnce() -> Option<(u64, u64)>,
    ) {
        if self.prefix + name.len() > 2048
            || !allowed(name, self.hidden)
            || (self.system_root && matches!(name, "proc" | "sys" | "dev" | "run"))
            || (!self.query.is_empty() && !name.to_lowercase().contains(&self.query))
        {
            return;
        }
        let Some((size, modified)) = metadata() else {
            return;
        };
        // Hash every visible entry before pagination. A directory timestamp
        // alone misses edits, ownership changes and new hard links elsewhere.
        if let Some(hash) = &mut self.revision {
            hash.update(&[file as u8]);
            hash.update(&(name.len() as u32).to_le_bytes());
            hash.update(name.as_bytes());
            hash.update(&modified.to_le_bytes());
            if file {
                hash.update(&size.to_le_bytes());
            }
        }
        let order = match self.sort.as_str() {
            "modified" => modified,
            "size" if file => size,
            _ => 0,
        };
        let key = (file, std::cmp::Reverse(order), name.to_owned());
        if self.after.as_ref().is_some_and(|after| key <= *after)
            || self.rows.len() > PAGE
                && self
                    .rows
                    .last_key_value()
                    .is_some_and(|(last, _)| key >= *last)
        {
            return;
        }
        self.rows.insert(key, (size, modified));
        if self.rows.len() > PAGE + 1 {
            self.rows.pop_last();
        }
    }
    fn finish(mut self, base: Option<&str>) -> Value {
        let revision = self
            .revision
            .map(|hash| hash.finalize().to_hex().to_string());
        if base.is_some() && base == revision.as_deref() {
            return json!({"listing_revision":revision,"unchanged":true});
        }
        let more = self.rows.len() > PAGE;
        let next = if more {
            self.rows.pop_last();
            self.rows.last_key_value().map(|((file, order, name), _)| {
                let kind = if *file { "f" } else { "d" };
                if matches!(self.sort.as_str(), "size" | "modified") {
                    format!("{kind}:{}:{name}", order.0)
                } else {
                    format!("{kind}:{name}")
                }
            })
        } else {
            None
        };
        let items: Vec<_> = self
            .rows
            .into_iter()
            .map(|((file, _, name), (size, modified))| {
                let mut item = json!({"name":name,"directory":!file});
                if !self.sort.is_empty() {
                    item["modified"] = json!(modified);
                    if file {
                        item["size"] = json!(size);
                    }
                }
                item
            })
            .collect();
        let mut page = json!({"items":items,"partial":more,"next":next});
        if let Some(revision) = revision {
            page["listing_revision"] = Value::String(revision);
        }
        page
    }
}

// A validated native path stays inside the host. It is never a wire reply.
pub enum Browse {
    Data(Value),
    Reveal(std::path::PathBuf),
}

pub fn browse(root: &Path, op: &Op, access: &Access) -> Result<Browse> {
    let policy = &access.file_policy;
    access::check_root(root)?;
    check_project(root)?;
    ensure!(policy.describes(root), "DENIED");
    let (path, is_file) = match op {
        Op::Files { folder, .. } => (folder.as_deref().unwrap_or(""), false),
        Op::RevealFile { path, .. } => {
            ensure!(access.peer == crate::wire::LOCAL, "DENIED");
            (path.as_str(), true)
        }
        Op::ReadFile { path, .. } | Op::FileChunk { path, .. } => (path.as_str(), true),
        _ => bail!("UNSUPPORTED"),
    };
    ensure!(
        path.len() <= 2048 && (!is_file || !path.is_empty()),
        "DENIED"
    );
    if !path.is_empty() {
        ensure!(path.split('/').all(|s| allowed(s, policy.hidden)), "DENIED");
        #[cfg(unix)]
        if root.parent().is_none() {
            ensure!(
                !matches!(path.split('/').next(), Some("proc" | "dev" | "sys" | "run")),
                "DENIED"
            );
        }
    }
    let mut listing = Listing::new(root, path, op, access)?;
    #[cfg(unix)]
    let file = unix_browse(root, path, is_file, &mut listing)?;
    #[cfg(windows)]
    let file = crate::platform::browse(root, path, is_file, &mut listing).context("DENIED")?;
    if let Some(f) = file {
        if matches!(op, Op::RevealFile { .. }) {
            // Reuse the same component, owner and link checks as file_chunk,
            // without reading contents or applying the transfer size limit.
            let mut target = root.to_path_buf();
            target.extend(path.split('/'));
            ensure!(
                crate::platform::file_stamp(&f)?
                    == crate::platform::path_stamp(&target).context("DENIED")?,
                "FILE_CHANGED"
            );
            return Ok(Browse::Reveal(target));
        }
        if matches!(op, Op::FileChunk { .. }) {
            return project_chunk(f, path, op).map(Browse::Data);
        }
        ensure!(f.metadata()?.len() <= PREVIEW as u64, "DENIED");
        let mut data = vec![];
        f.take(PREVIEW as u64 + 1).read_to_end(&mut data)?;
        ensure!(data.len() <= PREVIEW, "DENIED");
        return content(&data).map(Browse::Data);
    }
    let Op::Files { listing_base, .. } = op else {
        bail!("DENIED");
    };
    Ok(Browse::Data(listing.finish(listing_base.as_deref())))
}

#[cfg(unix)]
fn unix_browse(
    root: &Path,
    path: &str,
    is_file: bool,
    listing: &mut Listing,
) -> Result<Option<std::fs::File>> {
    use rustix::fs::{AtFlags, statat};
    use std::{fs::File, os::unix::fs::MetadataExt};
    let flags = OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK;
    let mut fd = open("/", flags | OFlags::DIRECTORY, Mode::empty()).context("DENIED")?;
    for part in root.components().skip(1) {
        fd = openat(
            &fd,
            part.as_os_str(),
            flags | OFlags::DIRECTORY,
            Mode::empty(),
        )
        .context("DENIED")?;
    }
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
        return Ok(Some(f));
    }
    let owner = uid()?;
    for item in Dir::read_from(&fd)? {
        let item = item?;
        let Ok(name) = item.file_name().to_str() else {
            continue;
        };
        let stat = || statat(&fd, item.file_name(), AtFlags::SYMLINK_NOFOLLOW);
        let kind = match item.file_type() {
            FileType::Unknown => match stat() {
                Ok(s) => FileType::from_raw_mode(s.st_mode),
                Err(_) => continue,
            },
            kind => kind,
        };
        match kind {
            FileType::Directory | FileType::RegularFile => {
                let file = kind == FileType::RegularFile;
                listing.consider(file, name, || {
                    let m = stat().ok()?;
                    if FileType::from_raw_mode(m.st_mode) != kind
                        || file && (m.st_uid != owner || m.st_nlink != 1)
                    {
                        return None;
                    }
                    // Match Windows and the cursor's millisecond resolution even
                    // when a single build writes many outputs within one second.
                    let millis =
                        i128::from(m.st_mtime) * 1000 + i128::from(m.st_mtime_nsec) / 1_000_000;
                    Some((
                        m.st_size.max(0) as u64,
                        millis.try_into().unwrap_or_default(),
                    ))
                });
            }
            _ => {}
        }
    }
    Ok(None)
}

// Bytes never enter the timeline, watch cursor or replay ledger. Parsers intern
// immutable content only. The host issues read rights separately, after projection.
use std::{
    collections::VecDeque,
    sync::{LazyLock, Mutex as Lock},
};
const CHUNK: usize = 192 * 1024;
const DOWNLOAD: usize = 64 * 1024 * 1024;

// Older callers omit length and keep the original full-chunk behavior.
fn chunk_limit(length: Option<usize>) -> usize {
    length.unwrap_or(CHUNK).min(CHUNK)
}

fn chunk(data: &[u8], offset: usize, size: usize, version: &str) -> Value {
    let end = offset + data.len();
    json!({"offset":offset,"size":size,"next":(end<size).then_some(end),
           "version":version,"data":STANDARD.encode(data)})
}
fn project_chunk(mut file: std::fs::File, path: &str, op: &Op) -> Result<Value> {
    let Op::FileChunk {
        offset,
        version,
        length,
        archive_entry,
        office_pdf,
        ..
    } = op
    else {
        bail!("UNSUPPORTED")
    };
    let (offset, version, length) = (*offset, version.as_deref(), chunk_limit(*length));
    use std::io::Seek;
    let stamp = crate::platform::file_stamp(&file)?;
    ensure!(stamp.len <= DOWNLOAD as u64, "FILE_TOO_LARGE");
    let size = stamp.len as usize;
    let key = digest(format!(
        "{}:{}:{}:{:?}:{:?}",
        stamp.dev, stamp.ino, size, stamp.changed, stamp.modified
    ));
    if archive_entry.is_some() || *office_pdf {
        ensure!(version == Some(key.as_str()), "FILE_CHANGED");
        let response = match (*archive_entry, *office_pdf) {
            (Some(entry), false) => archive::read(&file, path, &key, entry, offset, length)?,
            (None, true) => office::read(&file, path, &key, offset, length)?,
            _ => bail!("BAD_FIELD"),
        };
        ensure!(crate::platform::file_stamp(&file)? == stamp, "FILE_CHANGED");
        return Ok(response);
    }
    ensure!(version.map_or(offset == 0, |v| v == key), "FILE_CHANGED");
    ensure!(offset == 0 || offset < size, "BAD_CURSOR");
    let mut bytes = vec![0; length.min(size - offset)];
    file.seek(std::io::SeekFrom::Start(offset as u64))?;
    file.read_exact(&mut bytes).context("FILE_CHANGED")?;
    ensure!(crate::platform::file_stamp(&file)? == stamp, "FILE_CHANGED");
    Ok(chunk(&bytes, offset, size, &key))
}

const CACHE_ITEMS: usize = 1024;
// One open preview alongside the four thumbnail workers. Holds never grant access.
const ACTIVE_READS: usize = 5;
// A stable page boundary leaves space even when all transfers are at the
// per-file limit. Starting a download must not resize an existing page.
pub(super) const PAGE_MEDIA_BYTES: usize = UPLOAD_BATCH;
const CACHE_BYTES: usize = PAGE_MEDIA_BYTES + ACTIVE_READS * HISTORY_IMAGE;
const READ_IDLE: std::time::Duration = std::time::Duration::from_secs(30);

#[derive(Default)]
struct Blobs {
    bytes: usize,
    entries: VecDeque<(String, Arc<Vec<u8>>)>,
    transfers: VecDeque<((String, String), Instant)>,
}
impl Blobs {
    fn get(&mut self, id: &str) -> Option<Arc<Vec<u8>>> {
        let i = self.entries.iter().rposition(|(key, _)| key == id)?;
        let hit = self.entries.remove(i)?;
        let data = hit.1.clone();
        self.entries.push_back(hit);
        Some(data)
    }
    fn read(&mut self, key: (String, String), offset: usize, limit: usize) -> Result<Arc<Vec<u8>>> {
        let bytes = self.get(&key.1).context("FILE_EXPIRED")?;
        ensure!(offset < bytes.len(), "BAD_CURSOR");
        // Checking a cached attachment is not a competing download.
        if limit == 0 {
            return Ok(bytes);
        }
        self.transfers.retain(|(k, _)| k != &key);
        if offset + limit < bytes.len() {
            self.transfers.push_back((key, Instant::now()));
            if self.transfers.len() > ACTIVE_READS {
                self.transfers.pop_front();
            }
        }
        self.trim(Instant::now());
        Ok(bytes)
    }
    fn insert(&mut self, id: String, bytes: Arc<Vec<u8>>) {
        if self.get(&id).is_some() {
            return;
        }
        self.bytes += bytes.len();
        self.entries.push_back((id, bytes));
        self.trim(Instant::now());
    }
    fn trim(&mut self, now: Instant) {
        // Polling a dense transcript can touch a full page between two chunks.
        // Leave room for the page's metadata, but charge all bytes to the same cap.
        self.transfers
            .retain(|(_, at)| now.duration_since(*at) < READ_IDLE);
        while self.bytes > CACHE_BYTES || self.entries.len() > CACHE_ITEMS + self.transfers.len() {
            let i = self
                .entries
                .iter()
                .position(|(id, _)| !self.transfers.iter().any(|((_, held), _)| held == id))
                .unwrap_or(0);
            self.bytes -= self.entries.remove(i).unwrap().1.len();
        }
    }
}

#[test]
fn active_download_survives_cache_pressure() {
    let mut pool = Blobs::default();
    for i in 0..1024 {
        pool.insert(i.to_string(), Arc::new(vec![1]));
    }
    let first = pool.get("0").unwrap();
    pool.insert("new".into(), Arc::new(vec![2]));
    assert!(Arc::ptr_eq(&first, &pool.get("0").unwrap()));
    assert!(pool.get("1").is_none());
    assert_eq!(pool.bytes, 1024);
}

#[test]
fn polling_full_pages_cannot_interrupt_a_partial_read() {
    let mut pool = Blobs::default();
    let key = |peer: &str| (peer.to_owned(), "older".to_owned());
    let data = Arc::new(vec![5; CHUNK + 1]);
    pool.insert("older".into(), data.clone());
    pool.read(key("phone"), 0, CHUNK).unwrap();
    pool.read(key("web"), 0, 0).unwrap();
    assert_eq!(pool.transfers.len(), 1);
    pool.read(key("web"), 0, CHUNK).unwrap();
    pool.read(key("web"), CHUNK, CHUNK).unwrap();
    let fill = |pool: &mut Blobs, page| {
        for i in 0..CACHE_ITEMS {
            pool.insert(format!("{page}-{i}"), Arc::new(vec![1]));
        }
    };
    fill(&mut pool, 1);
    assert!(pool.get("1-0").is_some());
    assert!(Arc::ptr_eq(
        &data,
        &pool.read(key("phone"), CHUNK, CHUNK).unwrap()
    ));
    fill(&mut pool, 2);
    assert!(pool.get("older").is_none());
    pool.insert("older".into(), data);
    pool.read(key("phone"), 0, CHUNK).unwrap();
    pool.trim(Instant::now() + READ_IDLE);
    fill(&mut pool, 3);
    assert!(pool.get("older").is_none());

    // A stalled transfer can neither grow the cache nor reserve a slot forever.
    let block = Arc::new(vec![0; HISTORY_IMAGE]);
    for i in 0..=CACHE_BYTES / HISTORY_IMAGE {
        pool.insert(i.to_string(), block.clone());
        pool.read(("phone".into(), i.to_string()), 0, CHUNK)
            .unwrap();
    }
    assert_eq!(pool.transfers.len(), ACTIVE_READS);
    assert_eq!(pool.bytes, CACHE_BYTES);
    let ordinary = pool
        .entries
        .iter()
        .filter(|(id, _)| !pool.transfers.iter().any(|((_, held), _)| held == id))
        .map(|(_, bytes)| bytes.len())
        .sum::<usize>();
    assert_eq!(ordinary, PAGE_MEDIA_BYTES);
    assert!(pool.get("0").is_none());
}

static CONTENT: LazyLock<Lock<Blobs>> = LazyLock::new(Default::default);
fn intern(name: &str, mime: &str, bytes: Arc<Vec<u8>>) -> Value {
    let id = digest(bytes.as_slice());
    let meta = json!({"id":id,"name":name,"mime":mime,"size":bytes.len()});
    CONTENT.lock().unwrap().insert(id, bytes);
    meta
}

// A content hash is not a capability. Only references generated by trusted
// adapters and actually projected to this session + grant may be dereferenced.
#[derive(Default)]
pub struct Issued(Lock<VecDeque<(String, String)>>);
impl Issued {
    fn scope(a: &Access, session: &str) -> String {
        binding("view", &a.revision, &binding("peer", &a.peer, session))
    }
    pub fn show(&self, a: &Access, session: &str, view: &Value) {
        let Some(events) = view["events"].as_array() else {
            return;
        };
        let mut ids = events
            .iter()
            .flat_map(|e| e["attachments"].as_array().into_iter().flatten())
            .filter_map(|f| f["id"].as_str())
            .peekable();
        if ids.peek().is_none() {
            return;
        }
        let scope = Self::scope(a, session);
        let mut issued = self.0.lock().unwrap();
        for id in ids {
            let key = (scope.clone(), id.to_owned());
            if let Some(i) = issued.iter().position(|k| k == &key) {
                issued.remove(i);
            }
            issued.push_back(key);
            if issued.len() > 4096 {
                issued.pop_front();
            }
        }
    }
    pub fn read(
        &self,
        a: &Access,
        session: &str,
        id: &str,
        offset: usize,
        length: Option<usize>,
    ) -> Result<Value> {
        let key = (Self::scope(a, session), id.to_owned());
        {
            let mut issued = self.0.lock().unwrap();
            let i = issued.iter().rposition(|k| k == &key).context("DENIED")?;
            let hit = issued.remove(i).unwrap();
            issued.push_back(hit);
        }
        let limit = chunk_limit(length);
        let bytes = CONTENT.lock().unwrap().read(key, offset, limit)?;
        Ok(chunk(
            &bytes[offset..bytes.len().min(offset + limit)],
            offset,
            bytes.len(),
            id,
        ))
    }
}

fn decoded(encoded: &str) -> Option<Vec<u8>> {
    let encoded = if encoded.starts_with("data:") {
        encoded.split_once(";base64,")?.1
    } else {
        encoded
    };
    if encoded.len() > HISTORY_IMAGE.div_ceil(3) * 4 {
        return None;
    }
    let bytes = STANDARD.decode(encoded).ok()?;
    // Adjacent lengths can occupy the same padded base64 block.
    if bytes.len() > HISTORY_IMAGE {
        return None;
    }
    Some(bytes)
}

fn picture(bytes: Vec<u8>) -> Option<Value> {
    let mime = image(&bytes)?;
    let ext = mime.strip_prefix("image/")?;
    Some(intern(&format!("图片.{ext}"), mime, Arc::new(bytes)))
}

pub(super) fn photo(encoded: &str) -> Option<Value> {
    picture(decoded(encoded)?)
}

// Replay uses the same private byte cache. Sniff types from the contents,
// without expanding the types permitted for upload.
pub(super) fn inline_media(encoded: &str) -> Option<Value> {
    let bytes = decoded(encoded)?;
    let (name, mime) = match bytes.as_slice() {
        b if b.starts_with(b"RIFF") && b.get(8..12) == Some(b"WAVE") => ("音频.wav", "audio/wav"),
        b if b.starts_with(b"OggS") => ("音频.ogg", "audio/ogg"),
        b if b.starts_with(b"ID3") => ("音频.mp3", "audio/mpeg"),
        b if b.starts_with(b"%PDF-") => ("文档.pdf", "application/pdf"),
        b if b.get(4..8) == Some(b"ftyp") => ("视频.mp4", "video/mp4"),
        b if b.starts_with(b"\x1a\x45\xdf\xa3") => ("视频.webm", "video/webm"),
        _ => return picture(bytes),
    };
    Some(intern(name, mime, Arc::new(bytes)))
}

// Indexing the sidebar must not decode images or put an attached document's
// content in the conversation title. Prefer the human prompt, then a label.
pub(super) fn title_preview(text: &str) -> &str {
    if text.starts_with("附件 ") {
        text.lines().next().unwrap_or(text)
    } else {
        text
    }
}
pub(super) fn title(content: &Value) -> Option<String> {
    // Even an oversized first record needs only a short sidebar preview.
    let preview = |s: &str| s.trim_start().chars().take(4096).collect::<String>();
    if let Some(s) = content.as_str() {
        return Some(preview(title_preview(s)));
    }
    let mut fallback = None;
    for block in content.as_array()? {
        if let Some(s) = block["text"].as_str().filter(|s| !s.trim().is_empty()) {
            let label = title_preview(s);
            if label == s {
                return Some(preview(s));
            }
            fallback = Some(label);
        } else if matches!(
            block["type"].as_str(),
            Some("image" | "input_image" | "localImage")
        ) {
            fallback.get_or_insert("图片附件");
        }
    }
    fallback.map(preview)
}
#[derive(Clone)]
pub struct Labels {
    pub signature: String,
    pub names: Vec<String>,
}
// Text blocks retain their original filenames. Include that evidence when
// indexing labels so equal bytes under two different names cannot collide.
// Image blocks have no filename. Ambiguous images must keep a generic label.
fn label_id(file: &Value) -> Option<String> {
    let id = file["id"].as_str()?;
    if file["mime"] == "text/plain" {
        Some(format!("{id}/{}", file["name"].as_str()?))
    } else {
        Some(id.to_owned())
    }
}
fn codex_context(s: &str) -> bool {
    s.starts_with("<environment_context>") || s.starts_with("# AGENTS.md instructions")
}

// A preview may clip the tail or strip carriage returns. Confirm literal
// context blocks and any caption changed for display using the original bytes.
fn full_caption(text: &str) -> Option<String> {
    (text.len() <= 32 * 1024
        && !text.trim().is_empty()
        && (codex_context(text) || clean(text) != text))
        .then(|| digest(text))
}
fn signature(ids: &[String], text: &str, full: Option<&str>) -> String {
    if let Some(hash) = full {
        return digest(serde_json::to_vec(&(ids, "full", hash)).unwrap());
    }
    // Op::input omits a whitespace-only caption.
    let text = if text.trim().is_empty() { "" } else { text };
    digest(serde_json::to_vec(&(ids, clean(text))).unwrap())
}

// A final text block that begins with "附件 " can instead be the caption.
// The matching key tells us how many blocks were actually uploaded.
pub struct MediaKey {
    pub count: usize,
    pub signature: String,
    pub legacy: bool,
}
pub struct MediaQuery {
    pub source: Option<String>,
    pub keys: Vec<MediaKey>,
}
pub type MediaMatch = Option<(usize, Vec<String>)>;

pub fn message_keys(event: &mut Value) -> Option<MediaQuery> {
    let source = match event.as_object_mut()?.remove("_media_scope") {
        Some(Value::String(scope)) => Some(scope),
        _ => None,
    };
    if event["role"] != "user" {
        return None;
    }
    // Only native rows need a lookup. Managed sends already carry the
    // original filenames, even if their display captions are identical.
    let hash = event.as_object_mut()?.remove("_caption_hash")?;
    let full = hash.as_str();
    let files = event["attachments"].as_array()?;
    let text = event["text"].as_str()?;
    let caption = event["_ambiguous"] == true;
    let mut keys = vec![];
    let mut add = |ids: Vec<String>, legacy| {
        let key = |count, text: &str| MediaKey {
            count,
            signature: signature(
                &ids[..count],
                text,
                if legacy || text.is_empty() {
                    None
                } else {
                    full
                },
            ),
            legacy,
        };
        keys.push(key(ids.len(), if caption { "" } else { text }));
        if caption && ids.len() > 1 {
            keys.push(key(ids.len() - 1, text));
        }
    };
    add(
        files.iter().map(label_id).collect::<Option<Vec<_>>>()?,
        false,
    );
    // Pre-upgrade records used byte digests and the clipped caption.
    if event["_requires_label"] != true
        && (full.is_some() || files.iter().any(|f| f["mime"] == "text/plain"))
    {
        add(
            files
                .iter()
                .map(|f| f["id"].as_str().unwrap().to_owned())
                .collect(),
            true,
        );
    }
    Some(MediaQuery { source, keys })
}

pub fn label_message(event: &mut Value, matched: MediaMatch) {
    let fields = event.as_object_mut().unwrap();
    let ambiguous = fields.remove("_ambiguous").is_some();
    let requires_label = fields.remove("_requires_label").is_some();
    let files = event["attachments"].as_array_mut().unwrap();
    // A legacy byte-only hit must not rename a different, explicitly named text block.
    let (count, names) = matched
        .filter(|(_, names)| {
            files
                .iter()
                .zip(names)
                .all(|(file, name)| file["mime"] != "text/plain" || file["name"] == *name)
        })
        .unwrap_or_default();
    for (file, name) in files.iter_mut().zip(names) {
        file["name"] = json!(name);
    }
    if (requires_label && count != files.len()) || (ambiguous && count == files.len()) {
        // A later projection may expand text beyond the preview.
        event.as_object_mut().unwrap().remove("_text");
        event["text"] = json!("");
        event["truncated"] = json!(false);
    } else if ambiguous {
        files.pop();
        if files.is_empty() {
            event.as_object_mut().unwrap().remove("attachments");
        }
    }
}
// This path runs under the session writer lock. No image decoding, hashing
// or copying of payloads here, and no guessing where user prose starts.
pub(super) fn outgoing(op: &Op) -> Value {
    let text = op.message().map_or("", |m| m.1);
    let mut e = text_event("user", if text.trim().is_empty() { "" } else { text });
    if !op.parts().is_empty() {
        e["attachments"] = Value::Array(op.parts().iter().map(|p| p.file.clone()).collect());
    }
    e
}

// Unlike a text preview, a file reference must never point at a shorter
// name after filtering a control character or truncating a long string.
pub(super) fn literal_path(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| {
        !s.is_empty()
            && !s
                .chars()
                .enumerate()
                .any(|(i, c)| i >= 4096 || c.is_control())
    })
}

fn image_data(b: &Value) -> Option<&str> {
    b["url"]
        .as_str()
        .or(b["image_url"].as_str())
        .or(b["source"]["data"].as_str())
}

fn text_file(s: &str) -> Option<(&str, &str)> {
    let (name, body) = s.strip_prefix("附件 ")?.split_once('\n')?;
    (attachment_name(name) && !body.is_empty() && body.len() <= UPLOAD_FILE).then_some((name, body))
}

// Encoded images and text bodies give an upper bound without decoding
// the next item merely to find out whether it fits.
pub(super) fn media_len(block: &Value) -> usize {
    match block["type"].as_str() {
        Some("image" | "input_image" | "localImage") => image_data(block),
        _ => block["text"]
            .as_str()
            .and_then(text_file)
            .map(|(_, body)| body),
    }
    .map_or(0, str::len)
}

pub(super) fn user_message(blocks: &[Value]) -> Value {
    let mut text = Vec::new();
    let mut attachments = Vec::new();
    let mut caption = None;
    let mut requires_label = false;
    for (index, b) in blocks.iter().enumerate() {
        match b["type"].as_str() {
            Some("image" | "input_image" | "localImage") => {
                if attachments.len() >= MAX_ATTACHMENTS {
                    text.push("[图片附件]");
                    continue;
                }
                if let Some(file) = image_data(b).and_then(photo) {
                    attachments.push(file);
                } else if let Some(path) = literal_path(&b["path"]) {
                    attachments.push(json!({"path":path}));
                } else if b["type"] == "localImage" || b.get("path").is_some() {
                    attachments.push(json!({"unavailable":true}));
                } else {
                    text.push("[图片附件]");
                }
            }
            _ => {
                if let Some(s) = b["text"].as_str() {
                    if b["type"] == "input_text" && codex_context(s) {
                        // Codex may add its own context. A literal user caption
                        // has exactly the shape emitted by Op::input and needs
                        // a complete upload match before it can be shown.
                        if !(1..=MAX_ATTACHMENTS).contains(&index)
                            || index + 1 != blocks.len()
                            || attachments.len() != index
                            || !attachments.iter().all(|f| f["id"].is_string())
                            || s.len() > 32 * 1024
                            || s.chars()
                                .any(|c| c.is_control() && !matches!(c, '\r' | '\n' | '\t'))
                        {
                            continue;
                        }
                        requires_label = true;
                    }
                    if attachments.len() < MAX_ATTACHMENTS
                        && let Some((name, body)) = text_file(s)
                    {
                        if index + 1 == blocks.len()
                            && text.is_empty()
                            && attachments.iter().all(|file| file["id"].is_string())
                        {
                            caption = Some(s);
                        }
                        attachments.push(intern(
                            name,
                            "text/plain",
                            Arc::new(body.as_bytes().to_vec()),
                        ));
                    } else {
                        text.push(s);
                    }
                }
            }
        }
    }
    let body = text.join("\n");
    let raw = caption.unwrap_or(&body);
    let mut event = text_event("user", raw);
    if !attachments.is_empty() {
        if requires_label {
            event["_requires_label"] = json!(true);
        }
        // Preserve a possible caption unless the upload ledger confirms it.
        if caption.is_some() {
            event["_ambiguous"] = json!(true);
        }
        if (caption.is_some() || raw.len() <= 32 * 1024)
            && attachments.iter().all(|f| f["id"].is_string())
        {
            // Null means a native row whose displayed caption is sufficient.
            event["_caption_hash"] = json!(full_caption(raw));
        }
        event["attachments"] = json!(attachments);
    }
    event
}

pub(super) fn prompt(op: &Op, claude: bool) -> Vec<Value> {
    op.input()
        .into_iter()
        .map(|item| {
            if item["type"] != "image" {
                return item;
            }
            let (mime, data) = item["url"]
                .as_str()
                .unwrap()
                .strip_prefix("data:")
                .unwrap()
                .split_once(";base64,")
                .unwrap();
            if claude {
                json!({"type":"image","source":{"type":"base64","media_type":mime,"data":data}})
            } else {
                json!({"type":"image","mimeType":mime,"data":data})
            }
        })
        .collect()
}
