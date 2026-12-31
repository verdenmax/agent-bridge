//! Guide: docs/components/clients.md
//! Same transport for Android, iOS, HarmonyOS and the Linux integration runner.
//! The OS shell supplies its own private key bytes, never web content.
use anyhow::{Context, Result, ensure};
use iroh::{Endpoint, EndpointAddr, SecretKey, TransportAddr, endpoint::presets};
use serde_json::{Value, json};
use std::{
    ffi::{CStr, CString, c_char},
    net::{Ipv4Addr, SocketAddr, SocketAddrV4},
    sync::OnceLock,
    time::Duration,
};
use tokio::{runtime::Runtime, sync::Mutex, time::timeout};

const ALPN: &[u8] = b"agent-bridge/1";
#[cfg(feature = "harmony")]
mod harmony;
mod routes;
static RT: OnceLock<Runtime> = OnceLock::new();
static ENDPOINT: Mutex<Option<(bool, Endpoint)>> = Mutex::const_new(None);
async fn endpoint(key: SecretKey, relay: bool) -> Result<Endpoint> {
    let mut slot = ENDPOINT.lock().await;
    if let Some((mode, ep)) = &*slot
        && *mode == relay
        && ep.id() == key.public()
    {
        return Ok(ep.clone());
    }
    let b = if relay {
        Endpoint::builder(presets::N0)
    } else {
        Endpoint::builder(presets::Minimal)
    };
    let ep = b.secret_key(key).bind().await?;
    *slot = Some((relay, ep.clone()));
    Ok(ep)
}
// Strict direct dialing never places the broker in the QUIC candidate list.
fn candidate(server: SocketAddrV4, bytes: &[u8]) -> Result<SocketAddr> {
    let ip = Ipv4Addr::new(bytes[0], bytes[1], bytes[2], bytes[3]);
    let port = u16::from_be_bytes([bytes[4], bytes[5]]);
    let peer = SocketAddr::from((ip, port));
    ensure!(
        port >= 1024
            && !ip.is_unspecified()
            && !ip.is_multicast()
            && !ip.is_broadcast()
            && (if server.ip().is_loopback() {
                ip.is_loopback() && peer != SocketAddr::V4(server)
            } else {
                !ip.is_loopback() && !ip.is_link_local() && !ip.is_private() && ip != *server.ip()
            }),
        "BAD_ROUTE"
    );
    Ok(peer)
}
async fn punch(server: SocketAddrV4, host: iroh::EndpointId) -> Result<(SocketAddr, SocketAddr)> {
    let udp = tokio::net::UdpSocket::bind("0.0.0.0:0").await?;
    let random = SecretKey::generate().public();
    let nonce = &random.as_bytes()[..16];
    let mut probe = [0u8; 36];
    probe[..4].copy_from_slice(b"ABQ2");
    probe[4..20].copy_from_slice(nonce);
    probe[20..].copy_from_slice(&host.as_bytes()[..16]);
    let mut buf = [0u8; 64];
    let server_addr = SocketAddr::V4(server);
    let mut destination = server_addr;
    let mut len = probe.len();
    let mut reflected = false;
    let cutoff = tokio::time::Instant::now() + Duration::from_secs(6);
    let mut tick = tokio::time::interval(Duration::from_millis(300));
    loop {
        let (n, from) = tokio::select! {
            _ = tick.tick() => {
                udp.send_to(&probe[..len], destination).await?;
                continue;
            }
            received = udp.recv_from(&mut buf) => received?,
            _ = tokio::time::sleep_until(cutoff) => anyhow::bail!(
                if destination != server_addr { "NO_PEER_REPLY" }
                else if &probe[..4] == b"ABR2" { "NO_CANDIDATE" }
                else { "NO_COORDINATOR" }
            ),
        };
        if n < 20 || &buf[4..20] != nonce {
            continue;
        }
        if destination != server_addr {
            if n != 20 || from.ip() != destination.ip() || from.port() < 1024 || from == server_addr
            {
                continue;
            }
            // One NAT may assign different ports for the broker and for the peer.
            // Confirm the observed port with a direct challenge before handing off.
            if !reflected && from != destination && &buf[..4] == b"ABP2" {
                destination = from;
                reflected = true;
                udp.send_to(&probe[..len], destination).await?;
            } else if from == destination && &buf[..4] == b"ABA2" {
                return Ok((udp.local_addr()?, from));
            }
            continue;
        }
        if from != server_addr {
            continue;
        }
        match (&buf[..4], n) {
            (b"ABC2", 36) => {
                probe[..4].copy_from_slice(b"ABR2");
                probe[20..].copy_from_slice(&buf[20..36]);
            }
            (b"ABD2", 26) if &probe[..4] == b"ABR2" => {
                destination = candidate(server, &buf[20..26])?;
                probe[..4].copy_from_slice(b"ABP2");
                len = 20;
            }
            _ => continue,
        }
        udp.send_to(&probe[..len], destination).await?;
    }
}
async fn direct(
    key: SecretKey,
    addr: EndpointAddr,
    server: SocketAddrV4,
) -> Result<(Endpoint, iroh::endpoint::Connection)> {
    let id = addr.id;
    if addr.is_empty() {
        return punched(key, id, server).await;
    }
    // Give LAN/IPv6 a head start, but don't discard a viable IPv6 path
    // just because the first QUIC flight took more than one RTT.
    let local = async {
        let ep = Endpoint::builder(presets::Minimal)
            .secret_key(key.clone())
            .bind()
            .await?;
        let conn = timeout(Duration::from_secs(5), ep.connect(addr, ALPN)).await??;
        Ok::<_, anyhow::Error>((ep, conn))
    };
    tokio::pin!(local);
    tokio::select! {
        result = &mut local => return match result {
            Ok(v) => Ok(v),
            Err(_) => punched(key.clone(), id, server).await,
        },
        _ = tokio::time::sleep(Duration::from_millis(200)) => {}
    }
    let public = punched(key.clone(), id, server);
    tokio::pin!(public);
    tokio::select! {
        result = &mut local => match result { Ok(v) => Ok(v), Err(_) => public.await },
        result = &mut public => match result {
            Ok(v) => Ok(v),
            Err(e) => local.await.map_err(|_| e),
        },
    }
}

