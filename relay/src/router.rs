//! Guide: docs/components/relay.md
//! Single writer for route revisions, budgets and queue admission. TLS I/O stays off this thread.
use crate::ledger::{Ledger, now};
use anyhow::{Context, Result, ensure};
use iroh_base::EndpointId as Id;
use iroh_relay::protos::relay::{Datagrams, RelayToClientMsg as Down};
use serde_json::Value;
use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Instant,
};
use tokio::sync::{mpsc, oneshot, watch};

pub type Bus = mpsc::Sender<Event>;
pub struct Out {
    pub frame: Down,
    src: Arc<AtomicBool>,
    deadline: u64,
}
impl Out {
    pub fn valid(&self) -> bool {
        self.src.load(Ordering::Acquire) && self.deadline > now()
    }
}
pub struct Session {
    pub queue: mpsc::Receiver<Out>,
    pub stop: watch::Receiver<()>,
}
pub enum Event {
    Control(Id, Value, oneshot::Sender<Result<Value>>),
    Open(Id, u64, oneshot::Sender<Result<Session>>),
    Packet(Id, u64, Id, Datagrams),
    Close(Id, u64),
    Tick,
    Shutdown,
}
struct Pipe {
    member: String,
    seq: u64,
    queue: mpsc::Sender<Out>,
    live: Arc<AtomicBool>,
    _stop: watch::Sender<()>,
}
impl Drop for Pipe {
    fn drop(&mut self) {
        self.live.store(false, Ordering::Release);
    }
}
struct Bucket {
    at: Instant,
    left: f64,
}
impl Bucket {
    fn new() -> Self {
        Self {
            at: Instant::now(),
            left: 65536.,
        }
    }
    fn ready(&mut self, rate: u64, n: u64) -> bool {
        let bytes = rate as f64 / 8.;
        self.left = (self.left + self.at.elapsed().as_secs_f64() * bytes).min(bytes.max(65536.));
        self.at = Instant::now();
        self.left >= n as f64
    }
}
struct Router {
    ledger: Ledger,
    pipes: HashMap<Id, Pipe>,
    limits: HashMap<String, Bucket>,
    total: Bucket,
    rate: u64,
}
impl Router {
    fn open(&mut self, key: Id, seq: u64, t: u64) -> Result<Session> {
        let id = self.ledger.owner_of(key, t).context("DENIED")?.to_owned();
        ensure!(self.ledger.members[&id].state(t) == "active", "DENIED");
        let (tx, queue) = mpsc::channel(16);
        let (close, stop) = watch::channel(());
        self.pipes.insert(
            key,
            Pipe {
                member: id,
                seq,
                queue: tx,
                live: Arc::new(AtomicBool::new(true)),
                _stop: close,
            },
        );
        Ok(Session { queue, stop })
    }
    fn sweep(&mut self, t: u64) {
        self.pipes.retain(|k, p| {
            let member = &self.ledger.members[&p.member];
            !p.queue.is_closed() && member.state(t) == "active" && member.deadline(*k, t).is_some()
        });
    }
    fn forward(&mut self, src: Id, seq: u64, dst: Id, data: Datagrams, t: u64) {
        let (Some(a), Some(b)) = (self.pipes.get(&src), self.pipes.get(&dst)) else {
            return;
        };
        if seq != a.seq || a.member != b.member {
            return;
        }
        let m = &self.ledger.members[&a.member];
        if !m.route(src, dst, t) {
            return;
        }
        let len = data.contents.len() as u64;
        let limit = self
            .limits
            .entry(a.member.clone())
            .or_insert_with(Bucket::new);
        if !limit.ready(m.rate, len) || !self.total.ready(self.rate, len) {
            return;
        }
        let Ok(slot) = b.queue.try_reserve() else {
            return;
        };
        let phone = if Some(src) == m.host { dst } else { src };
        let deadline = m.deadline(phone, t).unwrap();
        if self.ledger.charge(&a.member, phone, len, t).is_err() {
            return;
        }
        self.total.left -= len as f64;
        limit.left -= len as f64;
        slot.send(Out {
            frame: Down::Datagrams {
                remote_endpoint_id: src,
                datagrams: data,
            },
            src: a.live.clone(),
            deadline,
        });
    }
}

pub fn start(ledger: Ledger, rate: u64) -> (Bus, tokio::task::JoinHandle<Result<()>>) {
    let (bus, mut rx) = mpsc::channel(256);
    let task = tokio::task::spawn_blocking(move || {
        let mut r = Router {
            ledger,
            pipes: HashMap::new(),
            limits: HashMap::new(),
            total: Bucket::new(),
            rate,
        };
        while let Some(event) = rx.blocking_recv() {
            let t = now();
            match event {
                Event::Control(key, body, reply) => {
                    let result = r.ledger.control(key, body, t);
                    r.sweep(t);
                    let _ = reply.send(result);
                }
                Event::Open(key, seq, reply) => {
                    let _ = reply.send(r.open(key, seq, t));
                }
                Event::Packet(src, seq, dst, data) => r.forward(src, seq, dst, data, t),
                Event::Close(key, seq) => {
                    if r.pipes.get(&key).is_some_and(|p| p.seq == seq) {
                        r.pipes.remove(&key);
                    }
                }
                Event::Tick => r.sweep(t),
                Event::Shutdown => break,
            }
        }
        r.ledger.settle()
    });
    (bus, task)
}
