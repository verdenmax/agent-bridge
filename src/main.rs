//! Guide: docs/components/edge.md
mod desk;
mod engine;
mod host;
mod net;
mod store;
mod wire;

use crate::{engine::Config, host::Host, store::Store, wire::*};
use anyhow::{Context, Result, ensure};
use clap::{Parser, Subcommand, ValueEnum};
use serde_json::{Value, json};
use std::{
    env, fs,
    os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::Arc,
};
use tokio::{
    io::{AsyncWriteExt, BufReader},
    net::{UnixListener, UnixStream},
    sync::Semaphore,
    time::{Duration, timeout},
};

#[derive(Clone, Copy, ValueEnum, PartialEq, Default)]
enum Network {
    #[default]
    Off,
    Direct,
    Relay,
}
#[derive(Parser)]
#[command(version, about = "A local owner bridge for running coding agents")]
struct Cli {
    #[arg(long, env = "BRIDGE_STATE")]
    state: Option<PathBuf>,
    /// Iroh address JSON printed by the owner's address command.
    #[arg(long)]
    to: Option<String>,
    /// Off means Unix socket only. Relay opts into the public Iroh preset.
    #[arg(long, value_enum, default_value = "off")]
    network: Network,
    #[arg(long)]
    qr: bool,
    #[command(subcommand)]
    command: Command,
}
#[derive(Subcommand)]
enum Command {
    /// Discover the same owner operations as the web console.
    Actions,
    /// Submit one owner operation as JSON on standard input.
    Action,
    /// Discover interactive sessions across the computer. Project is a fallback for new tasks.
    Serve {
        /// Also print a private loopback link for the owner console.
        #[arg(long)]
        ui: bool,
        #[arg(long, default_value = ".")]
        project: PathBuf,
        #[arg(long, default_value = "agy")]
        agy: PathBuf,
    },
    /// Inspect active Antigravity conversations on this account. Never grants access.
    AgyActive,
    /// Open an interactive client of a running Antigravity shared server in this terminal.
    AgyJoin { conversation: Option<String> },
    /// Open a second local terminal for an already running Claude background session.
    ClaudeJoin {
        session: String,
        #[arg(long, default_value = ".")]
        project: PathBuf,
    },
    /// Local public identity to verify on the owner computer.
    Identity,
    #[command(flatten)]
    Op(Op),
}
fn dir(var: &str, default: &str) -> PathBuf {
    env::var_os(var)
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(env::var_os("HOME").expect("HOME")).join(default))
}
fn project_config(project: PathBuf, agy: PathBuf) -> Result<Config> {
    let project = project.canonicalize()?;
    ensure!(project.is_dir(), "BAD_PROJECT");
    Ok(Config {
        project,
        agy,
        codex: dir("CODEX_HOME", ".codex"),
        claude: dir("CLAUDE_CONFIG_DIR", ".claude"),
    })
}
fn secure_dir(dir: &Path) -> Result<()> {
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
fn reply(v: Result<Value>, local: bool) -> Result<Vec<u8>> {
    let mut data = serde_json::to_vec(&match v {
        Ok(data) if !local => json!({"ok":true,"data":data,"multiplex":true}),
        Ok(data) => json!({"ok":true,"data":data}),
        Err(e) => {
            let err = e.to_string();
            let code = if local
                || err.len() < 48 && err.bytes().all(|c| c.is_ascii_uppercase() || c == b'_')
            {
                err
            } else {
                "UNAVAILABLE".into()
            };
            json!({"ok":false,"error":code})
        }
    })?;
    data.push(b'\n');
    ensure!(data.len() <= MAX_REPLY, "FRAME_TOO_LARGE");
    Ok(data)
}
async fn local(path: &Path, op: Value) -> Result<Value> {
    let mut stream = UnixStream::connect(path)
        .await
        .context("start agent-bridge serve first")?;
    ensure!(stream.peer_cred()?.uid() == uid()?, "WRONG_OWNER");
    stream
        .write_all(format!("{}\n", serde_json::to_string(&op)?).as_bytes())
        .await?;
    line(&mut BufReader::new(stream), MAX_REPLY as u64).await
}
async fn serve(state: &Path, cfg: Config, network: Network, ui: bool) -> Result<()> {
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(state.join("daemon.lock"))?;
    lock.try_lock()
        .context("another bridge is using this state directory")?;
    let db = Store::open(&state.join("bridge.db"))?.for_project(&cfg.project);
    let project = cfg
        .project
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned();
    let host = Host::new(cfg, db);
    let pairing = desk::Pairing::default();
    let path = state.join("owner.sock");
    if let Ok(m) = path.symlink_metadata() {
        ensure!(
            m.file_type().is_socket() && m.uid() == uid()?,
            "UNSAFE_SOCKET"
        );
        fs::remove_file(&path)?;
    }
    let listener = UnixListener::bind(&path)?;
    let endpoint = if network != Network::Off {
        Some(net::endpoint(state, network == Network::Relay).await?)
    } else {
        None
    };
    let slots = Arc::new(Semaphore::new(64));
    let stop = Arc::new(tokio::sync::Notify::new());
    let actions = Arc::new(desk::Actions::new(
        host.clone(),
        pairing.clone(),
        project,
        endpoint.clone(),
        network == Network::Relay,
    )?);
    if let Some(ep) = &endpoint {
        tokio::spawn(net::listen(
            ep.clone(),
            host.clone(),
            pairing,
            actions.route,
        ));
    }
    let console = if ui {
        Some(desk::start(actions.clone()).await?)
    } else {
        None
    };
    eprintln!("agent-bridge ready");
    if let Some((link, _)) = &console {
        eprintln!("Open {link}");
    }
    loop {
        let (stream, _) = tokio::select! {
            _=stop.notified()=>break,
            _=tokio::signal::ctrl_c()=>break,
            item=listener.accept()=>item?
        };
        if stream.peer_cred()?.uid() != uid()? {
            continue;
        }
        let Ok(slot) = slots.clone().try_acquire_owned() else {
            continue;
        };
        let host = host.clone();
        let stop = stop.clone();
        let ep = endpoint.clone();
        let actions = actions.clone();
        tokio::spawn(async move {
            let _slot = slot;
            let mut conn = BufReader::new(stream);
            let mut shutdown = false;
            let r = timeout(Duration::from_secs(30), async {
                let v = line(&mut conn, MAX_REQUEST).await?;
                if let Some(action) = v.get("action") {
                    ensure!(v.as_object().is_some_and(|v| v.len() == 1), "BAD_FIELD");
                    return actions.call(action.clone()).await;
                }
                match decode(v)? {
                    Op::Shutdown => {
                        shutdown = true;
                        Ok(json!({"stopping":true}))
                    }
                    Op::Address => Ok(json!(ep.context("NETWORK_DISABLED")?.addr())),
                    op => host.handle(LOCAL, op).await,
                }
            })
            .await
            .unwrap_or_else(|_| Err(anyhow::anyhow!("TIMEOUT")));
            if let Ok(bytes) = reply(r, true) {
                let _ = timeout(Duration::from_secs(3), conn.get_mut().write_all(&bytes)).await;
            }
            if shutdown {
                stop.notify_one()
            }
        });
    }
    if let Some((_, listener)) = console {
        listener.abort();
        let _ = listener.await;
    }
    fs::remove_file(path)?;
    // The owner socket is gone. Give QUIC time to acknowledge close packets,
    // but a disappearing phone must not keep the state directory locked.
    if let Some(ep) = endpoint
        && timeout(Duration::from_secs(6), ep.close()).await.is_err()
    {
        eprintln!("agent-bridge: network drain deadline reached");
    }
    Ok(())
}

#[tokio::main(worker_threads = 4)]
async fn main() -> Result<()> {
    let cli = Cli::parse();
    let state = cli
        .state
        .unwrap_or_else(|| dir("XDG_STATE_HOME", ".local/state").join("agent-bridge"));
    secure_dir(&state)?;
    let r = match cli.command {
        Command::Serve { project, agy, ui } => {
            return serve(&state, project_config(project, agy)?, cli.network, ui).await;
        }
        Command::ClaudeJoin { session, project } => {
            ensure!(
                cli.to.is_none() && cli.network == Network::Off && !cli.qr,
                "LOCAL_ONLY"
            );
            let cfg = project_config(project, "agy".into())?;
            return engine::claude::join(&cfg, &session).await;
        }
        Command::AgyActive => {
            ensure!(
                cli.to.is_none() && cli.network == Network::Off && !cli.qr,
                "LOCAL_ONLY"
            );
            json!({"ok":true,"data":engine::shared::active().await?})
        }
        Command::AgyJoin { conversation } => {
            ensure!(
                cli.to.is_none() && cli.network == Network::Off && !cli.qr,
                "LOCAL_ONLY"
            );
            return engine::shared::join(conversation.as_deref()).await;
        }
        Command::Identity => json!({"ok":true,"data":net::secret(&state)?.public().to_string()}),
        Command::Actions | Command::Action => {
            ensure!(cli.to.is_none(), "DENIED");
            let action = if matches!(cli.command, Command::Actions) {
                json!({"op":"actions"})
            } else {
                use std::io::Read;
                let mut buf = Vec::new();
                std::io::stdin()
                    .take(MAX_REQUEST + 1)
                    .read_to_end(&mut buf)?;
                ensure!(buf.len() as u64 <= MAX_REQUEST, "BAD_FRAME");
                serde_json::from_slice(&buf)?
            };
            local(&state.join("owner.sock"), json!({"action":action})).await?
        }
        Command::Op(op) => {
            timeout(Duration::from_secs(40), async {
                if let Some(to) = cli.to {
                    net::remote(&state, cli.network == Network::Relay, &to, op).await
                } else {
                    local(&state.join("owner.sock"), json!(op)).await
                }
            })
            .await??
        }
    };
    if cli.qr && r["ok"] == true {
        use qrcode::{QrCode, render::unicode};
        eprintln!(
            "{}",
            QrCode::new(r["data"].to_string())?
                .render::<unicode::Dense1x2>()
                .build()
        );
    }
    println!("{r}");
    if r["ok"] != true || r["data"]["state"] == "rejected" {
        std::process::exit(2)
    }
    Ok(())
}

#[cfg(test)]
mod acceptance;
