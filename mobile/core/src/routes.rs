//! Guide: docs/components/clients.md
//! One owner per route. Each RPC keeps its link alive until its own stream finishes.
use super::{ALPN, Route, direct, endpoint};
use anyhow::{Context, Result, ensure};
use iroh::{
    Endpoint, EndpointAddr, SecretKey,
    endpoint::{Connection, presets},
};
use serde_json::{Value, json};
use std::{
    net::SocketAddrV4,
    sync::{Arc, LazyLock, Weak},
    time::Duration,
};
use tokio::{
    sync::{Mutex, Semaphore, watch},
    task::JoinSet,
    time::{Instant, sleep, timeout, timeout_at},
};

// A switch must interrupt the old host's outstanding reads, even when several
// are queued for the same unreachable endpoint. A write is never replayed.
static RESET: LazyLock<watch::Sender<()>> = LazyLock::new(|| watch::channel(()).0);
static SHARED: Mutex<Option<Shared>> = Mutex::const_new(None);
// Serialize only cold dials. A probe never takes the dial lock.
static DIAL: Mutex<u64> = Mutex::const_new(0);
// Only an unshared alerts read may give up the cold-dial lock. Register the
// foreground waiter first so a same-host retry queues behind it.
static FOREGROUND: LazyLock<watch::Sender<()>> = LazyLock::new(|| watch::channel(()).0);

#[derive(Clone, Copy, PartialEq)]
enum Path {
    Legacy,
    Direct,
    Forward,
}

#[derive(Clone, Copy, PartialEq)]
enum Wait {
    Normal,
    Progress,
    VerifyPath,
}

struct Link {
    conn: Connection,
    _endpoint: Endpoint,
    path: Path,
    probe: std::sync::Mutex<Option<&'static str>>,
    streams: Semaphore,
    polls: Semaphore,
}
impl Link {
    fn new(endpoint: Endpoint, conn: Connection, path: Path) -> Self {
        Self {
            conn,
            _endpoint: endpoint,
            path,
            probe: Default::default(),
            // Match net::listen. Polls acquire their smaller budget first so
            // queued observers cannot occupy the slots for user commands.
            streams: Semaphore::new(10),
            polls: Semaphore::new(5),
        }
    }

    async fn connect(ep: Endpoint, addr: &EndpointAddr, path: Path) -> Result<Self> {
        let conn = timeout(Duration::from_secs(12), ep.connect(addr.clone(), ALPN)).await??;
        Ok(Self::new(ep, conn, path))
    }

    async fn exchange(&self, bytes: &[u8], wait: Wait) -> Result<Value> {
        const MAX_REPLY: usize = 4 * 1024 * 1024;
        const IDLE: Duration = Duration::from_secs(6);
        // Waiting locally is not evidence of network failure. Start the
        // route timeout only once the request has a stream slot.
        let _slot = self.streams.acquire().await?;
        let start = async {
            let (mut send, recv) = self.conn.open_bi().await?;
            send.write_all(bytes).await?;
            send.finish()?;
            Ok::<_, anyhow::Error>((send, recv))
        };
        let reply = if wait != Wait::Normal {
            // A slow download is healthy while this stream keeps advancing.
            // Keep partial bytes private until a complete response arrives.
            let (send, mut recv) = timeout(IDLE, start).await.context("OFFLINE")??;
            let mut reply = Vec::new();
            if wait == Wait::VerifyPath {
                // A socket may outlive its network when the phone wakes.
                // An ACK proves delivery even while the host is enumerating
                // tasks. Never delay a response just to wait for its ACK.
                tokio::select! {
                    part = recv.read_chunk(MAX_REPLY) => {
                        let Some(part) = part? else { anyhow::bail!("BAD_FRAME") };
                        reply.extend_from_slice(&part);
                    }
                    ack = timeout(Duration::from_millis(1200), send.stopped()) => {
                        ensure!(ack.context("OFFLINE")??.is_none(), "OFFLINE");
                    }
                }
            }
            while let Some(part) = timeout(IDLE, recv.read_chunk(MAX_REPLY))
                .await
                .context("OFFLINE")??
            {
                ensure!(part.len() <= MAX_REPLY - reply.len(), "BAD_FRAME");
                reply.extend_from_slice(&part);
            }
            reply
        } else {
            start.await?.1.read_to_end(MAX_REPLY).await?
        };
        Ok(serde_json::from_slice(&reply)?)
    }

