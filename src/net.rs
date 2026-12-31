//! Guide: docs/components/edge.md
use crate::{desk::Pairing, host::Host, reply, wire::*};
use anyhow::{Result, ensure};
use iroh::{
    Endpoint, EndpointAddr, SecretKey,
    endpoint::{BindOpts, presets},
};
use serde_json::Value;
use std::{
    io::{Read, Write},
    net::{Ipv4Addr, Ipv6Addr, SocketAddr},
    path::Path,
    sync::Arc,
};
use tokio::{
    sync::Semaphore,
    time::{Duration, timeout},
};
pub(crate) const ALPN: &[u8] = b"agent-bridge/1";
pub fn secret(dir: &Path) -> Result<SecretKey> {
    let p = dir.join("endpoint.key");
    if !p.exists() {
        let secret = SecretKey::generate();
        let mut f = crate::platform::state_file(&p, true)?;
        f.write_all(&secret.to_bytes())?;
        f.sync_all()?;
        return Ok(secret);
    }
    read_secret(dir)
}
/// Load an existing identity without ever provisioning a replacement.
pub(crate) fn read_secret(dir: &Path) -> Result<SecretKey> {
    let mut f = crate::platform::private_key(&dir.join("endpoint.key"))?;
    ensure!(f.metadata()?.len() == 32, "UNSAFE_KEY");
    let mut bytes = [0; 32];
    f.read_exact(&mut bytes)?;
    Ok(SecretKey::from_bytes(&bytes))
}
pub async fn listener(dir: &Path, relay: bool) -> Result<Endpoint> {
    let key = secret(dir)?;
    if !relay {
        // Retain the paired LAN/IPv6 destination across service restarts. This
        // high port is only a preference, never an identity or an access check.
        let public = key.public();
        let bytes = public.as_bytes();
        let port = 0xc000 | u16::from_be_bytes([bytes[0], bytes[1]]);
        let preferred = Endpoint::builder(presets::Minimal)
            .clear_ip_transports()
            .bind_addr((Ipv4Addr::UNSPECIFIED, port))?
            .bind_addr_with_opts(
                (Ipv6Addr::UNSPECIFIED, port),
                BindOpts::default().set_is_required(false),
            )?
            .secret_key(key.clone())
            .alpns(vec![ALPN.to_vec()])
            .bind()
            .await;
        if let Ok(ep) = preferred {
            return Ok(ep);
        }
    }
    // A busy port must not prevent the owner console from starting.
    ephemeral(key, relay).await
}
async fn ephemeral(key: SecretKey, relay: bool) -> Result<Endpoint> {
    let builder = if relay {
        Endpoint::builder(presets::N0)
    } else {
        Endpoint::builder(presets::Minimal)
    };
    Ok(builder
        .secret_key(key)
        .alpns(vec![ALPN.to_vec()])
        .bind()
        .await?)
}
#[derive(Clone, Copy)]
pub enum Route {
    Forward(SocketAddr),
    Direct { server: SocketAddr, fallback: bool },
}
/// The same token-free route is offered on pairing and on authenticated migration.
/// The direct candidate list never contains the broker. Optional forwarding
/// uses that same configured address in a separate connection.
pub fn direct_target(ep: &Endpoint, server: SocketAddr, fallback: bool) -> Value {
    let addresses = ep.addr();
    let mut to = EndpointAddr::new(ep.id());
    for ip in addresses
        .ip_addrs()
        .filter(|ip| {
            matches!(ip,
                SocketAddr::V4(v) if v.ip().is_private() && ip.ip()!=server.ip()
            )
        })
        .take(6)
        .chain(
            addresses
                .ip_addrs()
                .filter(|ip| {
                    matches!(ip,
                        SocketAddr::V6(v) if v.ip().octets()[0] & 0xe0 == 0x20
                    )
                })
                .take(3),
        )
    {
        to = to.with_ip_addr(*ip);
    }
    let mut target = serde_json::json!({"v":2, "to":to, "rendezvous":server, "relay":false});
    if fallback {
        target["fallback"] = Value::String("forward".into());
    }
    target
}
async fn route_request(host: &Arc<Host>, peer: &str, mut value: Value) -> Result<Value> {
    if value == serde_json::json!({"op":"catalog","destinations_only":true}) {
        return Ok(serde_json::json!({"destinations":host.ssh.destinations(&host.db,peer).await?}));
    }
    if let Some(id) = value.as_object_mut().and_then(|m| m.remove("destination")) {
        let id = id.as_str().ok_or_else(|| anyhow::anyhow!("BAD_FIELD"))?;
        if id != "local" {
            return host.ssh.forward(&host.db, peer, id, value).await;
        }
    }
    let op = decode(value).map_err(|_| anyhow::anyhow!("BAD_FIELD"))?;
    host.handle(peer, op).await
}

pub async fn listen(endpoint: Endpoint, host: Arc<Host>, pairing: Pairing, route: Option<Route>) {
    let slots = Arc::new(Semaphore::new(32));
    let requests = Arc::new(Semaphore::new(64));
    while let Some(incoming) = endpoint.accept().await {
        let Ok(slot) = slots.clone().try_acquire_owned() else {
            continue;
        };
        let ep = endpoint.clone();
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
                let ep = ep.clone();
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
                        let result = if matches!(
                            value["op"].as_str(),
                            Some("pair_claim" | "pair_poll" | "pair_withdraw")
                        ) {
                            let mut result = pairing.claim(&peer, &value).await;
                            if value["op"] == "pair_poll"
                                && let Ok(view) = &mut result
                                && view["approved"] == true
                                && let Ok(list) = host.ssh.destinations(&host.db, &peer).await
                                && (list[0]["id"] != "local" || list.get(1).is_some())
                            {
                                view["destinations"] = list;
                            }
                            result
                        } else {
                            let catalog = value["op"] == "catalog";
                            let mut result = route_request(&host, &peer, value).await;
                            if catalog && let Ok(view) = &mut result {
                                if view.get("destinations").is_none()
                                    && let Ok(list) = host.ssh.destinations(&host.db, &peer).await
                                {
                                    view["destinations"] = list;
                                }
                                match route {
                                    Some(Route::Direct { server, fallback }) => {
                                        view["direct_target"] = direct_target(&ep, server, fallback)
                                    }
                                    Some(Route::Forward(addr)) => {
                                        view["forward_target"] = Value::String(addr.to_string())
                                    }
                                    None => view["forward_target"] = Value::Null,
                                }
                            }
                            result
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
    let ep = ephemeral(secret(dir)?, relay).await?;
    let conn = ep.connect(addr, ALPN).await?;
    let (mut send, mut recv) = conn.open_bi().await?;
    send.write_all(&serde_json::to_vec(&op)?).await?;
    send.finish()?;
    let data = recv.read_to_end(MAX_REPLY).await?;
    conn.close(0u32.into(), b"done");
    ep.close().await;
    Ok(serde_json::from_slice(&data)?)
}
