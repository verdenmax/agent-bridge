//! Guide: docs/components/claude.md
//! Transcript and registration checks are shared. Only Unix has a verified inbox.
use super::*;
#[cfg(windows)]
use crate::platform::identity;
#[cfg(unix)]
use std::os::unix::fs::{FileTypeExt, MetadataExt};
use std::{fs, io::Read, path::Path};
#[cfg(unix)]
use tokio::{
    io::{AsyncWriteExt, BufReader},
    net::{UnixListener, UnixStream},
    time::{Duration, timeout},
};
use uuid::Uuid;

struct Session {
    info: Info,
    busy: Option<String>,
    #[cfg(unix)]
    pid: u32,
    #[cfg(unix)]
    socket: PathBuf,
    id: String,
    #[cfg(unix)]
    job: Option<String>,
}

// A live registration can reserve its native conversation even when we cannot
// safely speak its inbox protocol or offer a local attach.
struct Registration {
    pid: u32,
    id: String,
    project: PathBuf,
    record: Value,
}
fn parse(p: &Path) -> Result<Registration> {
    ensure!(p.extension().is_some_and(|e| e == "json"), "IGNORE");
    let pid = p
        .file_stem()
        .and_then(|s| s.to_str())
        .context("NO_PID")?
        .parse::<u32>()?;
    let record = crate::platform::checked(p)?;
    #[cfg(any(target_os = "macos", windows))]
    let born = record
        .metadata()?
        .created()?
        .duration_since(std::time::UNIX_EPOCH)?;
    let v: Value = serde_json::from_reader(record.take(262144))?;
    let project = PathBuf::from(v["cwd"].as_str().context("IGNORE")?);
    ensure!(project.is_absolute() && v["pid"] == pid, "IGNORE");
    ensure!(
        matches!(v["kind"].as_str(), Some("interactive" | "bg")),
        "IGNORE"
    );
    #[cfg(target_os = "linux")]
    ensure!(v["procStart"] == process(pid)?, "STALE_BINDING");
    // macOS has no /proc start ticks. Reject stale session files predating this PID.
    #[cfg(target_os = "macos")]
    ensure!(born >= mac_start(pid)?, "STALE_BINDING");
    #[cfg(windows)]
    ensure!(born >= crate::platform::started(pid)?, "STALE_BINDING");
    #[cfg(windows)]
    let project = PathBuf::from(crate::platform::native_path(
        project.to_str().context("IGNORE")?,
    ));
    let id = v["sessionId"].as_str().context("NO_SESSION")?.to_string();
    Uuid::parse_str(&id)?;
    Ok(Registration {
        pid,
        id,
        project,
        record: v,
    })
}
fn session(registration: Registration) -> Result<Session> {
    let Registration {
        pid,
        id,
        project,
        record: v,
    } = registration;
    let job = if v["kind"] == "bg" {
        ensure!(v["entrypoint"] == "cli", "READ_ONLY");
        let key = v["jobId"].as_str().context("NO_JOB")?;
        ensure!(
            key.len() == 8
                && key
                    .bytes()
                    .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f')),
            "BAD_JOB"
        );
        Some(key.to_owned())
    } else {
        None
    };
    let socket = PathBuf::from(v["messagingSocketPath"].as_str().unwrap_or_default());
    #[cfg(windows)]
    let writable = false;
    #[cfg(unix)]
    let writable = v["peerProtocol"] == 1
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
    let mut ops = vec!["history", "fork"];
    if busy.is_some() {
        ops.push("redirect");
    }
    if writable {
        ops.push("send_peer")
    }
    let mut instance = format!("{}:{}", identity(pid)?, socket.display());
    if let Some(key) = &job {
        instance.push_str(&format!(":bg:{key}"));
        #[cfg(unix)]
        ops.push("claude_join");
    }
    let mut info = Info::new(
        "claude",
        &instance,
        &id,
        ops,
        v["status"].as_str().unwrap_or("unknown"),
    );
    if !writable {
        info.readonly_reason = Some("READ_ONLY");
    }
    info.project = Some(project);
    if info.state == "busy" {
        info.turn_started_at = v["promptedAt"].as_u64();
    }
    info.updated = v["promptedAt"]
        .as_u64()
        .or_else(|| v["statusUpdatedAt"].as_u64());
    Ok(Session {
        info,
        busy,
        #[cfg(unix)]
        pid,
        #[cfg(unix)]
        socket,
        id,
        #[cfg(unix)]
        job,
    })
}
fn scan(cfg: &Config, attaching: Option<&str>) -> Result<Vec<Session>> {
    let folder = cfg.claude.join("sessions");
    if !folder.try_exists()? {
        return Ok(vec![]);
    }
    ensure!(crate::platform::owned_dir(&folder), "UNSAFE_DIR");
    let mut out = Vec::new();
    for entry in fs::read_dir(folder)? {
        let Ok(registration) = parse(&entry?.path()) else {
            continue;
        };
        if attaching.is_some_and(|id| id != registration.id) {
            continue;
        }
        match session(registration) {
            Ok(s) => out.push(s),
            Err(_) if attaching.is_some() => bail!("READ_ONLY"),
            Err(_) => {}
        }
    }
    Ok(out)
}
pub(super) async fn attached(cfg: &Config, id: &str) -> Result<Option<Info>> {
    let cfg = cfg.clone();
    let id = id.to_owned();
    tokio::task::spawn_blocking(move || {
        let mut matches = scan(&cfg, Some(&id))?.into_iter().map(|s| s.info);
        let found = matches.next();
        ensure!(matches.next().is_none(), "STALE_BINDING");
        // Return the observed directory. Host authorizes the source and target.
        Ok(found)
    })
    .await?
}
pub async fn list(cfg: &Config) -> Result<Vec<Info>> {
    let cfg = cfg.clone();
    tokio::task::spawn_blocking(move || Ok(scan(&cfg, None)?.into_iter().map(|s| s.info).collect()))
        .await?
}
async fn target(cfg: &Config, session: &str) -> Result<Session> {
    let cfg = cfg.clone();
    let session = session.to_string();
    tokio::task::spawn_blocking(move || {
        scan(&cfg, None)?
            .into_iter()
            .find(|s| {
                s.info.project.as_ref() == Some(&cfg.project)
                    && (s.info.session == session
                        || s.info
                            .project_session(&cfg.project)
                            .is_ok_and(|id| id == session))
            })
            .context("STALE_BINDING")
    })
    .await?
}
// Never carry a terminal over the wire. This command replaces the local owner client.
#[cfg(windows)]
pub async fn join(_: &Config, _: &str) -> Result<()> {
    bail!("UNSUPPORTED")
}
#[cfg(unix)]
pub async fn join(cfg: &Config, session: &str) -> Result<()> {
    use std::{io::IsTerminal, os::unix::process::CommandExt, process::Stdio};
    use tokio::io::AsyncReadExt;

    async fn probe(cfg: &Config, exe: &Path, args: &[&str]) -> Result<Vec<u8>> {
        timeout(Duration::from_secs(8), async {
            let mut child = engine_command(exe)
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
    let exe = cfg.program("claude").await?;
    let help = probe(cfg, &exe, &["attach", "--help"]).await?;
    ensure!(
        std::str::from_utf8(&help)?.lines().any(|line| line
            .split_whitespace()
            .take(3)
            .eq(["Usage:", "claude", "attach"])),
        "UNSUPPORTED"
    );
    let rows: Vec<Value> = serde_json::from_slice(&probe(cfg, &exe, &["agents", "--json"]).await?)?;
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
    Err(engine_command(exe)
        .into_std()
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
    if role == "user"
        && let Some(parts) = blocks.as_array()
        && !parts.is_empty()
        && parts
            .iter()
            .all(|b| matches!(b["type"].as_str(), Some("text" | "image")))
    {
        push(rows, files::user_message(parts));
        return;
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
        && let Some(model) = v["message"]["model"]
            .as_str()
            .filter(|id| model_id(id))
            .map(str::to_owned)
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
fn history_path(dir: &Path, sid: &str) -> Result<PathBuf> {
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
        found = Some(path);
    }
    found.context("NO_HISTORY")
}
// The stream omits perTurnEffort. Never borrow it from a previous reply,
// even if that reply used the same model and native session.
pub(super) async fn reply_effort(
    cfg: &Config,
    sid: String,
    reply: String,
    model: String,
) -> Option<String> {
    let dir = cfg.claude.join("projects");
    let project = cfg.project.clone();
    let read = tokio::task::spawn_blocking(move || {
        let path = history_path(&dir, &sid).ok()?;
        let tail = library::claude_tail(path, &sid, &project).ok()?;
        for line in tail.split_inclusive(|c| *c == b'\n').rev() {
            if line.ends_with(b"\n")
                && let Ok(v) = serde_json::from_slice::<Value>(line)
                && v["sessionId"] == sid
                && v["uuid"] == reply
                && v["message"]["model"] == model
                && same_dir(&v["cwd"], &project)
            {
                let mut found = EngineSettings::default();
                settings(&v, &mut found);
                return found.effort;
            }
        }
        None
    });
    tokio::time::timeout(std::time::Duration::from_millis(300), read)
        .await
        .ok()?
        .ok()?
}
fn read_history(
    dir: &Path,
    project: Option<&Path>,
    sid: &str,
    busy: Option<String>,
    before: Option<u64>,
) -> Result<Value> {
    let mut page = library::claude_page(history_path(dir, sid)?, sid, project, before)?;
    let mut out = snapshot(
        serde_json::from_value(page["events"].take())?,
        busy,
        page["partial"] == true,
    );
    out["before"] = page["before"].take();
    if let Some(at) = page.get("reply_at") {
        out["reply_at"] = at.clone();
    }
    out["engine_settings"] = page["engine_settings"].take();
    out["last_model"] = out["engine_settings"]["model"].clone();
    Ok(out)
}
pub async fn page(
    cfg: &Config,
    session: &str,
    before: Option<u64>,
    machine: bool,
) -> Result<Value> {
    let s = target(cfg, session).await?;
    let dir = cfg.claude.join("projects");
    let project = (!machine).then(|| cfg.project.clone());
    tokio::task::spawn_blocking(move || {
        read_history(&dir, project.as_deref(), &s.id, s.busy, before)
    })
    .await?
}
pub async fn seen(cfg: &Config, session: &str, marker: &str, machine: bool) -> bool {
    page(cfg, session, None, machine).await.is_ok_and(|h| {
        h["events"].as_array().is_some_and(|rows| {
            rows.iter()
                .any(|e| e["role"] == "peer" && e["marker"] == marker)
        })
    })
}
#[cfg(unix)]
struct Cleanup(PathBuf);
#[cfg(unix)]
impl Drop for Cleanup {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}
#[cfg(windows)]
pub async fn send(
    _: &Config,
    _: &str,
    _: &str,
    _: &str,
    _: Option<&str>,
    _: bool,
) -> Result<Value> {
    bail!("READ_ONLY")
}
#[cfg(unix)]
pub async fn send(
    cfg: &Config,
    session: &str,
    text: &str,
    marker: &str,
    expected: Option<&str>,
    machine: bool,
) -> Result<Value> {
    // No delivery can have occurred until the first write to the peer.
    const UNAVAILABLE: &str = "CLAUDE_INBOX_UNAVAILABLE";
    let s = target(cfg, session).await?;
    ensure!(s.info.actions.contains(&"send_peer"), "READ_ONLY");
    let dir = s.socket.parent().context(UNAVAILABLE)?;
    let m = dir.symlink_metadata().context(UNAVAILABLE)?;
    ensure!(
        m.is_dir() && m.uid() == uid()? && m.mode() & 0o077 == 0,
        UNAVAILABLE
    );
    let mut stream = UnixStream::connect(&s.socket).await.context(UNAVAILABLE)?;
    let cred = stream.peer_cred().context(UNAVAILABLE)?;
    ensure!(
        cred.pid() == Some(s.pid as i32) && cred.uid() == uid()?,
        "STALE_BINDING"
    );
    let path = dir.join(format!("{}.sock", Uuid::new_v4().as_u128() as u32));
    let receipt = UnixListener::bind(&path).context(UNAVAILABLE)?;
    let _cleanup = Cleanup(path.clone());
    let from = format!("uds:{}", path.display());
    ensure!(
        from.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_:./".contains(&b)),
        UNAVAILABLE
    );
    let safe = text.replace("</cross-session-message", r"<\/cross-session-message");
    let body = format!(
        "<cross-session-message from=\"{from}\" from-name=\"Agent Bridge\">\n{safe}\n</cross-session-message>"
    );
    // The process may keep the same socket while changing project.
    let latest = target(cfg, session).await?;
    ensure!(latest.info.actions.contains(&"send_peer"), "READ_ONLY");
    let priority = if let Some(turn) = expected {
        ensure!(s.busy.as_deref() == Some(turn), "STALE_TURN");
        ensure!(latest.busy.as_deref() == Some(turn), "STALE_TURN");
        "now"
    } else {
        "next"
    };
    let msg = json!({"msgV":1,"msg_id":marker,"type":"user","session_id":s.id,"priority":priority,"from":from,"message":{"role":"user","content":body}});
    stream.write_all(format!("{msg}\n").as_bytes()).await?;
    stream.shutdown().await?;
    for _ in 0..8 {
        if seen(cfg, session, marker, machine).await {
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
    Ok(json!({"state":"unknown","detail":"PEER_UNCONFIRMED"}))
}