async fn punched(
    key: SecretKey,
    id: iroh::EndpointId,
    server: SocketAddrV4,
) -> Result<(Endpoint, iroh::endpoint::Connection)> {
    let (local, peer) = punch(server, id).await?;
    // Reuse the punched UDP port. A bind race fails this attempt, never the route policy.
    let ep = Endpoint::builder(presets::Minimal)
        .clear_ip_transports()
        .bind_addr(local)?
        .secret_key(key)
        .bind()
        .await?;
    let conn = timeout(
        Duration::from_secs(5),
        ep.connect(EndpointAddr::new(id).with_ip_addr(peer), ALPN),
    )
    .await
    .context("QUIC_TIMEOUT")?
    .context("QUIC_FAILED")?;
    Ok((ep, conn))
}
// Report the selected QUIC route, not merely the policy in the saved QR.
// In particular a legacy forwarded UDP target is also an IP path to Iroh.
fn connection_path(
    conn: &iroh::endpoint::Connection,
    strict: bool,
    catalog: &Value,
) -> Option<&'static str> {
    let paths = conn.paths();
    let path = paths.iter().find(|p| p.is_selected())?;
    if path.is_relay() {
        return Some("relay");
    }
    let TransportAddr::Ip(addr) = path.remote_addr() else {
        return None;
    };
    if !strict {
        // Old hosts omitted route evidence. A private IP can itself be a forwarder.
        let forward = catalog
            .get("forward_target")
            .or_else(|| catalog["direct_target"].get("rendezvous"))?;
        if forward == &addr.to_string() {
            return Some("forward");
        }
    }
    match addr {
        SocketAddr::V4(v) if v.ip().is_private() => Some("lan"),
        SocketAddr::V6(_) if strict => Some("ipv6"),
        _ if strict => Some("p2p"),
        _ => None,
    }
}

enum Route {
    Standard,
    Direct(SocketAddrV4),
    Hosted(bridge_relay_client::Profile),
}

