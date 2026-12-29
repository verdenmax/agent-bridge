//! Guide: docs/components/relay.md
//! Linearized membership changes and durable byte reservations. No packet bodies in SQLite.
use anyhow::{Context, Result, bail, ensure};
use iroh_base::EndpointId as Id;
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, path::Path};
use uuid::Uuid;

pub fn nonce() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}
fn hash(s: &str) -> String {
    format!("{:x}", Sha256::digest(s.as_bytes()))
}
pub fn now() -> u64 {
    std::time::UNIX_EPOCH
        .elapsed()
        .unwrap_or_default()
        .as_secs()
}
fn number(v: &Value, k: &str, max: u64) -> Result<u64> {
    v[k].as_u64()
        .filter(|n| (1..=max).contains(n))
        .context("BAD_FIELD")
}
fn text<'a>(v: &'a Value, k: &str) -> Result<&'a str> {
    v[k].as_str()
        .filter(|s| !s.is_empty() && s.len() <= 128 && !s.chars().any(char::is_control))
        .context("BAD_FIELD")
}
const GIB: u64 = 1 << 30;

#[derive(Clone, Serialize, Deserialize)]
pub struct Member {
    id: String,
    label: String,
    digest: String,
    #[serde(default)]
    binding_revision: u64,
    redeem_by: u64,
    duration: u64,
    pub host: Option<Id>,
    pub until: u64,
    paused: bool,
    revoked: bool,
    phones: BTreeMap<Id, u64>,
    limit: usize,
    pub cap: u64,
    pub rate: u64,
    reserved: u64,
    #[serde(skip)]
    pub credit: u64,
    #[serde(skip)]
    ticket: Option<Ticket>,
}
#[derive(Clone)]
struct Ticket {
    digest: String,
    until: u64,
    phone: Option<Id>,
    left: u64,
}
impl Member {
    pub fn state(&self, t: u64) -> &'static str {
        if self.revoked {
            "revoked"
        } else if self.host.is_none() {
            if self.redeem_by <= t {
                "expired"
            } else {
                "pending"
            }
        } else if self.paused {
            "paused"
        } else if self.until <= t {
            "expired"
        } else if self.used() >= self.cap {
            "exhausted"
        } else {
            "active"
        }
    }
    fn used(&self) -> u64 {
        self.reserved - self.credit
    }
    fn view(&self, t: u64, admin: bool) -> Value {
        let mut v = json!({"id":self.id,"state":self.state(t),"until":self.until,"redeem_by":self.redeem_by,"duration":self.duration,
            "count":self.phones.values().filter(|e|**e>t).count(),"phones":self.limit,"used":self.used(),"bytes":self.cap,"bps":self.rate});
        if admin {
            v["label"] = json!(self.label);
            v["binding_revision"] = json!(self.binding_revision);
            // An expired replacement still has a membership deadline, but no host.
            v["unclaimed"] = json!(self.host.is_none());
            if self.state(t) == "pending" {
                v["can_reissue"] = json!(true);
            }
        }
        v
    }
    pub fn deadline(&self, key: Id, t: u64) -> Option<u64> {
        if self.paused || self.revoked || self.until <= t {
            return None;
        }
        if self.host == Some(key) {
            return Some(self.until);
        }
        let end = self
            .phones
            .get(&key)
            .copied()
            .filter(|e| *e > t)
            .or_else(|| {
                self.ticket
                    .as_ref()
                    .filter(|ticket| {
                        ticket.phone == Some(key) && ticket.until > t && ticket.left > 0
                    })
                    .map(|ticket| ticket.until)
            })?;
        Some(end.min(self.until))
    }
    pub fn route(&self, src: Id, dst: Id, t: u64) -> bool {
        src != dst
            && (self.host == Some(src) || self.host == Some(dst))
            && self.deadline(src, t).is_some()
            && self.deadline(dst, t).is_some()
    }
    fn owns(&self, key: Id, t: u64) -> bool {
        !self.revoked
            && (self.host == Some(key)
                || self.phones.get(&key).is_some_and(|end| *end > t)
                || self
                    .ticket
                    .as_ref()
                    .is_some_and(|p| p.until > t && p.phone == Some(key)))
    }
}
pub struct Ledger {
    conn: Connection,
    pub members: BTreeMap<String, Member>,
    owner: Id,
    max: u64,
    held: u64,
}
impl Ledger {
    pub fn open(path: &Path, owner: Id, max: u64) -> Result<Self> {
        let conn = Connection::open(path)?;
        conn.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS memberships(id TEXT PRIMARY KEY, body TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS audit(at INTEGER, member TEXT, action TEXT);",
        )?;
        let mut members = BTreeMap::new();
        let mut held = 0u64;
        let mut q = conn.prepare("SELECT body FROM memberships")?;
        for row in q.query_map([], |r| r.get::<_, String>(0))? {
            let m: Member = serde_json::from_str(&row?)?;
            held = held.checked_add(m.reserved).context("BAD_BUDGET")?;
            members.insert(m.id.clone(), m);
        }
        drop(q);
        Ok(Self {
            conn,
            members,
            owner,
            max,
            held,
        })
    }
    fn save(&mut self, m: Member, op: &str, t: u64) -> Result<()> {
        let tx = self.conn.transaction()?;
        tx.execute(
            "INSERT OR REPLACE INTO memberships VALUES(?1,?2)",
            params![m.id, serde_json::to_string(&m)?],
        )?;
        tx.execute("INSERT INTO audit VALUES(?1,?2,?3)", params![t, m.id, op])?;
        tx.commit()?;
        self.members.insert(m.id.clone(), m);
        Ok(())
    }
    pub fn owner_of(&self, key: Id, t: u64) -> Option<&str> {
        self.members
            .values()
            .find(|m| m.owns(key, t))
            .map(|m| m.id.as_str())
    }
    pub fn control(&mut self, key: Id, v: Value, t: u64) -> Result<Value> {
        let op = text(&v, "op")?;
        let admin = self.owner == key;
        if op == "overview" {
            ensure!(admin, "DENIED");
            let after = v["after"].as_str().unwrap_or("");
            let mut all = self
                .members
                .values()
                .filter(|m| !m.revoked && m.id.as_str() > after);
            let members: Vec<_> = all.by_ref().take(64).map(|m| m.view(t, true)).collect();
            let next = all.next().and_then(|_| members.last()?.get("id"));
            return Ok(
                json!({"max":self.max,"held":self.held,"members":members,"next":next,"compare_limits":true}),
            );
        }
        if op == "invite" {
            ensure!(admin, "DENIED");

            let token = nonce();
            let m = Member {
                id: Uuid::new_v4().simple().to_string(),
                label: text(&v, "label")?.to_owned(),
                digest: hash(&token),
                binding_revision: 0,
                redeem_by: t + number(&v, "redeem_days", 365)? * 86400,
                duration: number(&v, "days", 3650)? * 86400,
                host: None,
                until: 0,
                paused: false,
                revoked: false,
                phones: BTreeMap::new(),
                limit: number(&v, "phones", 16)? as usize,
                cap: number(&v, "bytes", 100000 * GIB)?,
                rate: number(&v, "bps", 10_000_000_000)?,
                reserved: 0,
                credit: 0,
                ticket: None,
            };
            let result = json!({"id":m.id,"token":token});
            self.save(m, op, t)?;
            return Ok(result);
        }
        if matches!(op, "redeem" | "preview") {
            let digest = hash(text(&v, "token")?);
            let mut m = self
                .members
                .values()
                .find(|m| m.digest == digest && !m.revoked)
                .context("BAD_INVITE")?
                .clone();
            if m.host == Some(key) {
                return Ok(m.view(t, false));
            }
            ensure!(m.host.is_none() && m.redeem_by > t, "BAD_INVITE");
            ensure!(self.owner_of(key, t).is_none(), "ALREADY_JOINED");
            if op == "preview" {
                return Ok(m.view(t, false));
            }
            m.host = Some(key);
            if m.until == 0 {
                m.until = t + m.duration;
            }
            let reply = m.view(t, false);
            self.save(m, op, t)?;
            return Ok(reply);
        }
        if op == "claim" {
            let digest = hash(text(&v, "token")?);
            let m = self
                .members
                .values()
                .find(|m| {
                    m.ticket
                        .as_ref()
                        .is_some_and(|p| p.digest == digest && p.until > t)
                })
                .context("BAD_TICKET")?;
            ensure!(
                m.host != Some(key)
                    && m.host == Some(text(&v, "host")?.parse()?)
                    && m.state(t) == "active",
                "DENIED"
            );
            ensure!(
                self.owner_of(key, t).is_none_or(|id| id == m.id),
                "ALREADY_JOINED"
            );
            ensure!(
                m.phones.values().filter(|end| **end > t).count() < m.limit
                    || m.phones.contains_key(&key),
                "DEVICE_LIMIT"
            );
            let m = self.members.get_mut(&m.id.clone()).unwrap();
            let p = m.ticket.as_mut().unwrap();
            ensure!(p.phone.is_none_or(|id| id == key), "CLAIMED");
            p.phone = Some(key);
            return Ok(json!(true));
        }
        let management = matches!(
            op,
            "suspend"
                | "resume"
                | "revoke"
                | "extend"
                | "add"
                | "replace"
                | "reissue"
                | "void"
                | "limits"
        );
        let id = if management {
            ensure!(admin, "DENIED");
            text(&v, "id")?
        } else {
            self.owner_of(key, t).context("DENIED")?
        };
        let mut m = self.members.get(id).context("DENIED")?.clone();
        ensure!(!m.revoked, "DENIED");
        if op == "usage" {
            return Ok(m.view(t, false));
        }
        ensure!(management || m.host == Some(key), "DENIED");
        if management && let Some(expected) = v.get("if_binding_revision") {
            ensure!(
                expected.as_u64() == Some(m.binding_revision),
                "STALE_MEMBER"
            );
        }
        m.phones.retain(|_, end| *end > t);
        match op {
            "void" => {
                ensure!(m.host.is_none(), "CLAIMED");
                m.revoked = true;
            }
            "revoke" => {
                m.revoked = true;
                m.ticket = None;
            }
            "suspend" => {
                ensure!(m.host.is_some(), "BAD_FIELD");
                m.paused = true;
                m.ticket = None;
            }
            "resume" => m.paused = false,
            "extend" => {
                ensure!(m.host.is_some(), "BAD_FIELD");
                m.until = m.until.max(t) + number(&v, "days", 3650)? * 86400;
            }
            "add" => {
                m.cap += number(&v, "bytes", 100000 * GIB)?;
                ensure!(m.cap <= 100000 * GIB, "BAD_FIELD");
            }
            "limits" => {
                // Compare the two editable fields in the same ledger operation.
                // Usage, renewal or a new device need not invalidate this form.
                if let Some(expected) = v.get("if_limits") {
                    ensure!(
                        expected == &json!({"bps":m.rate,"phones":m.limit}),
                        "STALE_LIMITS"
                    );
                }
                m.rate = number(&v, "bps", 10_000_000_000)?;
                m.limit = number(&v, "phones", 16)? as usize;
                ensure!(m.limit >= m.phones.len(), "DEVICE_LIMIT");
            }
            "replace" | "reissue" => {
                if op == "replace" {
                    ensure!(m.host.is_some() && m.state(t) == "active", "DENIED");
                    m.host = None;
                    m.phones.clear();
                    m.ticket = None;
                    m.redeem_by = (t + 7 * 86400).min(m.until);
                } else {
                    // A stale reissue must never disconnect a host that just redeemed.
                    ensure!(m.host.is_none(), "CLAIMED");
                    ensure!(m.state(t) == "pending", "BAD_INVITE");
                }
                let token = nonce();
                // Only issuing another code changes the binding generation.
                // A concurrent redemption still follows the CLAIMED path.
                m.binding_revision += 1;
                m.digest = hash(&token);
                let result = json!({"id":m.id,"token":token});
                self.save(m, op, t)?;
                return Ok(result);
            }
            "ticket" => {
                ensure!(
                    m.state(t) == "active" && (self.held < self.max || m.credit > 0),
                    "RELAY_UNAVAILABLE"
                );
                let token = nonce();
                m.ticket = Some(Ticket {
                    digest: hash(&token),
                    phone: None,
                    until: t + 120,
                    left: 1024 * 1024,
                });
                self.members.insert(m.id.clone(), m);
                return Ok(json!({"token":token,"qr_v4":true}));
            }
            "cancel" => {
                if m.ticket
                    .as_ref()
                    .is_some_and(|p| hash(v["token"].as_str().unwrap_or("")) == p.digest)
                {
                    m.ticket = None;
                }
                self.members.insert(m.id.clone(), m);
                return Ok(json!(true));
            }
            "approve" => {
                let phone: Id = text(&v, "phone")?.parse()?;
                ensure!(m.state(t) == "active" && phone != key, "DENIED");
                let until = v["until"]
                    .as_u64()
                    .filter(|e| *e > t)
                    .context("BAD_FIELD")?;
                ensure!(
                    m.phones.get(&phone) == Some(&until) && m.ticket.is_none()
                        || m.ticket.as_ref().is_some_and(|p| p.phone == Some(phone)
                            && p.until > t
                            && p.digest == hash(v["token"].as_str().unwrap_or(""))),
                    "BAD_TICKET"
                );
                ensure!(
                    m.phones.len() < m.limit || m.phones.contains_key(&phone),
                    "DEVICE_LIMIT"
                );
                m.phones.insert(phone, until);
                m.ticket = None;
            }
            "detach" => {
                let phone: Id = text(&v, "phone")?.parse()?;
                m.phones.remove(&phone);
                if m.ticket.as_ref().is_some_and(|p| p.phone == Some(phone)) {
                    m.ticket = None;
                }
            }
            _ => bail!("DENIED"),
        }
        let reply = m.view(t, false);
        self.save(m, op, t)?;
        Ok(reply)
    }

