//! Guide: docs/components/edge.md
use crate::{desk::Pairing, host::Host, reply, wire::*};
use anyhow::{Result, ensure};
use iroh::{Endpoint, EndpointAddr, SecretKey, endpoint::presets};
use serde_json::Value;
use std::{
    fs::{self, OpenOptions},
    io::Write,
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::Path,
    sync::Arc,
};
use tokio::{
    sync::Semaphore,
    time::{Duration, timeout},
};
const ALPN: &[u8] = b"agent-bridge/1";
pub fn secret(dir: &Path) -> Result<SecretKey> {
    let p = dir.join("endpoint.key");
    if !p.exists() {
        let secret = SecretKey::generate();
        let mut f = OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&p)?;
        f.write_all(&secret.to_bytes())?;
        f.sync_all()?;
        return Ok(secret);
    }
    let m = p.symlink_metadata()?;
    ensure!(
        m.is_file() && m.uid() == uid()? && m.mode() & 0o077 == 0 && m.len() == 32,
        "UNSAFE_KEY"
    );
    let bytes: [u8; 32] = fs::read(p)?
        .try_into()
        .map_err(|_| anyhow::anyhow!("BAD_KEY"))?;
    Ok(SecretKey::from_bytes(&bytes))
}
pub async fn endpoint(dir: &Path, relay: bool) -> Result<Endpoint> {
    let builder = if relay {
        Endpoint::builder(presets::N0)
    } else {
        Endpoint::builder(presets::Minimal)
    };
    Ok(builder
        .secret_key(secret(dir)?)
        .alpns(vec![ALPN.to_vec()])
        .bind()
        .await?)
}
pub async fn listen(endpoint: Endpoint, host: Arc<Host>, pairing: Pairing) {
    let slots = Arc::new(Semaphore::new(32));
    let requests = Arc::new(Semaphore::new(64));
    while let Some(incoming) = endpoint.accept().await {
        let Ok(slot) = slots.clone().try_acquire_owned() else {
            continue;
        };
        let (host, pairing, requests) = (host.clone(), pairing.clone(), requests.clone());
        tokio::spawn(async move {
            let _slot = slot;
            let Ok(Ok(conn)) = timeout(Duration::from_secs(10), async { incoming.await }).await
            else {
                return;
            };
            let peer = conn.remote_id().to_string();
            let streams = Arc::new(Semaphore::new(10));
            while let Ok(Ok((mut send, mut recv))) =
                timeout(Duration::from_secs(45), conn.accept_bi()).await
            {
                let Ok(local) = streams.clone().try_acquire_owned() else {
                    continue;
                };
                let Ok(global) = requests.clone().try_acquire_owned() else {
                    continue;
                };
                let (host, pairing, peer) = (host.clone(), pairing.clone(), peer.clone());
                tokio::spawn(async move {
                    let _capacity = (local, global);
                    let _ = timeout(Duration::from_secs(35), async {
                        let bytes = timeout(
                            Duration::from_secs(8),
                            recv.read_to_end(MAX_REQUEST as usize),
                        )
                        .await??;
                        let value: Value = serde_json::from_slice(&bytes)?;
                        // Sharing a transport never shares the grant of a previous request.
                        let result = if value["op"] == "pair_claim" || value["op"] == "pair_poll" {
                            pairing.claim(&peer, &value).await
                        } else {
                            host.handle(&peer, decode(value)?).await
                        };
                        send.write_all(&reply(result, false)?).await?;
                        send.finish()?;
                        Ok::<_, anyhow::Error>(())
                    })
                    .await;
                });
            }
        });
    }
}
pub async fn remote(dir: &Path, relay: bool, to: &str, op: Op) -> Result<Value> {
    let addr: EndpointAddr = serde_json::from_str(to)?;
    let ep = endpoint(dir, relay).await?;
    let conn = ep.connect(addr, ALPN).await?;
    let (mut send, mut recv) = conn.open_bi().await?;
    send.write_all(&serde_json::to_vec(&op)?).await?;
    send.finish()?;
    let data = recv.read_to_end(MAX_REPLY).await?;
    conn.close(0u32.into(), b"done");
    ep.close().await;
    Ok(serde_json::from_slice(&data)?)
}
