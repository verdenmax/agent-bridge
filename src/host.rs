//! Guide: docs/components/runtime.md
use crate::{
    engine::{Config, Info, agy, claude, codex},
    store::{Access, Store},
    wire::*,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{collections::HashMap, sync::Arc};
use tokio::{
    sync::{Mutex, mpsc, oneshot},
    time::{Duration, timeout},
};

struct Job {
    op: Op,
    access: Access,
    reply: oneshot::Sender<Result<Value>>,
}
pub struct Host {
    pub db: Store,
    cfg: Config,
    queues: Mutex<HashMap<String, mpsc::Sender<Job>>>,
    managed: Mutex<HashMap<String, agy::Managed>>,
}
impl Host {
    pub fn new(cfg: Config, db: Store) -> Arc<Self> {
        Arc::new(Self {
            cfg,
            db,
            queues: Mutex::default(),
            managed: Mutex::default(),
        })
    }
    async fn list(&self, a: &Access) -> Result<Vec<Info>> {
        let (cx, cc) = tokio::join!(
            timeout(Duration::from_secs(4), codex::list(&self.cfg)),
            claude::list(&self.cfg)
        );
        let mut out = cx.ok().and_then(Result::ok).unwrap_or_default();
        out.extend(cc.unwrap_or_default());
        let managed: Vec<_> = self.managed.lock().await.values().cloned().collect();
        for m in managed {
            out.push(m.info().await)
        }
        if let Some(ref key) = a.session {
            out.retain(|s| &s.session == key);
            for item in &mut out {
                item.actions.retain(|s| {
                    !matches!(*s, "cancel" | "claude_join")
                        && (!matches!(*s, "interrupt" | "redirect") || a.interrupt)
                        && (a.write || matches!(*s, "history" | "models"))
                });
            }
        }
        Ok(out)
    }
    pub async fn handle(self: &Arc<Self>, peer: &str, op: Op) -> Result<Value> {
        op.validate()?;
        let a = self.db.access(peer).await?;
        ensure!(a.permits(&op), "DENIED");
        let v = match &op {
            Op::List => json!(self.list(&a).await?),
            Op::Grant {
                peer,
                session,
                write,
                interrupt,
                seconds,
            } => {
                let peer = peer
                    .parse::<iroh::EndpointId>()
                    .context("BAD_PEER")?
                    .to_string();
                ensure!(
                    self.list(&a).await?.iter().any(|v| v.session == *session),
                    "STALE_BINDING"
                );
                self.db
                    .grant(peer, session.clone(), *write, *interrupt, *seconds)
                    .await?
            }
            Op::Revoke { peer } => {
                self.db
                    .revoke(
                        peer.parse::<iroh::EndpointId>()
                            .context("BAD_PEER")?
                            .to_string(),
                    )
                    .await?
            }
            Op::Status { id } => self.lookup(&a, id, None).await?.context("NOT_FOUND")?,
            Op::Probe => agy::probe(&self.cfg).await?,
            Op::New { resume } => {
                let m = agy::Managed::new(&self.cfg, resume.clone()).await?;
                let info = m.info().await;
                let mut pool = self.managed.lock().await;
                ensure!(pool.len() < 32, "BUSY");
                pool.insert(m.key.clone(), m);
                json!(info)
            }
            Op::Close { session } => {
                let mut pool = self.managed.lock().await;
                let m = pool.get(session).context("NOT_MANAGED")?;
                ensure!(m.info().await.state != "active", "BUSY");
                pool.remove(session);
                json!({"closed":true})
            }
            Op::Watch { session, since } => {
                let read = Op::History {
                    session: session.clone(),
                };
                let mut out = json!({"cursor":since});
                for attempt in 0..5 {
                    if attempt > 0 {
                        tokio::time::sleep(Duration::from_millis(750)).await;
                        self.db.check(&a).await?;
                    }
                    let view = self.dispatch(&read, "").await?;
                    // Includes engine-specific state such as model and stop_reason.
                    let cursor = digest(serde_json::to_vec(&view)?);
                    if since.as_ref() != Some(&cursor) {
                        out = json!({"cursor":cursor,"snapshot":view});
                        break;
                    }
                }
                out
            }
            Op::History { .. } | Op::Models { .. } | Op::Cancel { .. } => {
                self.dispatch(&op, "").await?
            }
            Op::Send { .. } | Op::Steer { .. } | Op::Interrupt { .. } | Op::Redirect { .. } => {
                self.submit(a.clone(), op).await?
            }
            _ => bail!("UNSUPPORTED"),
        };
        self.db.check(&a).await?;
        Ok(v)
    }
    async fn lookup(&self, a: &Access, id: &str, op: Option<&Op>) -> Result<Option<Value>> {
        let Some(row) = self.db.get(a, id, op).await? else {
            return Ok(None);
        };
        let sess = row["session"].as_str().unwrap();
        let marker = row["marker"].as_str().unwrap();
        if row["state"] == "unknown"
            && sess.starts_with("claude-")
            && claude::seen(&self.cfg, sess, marker).await
        {
            self.db
                .finish(marker.into(), "recorded", String::new())
                .await?;
            return self.db.get(a, id, op).await;
        }
        Ok(Some(row))
    }
    async fn submit(self: &Arc<Self>, access: Access, op: Op) -> Result<Value> {
        let session = op.target().unwrap().to_owned();
        if let Some(row) = self
            .lookup(&access, op.command_id().unwrap(), Some(&op))
            .await?
        {
            return Ok(row);
        }
        let (reply, rx) = oneshot::channel();
        {
            let mut queues = self.queues.lock().await;
            queues.retain(|_, s| !s.is_closed());
            ensure!(queues.len() < 256 || queues.contains_key(&session), "BUSY");
            let tx = queues.entry(session).or_insert_with(|| {
                let (tx, mut rx) = mpsc::channel::<Job>(32);
                let host = Arc::downgrade(self);
                tokio::spawn(async move {
                    while let Ok(Some(job)) = timeout(Duration::from_secs(120), rx.recv()).await {
                        let Some(host) = host.upgrade() else { break };
                        let result = host.write(&job.access, &job.op).await;
                        let _ = job.reply.send(result);
                    }
                });
                tx
            });
            tx.try_send(Job { op, access, reply })
                .map_err(|_| anyhow::anyhow!("BUSY"))?;
        }
        rx.await?
    }
    async fn write(&self, a: &Access, op: &Op) -> Result<Value> {
        let id = op.command_id().unwrap();
        if let Some(marker) = self.db.begin(a, op).await? {
            let r = timeout(Duration::from_secs(12), self.dispatch(op, &marker)).await;
            let (state, detail) = match r {
                Ok(Ok(v)) => {
                    let s = match v["state"].as_str() {
                        Some("submitted") => "submitted",
                        Some("accepted") => "accepted",
                        Some("recorded") => "recorded",
                        Some("rejected") => "rejected",
                        _ => "unknown",
                    };
                    (s, v["detail"].as_str().unwrap_or_default().to_owned())
                }
                Ok(Err(e)) => {
                    let reason = e.to_string();
                    match reason.as_str() {
                        "STALE_BINDING"
                        | "UNSUPPORTED"
                        | "UNSUPPORTED_VERSION"
                        | "READ_ONLY"
                        | "BAD_MODEL"
                        | "BUSY"
                        | "STALE_TURN"
                        | "NATIVE_REJECTED"
                        | "OFFLINE_OR_BUSY" => ("rejected", reason),
                        _ => ("unknown", "VERIFY_STATUS".to_owned()),
                    }
                }
                Err(_) => ("unknown", "TIMEOUT".to_owned()),
            };
            self.db.finish(marker, state, detail).await?;
        }
        self.lookup(a, id, Some(op)).await?.context("NOT_FOUND")
    }
    async fn dispatch(&self, op: &Op, marker: &str) -> Result<Value> {
        let target = op.target().context("BAD_SESSION")?;
        if target.starts_with("codex-") {
            return codex::run(&self.cfg, op, marker).await;
        }
        if target.starts_with("claude-") {
            return match op {
                Op::Send {
                    model: None, text, ..
                } => claude::send(&self.cfg, target, text, marker, None).await,
                Op::Redirect { turn, text, .. } => {
                    claude::send(&self.cfg, target, text, marker, Some(turn)).await
                }
                Op::History { .. } => claude::history(&self.cfg, target).await,
                _ => bail!("UNSUPPORTED"),
            };
        }
        let m = self
            .managed
            .lock()
            .await
            .get(target)
            .cloned()
            .context("STALE_BINDING")?;
        m.run(op, marker).await
    }
}
