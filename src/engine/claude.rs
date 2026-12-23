//! Guide: docs/components/claude.md
//! Unix Claude Code inbox v1. Same-UID peer messages only. No terminal writes.
use super::*;
use std::{
    fs,
    io::{Read, Seek, SeekFrom},
    os::unix::fs::{FileTypeExt, MetadataExt, OpenOptionsExt},
    path::Path,
};
use tokio::{
    io::{AsyncWriteExt, BufReader},
    net::{UnixListener, UnixStream},
    time::{Duration, timeout},
};
use uuid::Uuid;

struct Session {
    info: Info,
    busy: Option<String>,
    pid: u32,
    socket: PathBuf,
    id: String,
    job: Option<String>,
}
const VERIFIED: &str = "2.1.355";

fn file(path: &Path) -> Result<fs::File> {
    let f = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let m = f.metadata()?;
    ensure!(m.is_file() && m.uid() == uid()?, "WRONG_OWNER");
    Ok(f)
}
fn parse(p: &Path) -> Result<Session> {
    ensure!(p.extension().is_some_and(|e| e == "json"), "IGNORE");
    let pid = p
        .file_stem()
        .and_then(|s| s.to_str())
        .context("NO_PID")?
        .parse::<u32>()?;
    let record = file(p)?;
    #[cfg(target_os = "macos")]
    let born = record
        .metadata()?
        .created()?
        .duration_since(std::time::UNIX_EPOCH)?;
    let v: Value = serde_json::from_reader(record.take(262144))?;
    let project = PathBuf::from(v["cwd"].as_str().context("IGNORE")?);
    ensure!(project.is_absolute() && v["pid"] == pid, "IGNORE");
    let job = match v["kind"].as_str() {
        Some("interactive") => None,
        Some("bg") if v["version"] == VERIFIED && v["entrypoint"] == "cli" => {
            let key = v["jobId"].as_str().context("NO_JOB")?;
            ensure!(
                key.len() == 8
                    && key
                        .bytes()
                        .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f')),
                "BAD_JOB"
            );
            Some(key.to_owned())
        }
        _ => bail!("IGNORE"),
    };
    #[cfg(target_os = "linux")]
    ensure!(v["procStart"] == process(pid)?, "STALE_BINDING");
    // macOS has no /proc start ticks. Reject stale session files predating this PID.
    #[cfg(target_os = "macos")]
    ensure!(born >= mac_start(pid)?, "STALE_BINDING");
    let id = v["sessionId"].as_str().context("NO_SESSION")?.to_string();
    Uuid::parse_str(&id)?;
    let socket = PathBuf::from(v["messagingSocketPath"].as_str().unwrap_or_default());
    let writable = v["peerProtocol"] == 1
        && v["version"] == VERIFIED
        && socket.is_absolute()
        && socket.file_name().and_then(|s| s.to_str()) == Some(&format!("{pid}.sock"))
        && socket
            .symlink_metadata()
            .is_ok_and(|m| m.file_type().is_socket() && m.uid() == uid().unwrap_or(u32::MAX));
    // Peer v1 has no native turn ID. Bind to the observed busy interval, never to a PID alone.
    let busy = match (
        v["status"].as_str(),
        v["statusUpdatedAt"].as_u64(),
        v["promptedAt"].as_u64(),
    ) {
        (Some("busy"), Some(changed), Some(prompt)) if writable => Some(binding(
            "busy",
            &format!("{}:{changed}", id),
            &prompt.to_string(),
        )),
        _ => None,
    };
    let mut ops = vec!["history"];
    if busy.is_some() {
        ops.push("redirect");
    }
    if writable {
        ops.push("send_peer")
    }
    let mut instance = format!("{}:{}", identity(pid)?, socket.display());
    if let Some(key) = &job {
        instance.push_str(&format!(":bg:{key}"));
        ops.push("claude_join");
    }
    let mut info = Info::new(
        "claude",
        &instance,
        &id,
        ops,
        v["status"].as_str().unwrap_or("unknown"),
    );
    info.project = Some(project);
    info.updated = v["promptedAt"]
        .as_u64()
        .or_else(|| v["statusUpdatedAt"].as_u64());
    Ok(Session {
        info,
        busy,
        pid,
        socket,
        id,
        job,
    })
}
fn scan(cfg: &Config) -> Result<Vec<Session>> {
    let folder = cfg.claude.join("sessions");
    if !folder.exists() {
        return Ok(vec![]);
    }
    ensure!(!folder.is_symlink(), "UNSAFE_DIR");
    Ok(fs::read_dir(folder)?
        .flatten()
        .filter_map(|f| parse(&f.path()).ok())
        .collect())
}
pub(super) async fn attached(cfg: &Config, id: &str) -> Result<Option<Info>> {
    let reference = binding("ref", "claude", id);
    let mut matches = list(cfg)
        .await?
        .into_iter()
        .filter(|row| row.thread_ref.as_ref() == Some(&reference));
    let found = matches.next();
    ensure!(matches.next().is_none(), "STALE_BINDING");
    ensure!(
        found
            .as_ref()
            .is_none_or(|s| s.project.as_ref() == Some(&cfg.project)),
        "STALE_BINDING"
    );
    Ok(found)
}
pub async fn list(cfg: &Config) -> Result<Vec<Info>> {
    let cfg = cfg.clone();
    tokio::task::spawn_blocking(move || Ok(scan(&cfg)?.into_iter().map(|s| s.info).collect()))
        .await?
}
async fn target(cfg: &Config, session: &str) -> Result<Session> {
    let cfg = cfg.clone();
    let session = session.to_string();
    tokio::task::spawn_blocking(move || {
        scan(&cfg)?
            .into_iter()
            .find(|s| s.info.session == session && s.info.project.as_ref() == Some(&cfg.project))
            .context("STALE_BINDING")
    })
    .await?
}
// Never carry a terminal over the wire. This command replaces the local owner client.
pub async fn join(cfg: &Config, session: &str) -> Result<()> {
    use std::{io::IsTerminal, os::unix::process::CommandExt, process::Stdio};
    use tokio::io::AsyncReadExt;

    async fn probe(cfg: &Config, args: &[&str]) -> Result<Vec<u8>> {
        timeout(Duration::from_secs(8), async {
            let mut child = tokio::process::Command::new("claude")
                .args(args)
                .current_dir(&cfg.project)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .spawn()?;
            let mut out = vec![];
            let mut stdout = child.stdout.take().context("NO_OUTPUT")?.take(4_194_305);
            stdout.read_to_end(&mut out).await?;
            ensure!(out.len() <= 4_194_304, "CLAUDE_OUTPUT_TOO_LARGE");
            ensure!(child.wait().await?.success(), "CLAUDE_UNAVAILABLE");
            Ok(out)
        })
        .await?
    }

    ensure!(
        std::io::stdin().is_terminal() && std::io::stdout().is_terminal(),
        "TERMINAL_REQUIRED"
    );
    let s = target(cfg, session).await?;
    let job = s.job.context("NOT_BACKGROUND")?;
    let version = probe(cfg, &["--version"]).await?;
    ensure!(
        std::str::from_utf8(&version)?.trim() == format!("{VERIFIED} (Claude Code)"),
        "UNSUPPORTED_VERSION"
    );
    let rows: Vec<Value> = serde_json::from_slice(&probe(cfg, &["agents", "--json"]).await?)?;
    let mut matches = rows.iter().filter(|r| r["id"] == job);
    let row = matches.next().context("STALE_BINDING")?;
    ensure!(
        matches.next().is_none()
            && row["kind"] == "background"
            && row["pid"] == s.pid
            && row["sessionId"] == s.id
            && same_dir(&row["cwd"], &cfg.project),
        "STALE_BINDING"
    );
    // Native attach can restart a stopped job. Recheck as late as possible.
    target(cfg, session).await?;
    Err(std::process::Command::new("claude")
        .current_dir(&cfg.project)
        .args(["attach", &job])
        .exec()
        .into())
}

