//! Guide: docs/components/ssh.md
//! An SSH channel carries framed operations, never raw access to owner IPC.
use super::*;
use crate::{engine::files::FilePolicy, store::Access};
use std::{path::Path, process::Stdio};
use tokio::{
    io::{AsyncWriteExt, BufReader},
    sync::Semaphore,
    time::{Duration, timeout},
};

pub(super) fn allowed(op: &Op) -> Result<()> {
    ensure!(
        !matches!(
            op,
            Op::Grant { .. }
                | Op::Scope { .. }
                | Op::Revoke { .. }
                | Op::Address
                | Op::Shutdown
                | Op::RevealFile { .. }
        ),
        "DENIED"
    );
    Ok(())
}
pub(super) async fn delegation(db: &Store, a: &Access) -> Result<Value> {
    if a.peer == LOCAL {
        return Ok(Value::Null);
    }
    let mut policy = json!(a.file_policy);
    // A path on the gateway must never grant access to the same spelling elsewhere.
    let files = a.files && policy["mode"] != "custom";
    if !files {
        policy = json!(FilePolicy::default());
    }
    Ok(
        json!({"id":digest(format!("{}:{}",db.node().await?,a.peer)), "revision":a.revision,
        "write":a.write,"interrupt":a.interrupt,"decide":a.decide,"files":files,
        "sandbox":a.sandbox,"policy":policy}),
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Delegation {
    id: String,
    revision: String,
    write: bool,
    interrupt: bool,
    decide: bool,
    files: bool,
    sandbox: bool,
    policy: FilePolicy,
}
impl Delegation {
    async fn authorize(self, db: &Store) -> Result<(String, String)> {
        let peer = format!("ssh:{}", self.id);
        let rev = self.revision;
        let policy = serde_json::to_string(&self.policy)?;
        db.db(move |db|{
            // A private, short-lived subject. It cannot authenticate as an Iroh key.
            // Never refresh a lease with each stream frame.
            db.execute("INSERT INTO grants(peer,session,writable,until_ts,rev,can_interrupt,workspace,decide,can_files,scope_root,can_sandbox,file_policy)
                VALUES(?,'',?,unixepoch()+90,?,?,'',?,?,'*',?,?)
                ON CONFLICT(peer) DO UPDATE SET writable=excluded.writable,until_ts=excluded.until_ts,rev=excluded.rev,
                can_interrupt=excluded.can_interrupt,decide=excluded.decide,can_files=excluded.can_files,can_sandbox=excluded.can_sandbox,file_policy=excluded.file_policy
                WHERE grants.rev<>excluded.rev OR grants.until_ts<unixepoch()+45",
                params![peer,self.write,rev,self.interrupt,self.decide,self.files,self.sandbox,policy])?;
            Ok((peer,rev))
        }).await
    }
}
pub async fn dispatch(host: &Arc<Host>, v: Value) -> Result<Value> {
    let node = host.db.node().await?;
    if v == json!({"hello":1}) {
        return Ok(json!({"protocol":1,"node":node,"version":crate::RELEASE_TAG.trim()}));
    }
    ensure!(
        v["node"] == node && v.get("caller").is_some(),
        "SSH_IDENTITY"
    );
    if v["request"] == json!({"op":"engine_check"}) && v["caller"].is_null() {
        return host.engine_check().await;
    }
    let op = decode(v["request"].clone()).context("BAD_FIELD")?;
    allowed(&op)?;
    if v["caller"].is_null() {
        return host.handle(LOCAL, op).await;
    }
    let grant: Delegation = serde_json::from_value(v["caller"].clone()).context("DENIED")?;
    let (peer, revision) = grant.authorize(&host.db).await?;
    host.handle_scoped(&peer, op, vec![], Some(&revision)).await
}

async fn hello(socket: &Path) -> Result<Value> {
    let result = crate::local(socket, json!({"worker_v1":{"hello":1}})).await?;
    ensure!(
        result["ok"] == true && result["data"]["protocol"] == 1,
        "SSH_UPDATE"
    );
    Ok(result["data"].clone())
}
async fn attach(state: &Path, socket: &Path) -> Result<Value> {
    if crate::platform::connect(socket).await.is_ok() {
        return hello(socket).await;
    }
    let mut child = tokio::process::Command::new(std::env::current_exe()?);
    child
        .arg("--state")
        .arg(state)
        .arg("worker-host")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // Keep a running harness independent of this one SSH login, where permitted.
    #[cfg(unix)]
    unsafe {
        child.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    #[cfg(windows)]
    child.creation_flags(0x00000008 | 0x00000200);
    let mut child = child.spawn()?;
    tokio::spawn(async move {
        let _ = child.wait().await;
    });
    for _ in 0..70 {
        tokio::time::sleep(Duration::from_millis(75)).await;
        if let Ok(data) = hello(socket).await {
            return Ok(data);
        }
    }
    bail!("SSH_WORKER")
}
// The detached host can retire while its SSH stdio proxy is idle. Reopen
// only a failed IPC connection. Once any byte is sent, never replay a write.
async fn request(socket: &Path, start: &Mutex<()>, body: Value) -> Result<Value> {
    let stream = match crate::platform::connect(socket).await {
        Ok(stream) => stream,
        Err(_) => {
            let _guard = start.lock().await;
            let hello = attach(socket.parent().context("BAD_STATE")?, socket).await?;
            ensure!(
                hello["node"] == body["node"] && hello["version"] == crate::RELEASE_TAG.trim(),
                "SSH_IDENTITY"
            );
            crate::platform::connect(socket).await?
        }
    };
    crate::exchange(stream, json!({"worker_v1":body})).await
}
pub async fn run(state: &Path) -> Result<()> {
    let socket = Arc::new(state.join("owner.sock"));
    let stdout = Arc::new(Mutex::new(tokio::io::stdout()));
    let mut input = BufReader::new(tokio::io::stdin());
    let greeting = timeout(Duration::from_secs(7), attach(state, &socket))
        .await
        .context("SSH_WORKER")?;
    let failed = greeting.is_err();
    stdout
        .lock()
        .await
        .write_all(&crate::reply(greeting, true)?)
        .await?;
    stdout.lock().await.flush().await?;
    if failed {
        return Ok(());
    }
    let start = Arc::new(Mutex::new(()));
    let slots = Arc::new(Semaphore::new(32));
    while let Ok(envelope) = line(&mut input, MAX_REQUEST + 4096).await {
        let id = envelope["seq"].as_u64().context("BAD_FRAME")?;
        let slot = slots.clone().acquire_owned().await?;
        let socket = socket.clone();
        let output = stdout.clone();
        let start = start.clone();
        tokio::spawn(async move {
            let _slot = slot;
            let response = match timeout(
                Duration::from_secs(31),
                request(&socket, &start, envelope["body"].clone()),
            )
            .await
            {
                Ok(Ok(r)) => r,
                _ => json!({"ok":false,"error":"INCOMPLETE_REPLY"}),
            };
            let mut bytes = serde_json::to_vec(&json!({"seq":id,"response":response})).unwrap();
            bytes.push(b'\n');
            let mut writer = output.lock().await;
            let _ = writer.write_all(&bytes).await;
            let _ = writer.flush().await;
        });
    }
    Ok(())
}
