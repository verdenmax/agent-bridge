//! Guide: docs/components/clients.md
//! Loopback console. Browser authority and the one-use device ticket are unrelated.
mod updates;

use crate::{host::Host, net::Route, reply, wire::*};
use anyhow::{Context, Result, bail, ensure};
use http_body_util::{BodyExt, Full, Limited};
use hyper::{
    Method, Request, Response,
    body::{Bytes, Incoming},
    server::conn::http1,
    service::service_fn,
};
use hyper_util::rt::TokioIo;
use iroh::Endpoint;
use qrcode::{Color, QrCode};
use serde_json::{Value, json};
use std::{convert::Infallible, sync::Arc};
use tokio::{
    net::TcpListener,
    sync::Mutex,
    time::{Duration, Instant, timeout},
};
use uuid::Uuid;

#[derive(PartialEq)]
enum TicketPhase {
    Open,
    Confirming,
    Withdrawn,
}
struct Ticket {
    destinations: Vec<String>,
    entry: Option<String>,
    token: String,
    expires: Instant,
    session: Option<String>,
    phase: TicketPhase,
    claim: Option<(String, String)>,
}
// A new QR supersedes only an unconfirmed ticket. A phone may still be
// polling a completed grant. These receipts never authorize any operation.
struct PairReceipt {
    token: String,
    peer: String,
    relay_synced: Option<bool>,
    expires: Instant,
}
#[derive(Default)]
struct PairState {
    pending: Option<Ticket>,
    receipts: Vec<PairReceipt>,
}
impl PairState {
    fn receipt(&mut self, token: &Value) -> Option<&PairReceipt> {
        let now = Instant::now();
        self.receipts.retain(|r| r.expires > now);
        self.receipts.iter().find(|r| *token == r.token)
    }
}
#[derive(Default, Clone)]
pub struct Pairing(Arc<Mutex<PairState>>);
impl Pairing {
    async fn issue(
        &self,
        session: Option<String>,
        entry: Option<String>,
        devices: &Value,
    ) -> String {
        let token = Uuid::new_v4().simple().to_string();
        self.0.lock().await.pending = Some(Ticket {
            entry,
            destinations: devices
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|row| row["id"].as_str().map(str::to_owned))
                .collect(),
            token: token.clone(),
            expires: Instant::now() + Duration::from_secs(120),
            session,
            phase: TicketPhase::Open,
            claim: None,
        });
        token
    }
    async fn entry(&self) -> Option<String> {
        self.0.lock().await.pending.as_ref()?.entry.clone()
    }
    async fn finish(&self, token: &Value, grant: Option<&Value>) {
        let mut state = self.0.lock().await;
        if state.pending.as_ref().is_none_or(|t| *token != t.token) {
            return;
        }
        if let Some(Ticket {
            token,
            claim: Some((peer, _)),
            ..
        }) = state.pending.take()
            && let Some(grant) = grant
        {
            let now = Instant::now();
            state.receipts.retain(|r| r.expires > now && r.peer != peer);
            const MAX_RECEIPTS: usize = 32;
            state.receipts.truncate(MAX_RECEIPTS - 1);
            state.receipts.insert(
                0,
                PairReceipt {
                    token,
                    peer,
                    relay_synced: grant["relay_synced"].as_bool(),
                    // Cover the phone's 125 s polling window plus a delayed response.
                    // The one-use ticket and the grant have independent deadlines.
                    expires: now + Duration::from_secs(150),
                },
            );
        }
    }
    pub async fn claim(&self, peer: &str, v: &Value) -> Result<Value> {
        ensure!(
            v.as_object().is_some_and(|o| o.len() == 2)
                && matches!(
                    v["op"].as_str(),
                    Some("pair_claim" | "pair_poll" | "pair_withdraw")
                ),
            "BAD_FIELD"
        );
        let mut lock = self.0.lock().await;
        if let Some(receipt) = lock.receipt(&v["token"]) {
            ensure!(v["op"] != "pair_claim", "CLAIMED");
            ensure!(receipt.peer == peer, "DENIED");
            return Ok(json!({"approved":true}));
        }
        let t = lock.pending.as_mut().context("EXPIRED")?;
        ensure!(
            t.expires > Instant::now() && v["token"] == t.token,
            "EXPIRED"
        );
        if v["op"] != "pair_claim" {
            ensure!(t.claim.as_ref().is_some_and(|(p, _)| p == peer), "DENIED");
            if v["op"] == "pair_withdraw" {
                // The first transition under this lock wins. A phone can
                // withdraw its own request, never undo a committed grant.
                ensure!(t.phase != TicketPhase::Confirming, "CLAIMED");
                t.phase = TicketPhase::Withdrawn;
                return Ok(json!({"withdrawn":true}));
            }
            ensure!(t.phase != TicketPhase::Withdrawn, "EXPIRED");
            return Ok(json!({"approved":false}));
        }
        ensure!(t.claim.is_none(), "CLAIMED");
        let code = format!("{:06}", Uuid::new_v4().as_u128() % 1_000_000);
        t.claim = Some((peer.to_owned(), code.clone()));
        Ok(json!({"code":code}))
    }
    async fn owner(&self, v: &Value) -> Result<Value> {
        let mut lock = self.0.lock().await;
        if let Some(receipt) = lock.receipt(&v["token"]) {
            ensure!(v["op"] == "pair_check", "CLAIMED");
            let mut result = json!({"peer":receipt.peer,"approved":true});
            if let Some(synced) = receipt.relay_synced {
                result["relay_synced"] = json!(synced);
            }
            return Ok(result);
        }
        let t = lock.pending.as_mut().context("EXPIRED")?;
        ensure!(t.phase != TicketPhase::Confirming, "CLAIMED");
        ensure!(
            t.expires > Instant::now() && v["token"] == t.token,
            "EXPIRED"
        );
        match v["op"].as_str() {
            Some("pair_check") if t.phase == TicketPhase::Withdrawn => {
                Ok(json!({"withdrawn":true}))
            }
            Some("pair_check") => Ok(match &t.claim {
                Some((peer, code)) => json!({"peer":peer,"code":code}),
                None => json!({}),
            }),
            Some("pair_cancel") => {
                lock.pending.take();
                Ok(json!({}))
            }
            Some("pair_confirm") => {
                ensure!(t.phase != TicketPhase::Withdrawn, "EXPIRED");
                let (peer, _) = t.claim.as_ref().context("NOT_CLAIMED")?;
                // No ambient workspace grants. The owner must opt in at both stages.
                ensure!(
                    v["peer"] == *peer && v["session"] == json!(t.session),
                    "MISMATCH"
                );
                ensure!(t.session.is_some() || v["workspace"] == true, "BAD_GRANT");
                if let Some(ids) = v["destinations"].as_array() {
                    ensure!(
                        ids.iter()
                            .all(|id| t.destinations.iter().any(|allowed| id == allowed)),
                        "BAD_GRANT"
                    );
                }
                let explicit = v["machine"] == true || v["project"].is_string();
                ensure!(!explicit || v["workspace"] == true, "BAD_GRANT");
                let target = json!({"op":"grant","peer":peer,"session": if explicit {None} else {t.session.as_ref()},
                    "project": v["project"],"machine":v.get("machine").cloned().unwrap_or(json!(false)),
                    "persistent":v.get("persistent").cloned().unwrap_or(json!(false)), "files":v.get("files").cloned().unwrap_or(json!(false)),"workspace":v.get("workspace").cloned().unwrap_or(json!(false)), "decide":v.get("decide").cloned().unwrap_or(json!(false)), "write":v["write"],"interrupt":v["interrupt"],"seconds":v["seconds"]});
                t.phase = TicketPhase::Confirming;
                Ok(target)
            }
            _ => bail!("UNSUPPORTED"),
        }
    }
}

