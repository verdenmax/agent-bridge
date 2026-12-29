//! Guide: docs/components/tasks.md
//! Files stay in their native representation. All cursors refer to decoded JSONL.
use super::*;
use sha2::{Digest, Sha256};
use std::sync::OnceLock;
use std::{collections::VecDeque, io};

pub(super) fn packed(path: &Path) -> bool {
    path.extension().is_some_and(|s| s == "zst")
        && Path::new(path.file_stem().unwrap_or_default())
            .extension()
            .is_some_and(|s| s == "jsonl")
}

pub(super) fn candidate(path: &Path, codex: bool) -> bool {
    if path.extension().is_some_and(|s| s == "jsonl") {
        return true;
    }
    // Codex may briefly retain both files while reopening a cold rollout.
    // Only an absent plain sibling permits using the compressed one.
    codex
        && packed(path)
        && path
            .with_extension("")
            .symlink_metadata()
            .is_err_and(|e| e.kind() == io::ErrorKind::NotFound)
}

pub(super) fn reader(file: &mut File, compressed: bool) -> Result<Box<dyn Read + '_>> {
    if !compressed {
        return Ok(Box::new(file));
    }
    let mut decoder = zstd::stream::read::Decoder::new(file).context("CORRUPT_HISTORY")?;
    decoder.window_log_max(27)?;
    Ok(Box::new(decoder))
}

// Bound work independently of any size in the frame header. Keep at most a
// requested tail in memory. An earlier random read can replay from the start
// without extracting plaintext into the user's profile or a temporary file.
const MAX_DECODED: u64 = 1 << 30;
// Only a fully decoded file can authenticate its plain successor. A native
// resume may append immediately, so compare the exact original prefix.
#[derive(Default)]
pub(super) struct Prefix(OnceLock<(u64, [u8; 32])>);
impl Prefix {
    pub fn matches(&self, entry: &Entry) -> Result<bool> {
        let Some((size, digest)) = self.0.get() else {
            return Ok(false);
        };
        let mut file = checked(&entry.path)?;
        if file_stamp(&file)? != entry.version || entry.version.len < *size {
            return Ok(false);
        }
        let mut hash = Sha256::new();
        let count = io::copy(&mut file.by_ref().take(*size), &mut hash)?;
        Ok(count == *size && hash.finalize().as_slice() == digest)
    }
}

// A paginated fork freezes only the referenced prefix of its parent. Keep
// one digest per observed boundary, independent of later parent activity.
pub(super) struct Bookmark {
    parent: String,
    end: u64,
    proof: std::sync::Mutex<Option<(Stamp, [u8; 32])>>,
}
impl Bookmark {
    pub fn new(parent: String, end: u64) -> Self {
        Self {
            parent,
            end,
            proof: Default::default(),
        }
    }
    pub fn identity(&self) -> (&str, u64) {
        (&self.parent, self.end)
    }
    pub fn parent<'a>(&self, rows: &'a Entries) -> Option<&'a Entry> {
        rows.values()
            .find(|p| p.engine == "codex" && p.native == self.parent)
    }
    pub fn verified(&self, stamp: Stamp) -> bool {
        self.proof
            .lock()
            .unwrap()
            .is_some_and(|(checked, _)| checked == stamp)
    }
    pub fn check(&self, log: &mut Log, stamp: Stamp) -> Result<u64> {
        ensure!(self.end > 0 && self.end <= log.len, "CORRUPT_HISTORY");
        let mut proof = self.proof.lock().unwrap();
        if proof.is_some_and(|(checked, _)| checked == stamp) {
            return Ok(self.end);
        }
        log.file.rewind()?;
        let mut hash = Sha256::new();
        {
            let mut input = reader(&mut log.file, log.compressed)?;
            let size = self.end - 1;
            ensure!(
                io::copy(&mut input.by_ref().take(size), &mut hash)? == size,
                "CORRUPT_HISTORY"
            );
            let mut last = [0];
            input.read_exact(&mut last)?;
            ensure!(last == [b'\n'], "CORRUPT_HISTORY");
            hash.update(last);
        }
        let digest: [u8; 32] = hash.finalize().into();
        ensure!(
            file_stamp(&log.file)? == stamp && proof.is_none_or(|(_, old)| old == digest),
            "STALE_BINDING"
        );
        *proof = Some((stamp, digest));
        Ok(self.end)
    }
}

pub(super) struct Log {
    file: File,
    compressed: bool,
    tail: VecDeque<u8>,
    pub len: u64,
}