    // Reserve before forwarding. A crash can waste one block, never recreate spent credit.
    pub fn charge(&mut self, id: &str, phone: Id, len: u64, t: u64) -> Result<()> {
        let m = self.members.get_mut(id).context("DENIED")?;
        ensure!(
            len > 0 && len <= 65536 && m.used() + len <= m.cap,
            "EXHAUSTED"
        );
        let provisional = m.phones.get(&phone).is_none_or(|end| *end <= t);
        if provisional {
            ensure!(
                m.ticket
                    .as_ref()
                    .is_some_and(|p| p.phone == Some(phone) && p.until > t && p.left >= len),
                "DENIED"
            );
        }
        if m.credit < len {
            let extra = (m.cap - m.reserved)
                .min(self.max.saturating_sub(self.held))
                .min(65536 - m.credit);
            ensure!(extra + m.credit >= len, "EXHAUSTED");
            let mut next = m.clone();
            next.reserved += extra;
            next.credit += extra;
            self.conn.execute(
                "UPDATE memberships SET body=?1 WHERE id=?2",
                params![serde_json::to_string(&next)?, id],
            )?;
            self.held += extra;
            *m = next;
        }
        m.credit -= len;
        if provisional {
            m.ticket.as_mut().unwrap().left -= len;
        }
        Ok(())
    }
    pub fn settle(&mut self) -> Result<()> {
        for m in self.members.values_mut().filter(|m| m.credit > 0) {
            let mut next = m.clone();
            next.reserved -= m.credit;
            next.credit = 0;
            self.conn.execute(
                "UPDATE memberships SET body=?1 WHERE id=?2",
                params![serde_json::to_string(&next)?, m.id],
            )?;
            self.held -= m.credit;
            *m = next;
        }
        Ok(())
    }
}