pub(super) fn record(v: &Value, rows: &mut Vec<Value>) {
    let mut batch = Vec::new();
    decode_record(v, &mut batch);
    for e in batch {
        push(rows, stamped(e, &v["timestamp"], "native"))
    }
}
fn decode_record(v: &Value, rows: &mut Vec<Value>) {
    let role = match v["type"].as_str() {
        Some("user") => "user",
        Some("assistant") => "assistant",
        _ => return,
    };
    if v["origin"]["kind"] == "peer" {
        if let Some(text) = v["origin"]["body"].as_str() {
            let mut e = text_event("peer", text);
            e["marker"] = v["origin"]["msg_id"].clone();
            push(rows, e);
        }
        return;
    }
    if v["isMeta"] == true {
        return;
    }
    let blocks = &v["message"]["content"];
    if let Some(s) = blocks.as_str() {
        push(rows, text_event(role, s))
    }
    for b in blocks.as_array().into_iter().flatten() {
        match b["type"].as_str() {
            Some("text") => {
                if let Some(s) = b["text"].as_str() {
                    push(rows, text_event(role, s))
                }
            }
            Some("tool_use" | "server_tool_use") => push(
                rows,
                native(
                    detail(tool(&b["id"], &b["name"], "running"), "input", &b["input"]),
                    b,
                ),
            ),
            Some("tool_result") => push(
                rows,
                native(
                    detail(
                        tool(
                            &b["tool_use_id"],
                            &Value::Null,
                            if b["is_error"] == true {
                                "failed"
                            } else {
                                "done"
                            },
                        ),
                        "output",
                        &b["content"],
                    ),
                    b,
                ),
            ),
            _ => {}
        }
    }
}
// A real response supplies the model and effort together. User messages only supply mode.
pub(super) fn settings(v: &Value, out: &mut EngineSettings) {
    if v["isSidechain"] == true {
        return;
    }
    if v["type"] == "assistant"
        && let Some(model) = setting(&v["message"]["model"])
    {
        out.model = Some(model);
        out.effort = setting(&v["perTurnEffort"]).or_else(|| setting(&v["effort"]));
    }
    if v["type"] == "user"
        && let Some(mode) = setting(&v["permissionMode"])
    {
        out.permission_mode = Some(mode);
    }
}
fn read_history(dir: &Path, sid: &str, busy: Option<String>) -> Result<Value> {
    ensure!(!dir.is_symlink(), "UNSAFE_DIR");
    let mut found = None;
    for entry in fs::read_dir(dir)?.flatten() {
        if !entry.file_type()?.is_dir() {
            continue;
        }
        let path = entry.path().join(format!("{sid}.jsonl"));
        if !path.exists() {
            continue;
        }
        ensure!(found.is_none(), "AMBIGUOUS");
        found = Some(file(&path)?);
    }
    let mut f = found.context("NO_HISTORY")?;
    let offset = f.metadata()?.len().saturating_sub(4 * 1024 * 1024);
    f.seek(SeekFrom::Start(offset))?;
    let mut bytes = vec![];
    f.take(4 * 1024 * 1024).read_to_end(&mut bytes)?;
    let mut partial = offset != 0;
    let mut observed = EngineSettings::default();
    let mut rows = vec![];
    for row in bytes.split_inclusive(|b| *b == b'\n') {
        if !row.ends_with(b"\n") {
            partial = true;
            break;
        }
        let Ok(v) = serde_json::from_slice::<Value>(row) else {
            partial = true;
            continue;
        };
        if v["sessionId"] != sid {
            continue;
        }
        if rows.len() == 128 {
            partial = true
        }
        settings(&v, &mut observed);
        record(&v, &mut rows);
    }
    let mut out = snapshot(rows, busy, partial);
    out["last_model"] = json!(observed.model);
    out["engine_settings"] = json!(observed);
    Ok(out)
}
pub async fn history(cfg: &Config, session: &str) -> Result<Value> {
    let s = target(cfg, session).await?;
    let dir = cfg.claude.join("projects");
    tokio::task::spawn_blocking(move || read_history(&dir, &s.id, s.busy)).await?
}
pub async fn seen(cfg: &Config, session: &str, marker: &str) -> bool {
    history(cfg, session).await.is_ok_and(|h| {
        h["events"].as_array().is_some_and(|rows| {
            rows.iter()
                .any(|e| e["role"] == "peer" && e["marker"] == marker)
        })
    })
}
struct Cleanup(PathBuf);
impl Drop for Cleanup {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}
pub async fn send(
    cfg: &Config,
    session: &str,
    text: &str,
    marker: &str,
    expected: Option<&str>,
) -> Result<Value> {
    let s = target(cfg, session).await?;
    ensure!(s.info.actions.contains(&"send_peer"), "READ_ONLY");
    let dir = s.socket.parent().context("UNSAFE_DIR")?;
    let m = dir.symlink_metadata()?;
    ensure!(
        m.is_dir() && m.uid() == uid()? && m.mode() & 0o077 == 0,
        "UNSAFE_DIR"
    );
    let mut stream = UnixStream::connect(&s.socket).await?;
    let cred = stream.peer_cred()?;
    ensure!(
        cred.pid() == Some(s.pid as i32) && cred.uid() == uid()?,
        "STALE_BINDING"
    );
    #[cfg(target_os = "macos")]
    target(cfg, session).await?;
    let path = dir.join(format!("{}.sock", Uuid::new_v4().as_u128() as u32));
    let receipt = UnixListener::bind(&path)?;
    let _cleanup = Cleanup(path.clone());
    let from = format!("uds:{}", path.display());
    ensure!(
        from.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_:./".contains(&b)),
        "UNSAFE_DIR"
    );
    let safe = text.replace("</cross-session-message", r"<\/cross-session-message");
    let body = format!(
        "<cross-session-message from=\"{from}\" from-name=\"Agent Bridge\">\n{safe}\n</cross-session-message>"
    );
    let priority = if let Some(turn) = expected {
        ensure!(s.busy.as_deref() == Some(turn), "STALE_TURN");
        // Refresh after connecting. The receiver cannot perform an atomic turn check.
        let latest = target(cfg, session).await?;
        ensure!(latest.busy.as_deref() == Some(turn), "STALE_TURN");
        "now"
    } else {
        "next"
    };
    let msg = json!({"msgV":1,"msg_id":marker,"type":"user","session_id":s.id,"priority":priority,"from":from,"message":{"role":"user","content":body}});
    stream.write_all(format!("{msg}\n").as_bytes()).await?;
    stream.shutdown().await?;
    for _ in 0..8 {
        if seen(cfg, session, marker).await {
            return Ok(json!({"state":"recorded"}));
        }
        if let Ok(Ok((conn, _))) = timeout(Duration::from_millis(90), receipt.accept()).await
            && conn.peer_cred()?.pid() == Some(s.pid as i32)
        {
            let mut r = BufReader::new(conn);
            for _ in 0..2 {
                let Ok(Ok(v)) =
                    timeout(Duration::from_millis(100), line(&mut r, MAX_REQUEST)).await
                else {
                    break;
                };
                if v["action"] == "peer_message_status" && v["orig_msg_id"] == marker {
                    match v["status"].as_str() {
                        Some("denied" | "expired") => {
                            return Ok(json!({"state":"rejected","detail":"PEER_REFUSED"}));
                        }
                        Some("delivered") => return Ok(json!({"state":"accepted"})),
                        _ => {}
                    }
                }
            }
        }
    }
    Ok(json!({"state":"unknown"}))
}
