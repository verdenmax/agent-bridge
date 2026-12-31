//! Guide: docs/components/runtime.md
//! One SQLite writer. The committed dispatch record is the revocation boundary.
//! No DB transaction spans engine/network I/O. No user messages are persisted here.
use crate::engine::files::FilePolicy;
use crate::wire::*;
use anyhow::{Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    path::Path,
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

#[derive(Clone)]
pub struct Store(Arc<Mutex<Connection>>, String);
const UNTIL_REVOKED: i64 = i64::MAX;
#[derive(Default)]
pub struct GrantOptions {
    pub workspace: bool,
    pub scope_root: String,
    pub decide: bool,
    pub files: bool,
    pub persistent: bool,
    pub destinations: Vec<String>,
}
#[derive(Debug, Clone)]
pub struct Access {
    pub peer: String,
    pub session: Option<String>,
    pub write: bool,
    pub interrupt: bool,
    pub revision: String,
    pub expires: Option<i64>,
    pub workspace: bool,
    pub scope_root: String,
    pub decide: bool,
    pub files: bool,
    pub file_policy: FilePolicy,
    pub sandbox: bool,
    pub destinations: Vec<String>,
}
impl Access {
    pub fn machine(&self) -> bool {
        self.peer == LOCAL || self.scope_root == "*"
    }
    pub fn project(&self) -> Option<&Path> {
        (!self.machine() && !self.scope_root.is_empty()).then(|| Path::new(&self.scope_root))
    }
    pub fn local() -> Self {
        Self {
            peer: LOCAL.into(),
            session: None,
            write: true,
            interrupt: true,
            revision: String::new(),
            expires: None,
            workspace: true,
            scope_root: String::new(),
            decide: true,
            files: true,
            file_policy: FilePolicy::local(),
            sandbox: true,
            destinations: vec!["local".into()],
        }
    }
    pub fn permits(&self, op: &Op) -> bool {
        if self.peer == LOCAL {
            return true;
        }
        let target = self.workspace
            || op
                .target()
                .is_some_and(|id| Some(id) == self.session.as_deref());
        match op {
            Op::List | Op::Status { .. } | Op::Catalog { .. } => true,
            Op::Quota { .. } => self.workspace && self.machine(),
            Op::Alerts { .. } => self.write && self.decide,
            Op::FileRoots => self.files && self.file_policy.global(),
            // A file grant never grants control of the owner's desktop.
            Op::RevealFile { .. } => false,
            Op::Files { session, .. }
            | Op::ReadFile { session, .. }
            | Op::FileChunk { session, .. } => {
                self.files
                    && (self.workspace
                        || (session.is_some() && target)
                        || self.file_policy.global())
            }
            Op::Upload { .. } | Op::Stream { .. } => self.write && target,
            Op::Resolve { .. } => self.write && self.decide && target,
            Op::Control { command, .. } if command == "mode" => {
                self.write
                    && target
                    && self.decide
                    && self.workspace
                    && self.sandbox
                    && self.machine()
            }
            Op::Control { command, .. } => {
                self.write
                    && target
                    && if matches!(command.as_str(), "observe" | "detach") {
                        self.decide
                    } else {
                        self.workspace
                    }
            }
            Op::ToolDetail { .. } => self.workspace,
            Op::Library { .. } => self.workspace,
            Op::Outline { session, .. }
            | Op::Around { session, .. }
            | Op::Transcript { session, .. }
            | Op::Attachment { session, .. } => {
                self.workspace || (target && !session.starts_with("log-"))
            }
            Op::Pin { .. } | Op::Create { .. } | Op::Configure { .. } => {
                self.workspace && self.write
            }
            Op::History { .. } | Op::Watch { .. } | Op::Models { .. } => target,
            Op::Interrupt { .. } | Op::Redirect { .. } => self.write && self.interrupt && target,
            Op::Send { .. } | Op::Steer { .. } => {
                self.write
                    && target
                    && (op.reviewer().is_none() || self.decide)
                    && (op.permission().is_none()
                        || (self.sandbox && self.machine() && self.workspace))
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
            UPDATE commands SET state='unknown',detail='DISPATCH_RESTARTED' WHERE state='dispatching';")?;
        if !db.column_exists(None, "grants", "can_interrupt")? {
            db.execute(
                "ALTER TABLE grants ADD COLUMN can_interrupt INTEGER NOT NULL DEFAULT 0",
                [],
            )?;
        }
        if !db.column_exists(None, "grants", "file_policy")? {
            db.execute(
                "ALTER TABLE grants ADD COLUMN file_policy TEXT NOT NULL DEFAULT '{}'",
                [],
            )?;
        }
        if !db.column_exists(None, "grants", "can_files")? {
            db.execute(
                "ALTER TABLE grants ADD COLUMN can_files INTEGER NOT NULL DEFAULT 0",
                [],
            )?;
        }
        if !db.column_exists(None, "grants", "can_sandbox")? {
            db.execute(
                "ALTER TABLE grants ADD COLUMN can_sandbox INTEGER NOT NULL DEFAULT 0",
                [],
            )?;
        }
        if !db.column_exists(None, "grants", "decide")? {
            db.execute(
                "ALTER TABLE grants ADD COLUMN decide INTEGER NOT NULL DEFAULT 0",
                [],
            )?;
        }
        if !db.column_exists(None, "grants", "workspace")? {
            db.execute(
                "ALTER TABLE grants ADD COLUMN workspace TEXT NOT NULL DEFAULT ''",
                [],
            )?;
        }
        if !db.column_exists(None, "grants", "destinations")? {
            db.execute(
                r#"ALTER TABLE grants ADD COLUMN destinations TEXT NOT NULL DEFAULT '["local"]'"#,
                [],
            )?;
        }
        db.execute_batch("CREATE TABLE IF NOT EXISTS ssh_nodes(id TEXT PRIMARY KEY,node TEXT NOT NULL UNIQUE,profile TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS bridge_identity(slot INTEGER PRIMARY KEY, value TEXT NOT NULL)")?;
        db.execute(
            "INSERT OR IGNORE INTO bridge_identity(slot,value) VALUES(1,?)",
            [Uuid::new_v4().simple().to_string()],
        )?;
        for table in ["grants", "commands"] {
            if !db.column_exists(None, table, "scope_root")? {
                db.execute(
                    &format!("ALTER TABLE {table} ADD COLUMN scope_root TEXT NOT NULL DEFAULT ''"),
                    [],
                )?;
            }
        }
        db.execute_batch("CREATE TABLE IF NOT EXISTS pins(identity TEXT PRIMARY KEY, thread_ref TEXT);
            CREATE TABLE IF NOT EXISTS media_names(scope TEXT,signature TEXT,names TEXT NOT NULL,PRIMARY KEY(scope,signature));
            CREATE TABLE IF NOT EXISTS preferences(project TEXT PRIMARY KEY, settings TEXT NOT NULL);")?;
        // Existing project-only pins remain readable without guessing their threads.
        if !db.column_exists(None, "pins", "thread_ref")? {
            db.execute("ALTER TABLE pins ADD COLUMN thread_ref TEXT", [])?;
        }
        Ok(Self(Arc::new(Mutex::new(db)), "test".into()))
    }
    // Native inputs have bytes but lose filenames. Names are presentation metadata,
    // never a source of file paths or read authority. Ambiguous labels stay generic.
    pub async fn remember_names(
        &self,
        scopes: Vec<String>,
        labels: crate::engine::files::Labels,
    ) -> Result<()> {
        self.db(move|db|{
            let tx=db.transaction()?;
            let names=serde_json::to_string(&labels.names)?;
            for scope in scopes{
                tx.execute("INSERT INTO media_names VALUES(?,?,?) ON CONFLICT(scope,signature) DO UPDATE SET names='[]' WHERE names<>excluded.names",params![scope,labels.signature,names])?;
            }
            tx.commit()?;
            Ok(())
        }).await
    }
    pub async fn media_names(
        &self,
        scopes: Vec<String>,
        keys: Vec<crate::engine::files::MediaQuery>,
    ) -> Result<Vec<crate::engine::files::MediaMatch>> {
        self.db(move |db| {
            let mut q =
                db.prepare("SELECT names FROM media_names WHERE scope=? AND signature=?")?;
            keys.into_iter()
                .map(|query| {
                    let scopes = query
                        .source
                        .as_ref()
                        .map_or(scopes.as_slice(), std::slice::from_ref);
                    for key in query.keys {
                        for scope in scopes {
                            if let Some(names) = q
                                .query_row(params![scope, key.signature], |r| r.get::<_, String>(0))
                                .optional()?
                            {
                                let names: Vec<String> = serde_json::from_str(&names)?;
                                // An old collision proves only the presence of equal bytes.
                                // It cannot identify a text filename in a typed message.
                                if key.legacy && names.is_empty() {
                                    return Ok(None);
                                }
                                return Ok(Some((key.count, names)));
                            }
                        }
                    }
                    Ok(None)
                })
                .collect()
        })
        .await
    }
    pub fn for_project(mut self, project: &Path) -> Self {
        self.1 = digest(project.as_os_str().as_encoded_bytes());
        self
    }
    fn check_workspace_write(tx: &Connection, a: &Access) -> Result<()> {
        if a.peer != LOCAL {
            ensure!(tx.query_row("SELECT EXISTS(SELECT 1 FROM grants WHERE peer=? AND rev=? AND (workspace<>'' OR scope_root<>'') AND writable=1 AND until_ts>?)", params![a.peer,a.revision,now()],|r|r.get::<_,bool>(0))?,"DENIED");
        }
        Ok(())
    }
    pub async fn pins(&self, a: &Access) -> Result<std::collections::HashSet<String>> {
        let machine = a.machine();
        self.db(move |db| {
            let mut query = db.prepare(
                "SELECT identity FROM pins
                UNION ALL SELECT thread_ref FROM pins WHERE ? AND thread_ref IS NOT NULL",
            )?;
            Ok(query
                .query_map([machine], |r| r.get(0))?
                .collect::<rusqlite::Result<_>>()?)
        })
        .await
    }
    pub async fn pin(&self, a: &Access, key: PinIdentity, pinned: bool) -> Result<Value> {
        let a = a.clone();
        self.db(move |db| {
            let tx = db.transaction()?;
            Self::check_workspace_write(&tx, &a)?;
            if pinned {
                tx.execute(
                    "INSERT INTO pins(identity,thread_ref) VALUES(?,?)
                     ON CONFLICT(identity) DO UPDATE SET thread_ref=excluded.thread_ref",
                    params![key.scoped, key.reference],
                )?;
            } else {
                tx.execute(
                    "DELETE FROM pins WHERE identity=? OR (? AND thread_ref=?)",
                    params![key.scoped, a.machine(), key.reference],
                )?;
            }
            tx.commit()?;
            Ok(json!({"pinned":pinned}))
        })
        .await
    }
    fn preference_key(&self, a: &Access) -> String {
        if a.machine() {
            "@machine".to_owned()
        } else if let Some(root) = a.project() {
            digest(root.as_os_str().as_encoded_bytes())
        } else {
            self.1.clone()
        }
    }
    fn with_revision(project: &str, mut settings: Value) -> Value {
        settings["revision"] = json!(digest(format!("{project}:{settings}")));
        settings
    }
    fn effective_preferences(db: &Connection, project: &str) -> Result<Value> {
        let row: Option<String> = db
            .query_row(
                "SELECT settings FROM preferences WHERE project=?1 OR project='@machine'
             ORDER BY project=?1 DESC LIMIT 1",
                [project],
                |r| r.get(0),
            )
            .optional()?;
        let settings = match row {
            Some(v) => serde_json::from_str(&v)?,
            None => json!({"harness":"codex","model":"","effort":""}),
        };
        Ok(Self::with_revision(project, settings))
    }
    pub async fn preferences(&self, a: &Access) -> Result<Value> {
        let project = self.preference_key(a);
        self.db(move |db| Self::effective_preferences(db, &project))
            .await
    }
    pub async fn configure(
        &self,
        a: &Access,
        settings: Value,
        expected: Option<String>,
    ) -> Result<Value> {
        let project = self.preference_key(a);
        let a = a.clone();
        self.db(move |db| {
            let tx = db.transaction()?;
            Self::check_workspace_write(&tx, &a)?;
            if let Some(revision) = expected {
                let current = Self::effective_preferences(&tx, &project)?;
                ensure!(current["revision"] == revision, "STALE_DEFAULTS");
            }
            tx.execute(
                "INSERT OR REPLACE INTO preferences VALUES(?,?)",
                params![project, settings.to_string()],
            )?;
            tx.commit()?;
            Ok(Self::with_revision(&project, settings))
        })
        .await
    }
    pub async fn scope(
        &self,
        peer: String,
        workspace: bool,
        decide: bool,
        policy: Option<FilePolicy>,
        sandbox: bool,
        if_revision: Option<String>,
    ) -> Result<Value> {
        ensure!(!sandbox || workspace && decide, "BAD_GRANT");
        let files = policy.is_some();
        let policy = serde_json::to_string(&policy.unwrap_or_default())?;
        let scope = if workspace {
            self.1.clone()
        } else {
            String::new()
        };
        self.db(move |db| {
            // Compare and rotate in the same statement, including across owner windows.
            let changed = db.execute(
                    "UPDATE grants SET workspace=CASE WHEN scope_root='' AND workspace<>'ssh-only' THEN ? ELSE workspace END,decide=?,can_files=?,file_policy=?,can_sandbox=?,rev=? WHERE peer=? AND until_ts>? AND (writable=1 OR ?=0) AND (?=0 OR scope_root='*' OR workspace='ssh-only')
                    AND (session<>'' OR (workspace=? AND workspace<>'') OR ((scope_root<>'' OR workspace='ssh-only') AND ?=1)) AND (? IS NULL OR rev=?)",
                    params![scope,decide,files,policy,sandbox,Uuid::new_v4().to_string(),peer,now(),decide,sandbox,scope,workspace,if_revision,if_revision]
            )?;
            if changed == 0 && let Some(expected) = if_revision {
                let current: bool = db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM grants WHERE peer=? AND rev=? AND until_ts>?)",
                    params![peer,expected,now()],|r|r.get(0))?;
                ensure!(current, "STALE_GRANT");
            }
            ensure!(changed == 1, "DENIED");
            Ok(json!({"workspace":workspace,"decide":decide,"files":files,"sandbox":sandbox}))
        })
        .await
    }
    pub(crate) async fn db<T: Send + 'static>(
        &self,
        f: impl FnOnce(&mut Connection) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let db = self.0.clone();
        tokio::task::spawn_blocking(move || f(&mut db.lock().expect("store poisoned"))).await?
    }
    #[cfg(test)]
    pub async fn grant(
        &self,
        peer: String,
        session: String,
        write: bool,
        interrupt: bool,
        seconds: u64,
    ) -> Result<Value> {
        self.grant_access(
            peer,
            Some(session),
            write,
            interrupt,
            seconds,
            GrantOptions::default(),
        )
        .await
    }
    pub async fn grant_access(
        &self,
        peer: String,
        session: Option<String>,
        write: bool,
        interrupt: bool,
        seconds: u64,
        GrantOptions {
            workspace,
            scope_root,
            decide,
            files,
            persistent,
            mut destinations,
        }: GrantOptions,
    ) -> Result<Value> {
        ensure!(
            session.as_ref().map_or(workspace, |s| !s.is_empty()),
            "BAD_GRANT"
        );
        ensure!(
            scope_root.is_empty()
                || (workspace
                    && session.is_none()
                    && (scope_root == "*" || Path::new(&scope_root).is_absolute())),
            "BAD_GRANT"
        );
        if destinations.is_empty() {
            destinations.push("local".into())
        }
        ensure!(destinations == ["local"] || scope_root == "*", "BAD_GRANT");
        ensure!((!files || workspace) && (!decide || write), "BAD_GRANT");
        let scope = if workspace && scope_root.is_empty() {
            self.1.clone()
        } else {
            String::new()
        };
        ensure!(!interrupt || write, "BAD_GRANT");
        ensure!((1..=86400).contains(&seconds) && peer != LOCAL, "BAD_GRANT");
        self.db(move |db| {
            let end = if persistent { UNTIL_REVOKED } else { now() + seconds as i64 };
            crate::ssh::validate_selection(db,&destinations)?;
            // An older binary understands a machine grant but cannot see
            // destinations. Give SSH-only rows no local root or valid project hash.
            let (scope,scope_root)=if destinations.iter().any(|d|d=="local"){
                (scope,scope_root)
            }else{("ssh-only".into(),String::new())};
            let targets=serde_json::to_string(&destinations)?;
            // Keep existing NOT NULL databases compatible. Only storage encodes None as ''.
            db.execute(
                "INSERT OR REPLACE INTO grants(peer,session,writable,until_ts,rev,can_interrupt,workspace,decide,can_files,scope_root,destinations) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                params![peer, session.as_deref().unwrap_or_default(), write, end, Uuid::new_v4().to_string(), interrupt,scope,decide,files,scope_root,targets],
            )?;
            Ok(json!({"expires":(!persistent).then_some(end),"persistent":persistent,"session":session,"write":write,"interrupt":interrupt}))
        })
        .await
    }
    // Owner only. Never expose the list through a device operation.
    pub async fn devices(&self) -> Result<Value> {
        let project = self.1.clone();
        self.db(move |db| {
            let mut q = db.prepare("SELECT peer,NULLIF(session,''),writable,can_interrupt,until_ts,workspace,decide,can_files,CASE WHEN workspace='ssh-only' THEN '*' ELSE scope_root END,can_sandbox,rev,file_policy,destinations FROM grants WHERE peer NOT LIKE 'ssh:%' AND until_ts>? AND (session<>'' OR workspace=? OR workspace='ssh-only' OR scope_root<>'') ORDER BY until_ts DESC")?;
            let rows = q.query_map(params![now(),project], |r| { let root=r.get::<_,String>(8)?;let expiry=r.get::<_,i64>(4)?; Ok(json!({
                "peer": r.get::<_,String>(0)?, "destinations":serde_json::from_str::<Vec<String>>(&r.get::<_,String>(12)?).map_err(|_|rusqlite::Error::InvalidQuery)?, "session": r.get::<_,Option<String>>(1)?,
                "write": r.get::<_,bool>(2)?, "interrupt": r.get::<_,bool>(3)?,
                "expires": (expiry!=UNTIL_REVOKED).then_some(expiry), "persistent":expiry==UNTIL_REVOKED, "machine":root=="*", "project":Path::new(&root).is_absolute().then_some(&root),"workspace": !root.is_empty()||r.get::<_,String>(5)?==project, "decide":r.get::<_,bool>(6)?, "files":r.get::<_,bool>(7)?, "sandbox":r.get::<_,bool>(9)?, "revision":r.get::<_,String>(10)?, "file_policy":serde_json::from_str::<FilePolicy>(&r.get::<_,String>(11)?).unwrap_or_default()
            }))})?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(Value::Array(rows))
        }).await
    }
    pub async fn revoke(&self, peer: String, if_revision: Option<String>) -> Result<Value> {
        self.db(move |db| {
            let revoked = db.execute(
                "DELETE FROM grants WHERE peer=? AND (? IS NULL OR (rev=? AND until_ts>?))",
                params![peer, if_revision, if_revision, now()],
            )?;
            ensure!(if_revision.is_none() || revoked == 1, "STALE_GRANT");
            Ok(json!({"revoked":revoked}))
        })
        .await
    }
    pub async fn access(&self, peer: &str) -> Result<Access> {
        let access = self.gateway_access(peer).await?;
        ensure!(
            access.destinations.iter().any(|d| d == "local"),
            "DESTINATION_REQUIRED"
        );
        Ok(access)
    }
    pub async fn gateway_access(&self, peer: &str) -> Result<Access> {
        if peer == LOCAL {
            return Ok(Access::local());
        }
        let peer = peer.to_owned();
        let project = self.1.clone();
        self.db(move |db| {
            db.query_row(
                "SELECT NULLIF(session,''),writable,rev,can_interrupt,workspace,decide,can_files,CASE WHEN workspace='ssh-only' THEN '*' ELSE scope_root END,can_sandbox,file_policy,until_ts,destinations FROM grants WHERE peer=? AND until_ts>? AND (session<>'' OR workspace=? OR workspace='ssh-only' OR scope_root<>'')",
                params![peer, now(),project],
                |r| {
                    let until:i64=r.get(10)?;
                    Ok(Access {
                        destinations:serde_json::from_str(&r.get::<_,String>(11)?).map_err(|_|rusqlite::Error::InvalidQuery)?,
                        expires:(until!=UNTIL_REVOKED).then_some(until),
                        peer: peer.clone(),
                        session: r.get(0)?,
                        write: r.get(1)?,
                        revision: r.get(2)?,decide:r.get(5)?,files:r.get(6)?,sandbox:r.get(8)?,
                        file_policy: serde_json::from_str(&r.get::<_,String>(9)?).map_err(|_|rusqlite::Error::InvalidQuery)?,
                        interrupt: r.get(3)?,
                        scope_root:r.get(7)?,workspace: !r.get::<_,String>(7)?.is_empty()||r.get::<_,String>(4)?==project,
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
    // Return inactive grants from the caller's snapshot, so cleanup cannot
    // affect a new grant issued while this query was queued.
    pub async fn retired_grants(&self, mut revisions: HashSet<String>) -> Result<HashSet<String>> {
        self.db(move |db| {
            let mut q = db.prepare("SELECT rev FROM grants WHERE until_ts>?")?;
            for rev in q.query_map([now()], |r| r.get::<_, String>(0))? {
                revisions.remove(&rev?);
            }
            Ok(revisions)
        })
        .await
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
                let ok:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM grants WHERE peer=? AND rev=? AND (session=? OR ?=1) AND writable=1 AND until_ts>? AND (?=0 OR can_interrupt=1))",params![a.peer,a.revision,session,a.workspace,now(),interrupt],|r|r.get(0))?;
                ensure!(ok,"DENIED");
            }
            if let Some(old)=tx.query_row("SELECT hash FROM commands WHERE peer=? AND id=?",params![a.peer,id],|r|r.get::<_,String>(0)).optional()? {
                ensure!(old==hash,"ID_CONFLICT");return Ok(None)
            }
            let marker=Uuid::new_v4().to_string();
            tx.execute("INSERT INTO commands(peer,id,session,hash,marker,state,detail,created,scope_root) VALUES(?,?,?,?,?,'dispatching','',?,?)",params![a.peer,id,session,hash,marker,now(),a.scope_root])?;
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
                    "SELECT hash,session,marker,state,detail,scope_root FROM commands WHERE peer=? AND id=?",
                    params![a.peer, id],
                    |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, String>(3)?,
                            r.get::<_, String>(4)?,r.get::<_, String>(5)?,
                        ))
                    },
                )
                .optional()?;
            let Some((stored, session, marker, state, detail, scope)) = result else {
                return Ok(None);
            };
            ensure!(
                (a.workspace && a.scope_root==scope) || a.session.as_ref() == Some(&session),
                "DENIED"
            );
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
