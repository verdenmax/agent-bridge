//! Guide: docs/components/ssh.md
//! Routes one operation to one execution computer. SSH configuration is owner-only.
mod install;
mod transport;
mod worker;
pub use worker::{dispatch, run};

use crate::{host::Host, store::Store, wire::*};
use anyhow::{Context, Result, bail, ensure};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};
use tokio::sync::Mutex;
use transport::Link;
use uuid::Uuid;

#[derive(Clone, Serialize, Deserialize)]
struct Profile {
    id: String,
    label: String,
    host: String,
    port: Option<u16>,
    node: String,
    platform: String,
    executable: String,
    version: String,
    enabled: bool,
}
impl Profile {
    fn draft(v: &Value) -> Result<Self> {
        let host = text(v, "host")?;
        let label = v
            .get("label")
            .map(|_| text(v, "label"))
            .transpose()?
            .unwrap_or(host);
        ensure!(
            !label.is_empty()
                && label.chars().count() <= 64
                && !label.chars().any(char::is_control),
            "BAD_FIELD"
        );
        // No option parsing, command snippets, shell expansions or scp paths.
        ensure!(
            host.len() <= 253
                && host.split('@').count() <= 2
                && host.split('@').all(|part| !part.is_empty()
                    && !part.starts_with(['-', '.'])
                    && part
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))),
            "SSH_HOST"
        );
        let port: Option<u16> = serde_json::from_value(v["port"].clone()).context("BAD_FIELD")?;
        ensure!(port != Some(0), "BAD_FIELD");
        Ok(Self {
            id: Uuid::new_v4().simple().to_string(),
            label: label.to_owned(),
            host: host.to_owned(),
            port,
            node: String::new(),
            platform: String::new(),
            executable: String::new(),
            version: String::new(),
            enabled: true,
        })
    }
}
fn text<'a>(v: &'a Value, k: &str) -> Result<&'a str> {
    v[k].as_str().context("BAD_FIELD")
}
pub fn validate_selection(db: &Connection, ids: &[String]) -> Result<()> {
    ensure!(
        !ids.is_empty() && ids.len() <= 33 && ids.iter().collect::<HashSet<_>>().len() == ids.len(),
        "BAD_GRANT"
    );
    for id in ids {
        ensure!(
            id == "local"
                || db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM ssh_nodes WHERE id=?)",
                    [id],
                    |r| r.get::<_, bool>(0)
                )?,
            "BAD_GRANT"
        );
    }
    Ok(())
}
impl Store {
    async fn profiles(&self) -> Result<Vec<Profile>> {
        self.db(|db| {
            let mut stmt = db.prepare("SELECT profile FROM ssh_nodes ORDER BY rowid")?;
            stmt.query_map([], |r| r.get::<_, String>(0))?
                .map(|r| Ok(serde_json::from_str(&r?)?))
                .collect()
        })
        .await
    }
    async fn save_node(&self, row: Profile, new: bool) -> Result<()> {
        self.db(move |db| {
            let data = serde_json::to_string(&row)?;
            if new {
                ensure!(
                    db.query_row("SELECT count(*) FROM ssh_nodes", [], |r| r.get::<_, u32>(0))?
                        < 32,
                    "SSH_LIMIT"
                );
                ensure!(
                    db.execute(
                        "INSERT OR IGNORE INTO ssh_nodes(id,node,profile) VALUES(?,?,?)",
                        params![row.id, row.node, data]
                    )? == 1,
                    "SSH_DUPLICATE"
                );
            } else {
                ensure!(
                    db.execute(
                        "UPDATE ssh_nodes SET profile=? WHERE id=? AND node=?",
                        params![data, row.id, row.node]
                    )? == 1,
                    "SSH_REMOVED"
                );
            }
            Ok(())
        })
        .await
    }
    async fn profile(&self, id: &str) -> Result<Profile> {
        let id = id.to_string();
        self.db(move |db| {
            let value: String = db
                .query_row("SELECT profile FROM ssh_nodes WHERE id=?", [id], |r| {
                    r.get(0)
                })
                .context("SSH_REMOVED")?;
            Ok(serde_json::from_str(&value)?)
        })
        .await
    }
    async fn set_destinations(&self, v: &Value) -> Result<Value> {
        let peer = text(v, "peer")?.to_owned();
        let expected = text(v, "if_revision")?.to_owned();
        let ids: Vec<String> =
            serde_json::from_value(v["destinations"].clone()).context("BAD_GRANT")?;
        self.db(move|db|{
            validate_selection(db,&ids)?;
            let (workspace,root)=if ids.iter().any(|id|id=="local"){("","*")}else{("ssh-only","")};
            let n=db.execute("UPDATE grants SET destinations=?,rev=?,workspace=?,scope_root=?
                WHERE peer=? AND rev=? AND until_ts>unixepoch() AND (scope_root='*' OR workspace='ssh-only') AND session='' AND peer NOT LIKE 'ssh:%'",
                params![serde_json::to_string(&ids)?,Uuid::new_v4().to_string(),workspace,root,peer,expected])?;
            ensure!(n==1,"STALE_GRANT");
            Ok(json!({"destinations":ids}))
        }).await
    }
    async fn forget_node(&self, id: String) -> Result<Value> {
        self.db(move |db| {
            // Never turn an SSH-only grant into a local one, even transiently.
            let tx = db.transaction()?;
            ensure!(
                tx.execute("DELETE FROM ssh_nodes WHERE id=?", [&id])? == 1,
                "SSH_REMOVED"
            );
            let rows = tx
                .prepare(
                    "SELECT peer,destinations FROM grants WHERE destinations LIKE '%'||?||'%'",
                )?
                .query_map([&id], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            for (peer, data) in rows {
                let mut ids: Vec<String> = serde_json::from_str(&data)?;
                ids.retain(|d| d != &id);
                if ids.is_empty() {
                    tx.execute("DELETE FROM grants WHERE peer=?", [peer])?;
                } else {
                    tx.execute(
                        "UPDATE grants SET destinations=?,rev=? WHERE peer=?",
                        params![
                            serde_json::to_string(&ids)?,
                            Uuid::new_v4().to_string(),
                            peer
                        ],
                    )?;
                }
            }
            tx.commit()?;
            Ok(json!({"removed":true}))
        })
        .await
    }
    async fn node(&self) -> Result<String> {
        self.db(|db| {
            Ok(
                db.query_row("SELECT value FROM bridge_identity WHERE slot=1", [], |r| {
                    r.get(0)
                })?,
            )
        })
        .await
    }
}

#[derive(Default)]
struct Slot {
    link: Mutex<Option<Link>>,
}
#[derive(Default)]
pub struct Gateway {
    links: Mutex<HashMap<String, Arc<Slot>>>,
    adding: Mutex<()>,
}
impl Gateway {
    async fn slot(&self, id: &str) -> Arc<Slot> {
        self.links
            .lock()
            .await
            .entry(id.to_owned())
            .or_default()
            .clone()
    }
    pub async fn destinations(&self, db: &Store, peer: &str) -> Result<Value> {
        let owner = peer == LOCAL;
        let grant = db.gateway_access(peer).await?;
        let allowed = |id: &str| owner || grant.destinations.iter().any(|d| d == id);
        let mut list = vec![];
        if allowed("local") {
            list.push(json!({"id":"local","label":"本机","state":"online"}));
        }
        for row in db.profiles().await?.into_iter().filter(|r| allowed(&r.id)) {
            let slot = self.slot(&row.id).await;
            let state = match slot.link.try_lock() {
                _ if !row.enabled => "paused",
                Err(_) => "connecting",
                Ok(guard) if guard.as_ref().is_some_and(Link::alive) => "online",
                _ => "offline",
            };
            let mut item =
                json!({"id":row.id,"label":row.label,"platform":row.platform,"state":state});
            if !owner && row.label == row.host {
                item["label"] = json!(format!("SSH · {}", &row.id[..6]));
            }
            if owner {
                item["host"] = json!(row.host);
                item["port"] = json!(row.port);
            }
            list.push(item);
        }
        ensure!(
            owner || db.gateway_access(peer).await?.revision == grant.revision,
            "DENIED"
        );
        Ok(Value::Array(list))
    }
    pub async fn manage(&self, db: &Store, v: Value) -> Result<Value> {
        let op = text(&v, "op")?;
        match op {
            "ssh_hosts" => return Ok(json!(install::aliases().await)),
            "destinations" => return self.destinations(db, LOCAL).await,
            "device_access" => return db.set_destinations(&v).await,
            "ssh_add" => {
                let _lock = self
                    .adding
                    .try_lock()
                    .map_err(|_| anyhow::anyhow!("SSH_BUSY"))?;
                let mut row = Profile::draft(&v)?;
                install::prepare(&mut row).await?;
                let (link, node) = Link::open(&row).await?;
                ensure!(node != db.node().await?, "SSH_SELF");
                row.node = node;
                db.save_node(row.clone(), true).await?;
                *self.slot(&row.id).await.link.lock().await = Some(link);
                return Ok(json!({"id":row.id,"platform":row.platform,"state":"online"}));
            }
            "ssh_connect" | "ssh_disconnect" | "ssh_remove" => {}
            _ => bail!("DENIED"),
        }
        let id = text(&v, "id")?;
        db.profile(id).await?;
        let slot = self.slot(id).await;
        let mut live = slot.link.lock().await;
        let mut row = db.profile(id).await?;
        if op == "ssh_remove" {
            let result = db.forget_node(row.id).await?;
            live.take();
            self.links.lock().await.remove(id);
            return Ok(result);
        }
        row.enabled = op == "ssh_connect";
        if row.enabled {
            if !live.as_ref().is_some_and(Link::alive) {
                if row.version == crate::RELEASE_TAG.trim() {
                    match Link::open(&row).await {
                        Ok((link, _)) => *live = Some(link),
                        Err(e)
                            if matches!(e.to_string().as_str(), "SSH_WORKER" | "SSH_CONNECT") => {}
                        Err(e) => return Err(e),
                    }
                }
                if !live.as_ref().is_some_and(Link::alive) {
                    install::prepare(&mut row).await?;
                    *live = Some(Link::open(&row).await?.0);
                }
            }
        } else {
            live.take();
        }
        db.save_node(row, false).await?;
        Ok(json!({"state":if live.is_some(){"online"}else{"paused"}}))
    }
    pub async fn forward(&self, db: &Store, peer: &str, id: &str, v: Value) -> Result<Value> {
        // The caller can only choose a saved opaque ID. Never delegate owner
        // configuration, another hop, or a local file manager action.
        let check = || async {
            let a = db.gateway_access(peer).await?;
            ensure!(
                peer == LOCAL
                    || a.machine() && a.workspace && a.destinations.iter().any(|d| d == id),
                "DENIED"
            );
            Ok::<_, anyhow::Error>(a)
        };
        let a = check().await?;
        let engine_check = v == json!({"op":"engine_check"}) && peer == LOCAL;
        let write = if engine_check {
            false
        } else {
            let op = decode(v.clone()).context("BAD_FIELD")?;
            op.validate()?;
            worker::allowed(&op)?;
            ensure!(a.permits(&op), "DENIED");
            op.command_id().is_some()
        };
        ensure!(db.profile(id).await?.enabled, "SSH_PAUSED");
        let slot = self.slot(id).await;
        let mut live = slot.link.lock().await;
        let row = db.profile(id).await?;
        ensure!(row.enabled, "SSH_PAUSED");
        if !live.as_ref().is_some_and(Link::alive) {
            ensure!(row.version == crate::RELEASE_TAG.trim(), "SSH_UPDATE");
            *live = Some(Link::open(&row).await?.0);
        }
        let client = live.as_ref().unwrap().clone();
        drop(live);
        let delegated = worker::delegation(db, &a).await?;
        ensure!(check().await?.revision == a.revision, "DENIED");
        let result = client
            .call(json!({"node":row.node,"caller":delegated,"request":v}))
            .await;
        let valid = check().await.is_ok_and(|g| g.revision == a.revision)
            && db.profile(id).await.is_ok_and(|r| r.enabled);
        ensure!(
            valid,
            "{}",
            if write { "RECEIPT_WITHHELD" } else { "DENIED" }
        );
        let mut data = result?;
        // A worker lease never controls the phone's gateway offline cache.
        if let Some(view) = data.as_object_mut() {
            view.remove("event_cache");
        }
        if let Some(policy) = data.get_mut("file_policy").and_then(Value::as_object_mut) {
            policy.remove("reveal");
        }
        Ok(data)
    }
}
