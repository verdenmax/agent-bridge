//! Guide: docs/components/edge.md
mod desk;
mod engine;
mod host;
mod net;
mod platform;
mod relay;
mod ssh;
mod store;
mod wire;

use crate::{engine::Config, host::Host, store::Store, wire::*};
use anyhow::{Context, Result, ensure};
use clap::{Parser, Subcommand, ValueEnum};
use serde_json::{Value, json};
use std::{
    env,
    path::{Path, PathBuf},
    sync::Arc,
};
use tokio::{
    io::{AsyncWriteExt, BufReader},
    sync::Semaphore,
    time::{Duration, timeout},
};

// The same release tag as the Web console, including the Beta suffix.
const RELEASE_TAG: &str = include_str!("../mobile/ios/version.txt");

#[derive(Clone, Copy, ValueEnum, PartialEq, Default)]
enum Network {
    #[default]
    Off,
    Direct,
    Relay,
}
#[derive(Parser)]
#[command(version = RELEASE_TAG.trim().trim_start_matches('v'), about = "A local owner bridge for running coding agents")]
struct Cli {
    #[arg(long, env = "BRIDGE_STATE")]
    state: Option<PathBuf>,
    /// Iroh address JSON printed by the owner's address command.
    #[arg(long)]
    to: Option<String>,
    /// Off means local IPC only. Relay opts into the public Iroh preset.
    #[arg(long, value_enum, default_value = "off")]
    network: Network,
    #[arg(long)]
    qr: bool,
    #[command(subcommand)]
    command: Command,
}
#[derive(Subcommand)]
enum Command {
    #[command(hide = true)]
    Worker,
    #[command(hide = true)]
    WorkerHost,
    /// Discover the same owner operations as the web console.
    Actions,
    /// Submit one owner operation as JSON on standard input.
    Action,
    /// Discover interactive sessions across the computer. Project is a fallback for new tasks.
    Serve {
        /// Also print a private loopback link for the owner console.
        #[arg(long)]
        ui: bool,
        /// Use a separate, existing relay administrator state for local management.
        #[arg(long)]
        relay_admin_state: Option<PathBuf>,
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
        .unwrap_or_else(|| PathBuf::from(platform::home()).join(default))
}
fn project_config(project: PathBuf, agy: PathBuf) -> Result<Config> {
    let project = platform::canonical_project(&project)?;
    ensure!(project.is_dir(), "BAD_PROJECT");
    // Resolve an owner-supplied relative CLI once. Selecting a different
    // task project must never redirect the executable into that project.
    #[cfg(unix)]
    let agy = if agy.parent().is_some_and(|p| !p.as_os_str().is_empty()) {
        project.join(agy)
    } else {
        agy
    };
    Ok(Config {
        installations: Default::default(),
        project,
        agy,
        codex: dir("CODEX_HOME", ".codex"),
        claude: dir("CLAUDE_CONFIG_DIR", ".claude"),
    })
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
    if data.len() > MAX_REPLY {
        // Closing the stream here would tell callers to retry a healthy connection.
        return Ok(b"{\"ok\":false,\"error\":\"FRAME_TOO_LARGE\"}\n".to_vec());
    }
    Ok(data)
}
async fn local(path: &Path, op: Value) -> Result<Value> {
    let stream = platform::connect(path)
        .await
        .context("start agent-bridge serve first")?;
    exchange(stream, op).await
}
async fn exchange(
    mut stream: impl tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
    op: Value,
) -> Result<Value> {
    stream
        .write_all(format!("{}\n", serde_json::to_string(&op)?).as_bytes())
        .await?;
    line(&mut BufReader::new(stream), MAX_REPLY as u64).await
}
async fn serve(
    state: &Path,
    cfg: Config,
    network: Network,
    ui: bool,
    relay_admin_state: Option<&Path>,
    worker: bool,
) -> Result<()> {
    ensure!(
        relay_admin_state.is_none() || network == Network::Direct,
        "--relay-admin-state requires --network direct"
    );
    let lock = platform::state_file(&state.join("daemon.lock"), false)?;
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
    let mut listener = platform::Owner::bind(&path)?;
    let endpoint = if network != Network::Off {
        Some(net::listener(state, network == Network::Relay).await?)
    } else {
        None
    };
    let slots = Arc::new(Semaphore::new(64));
    let stop = Arc::new(tokio::sync::Notify::new());
    let service = match &endpoint {
        Some(ep) if network == Network::Direct => Some(
            relay::Relay::open(state, ep, host.clone(), pairing.clone(), relay_admin_state).await?,
        ),
        _ => None,
    };
    let actions = Arc::new(desk::Actions::new(
        service,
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
        #[cfg(windows)]
        if env::args_os().len() == 1 {
            platform::open_browser(link);
        }
    }
    loop {
        let stream = tokio::select! {
            _=stop.notified()=>break,
            _=tokio::time::sleep(Duration::from_secs(600)), if worker => {
                if host.worker_idle().await && slots.available_permits()==64 {break}
                continue
            },
            _=tokio::signal::ctrl_c()=>break,
            item=listener.accept()=>item?
        };
        if !platform::trusted(&stream) {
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
            let r = timeout(Duration::from_secs(150), async {
                let v =
                    timeout(Duration::from_secs(30), line(&mut conn, MAX_REQUEST + 4096)).await??;
                if let Some(frame) = v.get("worker_v1") {
                    ensure!(v.as_object().is_some_and(|v| v.len() == 1), "BAD_FIELD");
                    return ssh::dispatch(&host, frame.clone()).await;
                }
                ensure!(
                    serde_json::to_vec(&v)?.len() <= MAX_REQUEST as usize,
                    "BAD_FIELD"
                );
                if let Some(action) = v.get("action") {
                    ensure!(v.as_object().is_some_and(|v| v.len() == 1), "BAD_FIELD");
                    return actions.call(action.clone()).await;
                }
                match decode(v)? {
                    Op::Shutdown => {
                        shutdown = true;
                        Ok(json!({"stopping":true}))
                    }
                    op @ Op::Revoke { .. } => actions.call(serde_json::to_value(op)?).await,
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
    listener.close(&path)?;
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
    #[cfg(windows)]
    let cli = if env::args_os().len() == 1 {
        Cli {
            state: None,
            to: None,
            network: Network::Direct,
            qr: false,
            command: Command::Serve {
                ui: true,
                relay_admin_state: None,
                project: platform::home().into(),
                agy: "agy".into(),
            },
        }
    } else {
        Cli::parse()
    };
    #[cfg(unix)]
    let cli = Cli::parse();
    let state = cli.state.unwrap_or_else(platform::default_state);
    platform::secure_dir(&state)?;
    let r = match cli.command {
        Command::Serve {
            project,
            agy,
            ui,
            relay_admin_state,
        } => {
            let result = serve(
                &state,
                project_config(project, agy)?,
                cli.network,
                ui,
                relay_admin_state.as_deref(),
                false,
            )
            .await;
            #[cfg(windows)]
            if env::args_os().len() == 1
                && let Err(error) = &result
            {
                platform::startup_error(error);
            }
            return result;
        }
        Command::Worker | Command::WorkerHost => {
            ensure!(
                cli.to.is_none() && cli.network == Network::Off && !cli.qr,
                "LOCAL_ONLY"
            );
            if matches!(cli.command, Command::Worker) {
                return ssh::run(&state).await;
            }
            return serve(
                &state,
                project_config(platform::home().into(), "agy".into())?,
                Network::Off,
                false,
                None,
                true,
            )
            .await;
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
