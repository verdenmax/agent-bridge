//! Guide: docs/components/runtime.md
//! One SQLite writer. The committed dispatch record is the revocation boundary.
//! No DB transaction spans engine/network I/O. No user messages are persisted here.
use crate::wire::*;
use anyhow::{Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::{
    path::Path,
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

#[derive(Clone)]
pub struct Store(Arc<Mutex<Connection>>);
#[derive(Debug, Clone)]
pub struct Access {
    pub peer: String,
    pub session: Option<String>,
    pub write: bool,
    pub interrupt: bool,
    pub revision: String,
}
impl Access {
    pub fn local() -> Self {
        Self {
            peer: LOCAL.into(),
            session: None,
            write: true,
            interrupt: true,
            revision: String::new(),
        }
    }
    pub fn permits(&self, op: &Op) -> bool {
        if self.peer == LOCAL {
            return true;
        }
        match op {
            Op::List | Op::Status { .. } => true,
            Op::History { .. } | Op::Watch { .. } | Op::Models { .. } => {
                op.target() == self.session.as_deref()
            }
            Op::Interrupt { .. } | Op::Redirect { .. } => {
                self.write && self.interrupt && op.target() == self.session.as_deref()
            }
            Op::Send { .. } | Op::Steer { .. } => {
                self.write && op.target() == self.session.as_deref()
            }
            _ => false,
        }
    }
}
fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        let db = Connection::open(path)?;
        db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
            CREATE TABLE IF NOT EXISTS grants(peer TEXT PRIMARY KEY,session TEXT NOT NULL,writable INTEGER NOT NULL,until_ts INTEGER NOT NULL,rev TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS commands(peer TEXT NOT NULL,id TEXT NOT NULL,session TEXT NOT NULL,hash TEXT NOT NULL,marker TEXT NOT NULL UNIQUE,state TEXT NOT NULL,detail TEXT NOT NULL,created INTEGER NOT NULL,PRIMARY KEY(peer,id));
            UPDATE commands SET state='unknown' WHERE state='dispatching';")?;
        if !db.column_exists(None, "grants", "can_interrupt")? {
            db.execute(
                "ALTER TABLE grants ADD COLUMN can_interrupt INTEGER NOT NULL DEFAULT 0",
                [],
            )?;
        }
        Ok(Self(Arc::new(Mutex::new(db))))
    }
    async fn db<T: Send + 'static>(
        &self,
        f: impl FnOnce(&mut Connection) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let db = self.0.clone();
        tokio::task::spawn_blocking(move || f(&mut db.lock().expect("store poisoned"))).await?
    }
    pub async fn grant(
        &self,
        peer: String,
        session: String,
        write: bool,
        interrupt: bool,
        seconds: u64,
    ) -> Result<Value> {
        ensure!(!interrupt || write, "BAD_GRANT");
        ensure!((1..=86400).contains(&seconds) && peer != LOCAL, "BAD_GRANT");
        self.db(move |db| {
            let end = now() + seconds as i64;
            db.execute(
                "INSERT OR REPLACE INTO grants(peer,session,writable,until_ts,rev,can_interrupt) VALUES(?,?,?,?,?,?)",
                params![peer, session, write, end, Uuid::new_v4().to_string(), interrupt],
            )?;
            Ok(json!({"expires":end,"session":session,"write":write,"interrupt":interrupt}))
        })
        .await
    }
    // Owner only. Never expose the list through a device operation.
    pub async fn devices(&self) -> Result<Value> {
        self.db(move |db| {
            let mut q = db.prepare("SELECT peer,session,writable,can_interrupt,until_ts FROM grants WHERE until_ts>? ORDER BY until_ts DESC")?;
            let rows = q.query_map([now()], |r| Ok(json!({
                "peer": r.get::<_,String>(0)?, "session": r.get::<_,String>(1)?,
                "write": r.get::<_,bool>(2)?, "interrupt": r.get::<_,bool>(3)?,
                "expires": r.get::<_,i64>(4)?
            })))?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(Value::Array(rows))
        }).await
    }
    pub async fn revoke(&self, peer: String) -> Result<Value> {
        self.db(move |db| {
            Ok(json!({"revoked":db.execute("DELETE FROM grants WHERE peer=?",[peer])?}))
        })
        .await
    }
    pub async fn access(&self, peer: &str) -> Result<Access> {
        if peer == LOCAL {
            return Ok(Access::local());
        }
        let peer = peer.to_owned();
        self.db(move |db| {
            db.query_row(
                "SELECT session,writable,rev,can_interrupt FROM grants WHERE peer=? AND until_ts>?",
                params![peer, now()],
                |r| {
                    Ok(Access {
                        peer: peer.clone(),
                        session: Some(r.get(0)?),
                        write: r.get(1)?,
                        revision: r.get(2)?,
                        interrupt: r.get(3)?,
                    })
                },
            )
            .map_err(|_| anyhow::anyhow!("DENIED"))
        })
        .await
    }
    pub async fn check(&self, a: &Access) -> Result<()> {
        ensure!(self.access(&a.peer).await?.revision == a.revision, "DENIED");
        Ok(())
    }
    /// Atomic durable compare-and-insert. A crash after this commit never triggers replay.
    pub async fn begin(&self, a: &Access, op: &Op) -> Result<Option<String>> {
        ensure!(a.permits(op), "DENIED");
        let (id, session, hash) = keys(op);
        let interrupt = matches!(op, Op::Interrupt { .. } | Op::Redirect { .. });
        let a = a.clone();
        self.db(move|db|{
            let tx=db.transaction()?;
            if a.peer!=LOCAL{
                let ok:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM grants WHERE peer=? AND rev=? AND session=? AND writable=1 AND until_ts>? AND (?=0 OR can_interrupt=1))",params![a.peer,a.revision,session,now(),interrupt],|r|r.get(0))?;
                ensure!(ok,"DENIED");
            }
            if let Some(old)=tx.query_row("SELECT hash FROM commands WHERE peer=? AND id=?",params![a.peer,id],|r|r.get::<_,String>(0)).optional()? {
                ensure!(old==hash,"ID_CONFLICT");return Ok(None)
            }
            let marker=Uuid::new_v4().to_string();
            tx.execute("INSERT INTO commands VALUES(?,?,?,?,?,'dispatching','',?)",params![a.peer,id,session,hash,marker,now()])?;
            tx.commit()?;
            Ok(Some(marker))
        }).await
    }
    pub async fn finish(&self, marker: String, state: &'static str, detail: String) -> Result<()> {
        self.db(move|db|{
            db.execute("UPDATE commands SET state=?,detail=? WHERE marker=? AND (state='dispatching' OR (state='unknown' AND ?='recorded'))",params![state,detail,marker,state])?;
            Ok(())
        }).await
    }
    pub async fn get(&self, a: &Access, id: &str, op: Option<&Op>) -> Result<Option<Value>> {
        let a = a.clone();
        let id = id.to_string();
        let hash = op.map(|v| keys(v).2);
        self.db(move |db| {
            let result = db
                .query_row(
                    "SELECT hash,session,marker,state,detail FROM commands WHERE peer=? AND id=?",
                    params![a.peer, id],
                    |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, String>(3)?,
                            r.get::<_, String>(4)?,
                        ))
                    },
                )
                .optional()?;
            let Some((stored, session, marker, state, detail)) = result else {
                return Ok(None);
            };
            ensure!(a.session.as_ref().is_none_or(|s| s == &session), "DENIED");
            ensure!(hash.is_none_or(|h| h == stored), "ID_CONFLICT");
            Ok(Some(
                json!({"id":id,"session":session,"marker":marker,"state":state,"detail":detail}),
            ))
        })
        .await
    }
}
fn keys(op: &Op) -> (String, String, String) {
    (
        op.command_id().expect("tracked command").into(),
        op.target().unwrap().into(),
        digest(serde_json::to_vec(op).unwrap()),
    )
}