fn target_address(target: &Value) -> Result<(EndpointAddr, Route)> {
    if matches!(target["v"].as_u64(), Some(3 | 4)) {
        let profile = bridge_relay_client::Profile::from_target(target)?;
        let addr: EndpointAddr =
            serde_json::from_value(target["to"].clone()).context("BAD_TICKET")?;
        ensure!(
            target["relay"] == false
                && target.get("rendezvous").is_none()
                && target.get("fallback").is_none()
                && addr.addrs.len() <= 5
                && addr.addrs.iter().all(|a| a.is_ip())
                && addr.ip_addrs().all(|a| a.port() != 0
                    && match a {
                        SocketAddr::V4(s) => s.ip().is_private(),
                        SocketAddr::V6(s) => s.ip().octets()[0] & 0xe0 == 0x20,
                    }),
            "BAD_TICKET"
        );
        return Ok((addr.with_relay_url(profile.url()?), Route::Hosted(profile)));
    }
    ensure!(target.get("service").is_none(), "BAD_TICKET");
    let strict = target["v"] == 2;
    ensure!(target["v"] == 1 || strict, "BAD_TICKET");
    let addr: EndpointAddr = serde_json::from_value(target["to"].clone()).context("BAD_TICKET")?;
    let relay = target["relay"].as_bool().context("BAD_TICKET")?;
    ensure!(
        addr.addrs.len() <= 32
            && addr
                .addrs
                .iter()
                .all(|a| a.is_ip() || (relay && a.is_relay()))
            && addr.relay_urls().all(|u| u.scheme() == "https"),
        "BAD_TICKET"
    );
    let server = if strict {
        let server = target["rendezvous"]
            .as_str()
            .and_then(|s| s.parse::<SocketAddrV4>().ok())
            .context("BAD_TICKET")?;
        ensure!(
            !relay
                && !server.ip().is_unspecified()
                && !server.ip().is_multicast()
                && !server.ip().is_broadcast()
                && server.port() != 0
                && addr.ip_addrs().all(|a| a.port() != 0
                    && match a {
                        SocketAddr::V4(s) => s.ip().is_private() && s.ip() != server.ip(),
                        SocketAddr::V6(s) => s.ip().octets()[0] & 0xe0 == 0x20,
                    }),
            "BAD_TICKET"
        );
        Route::Direct(server)
    } else {
        Route::Standard
    };
    Ok((addr, server))
}

async fn call(key: SecretKey, raw: &[u8]) -> Result<Value> {
    ensure!(raw.len() <= 96 * 1024, "BAD_FRAME");
    let req: Value = serde_json::from_slice(raw)?;
    if req["action"] == "identity" {
        return Ok(json!({"ok":true,"data":key.public().to_string()}));
    }
    if req["action"] == "disconnect" {
        routes::disconnect().await;
        return Ok(json!({"ok":true,"data":true}));
    }
    ensure!(req["action"] == "rpc", "BAD_FRAME");
    // Include hosted admission and usage requests in the same cancellation scope
    // as the host dial. A late relay reply must not start a new host request.
    routes::dispatch(key, req).await
}