impl Log {
    pub fn open(
        mut file: File,
        path: &Path,
        size: u64,
        keep: u64,
        proof: Option<&Prefix>,
    ) -> Result<Self> {
        let compressed = packed(path);
        let mut len = size;
        let mut tail = VecDeque::new();
        if compressed {
            file.rewind()?;
            len = 0;
            let mut hash = proof.filter(|p| p.0.get().is_none()).map(|_| Sha256::new());
            let mut input = reader(&mut file, true)?;
            let mut buf = [0; 64 * 1024];
            loop {
                let n = input.read(&mut buf).context("CORRUPT_HISTORY")?;
                if n == 0 {
                    break;
                }
                len += n as u64;
                ensure!(len <= MAX_DECODED, "CORRUPT_HISTORY");
                if let Some(h) = &mut hash {
                    h.update(&buf[..n]);
                }
                let chunk = &buf[n.saturating_sub(keep as usize)..n];
                tail.drain(..(tail.len() + chunk.len()).saturating_sub(keep as usize));
                tail.extend(chunk);
            }
            ensure!(len > 0, "CORRUPT_HISTORY");
            if let (Some(proof), Some(hash)) = (proof, hash) {
                let _ = proof.0.set((len, hash.finalize().into()));
            }
        }
        Ok(Self {
            file,
            compressed,
            tail,
            len,
        })
    }

    pub fn prefix_len(&mut self, end: u64, lines: u64) -> Result<u64> {
        if lines == 0 {
            return Ok(0);
        }
        self.file.rewind()?;
        let mut input =
            BufReader::new(reader(&mut self.file, self.compressed)?.take(end.min(self.len)));
        let mut floor = 0;
        for _ in 0..lines {
            let n = input.skip_until(b'\n')?;
            if n == 0 {
                break;
            }
            floor += n as u64;
        }
        Ok(floor)
    }

    pub fn append(&mut self, from: u64, to: u64, out: &mut Vec<u8>) -> Result<()> {
        ensure!(from <= to && to <= self.len, "BAD_CURSOR");
        let base = self.len - self.tail.len() as u64;
        if self.compressed && from >= base {
            out.extend_from_slice(
                &self.tail.make_contiguous()[(from - base) as usize..(to - base) as usize],
            );
            return Ok(());
        }
        let count = to - from;
        let previous = out.len();
        if self.compressed {
            self.file.rewind()?;
            let mut input = reader(&mut self.file, true)?;
            ensure!(
                io::copy(&mut input.by_ref().take(from), &mut io::sink())? == from,
                "CORRUPT_HISTORY"
            );
            input.take(count).read_to_end(out)?;
        } else {
            self.file.seek(SeekFrom::Start(from))?;
            self.file.by_ref().take(count).read_to_end(out)?;
        }
        ensure!((out.len() - previous) as u64 == count, "STALE_BINDING");
        Ok(())
    }
}

