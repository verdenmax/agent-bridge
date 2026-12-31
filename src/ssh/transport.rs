//! Guide: docs/components/ssh.md
//! One bounded multiplexed pipe per connected execution computer.
use super::*;
use std::process::Stdio;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::{mpsc, oneshot},
    time::{Duration, timeout},
};

pub(super) fn command(row: &Profile, copy: bool) -> Command {
    let mut cmd = Command::new(if copy { "scp" } else { "ssh" });
    if !copy {
        cmd.arg("-T");
    }
    if let Some(port) = row.port {
        cmd.arg(if copy { "-P" } else { "-p" })
            .arg(port.to_string());
    }
    for option in [
        "BatchMode=yes",
        "StrictHostKeyChecking=yes",
        "ForwardAgent=no",
        "ForwardX11=no",
        "ClearAllForwardings=yes",
        "ConnectTimeout=7",
        "ServerAliveInterval=15",
        "ServerAliveCountMax=2",
        "ControlMaster=no",
        "ControlPath=none",
        "PermitLocalCommand=no",
    ] {
        cmd.args(["-o", option]);
    }
    if !copy {
        cmd.arg(&row.host);
    }
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    cmd.env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    cmd
}
fn error(bytes: &[u8]) -> &'static str {
    let msg = String::from_utf8_lossy(bytes).to_ascii_lowercase();
    if msg.contains("host key verification") || msg.contains("identification has changed") {
        "SSH_TRUST"
    } else if msg.contains("permission denied") || msg.contains("authentication failed") {
        "SSH_AUTH"
    } else if msg.contains("timed out") || msg.contains("timeout") {
        "SSH_TIMEOUT"
    } else if msg.contains("could not resolve")
        || msg.contains("connection refused")
        || msg.contains("no route to host")
        || msg.contains("network is unreachable")
    {
        "SSH_UNREACHABLE"
    } else {
        "SSH_CONNECT"
    }
}
async fn diagnostics(stderr: tokio::process::ChildStderr) -> &'static str {
    let mut data = Vec::new();
    let _ = stderr.take(8192).read_to_end(&mut data).await;
    error(&data)
}
// A remote command can fail normally (e.g. no uname in cmd.exe). Only
// that case is None. Preserve SSH transport errors across platform probes.
pub(super) async fn execute(cmd: &mut Command) -> Result<Option<String>> {
    let mut child = cmd.spawn().context("SSH_CLIENT")?;
    let err = tokio::spawn(diagnostics(child.stderr.take().unwrap()));
    let mut output = vec![];
    child
        .stdout
        .take()
        .unwrap()
        .take(8193)
        .read_to_end(&mut output)
        .await?;
    ensure!(output.len() <= 8192, "SSH_PROTOCOL");
    match child.wait().await?.code() {
        Some(0) => Ok(Some(String::from_utf8_lossy(&output).trim().to_string())),
        Some(255) | None => bail!("{}", err.await?),
        _ => Ok(None),
    }
}
struct Pending {
    body: Value,
    done: oneshot::Sender<Value>,
}
#[derive(Clone)]
pub(super) struct Link(mpsc::Sender<Pending>);
impl Link {
    pub(super) fn alive(&self) -> bool {
        !self.0.is_closed()
    }
    pub(super) async fn open(row: &Profile) -> Result<(Self, String)> {
        let path = &row.executable;
        ensure!(
            path.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"./\\_-".contains(&b))
                && !path.contains(".."),
            "SSH_PROTOCOL"
        );
        let mut child = command(row, false)
            .arg(format!("{path} worker"))
            .stdin(Stdio::piped())
            .spawn()
            .context("SSH_CLIENT")?;
        let mut stdin = child.stdin.take().unwrap();
        let mut output = BufReader::new(child.stdout.take().unwrap());
        let err = tokio::spawn(diagnostics(child.stderr.take().unwrap()));
        let hello = match timeout(Duration::from_secs(15), line(&mut output, 4096))
            .await
            .context("SSH_TIMEOUT")?
        {
            Ok(value) => value,
            Err(_) => bail!(
                "{}",
                if err.is_finished() {
                    err.await?
                } else {
                    "SSH_WORKER"
                }
            ),
        };
        ensure!(hello["error"] != "SSH_UPDATE", "SSH_UPDATE");
        ensure!(hello["ok"] == true, "SSH_WORKER");
        let data = &hello["data"];
        ensure!(
            data["protocol"] == 1 && data["version"] == crate::RELEASE_TAG.trim(),
            "SSH_UPDATE"
        );
        let node = text(data, "node")?.to_owned();
        ensure!(
            node.len() == 32
                && node.bytes().all(|c| c.is_ascii_hexdigit())
                && (row.node.is_empty() || row.node == node),
            "SSH_IDENTITY"
        );
        let (tx, mut rx) = mpsc::channel::<Pending>(32);
        tokio::spawn(async move {
            let mut requests: HashMap<u64, oneshot::Sender<Value>> = HashMap::new();
            let mut seq = 0u64;
            // Do not cancel a partially read JSON line when an outgoing job arrives.
            let (send, mut receive) = mpsc::channel(4);
            let reader = tokio::spawn(async move {
                while let Ok(frame) = line(&mut output, MAX_REPLY as u64 + 256).await {
                    if send.send(frame).await.is_err() {
                        break;
                    }
                }
            });
            loop {
                tokio::select! {
                    frame=receive.recv()=>{
                        let Some(mut response)=frame else{break};
                        let Some(id)=response["seq"].as_u64() else{break};
                        let Some(reply)=requests.remove(&id) else{break};
                        let _=reply.send(response["response"].take());
                    }
                    job=rx.recv()=>{
                        let Some(job)=job else{break};
                        if job.done.is_closed(){continue;}
                        if requests.len()>=32{
                            let _=job.done.send(json!({"ok":false,"error":"SSH_BUSY"}));continue;
                        }
                        seq+=1;
                        let mut data=serde_json::to_vec(&json!({"seq":seq,"body":job.body})).unwrap();
                        data.push(b'\n');
                        requests.insert(seq,job.done);
                        if !matches!(timeout(Duration::from_secs(8),stdin.write_all(&data)).await,Ok(Ok(()))){break}
                    }
                    _=child.wait()=>break
                }
            }
            reader.abort();
            err.abort();
            let _ = child.kill().await;
        });
        Ok((Self(tx), node))
    }
    pub(super) async fn call(&self, body: Value) -> Result<Value> {
        let (done, rx) = oneshot::channel();
        self.0
            .try_send(Pending { body, done })
            .map_err(|_| anyhow::anyhow!("SSH_BUSY"))?;
        let mut r = timeout(Duration::from_secs(32), rx)
            .await
            .context("INCOMPLETE_REPLY")?
            .context("INCOMPLETE_REPLY")?;
        if r["ok"] != true {
            let code = r["error"]
                .as_str()
                .filter(|s| {
                    !s.is_empty()
                        && s.len() < 48
                        && s.bytes().all(|b| b.is_ascii_uppercase() || b == b'_')
                })
                .unwrap_or("INCOMPLETE_REPLY");
            bail!("{code}")
        }
        Ok(r["data"].take())
    }
}
