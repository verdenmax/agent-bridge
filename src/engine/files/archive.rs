//! Guide: docs/components/files.md
//! Sequential formats are indexed next to the authorized handle. Nothing is
//! extracted on disk. The caller checks the grant and original version per read.
use super::{DOWNLOAD, chunk};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    fs::File,
    io::{BufReader, Cursor, Read},
    ops::Range,
    sync::Mutex,
    time::{Duration, Instant},
};

const EXPANDED: usize = 96 * 1024 * 1024;
const IDLE: Duration = Duration::from_secs(60);

struct Snapshot {
    key: (String, String),
    touched: Instant,
    bytes: Vec<u8>,
    directory: Vec<u8>,
    members: Vec<Range<usize>>,
}

// Serialize inflation on the blocking pool. No other file, ZIP or conversation
// operation takes this lock. An eviction costs a local rescan, never a transfer.
static CACHE: Mutex<Option<Snapshot>> = Mutex::new(None);

fn expire(key: (String, String)) {
    if let Ok(runtime) = tokio::runtime::Handle::try_current() {
        runtime.spawn(async move {
            loop {
                tokio::time::sleep(IDLE).await;
                let Ok(mut slot) = CACHE.try_lock() else {
                    continue;
                };
                let Some(s) = slot.as_ref() else { break };
                if s.key != key {
                    break;
                }
                if s.touched.elapsed() >= IDLE {
                    *slot = None;
                    break;
                }
            }
        });
    }
}

fn unpack(input: &File, ext: &str) -> Result<Vec<u8>> {
    let input = BufReader::new(input);
    let decoder: Box<dyn Read + '_> = match ext {
        "tar" => Box::new(input),
        "gz" | "tgz" => Box::new(flate2::read::MultiGzDecoder::new(input)),
        "bz2" | "tbz" | "tbz2" => Box::new(bzip2::read::MultiBzDecoder::new(input)),
        "xz" | "txz" => {
            let stream = xz2::stream::Stream::new_stream_decoder(
                64 * 1024 * 1024,
                xz2::stream::CONCATENATED,
            )?;
            Box::new(xz2::read::XzDecoder::new_stream(input, stream))
        }
        "zst" | "zstd" | "tzst" => {
            let mut reader = zstd::Decoder::with_buffer(input)?;
            reader.window_log_max(26)?;
            Box::new(reader)
        }
        _ => bail!("UNSUPPORTED"),
    };
    let mut data = Vec::new();
    decoder.take(EXPANDED as u64 + 1).read_to_end(&mut data)?;
    Ok(data)
}

// IDs address bounded slices, never filenames supplied by a client. No link,
// device node or sparse extent can be followed by the reader.
fn index(bytes: &[u8], name: &str, tar: bool) -> Result<(Vec<u8>, Vec<Range<usize>>)> {
    let mut rows = vec![];
    let mut members = vec![];
    let mut skipped = 0;
    let mut seen = std::collections::HashSet::new();
    if tar {
        ensure!(bytes.len() >= 512, "BAD_ARCHIVE");
        let mut archive = tar::Archive::new(Cursor::new(bytes));
        for (pos, item) in archive.entries_with_seek()?.enumerate() {
            ensure!(pos < 2048, "ARCHIVE_LIMIT");
            let item = item?;
            let ty = item.header().entry_type();
            let raw = item.path_bytes();
            let path = std::str::from_utf8(&raw)
                .unwrap_or_default()
                .replace('\\', "/");
            let path = path.trim_start_matches("./").trim_end_matches('/');
            let dir = ty.is_dir();
            if dir && (path == "." || path.is_empty()) {
                continue;
            }
            if !(ty.is_file() || dir)
                || path.len() > 1024
                || path.split('/').count() > 24
                || path.split('/').any(|s| {
                    s.is_empty()
                        || s == "."
                        || s == ".."
                        || s.contains(':')
                        || s.chars().any(char::is_control)
                })
                || !seen.insert(path.to_owned())
            {
                skipped += 1;
                continue;
            }
            if dir {
                rows.push(json!({"path":path,"folder":true}));
            } else {
                let start = item.raw_file_position() as usize;
                ensure!(
                    start <= bytes.len() && item.size() <= (bytes.len() - start) as u64,
                    "BAD_ARCHIVE"
                );
                let size = item.size() as usize;
                members.push(start..start + size);
                rows.push(json!({"path":path,"entry":members.len(),"size":size}));
            }
        }
    } else {
        let plain = name
            .rsplit_once('.')
            .map(|v| v.0)
            .filter(|s| !s.is_empty())
            .unwrap_or("内容");
        rows.push(json!({"path":plain,"entry":1,"size":bytes.len()}));
        members.push(0..bytes.len());
    }
    let directory = serde_json::to_vec(&json!({"items":rows,"skipped":skipped}))?;
    ensure!(directory.len() <= 2 * 1024 * 1024, "ARCHIVE_LIMIT");
    Ok((directory, members))
}

pub(super) fn read(
    file: &File,
    path: &str,
    version: &str,
    entry: usize,
    offset: usize,
    length: usize,
) -> Result<Value> {
    let name = path.rsplit('/').next().unwrap();
    let key = (version.to_owned(), name.to_owned());
    let mut slot = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if slot.as_ref().is_none_or(|s| s.key != key) {
        *slot = None;
        let lower = name.to_ascii_lowercase();
        let (stem, ext) = lower.rsplit_once('.').context("UNSUPPORTED")?;
        let bytes = unpack(file, ext).context("BAD_ARCHIVE")?;
        ensure!(bytes.len() <= EXPANDED, "ARCHIVE_LIMIT");
        let tar = ext.starts_with('t') || stem.ends_with(".tar");
        let (directory, members) =
            index(&bytes, name, tar).map_err(|e| match e.to_string().as_str() {
                "ARCHIVE_LIMIT" => e,
                _ => anyhow::anyhow!("BAD_ARCHIVE"),
            })?;
        expire(key.clone());
        *slot = Some(Snapshot {
            key,
            touched: Instant::now(),
            bytes,
            directory,
            members,
        });
    }
    let snapshot = slot.as_mut().unwrap();
    snapshot.touched = Instant::now();
    let data = if entry == 0 {
        &snapshot.directory[..]
    } else {
        let range = snapshot.members.get(entry - 1).context("BAD_CURSOR")?;
        &snapshot.bytes[range.clone()]
    };
    ensure!(data.len() <= DOWNLOAD, "FILE_TOO_LARGE");
    ensure!(offset == 0 || offset < data.len(), "BAD_CURSOR");
    let end = (offset + length).min(data.len());
    Ok(chunk(&data[offset..end], offset, data.len(), version))
}