    // Validate the gateway, independent of the selected execution machine.
    // Older gateways only understand scope_only. A destination-only grant
    // can read its own device list even when every SSH worker is offline.
    async fn route_info(&self) -> Result<Value> {
        let view = self
            .exchange(br#"{"op":"catalog","scope_only":true}"#, Wait::Normal)
            .await?;
        if view["ok"] == false && view["error"] == "DESTINATION_REQUIRED" {
            return self
                .exchange(
                    br#"{"op":"catalog","destinations_only":true}"#,
                    Wait::Normal,
                )
                .await;
        }
        Ok(view)
    }
}

struct Shared {
    local: iroh::EndpointId,
    target: Value,
    link: Arc<Link>,
    // Dropping the slot cancels its one recovery loop, including a pending dial.
    _recovery: JoinSet<()>,
}

pub(super) async fn disconnect() {
    RESET.send_replace(());
    let mut generation = DIAL.lock().await;
    *generation = generation.wrapping_add(1);
    SHARED.lock().await.take();
    if let Some((_, ep)) = super::ENDPOINT.lock().await.take() {
        ep.close().await;
    }
}

#[derive(Clone)]
struct Pair {
    key: SecretKey,
    addr: EndpointAddr,
    server: SocketAddrV4,
}

impl Pair {
    async fn direct(&self) -> Result<Link> {
        let (ep, conn) = direct(self.key.clone(), self.addr.clone(), self.server).await?;
        Ok(Link::new(ep, conn, Path::Direct))
    }

    async fn forwarded(&self) -> Result<Link> {
        // Pin the same host identity and the single advertised coordinator.
        // A new Minimal endpoint cannot inherit a direct path or use N0.
        let ep = Endpoint::builder(presets::Minimal)
            .secret_key(self.key.clone())
            .bind()
            .await?;
        let target = EndpointAddr::new(self.addr.id).with_ip_addr(self.server.into());
        let conn = timeout(Duration::from_secs(8), ep.connect(target, ALPN)).await??;
        Ok(Link::new(ep, conn, Path::Forward))
    }

    async fn automatic(&self) -> Result<Link> {
        // Race handshakes only. The winner alone receives the caller's request.
        let direct = self.direct();
        tokio::pin!(direct);
        tokio::select! {
            result = &mut direct => return match result {
                Ok(link) => Ok(link),
                Err(_) => self.forwarded().await,
            },
            _ = sleep(Duration::from_millis(400)) => {}
        }
        let forward = self.forwarded();
        tokio::pin!(forward);
        tokio::select! {
            biased;
            result = &mut direct => match result { Ok(link) => Ok(link), Err(_) => forward.await },
            result = &mut forward => match result { Ok(link) => Ok(link), Err(_) => direct.await },
        }
    }

