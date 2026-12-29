//! Guide: docs/components/relay.md
//! Standalone Linux service. The installed desktop and mobile apps never run this binary.
mod ledger;
mod router;
#[cfg(test)]
mod tests;
mod transport;
use anyhow::{Result, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use clap::{Parser, Subcommand};
use iroh_base::{EndpointId as Id, RelayUrl};
use iroh_relay::server::{QuicConfig, RelayUrls, Server, ServerConfig};
use rcgen::{
    BasicConstraints, CertificateParams, DnType, ExtendedKeyUsagePurpose, IsCa, Issuer, KeyPair,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    fs,
    net::SocketAddr,
    os::unix::fs::{DirBuilderExt, PermissionsExt},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::{
    net::TcpListener,
    signal::unix::{SignalKind, signal},
    sync::Semaphore,
    time::interval,
};
use tokio_rustls::{
    TlsAcceptor,
    rustls::{self, pki_types::PrivatePkcs8KeyDer},
};

#[derive(Parser)]
struct Cli {
    #[arg(long)]
    state: PathBuf,
    #[command(subcommand)]
    cmd: Command,
}
#[derive(Subcommand)]
enum Command {
    /// Create a new private state directory. Refuses to overwrite an installation.
    Init {
        #[arg(long)]
        public: SocketAddr,
        #[arg(long)]
        owner: Id,
    },
    /// Print public trust information. Admin operations also require the owner's private endpoint identity.
    Profile,
    Serve {
        #[arg(long)]
        bind: SocketAddr,
        #[arg(long)]
        budget: u64,
        #[arg(long)]
        bps: u64,
    },
}
#[derive(Serialize, Deserialize)]
struct Config {
    addr: SocketAddr,
    owner: Id,
    ca: String,
}

fn init(dir: &Path, addr: SocketAddr, owner: Id) -> Result<()> {
    ensure!(
        !addr.ip().is_unspecified() && !addr.ip().is_multicast() && addr.port() > 0,
        "invalid public address"
    );
    fs::DirBuilder::new().mode(0o700).create(dir)?;
    let mut root = CertificateParams::new(Vec::new())?;
    root.is_ca = IsCa::Ca(BasicConstraints::Constrained(0));
    root.distinguished_name
        .push(DnType::CommonName, "Bridge private root");
    let ca_key = KeyPair::generate()?;
    let ca = root.self_signed(&ca_key)?;
    let mut leaf = CertificateParams::new(vec![addr.ip().to_string()])?;
    leaf.extended_key_usages
        .push(ExtendedKeyUsagePurpose::ServerAuth);
    let key = KeyPair::generate()?;
    let cert = leaf.signed_by(&key, &Issuer::new(root, ca_key))?;
    fs::write(dir.join("server.der"), cert.der())?;
    fs::write(dir.join("identity.key"), key.serialize_der())?;
    fs::set_permissions(dir.join("identity.key"), fs::Permissions::from_mode(0o600))?;
    let config = Config {
        owner,
        addr,
        ca: B64.encode(ca.der()),
    };
    fs::write(dir.join("service.json"), serde_json::to_vec(&config)?)?;
    ledger::Ledger::open(&dir.join("members.db"), owner, 0)?;
    Ok(())
}
#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn main() -> Result<()> {
    let Cli { state, cmd } = Cli::parse();
    if let Command::Init { public, owner } = cmd {
        return init(&state, public, owner);
    }
    let meta = state.symlink_metadata()?;
    ensure!(
        meta.is_dir() && meta.permissions().mode() & 0o077 == 0,
        "private state directory required"
    );
    let config: Config = serde_json::from_slice(&fs::read(state.join("service.json"))?)?;
    let Command::Serve { bind, budget, bps } = cmd else {
        let profile = json!([{"addr":config.addr,"ca":config.ca},"admin"]);
        println!("abr3_{}", B64.encode(serde_json::to_vec(&profile)?));
        return Ok(());
    };
    ensure!(
        budget > 0 && bps > 0 && bind.port() == config.addr.port(),
        "check limits and port"
    );
    let lock = fs::File::open(state.join("service.json"))?;
    lock.try_lock()?;
    let db = state.join("members.db");
    ensure!(db.is_file(), "missing ledger");
    let ledger = ledger::Ledger::open(&db, config.owner, budget)?;
    let url: RelayUrl = format!("https://{}/", config.addr).parse()?;
    let urls = RelayUrls::new([url])?;
    let cert = fs::read(state.join("server.der"))?;
    // Both TCP and QUIC send the same leaf and public CA. Existing v3
    // clients already have this root. No keys or ledger entries change.
    let ca = B64.decode(&config.ca)?;
    ensure!(!ca.is_empty() && ca.len() <= 1536, "invalid relay root");
    let key = fs::read(state.join("identity.key"))?;
    let tls = rustls::ServerConfig::builder_with_provider(iroh_relay::tls::default_provider())
        .with_protocol_versions(&[&rustls::version::TLS13])?
        .with_no_client_auth()
        .with_single_cert(
            vec![cert.into(), ca.into()],
            PrivatePkcs8KeyDer::from(key).into(),
        )?;
    let mut discovery = ServerConfig::default();
    let mut quic = QuicConfig::new(bind);
    quic.server_config = Some(tls.clone());
    discovery.quic = Some(quic);
    let tls = TlsAcceptor::from(Arc::new(tls));
    let listener = TcpListener::bind(bind).await?;
    let mut qad = Server::spawn(discovery).await?;
    let (bus, mut writer) = router::start(ledger, bps);
    let slots = Arc::new(Semaphore::new(128));
    let mut seq = 0;
    let mut tick = interval(Duration::from_secs(1));
    let mut stop = signal(SignalKind::terminate())?;
    let mut attempts = 0;
    eprintln!("bridge-relay ready");
    loop {
        tokio::select! {
            _=stop.recv()=>break,
            _=tokio::signal::ctrl_c()=>break,
            _=tick.tick()=>{attempts=0;let _=bus.send(router::Event::Tick).await;}
            _=&mut writer=>anyhow::bail!("relay ledger stopped"),
            _=qad.join()=>anyhow::bail!("address discovery stopped"),
            next=listener.accept()=>{
                let (tcp,_)=next?;
                if attempts>=48{continue}
                attempts+=1;
                let Ok(slot)=slots.clone().try_acquire_owned() else {continue};
                seq+=1;
                let future=transport::serve(tcp,tls.clone(),urls.clone(),bus.clone(),seq);
                tokio::spawn(async move{let _permit=slot;let _=future.await;});
            }
        }
    }
    let _ = bus.send(router::Event::Shutdown).await;
    writer.await??;
    qad.shutdown().await?;
    Ok(())
}