pub struct Actions {
    service: Option<crate::relay::Relay>,
    pair_writer: Mutex<()>,
    host: Arc<Host>,
    pairing: Pairing,
    project: String,
    endpoint: Option<Endpoint>,
    relay: bool,
    pub route: Option<Route>,
}
struct Console {
    actions: Arc<Actions>,
    authority: String,
    secret: String,
}
fn render_ticket(ticket: Value) -> Result<Value> {
    let qr = QrCode::new(serde_json::to_vec(&ticket)?)?;
    let bits: String = qr
        .to_colors()
        .into_iter()
        .map(|c| if c == Color::Dark { '1' } else { '0' })
        .collect();
    Ok(json!({"ticket":ticket,"size":qr.width(),"bits":bits}))
}

fn manifest() -> &'static Value {
    static ACTIONS: std::sync::LazyLock<Value> = std::sync::LazyLock::new(build_manifest);
    &ACTIONS
}
fn build_manifest() -> Value {
    let local = json!({
        "actions":"","about":"","check_update":"","reveal_file":"path [session root project]","devices":"","pair_start":"session | workspace=true","pair_check":"token","pair_cancel":"token",
        "pair_confirm":"token peer write interrupt seconds [session workspace project machine decide files persistent destinations]",
        "scope":"peer workspace [decide files file_mode file_roots hidden_files preview_only sandbox if_revision]","revoke":"peer [if_revision]"
    });
    let mut actions = json!({
        "engine_check":"","list":"","catalog":"[scope_only | project | defer_models]","quota":"harness [refresh]","pin":"session pinned",
        "configure":"harness [model effort if_revision]","create":"id [project harness model effort fork] | id resume",
        "new":"[resume]","close":"session","cancel":"session","library":"[project query sort offset parent defer_acp]","transcript":"session [before event_base tail_messages]",
        "outline":"session [before query]", "around":"session target [before]",
        "tool_detail":"session call [offset before raw]","watch":"session [since settled event_base tail_messages]","history":"session",
        "models":"session","status":"id","send":"id session text [model effort reviewer permission attachments]","steer":"id session turn text [attachments]",
        "interrupt":"id session turn","redirect":"id session turn text",
        "alerts":"[since]","stream":"session [since]","control":"id session command [argument]","resolve":"id session request decision [answers]"
    });
    let devices = json!({"destinations":"","ssh_hosts":"","ssh_add":"host [port label]","ssh_connect":"id","ssh_disconnect":"id","ssh_remove":"id","device_access":"peer if_revision destinations"});
    let files = json!({
        "upload":"session name data [offset token finish]","file_roots":"",
        "files":"[session root project folder after sort query listing_base]",
        "read_file":"path [session root project]",
        "file_chunk":"path [session root project offset version length archive_entry office_pdf]","attachment":"session id [offset length]"
    });
    actions
        .as_object_mut()
        .unwrap()
        .extend(files.as_object().unwrap().clone());
    for fields in actions.as_object_mut().unwrap().values_mut() {
        let args = fields.as_str().unwrap_or_default();
        *fields = json!(format!("{args} [destination]").trim_start());
    }
    for group in [local, devices] {
        actions
            .as_object_mut()
            .unwrap()
            .extend(group.as_object().unwrap().clone());
    }
    #[cfg(windows)]
    {
        actions["check_wsl"] = json!("");
    }
    let relay = json!({"relay_info":"","relay_preview":"code [if_admin_revision]","relay_join":"code [if_admin_revision]","relay_leave":"[if_revision]","relay_usage":"","relay_manage":"request [if_admin_revision]"});
    actions
        .as_object_mut()
        .unwrap()
        .extend(relay.as_object().unwrap().clone());
    actions
}
impl Actions {
    pub fn new(
        service: Option<crate::relay::Relay>,
        host: Arc<Host>,
        pairing: Pairing,
        project: String,
        endpoint: Option<Endpoint>,
        relay: bool,
    ) -> Result<Self> {
        let forward = std::env::var_os("BRIDGE_FORWARD_ADDR")
            .map(|raw| {
                ensure!(endpoint.is_some() && !relay, "FORWARD_REQUIRES_DIRECT");
                let addr = raw
                    .to_str()
                    .and_then(|s| s.parse::<std::net::SocketAddr>().ok())
                    .context("BAD_FORWARD_ADDRESS")?;
                ensure!(
                    addr.port() != 0
                        && !addr.ip().is_unspecified()
                        && !addr.ip().is_multicast()
                        && !matches!(addr.ip(), std::net::IpAddr::V4(ip) if ip.is_broadcast()),
                    "BAD_FORWARD_ADDRESS"
                );
                Ok::<_, anyhow::Error>(addr)
            })
            .transpose()?;
        let route = match std::env::var("BRIDGE_DIRECT_PAIR").as_deref() {
            Ok(mode @ ("1" | "auto")) => Some(Route::Direct {
                server: forward
                    .filter(|s| s.is_ipv4())
                    .context("RENDEZVOUS_REQUIRES_IPV4")?,
                fallback: mode == "auto",
            }),
            Ok("0") | Err(std::env::VarError::NotPresent) => forward.map(Route::Forward),
            _ => bail!("BAD_DIRECT_PAIR"),
        };
        Ok(Self {
            service,
            pair_writer: Mutex::new(()),
            route,
            host,
            pairing,
            project,
            endpoint,
            relay,
        })
    }
    pub async fn call(&self, mut v: Value) -> Result<Value> {
        if let Some(id) = v.as_object_mut().and_then(|m| m.remove("destination")) {
            let id = id.as_str().context("BAD_FIELD")?;
            if id != "local" {
                return self.host.ssh.forward(&self.host.db, LOCAL, id, v).await;
            }
        }
        if matches!(
            v["op"].as_str(),
            Some(
                "destinations"
                    | "device_access"
                    | "ssh_hosts"
                    | "ssh_add"
                    | "ssh_connect"
                    | "ssh_disconnect"
                    | "ssh_remove"
            )
        ) {
            return self.host.ssh.manage(&self.host.db, v).await;
        }
        let _pair_guard = if matches!(
            v["op"].as_str(),
            Some(
                "pair_start"
                    | "pair_check"
                    | "pair_cancel"
                    | "pair_confirm"
                    | "relay_join"
                    | "relay_leave"
                    | "revoke"
            )
        ) {
            Some(self.pair_writer.lock().await)
        } else {
            None
        };
        let body = match v["op"].as_str() {
            Some(op) if op.starts_with("relay_") => {
                return self
                    .service
                    .as_ref()
                    .context("REQUIRES_DIRECT")?
                    .action(&v)
                    .await;
            }
            Some("revoke") => {
                let mut result = self.host.handle(LOCAL, decode(v.clone())?).await?;
                self.pairing
                    .0
                    .lock()
                    .await
                    .receipts
                    .retain(|r| v["peer"] != r.peer);
                if let Some(service) = &self.service
                    && service.joined().await
                {
                    result["relay_synced"] = json!(
                        service
                            .control(json!({"op":"detach","phone":v["peer"]}))
                            .await
                            .is_ok()
                    );
                }
                return Ok(result);
            }
            Some("engine_check" | "check_update") => {
                ensure!(v.as_object().is_some_and(|o| o.len() == 1), "BAD_FIELD");
                return if v["op"] == "engine_check" {
                    self.host.engine_check().await
                } else {
                    updates::check().await
                };
            }
            #[cfg(windows)]
            Some("check_wsl") => return crate::platform::check_wsl().await,
            Some("actions") => return Ok(manifest().clone()),
            Some("about") => {
                let network = match self.route {
                    _ if matches!(&self.service,Some(service) if service.joined().await) => {
                        "member"
                    }
                    Some(Route::Direct { fallback: true, .. }) => "auto",
                    Some(Route::Direct { .. }) => "p2p",
                    Some(Route::Forward(_)) => "forward",
                    None if self.relay => "relay",
                    None if self.endpoint.is_some() => "direct",
                    None => "off",
                };
                let mut info = updates::build_info();
                info["destinations"] = self.host.ssh.destinations(&self.host.db, LOCAL).await?;
                info["project"] = json!(self.project);
                info["network"] = json!(network);
                info["windows"] = json!(cfg!(windows));
                info["defer_models"] = json!(true);
                info["defer_acp"] = json!(true);
                return Ok(info);
            }
            Some("devices") => return self.host.db.devices().await,
            Some("pair_start") => {
                let ep = self.endpoint.as_ref().context("NETWORK_DISABLED")?;
                let session = match (v.get("session"), v.get("workspace")) {
                    (Some(Value::String(id)), None) => {
                        let rows = self.host.handle(LOCAL, Op::List).await?;
                        ensure!(
                            rows.as_array()
                                .is_some_and(|rows| rows.iter().any(|r| r["session"] == *id)),
                            "STALE_BINDING"
                        );
                        Some(id.clone())
                    }
                    (None, Some(Value::Bool(true))) => None,
                    _ => bail!("BAD_SESSION"),
                };
                let hosted = match &self.service {
                    Some(s) => s.ticket().await?,
                    None => None,
                };
                let entry = hosted
                    .as_ref()
                    .and_then(|h| h.target["entry"].as_str())
                    .map(str::to_owned);
                let devices = self.host.ssh.destinations(&self.host.db, LOCAL).await?;
                let token = self.pairing.issue(session, entry, &devices).await;
                let mut compatibility_root = None;
                let ticket = if let Some(hosted) = hosted {
                    compatibility_root = hosted.compatibility_root;
                    let mut target = hosted.target;
                    target["token"] = json!(token);
                    target
                } else if let Some(Route::Direct { server, fallback }) = self.route {
                    let mut target = crate::net::direct_target(ep, server, fallback);
                    target["token"] = json!(token);
                    target
                } else {
                    let to = match self.route {
                        Some(Route::Forward(addr)) => {
                            iroh::EndpointAddr::new(ep.id()).with_ip_addr(addr)
                        }
                        _ => ep.addr(),
                    };
                    json!({"v":1,"to":to,"relay":self.relay,"token":token})
                };
                let mut result = render_ticket(ticket)?;
                result["token"] = json!(token);
                result["ttl"] = json!(120);
                result["destinations"] = devices;
                // Changing presentation must never mint a second token or
                // entry, race an outstanding claim, or reset the deadline.
                if let Some(profile) = compatibility_root {
                    let mut v3 = result["ticket"].clone();
                    v3["v"] = json!(3);
                    v3["service"] = json!(profile);
                    result["compat"] = render_ticket(v3)?;
                }
                return Ok(result);
            }
            Some("pair_check") => return self.pairing.owner(&v).await,
            Some("pair_cancel") => {
                let entry = self.pairing.entry().await;
                let result = self.pairing.owner(&v).await?;
                if let (Some(s), Some(token)) = (&self.service, entry) {
                    let _ = s.control(json!({"op":"cancel","token":token})).await;
                }
                return Ok(result);
            }
            Some("pair_confirm") => {
                let destinations = match v.get("destinations") {
                    Some(ids) => {
                        let ids: Vec<String> =
                            serde_json::from_value(ids.clone()).context("BAD_GRANT")?;
                        ensure!(
                            !ids.is_empty()
                                && (ids == ["local"]
                                    || v["machine"] == true && v["workspace"] == true),
                            "BAD_GRANT"
                        );
                        ids
                    }
                    None => vec!["local".into()],
                };
                let op = self.pairing.owner(&v).await?;
                let mut result = match decode(op) {
                    Ok(op) => self.host.handle_scoped(LOCAL, op, destinations, None).await,
                    Err(error) => Err(error),
                };
                let entry = self.pairing.entry().await;
                if let (Some(s), Some(token), Ok(grant)) = (&self.service, entry, &mut result) {
                    let until = grant["expires"].as_u64().unwrap_or(i64::MAX as u64);
                    grant["relay_synced"] = json!(
                        s.control(
                            json!({"op":"approve","phone":v["peer"],"token":token,"until":until})
                        )
                        .await
                        .is_ok()
                    );
                }
                self.pairing.finish(&v["token"], result.as_ref().ok()).await;
                return result;
            }
            Some(op) if manifest().get(op).is_some() => v,
            _ => bail!("DENIED"),
        };
        self.host.handle(LOCAL, decode(body)?).await
    }
}
impl Console {
    async fn request(&self, req: Request<Incoming>) -> Result<Response<Full<Bytes>>> {
        ensure!(
            req.headers()
                .get("host")
                .is_some_and(|s| s == self.authority.as_str()),
            "HOST"
        );
        let (mime, data) = match (req.method(), req.uri().path()) {
            (&Method::GET, "/") => (
                "text/html; charset=utf-8",
                Bytes::from_static(include_bytes!("../ui/index.html")),
            ),
            (&Method::GET, "/katex.css") => (
                "text/css",
                Bytes::from_static(include_bytes!("../ui/katex.css")),
            ),
            (&Method::GET, "/katex.js") => (
                "text/javascript; charset=utf-8",
                Bytes::from_static(include_bytes!("../ui/katex.js")),
            ),
            (&Method::GET, "/math.js") => (
                "text/javascript; charset=utf-8",
                Bytes::from_static(include_bytes!("../ui/math.js")),
            ),
            (&Method::GET, "/harnesses.css") => (
                "text/css",
                Bytes::from_static(include_bytes!("../ui/harnesses.css")),
            ),
            (&Method::GET, "/style.css") => (
                "text/css",
                Bytes::from_static(include_bytes!("../ui/style.css")),
            ),
            (&Method::GET, "/agent.js") => (
                "text/javascript; charset=utf-8",
                Bytes::from_static(include_bytes!("../ui/agent.js")),
            ),
            (&Method::GET, "/archive.js") => (
                "text/javascript; charset=utf-8",
                Bytes::from_static(include_bytes!("../ui/archive.js")),
            ),
            (&Method::GET, "/office-binary.js") => (
                "text/javascript; charset=utf-8",
                Bytes::from_static(include_bytes!("../ui/office-binary.js")),
            ),
            (&Method::GET, "/office.js") => (
                "text/javascript; charset=utf-8",
                Bytes::from_static(include_bytes!("../ui/office.js")),
            ),
            (&Method::GET, "/html-preview.js") => (
                "text/javascript; charset=utf-8",
                Bytes::from_static(include_bytes!("../ui/html-preview.js")),
            ),
            (&Method::GET, "/preview.js") => (
                "text/javascript; charset=utf-8",
                Bytes::from_static(include_bytes!("../ui/preview.js")),
            ),
            (&Method::GET, "/pdf-reader.js") => (
                "text/javascript; charset=utf-8",
                Bytes::from_static(include_bytes!("../ui/pdf-reader.js")),
            ),
            (&Method::GET, "/pdf-fonts.js") => (
                "text/javascript; charset=utf-8",
                Bytes::from_static(include_bytes!("../ui/pdf-fonts.js")),
            ),
            (&Method::GET, "/markdown-parser.js") => (
                "text/javascript; charset=utf-8",
                Bytes::from_static(include_bytes!("../ui/markdown-parser.js")),
            ),
            (&Method::GET, "/file-source.js") => (
                "text/javascript; charset=utf-8",
                Bytes::from_static(include_bytes!("../ui/file-source.js")),
            ),
            (&Method::GET, "/file-cards.js") => (
                "text/javascript; charset=utf-8",
                Bytes::from_static(include_bytes!("../ui/file-cards.js")),
            ),
            (&Method::GET, "/files.js") => (
                "text/javascript; charset=utf-8",
                Bytes::from_static(include_bytes!("../ui/files.js")),
            ),
            (&Method::GET, "/navigation.js") => (
                "text/javascript; charset=utf-8",
                Bytes::from_static(include_bytes!("../ui/navigation.js")),
            ),
            (&Method::GET, "/conversation.js") => (
                "text/javascript; charset=utf-8",
                Bytes::from_static(include_bytes!("../ui/conversation.js")),
            ),
            (&Method::GET, "/message-actions.js") => (
                "text/javascript; charset=utf-8",
                Bytes::from_static(include_bytes!("../ui/message-actions.js")),
            ),
            (&Method::GET, "/pickers.js") => (
                "text/javascript",
                Bytes::from_static(include_bytes!("../ui/pickers.js")),
            ),
            (&Method::GET, "/quota.js") => (
                "text/javascript; charset=utf-8",
                Bytes::from_static(include_bytes!("../ui/quota.js")),
            ),
            (&Method::GET, "/tour.js") => (
                "text/javascript; charset=utf-8",
                Bytes::from_static(include_bytes!("../ui/tour.js")),
            ),
            (&Method::GET, "/offline-files.js") => (
                "text/javascript; charset=utf-8",
                Bytes::from_static(include_bytes!("../ui/offline-files.js")),
            ),
            (&Method::GET, "/history-cache.js") => (
                "text/javascript; charset=utf-8",
                Bytes::from_static(include_bytes!("../ui/history-cache.js")),
            ),
            (&Method::GET, "/devices.js") => (
                "text/javascript; charset=utf-8",
                Bytes::from_static(include_bytes!("../ui/devices.js")),
            ),
            (&Method::GET, "/relay.js") => (
                "text/javascript; charset=utf-8",
                Bytes::from_static(include_bytes!("../ui/relay.js")),
            ),
            (&Method::GET, "/phone.js") => (
                "text/javascript; charset=utf-8",
                Bytes::from_static(include_bytes!("../ui/phone.js")),
            ),
            (&Method::GET, "/app.js") => (
                "text/javascript",
                Bytes::from_static(include_bytes!("../ui/app.js")),
            ),
            (&Method::POST, "/rpc") => {
                ensure!(
                    req.headers()
                        .get("origin")
                        .is_some_and(|s| s == format!("http://{}", self.authority).as_str())
                        && req
                            .headers()
                            .get("x-bridge")
                            .is_some_and(|s| s == self.secret.as_str()),
                    "DENIED"
                );
                let raw = Limited::new(req.into_body(), MAX_REQUEST as usize)
                    .collect()
                    .await
                    .map_err(|_| anyhow::anyhow!("BAD_FRAME"))?
                    .to_bytes();
                let v: Value = serde_json::from_slice(&raw)?;
                // Once the owner confirms, finish the one-use grant and its
                // receipt even if the browser loses this HTTP connection.
                let result = if v["op"] == "pair_confirm" {
                    let actions = self.actions.clone();
                    tokio::spawn(async move { actions.call(v).await }).await?
                } else {
                    self.actions.call(v).await
                };
                ("application/json", Bytes::from(reply(result, true)?))
            }
            _ => bail!("DENIED"),
        };
        Ok(Response::builder().header("content-type",mime)
            .header("cache-control","no-store")
            .header("referrer-policy","no-referrer")
            .header("x-content-type-options","nosniff")
            .header("content-security-policy","default-src 'none'; script-src 'self'; worker-src blob:; font-src 'self' blob: data:; style-src 'self'; connect-src 'self'; img-src 'self' data: blob:; media-src blob:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
            .body(Full::new(data))?)
    }
}
pub async fn start(actions: Arc<Actions>) -> Result<(String, tokio::task::JoinHandle<()>)> {
    let socket = TcpListener::bind(("127.0.0.1", 0)).await?;
    let authority = socket.local_addr()?.to_string();
    let secret = Uuid::new_v4().simple().to_string();
    let link = format!("http://{authority}/#{secret}");
    let console = Arc::new(Console {
        actions,
        authority,
        secret,
    });
    let listener = tokio::spawn(async move {
        let mut clients = tokio::task::JoinSet::new();
        while let Ok((stream, _)) = socket.accept().await {
            while clients.try_join_next().is_some() {}
            if clients.len() >= 32 {
                continue;
            }
            let console = console.clone();
            clients.spawn(async move {
                let service = service_fn(move |req| {
                    let c = console.clone();
                    async move {
                        let response = c.request(req).await.unwrap_or_else(|_| {
                            Response::builder()
                                .status(403)
                                .body(Full::new(Bytes::new()))
                                .unwrap()
                        });
                        Ok::<_, Infallible>(response)
                    }
                });
                let _ = timeout(
                    Duration::from_secs(150),
                    http1::Builder::new()
                        .keep_alive(false)
                        .serve_connection(TokioIo::new(stream), service),
                )
                .await;
            });
        }
    });
    Ok((link, listener))
}