async fn rpc(key: SecretKey, req: &Value) -> Result<Value> {
    let target = &req["target"];
    let (addr, route) = target_address(target)?;
    let mut clean = req["body"].clone();
    if let Route::Hosted(relay) = &route {
        if clean["op"] == "pair_claim" {
            let token = clean
                .as_object_mut()
                .and_then(|m| m.remove("entry"))
                .context("BAD_TICKET")?;
            relay
                .request(&key, json!({"op":"claim","host":addr.id,"token":token}))
                .await?;
        } else if clean["op"] == "relay_usage" {
            return Ok(json!({"ok":true,"data":relay.request(&key,json!({"op":"usage"})).await?}));
        }
    }
    let body = &clean;
    ensure!(
        matches!(
            body["op"].as_str(),
            Some(
                "pair_claim"
                    | "pair_poll"
                    | "pair_withdraw"
                    | "list"
                    | "catalog"
                    | "quota"
                    | "pin"
                    | "configure"
                    | "create"
                    | "library"
                    | "outline"
                    | "around"
                    | "transcript"
                    | "tool_detail"
                    | "resolve"
                    | "control"
                    | "alerts"
                    | "stream"
                    | "upload"
                    | "file_roots"
                    | "files"
                    | "read_file"
                    | "file_chunk"
                    | "attachment"
                    | "watch"
                    | "history"
                    | "models"
                    | "status"
                    | "send"
                    | "steer"
                    | "redirect"
                    | "interrupt"
            )
        ),
        "DENIED"
    );
    let data = serde_json::to_vec(body)?;
    ensure!(data.len() <= 64 * 1024, "BAD_FRAME");
    routes::request(key, target, addr, route, body, &data).await
}
fn process(seed: &[u8], raw: &[u8]) -> String {
    let run = || -> Result<Value> {
        let key = SecretKey::from_bytes(seed.try_into()?);
        let rt = RT.get_or_init(|| {
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
                .expect("runtime")
        });
        rt.block_on(async { timeout(Duration::from_secs(35), call(key, raw)).await? })
    };
    let result = std::panic::catch_unwind(run).unwrap_or_else(|_| Err(anyhow::anyhow!("OFFLINE")));
    result
        .unwrap_or_else(|e| {
            let message = e.to_string();
            let code = match message.as_str() {
                "RELAY_CONNECT" | "RELAY_OFFLINE" | "DEVICE_LIMIT" | "ALREADY_JOINED"
                | "CLAIMED" | "BAD_TICKET" | "BAD_FRAME" | "DENIED" | "DIRECT_FAILED" => {
                    message.as_str()
                }
                _ => "OFFLINE",
            };
            json!({"ok":false,"error":code})
        })
        .to_string()
}

/// Returns UTF-8 JSON. Call from a background queue.
///
/// # Safety
/// seed points to 32 bytes and raw to a NUL-terminated UTF-8 buffer, both valid until return.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ab_call(seed: *const u8, raw: *const c_char) -> *mut c_char {
    if seed.is_null() || raw.is_null() {
        return std::ptr::null_mut();
    }
    let out = unsafe {
        process(
            std::slice::from_raw_parts(seed, 32),
            CStr::from_ptr(raw).to_bytes(),
        )
    };
    CString::new(out).unwrap().into_raw()
}
/// # Safety
/// Pass a result of ab_call exactly once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ab_free(output: *mut c_char) {
    if !output.is_null() {
        drop(unsafe { CString::from_raw(output) })
    }
}

#[cfg(target_os = "android")]
mod android {
    use jni::{
        EnvUnowned,
        errors::ThrowRuntimeExAndDefault,
        jni_mangle,
        objects::{JByteArray, JClass, JObject},
    };

    #[jni_mangle("app.agentbridge.MainActivity")]
    pub fn init<'a>(mut env: EnvUnowned<'a>, _: JClass<'a>, ctx: JObject<'a>) {
        static DNS: std::sync::Once = std::sync::Once::new();
        env.with_env(|env| {
            let vm = env.get_java_vm()?;
            let application = env.new_global_ref(&ctx)?;
            // Iroh's Android resolver needs a live application reference until process exit.
            // The activity may be recreated. Publish exactly one process-wide global ref.
            DNS.call_once(|| unsafe {
                iroh::dns::install_android_jni_context(
                    vm.get_raw().cast(),
                    application.into_raw().cast(),
                )
            });
            rustls_platform_verifier::android::init_with_env(env, ctx)
        })
        .resolve::<ThrowRuntimeExAndDefault>()
    }

    #[jni_mangle("app.agentbridge.MainActivity")]
    pub fn transport<'a>(
        mut env: EnvUnowned<'a>,
        _: JClass<'a>,
        seed: JByteArray<'a>,
        raw: JByteArray<'a>,
    ) -> JByteArray<'a> {
        env.with_env(|env| {
            let bytes = env.convert_byte_array(&seed)?;
            let input = env.convert_byte_array(&raw)?;
            env.byte_array_from_slice(super::process(&bytes, &input).as_bytes())
        })
        .resolve::<ThrowRuntimeExAndDefault>()
    }
}