    async fn recover(mut self, original: Weak<Link>) {
        let mut delay = 2;
        let mut refresh = true;
        let note = |stage| {
            if let Some(link) = original.upgrade() {
                *link.probe.lock().unwrap() = Some(stage);
            }
        };
        loop {
            sleep(Duration::from_secs(delay)).await;
            if original
                .upgrade()
                .is_none_or(|link| link.conn.close_reason().is_some())
            {
                return;
            }
            delay = (delay * 2).min(30);
            // The saved QR can predate a home network or IPv6 prefix change.
            // Refresh candidates only through an authenticated connection to the
            // same host. Never adopt a new coordinator, relay policy or identity.
            if refresh && let Some(current) = original.upgrade() {
                let ask = current.route_info();
                if let Ok(Ok(view)) = timeout(Duration::from_secs(3), ask).await
                    && view["ok"] == true
                    && let Ok((addr, Route::Direct(server))) =
                        super::target_address(&view["data"]["direct_target"])
                    && server == self.server
                    && addr.id == self.addr.id
                {
                    self.addr = addr;
                    refresh = false;
                }
            }
            let next = match self.direct().await {
                Ok(next) => next,
                Err(e) => {
                    note(match e.to_string().as_str() {
                        "NO_COORDINATOR" => "coordinator",
                        "NO_CANDIDATE" => "candidate",
                        "NO_PEER_REPLY" => "peer",
                        "BAD_ROUTE" => "route",
                        "QUIC_FAILED" | "QUIC_TIMEOUT" => "handshake",
                        _ => "network",
                    });
                    continue;
                }
            };
            // A handshake alone says nothing about the current grant or the response path.
            let check = next.route_info();
            let Ok(Ok(reply)) = timeout(Duration::from_secs(4), check).await else {
                note("validation");
                continue;
            };
            if reply["ok"] != true || reply["multiplex"] != true {
                note("validation");
                continue;
            }
            let mut pool = SHARED.lock().await;
            if let Some(slot) = pool.as_mut()
                && original.ptr_eq(&Arc::downgrade(&slot.link))
            {
                slot.link = Arc::new(next);
            }
            return;
        }
    }
}

async fn evict(link: &Arc<Link>) {
    let mut pool = SHARED.lock().await;
    if pool.as_ref().is_some_and(|s| Arc::ptr_eq(&s.link, link)) {
        pool.take();
    }
}

pub(super) async fn dispatch(key: SecretKey, request: Value) -> Result<Value> {
    // Native callers can have a 512 KiB stack. Poll the network future on a
    // Rust worker instead. Subscribe before scheduling, and abort the task
    // on timeout rather than leaving a detached write behind.
    let mut reset = RESET.subscribe();
    let mut work = JoinSet::new();
    work.spawn(async move {
        tokio::select! {
            biased;
            _ = reset.changed() => anyhow::bail!("OFFLINE"),
            result = Box::pin(super::rpc(key, &request)) => result,
        }
    });
    work.join_next().await.context("OFFLINE")??
}

pub(super) async fn request(
    key: SecretKey,
    target: &Value,
    addr: EndpointAddr,
    route: Route,
    body: &Value,
    bytes: &[u8],
) -> Result<Value> {
    let local = key.public();
    let auto = target.get("fallback").is_some();
    ensure!(
        !auto || (matches!(route, Route::Direct(_)) && target["fallback"] == "forward"),
        "BAD_TICKET"
    );
    let pair = |server| Pair {
        key: key.clone(),
        addr: addr.clone(),
        server,
    };
    // Only explicitly read-only requests can be replayed after transport loss.
    let read = matches!(
        body["op"].as_str(),
        Some(
            "list"
                | "catalog"
                | "quota"
                | "watch"
                | "history"
                | "library"
                | "outline"
                | "around"
                | "transcript"
                | "tool_detail"
                | "models"
                | "status"
                | "file_roots"
                | "files"
                | "read_file"
                | "file_chunk"
                | "attachment"
                | "alerts"
                | "pair_poll"
        )
    );
    // Match the host's read paths. Watching a saved transcript can include
    // directory verification and replay, not just a short live poll.
    let history = body["session"]
        .as_str()
        .is_some_and(|id| id.starts_with("log-"));
    let wait = match body["op"].as_str() {
        _ if !auto => Wait::Normal,
        Some("list") => Wait::VerifyPath,
        Some("catalog") if body["scope_only"] == true || body["destinations_only"] == true => {
            Wait::VerifyPath
        }
        Some("file_chunk" | "attachment" | "read_file") => Wait::Progress,
        Some("watch") if !history => Wait::Progress,
        _ => Wait::Normal,
    };
    let mut retry = None;
    let alerts = body["op"] == "alerts";
    // Allow one full twelve-second alerts poll ahead of us, but don't open
    // another stream just as queued calls hit the 35-second RPC deadline.
    let poll_deadline = (body["since"].is_string()
        && matches!(body["op"].as_str(), Some("watch" | "stream" | "alerts")))
    .then(|| Instant::now() + Duration::from_secs(15));
    let mut yielded = false;
    loop {
        let mut foreground = FOREGROUND.subscribe();
        let waiting = DIAL.lock();
        tokio::pin!(waiting);
        let lock = tokio::select! {
            biased;
            lock = &mut waiting => lock,
            _ = tokio::task::yield_now(), if !alerts => {
                FOREGROUND.send_replace(());
                waiting.await
            }
        };
        let generation = *lock;
        let mut guard = Some(lock);
        let warm = SHARED
            .lock()
            .await
            .as_ref()
            .filter(|s| {
                s.local == local && &s.target == target && s.link.conn.close_reason().is_none()
            })
            .map(|s| s.link.clone());
        let reused = warm.is_some();
        // A yielded poll may only join the exact link established by the
        // waiting caller. Never let it redial or replace a different route.
        ensure!(!yielded || reused, "OFFLINE");
        let exchange = async {
            let link = match warm {
                Some(link) => {
                    guard.take();
                    link
                }
                None => {
                    // An old read may outlive a disconnect or a change of target.
                    // It must never reinstall the previous route.
                    if let Some((previous, _)) = retry {
                        ensure!(previous == generation, "OFFLINE");
                    }
                    let link = match &route {
                        Route::Direct(server) => {
                            let p = pair(*server);
                            if matches!(retry, Some((_, Path::Direct))) {
                                p.forwarded().await?
                            } else if auto {
                                p.automatic().await?
                            } else {
                                p.direct().await.context("DIRECT_FAILED")?
                            }
                        }
                        Route::Hosted(relay) => {
                            let ep = relay.endpoint(key.clone(), vec![]).await?;
                            Link::connect(ep, &addr, Path::Direct).await?
                        }
                        Route::Standard => {
                            let ep = endpoint(key.clone(), target["relay"] == true).await?;
                            Link::connect(ep, &addr, Path::Legacy).await?
                        }
                    };
                    Arc::new(link)
                }
            };
            let response = {
                let _permit = if let Some(deadline) = poll_deadline {
                    Some(timeout_at(deadline, link.polls.acquire()).await??)
                } else {
                    None
                };
                link.exchange(bytes, wait).await
            };
            Ok::<_, anyhow::Error>((link, response))
        };
        // Do not let a stale PC's dial or the first twelve-second approval
        // poll hold up pairing, foreground refreshes or a user command.
        let (link, response) = tokio::select! {
            biased;
            _ = foreground.changed(), if alerts && !reused => {
                yielded = true;
                continue;
            }
            result = exchange => result?,
        };
        let mut result = match response {
            Ok(result) => result,
            Err(err) => {
                evict(&link).await;
                if auto && read && retry.is_none() {
                    retry = Some((generation, link.path));
                    continue;
                }
                return Err(err);
            }
        };
        if body["op"] == "catalog" && result["ok"] == true && result["data"].is_object() {
            let path = match link.path {
                Path::Forward => Some("forward"),
                _ => super::connection_path(&link.conn, link.path == Path::Direct, &result["data"]),
            };
            result["data"]["connection_path"] = json!(path);
            if let Some(reason) = *link.probe.lock().unwrap() {
                result["data"]["direct_probe"] = json!(reason);
            }
        }
        if let Some(mut lock) = guard {
            if result["multiplex"] == true && result["ok"] == true {
                let mut pool = SHARED.lock().await;
                let mut recovery = JoinSet::new();
                if link.path == Path::Forward
                    && let Route::Direct(server) = route
                {
                    recovery.spawn(pair(server).recover(Arc::downgrade(&link)));
                }
                *lock = generation.wrapping_add(1);
                *pool = Some(Shared {
                    local,
                    target: target.clone(),
                    link,
                    _recovery: recovery,
                });
            } else {
                link.conn.close(0u32.into(), b"done");
            }
        }
        result["reused"] = json!(reused);
        return Ok(result);
    }
}