#[tokio::test]
async fn compressed_history() -> Result<()> {
    use std::fmt::Write;
    let tmp = tempfile::tempdir()?;
    let project = platform::canonical_project(tmp.path())?;
    let cfg = Config {
        codex: project.join(".codex"),
        claude: project.join(".claude"),
        agy: project.join("absent"),
        project,
        installations: Default::default(),
    };
    let dir = cfg.codex.join("sessions/2026/01/01");
    fs::create_dir_all(&dir)?;
    let native = uuid::Uuid::new_v4().to_string();
    let packed = dir.join("rollout.jsonl.zst");
    let plain = packed.with_extension("");
    let mut data = format!(
        "{}\n",
        json!({"type":"session_meta","payload":{"id":native,"cwd":cfg.project}})
    );
    for n in 0..120 {
        writeln!(
            data,
            "{}",
            json!({"type":"response_item","payload":{"type":"message","role":"user",
            "content":[{"type":"input_text","text":format!("prompt {n}")}]}})
        )?;
    }
    let freeze = data.len();
    // Make the first cursor fall outside the retained tail.
    for _ in 0..65 {
        writeln!(
            data,
            "{}",
            json!({"type":"metadata","payload":"x".repeat(65536)})
        )?;
    }
    writeln!(
        data,
        "{}",
        json!({"type":"turn_context","payload":{"model":"test-model"}})
    )?;
    writeln!(
        data,
        "{}",
        json!({"type":"event_msg","timestamp":"2026-01-01T00:00:00Z",
        "payload":{"type":"token_count","rate_limits":{"secondary":{"used_percent":57}}}})
    )?;
    writeln!(
        data,
        "{}",
        json!({"type":"response_item","payload":{"type":"function_call","call_id":"t","name":"read","arguments":"{}"}})
    )?;
    writeln!(
        data,
        "{}",
        json!({"type":"response_item","payload":{"type":"function_call_output","call_id":"t","output":"detail"}})
    )?;
    let bytes = zstd::encode_all(data.as_bytes(), 1)?;
    fs::write(&packed, &bytes)?;
    fs::write(dir.join("broken.jsonl.zst"), b"invalid")?;
    let library = Library::default();
    let entries = library.entries(&cfg, true).await?;
    assert_eq!(entries.len(), 1);
    let key = entries[&packed].key.clone();
    let sample = library
        .codex_limits(&cfg, |_, limits| Some(limits.clone()))
        .await?
        .unwrap();
    assert_eq!(sample["secondary"]["used_percent"], 57);
    let view = library.conversation(&cfg, &key, true).await?;
    assert_eq!(view.page["engine_settings"]["model"], "test-model");
    assert!(view.page["events"].to_string().contains("detail"));
    let before = view.page["before"].as_u64().unwrap();
    let older = view.origin.older(before).await?;
    assert!(older["events"].to_string().contains("prompt 119"));
    assert!(!plain.exists());
    assert_eq!(fs::read(&packed)?, bytes);
    // Bookmarks are byte offsets in the decoded parent, not compressed bytes.
    let archived = cfg.codex.join("archived_sessions");
    fs::create_dir_all(&archived)?;
    let child = archived.join("child.jsonl.zst");
    let header = json!({"type":"session_meta","payload":{"id":uuid::Uuid::new_v4().to_string(),
        "forked_from_id":native,"cwd":cfg.project,"history_base":{"thread_id":native,"end_byte_offset":freeze}}});
    fs::write(
        &child,
        zstd::encode_all(format!("{header}\n").as_bytes(), 1)?,
    )?;
    let entries = library.entries(&cfg, true).await?;
    let branch = read_page(&entries[&child], None, &entries)?;
    assert!(branch["events"].to_string().contains("prompt 119"));
    assert!(!branch["events"].to_string().contains("detail"));
    // Codex can write the plain sibling and append before deleting .zst.
    // No directory poll, rename or forced verification between the two reads.
    let transcript = |session: &str| Op::Transcript {
        session: session.to_owned(),
        before: None,
        event_base: None,
    };
    let added = json!({"type":"response_item","payload":{"type":"message","role":"user",
        "content":[{"type":"input_text","text":"native continuation"}]}});
    fs::write(&plain, format!("{data}{added}\n"))?;
    // Pause between discovery and prefix verification. Neither a large file
    // nor a timing race is required to prove the independent read can finish.
    let other = archived.join("other.jsonl");
    let header = json!({"type":"session_meta","payload":{"id":uuid::Uuid::new_v4().to_string(),"cwd":cfg.project}});
    fs::write(&other, format!("{header}\n{added}\n"))?;
    {
        let writer = library.files.lock().await;
        let mut index = Index::default();
        let mut pending = HashMap::new();
        for path in [&plain, &child, &other] {
            index.visit(
                &writer.as_ref().unwrap().1,
                path.clone(),
                "codex",
                &mut pending,
            )?;
        }
        let preview = Arc::new(Verifying {
            at: Instant::now(),
            names: None,
            rows: index.entries,
            pending,
        });
        assert!(preview.independent(&preview.rows[&plain].key).is_none());
        assert!(preview.independent(&preview.rows[&child].key).is_none());
        let request = transcript(&preview.rows[&other].key);
        let read = library.run(&cfg, &request, None, true, Pins::default());
        tokio::pin!(read);
        assert!(futures_util::poll!(&mut read).is_pending());
        library.verifying.send_replace(Arc::downgrade(&preview));
        let page = tokio::time::timeout(Duration::from_secs(5), read).await??;
        assert_eq!(page["events"][0]["text"], "native continuation");
    }
    fs::remove_file(&other)?;
    // Restoring and extending a parent cannot change a branch's frozen text.
    let request = transcript(&entries[&child].key);
    let restored = library
        .run(&cfg, &request, None, true, Pins::default())
        .await?;
    assert_eq!(restored["events"], branch["events"]);
    let watch = Op::Watch {
        settled: false,
        session: entries[&child].key.clone(),
        since: restored["observation"].as_str().map(str::to_string),
        event_base: None,
    };
    let heartbeat = library
        .run(&cfg, &watch, None, true, Pins::default())
        .await?;
    assert_eq!(heartbeat, json!({"cursor":restored["observation"]}));
    fs::write(&plain, data.replace("prompt 119", "prompt xxx"))?;
    assert!(
        library
            .run(&cfg, &watch, None, true, Pins::default())
            .await
            .is_err()
    );
    assert!(
        library
            .run(&cfg, &request, None, true, Pins::default())
            .await
            .is_err()
    );
    fs::write(&plain, format!("{data}{added}\n"))?;
    fs::remove_file(&child)?;
    let current = library
        .run(&cfg, &transcript(&key), None, true, Pins::default())
        .await?;
    assert!(
        current["events"]
            .to_string()
            .contains("native continuation")
    );
    view.origin.verify().await?;
    let entries = library.entries(&cfg, true).await?;
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[&plain].key, key);
    assert_eq!(view.origin.older(before).await?["events"], older["events"]);
    fs::remove_file(&packed)?;
    view.origin.verify().await?;

    // A different transcript with matching name, UUID and cwd cannot inherit the binding.
    fs::remove_file(&plain)?;
    fs::write(&packed, &bytes)?;
    let library = Library::default();
    let entries = library.entries(&cfg, true).await?;
    let view = library
        .conversation(&cfg, &entries[&packed].key, true)
        .await?;
    fs::write(&plain, data.replace("prompt 0", "prompt x"))?;
    let request = transcript(&entries[&packed].key);
    assert!(
        library
            .run(&cfg, &request, None, true, Pins::default())
            .await
            .is_err()
    );
    assert!(view.origin.verify().await.is_err());
    Ok(())
}
