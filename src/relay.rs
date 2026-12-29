//! Guide: docs/components/relay.md
//! Owner-side control. This module is never reachable via a remote engine RPC.
use crate::{desk::Pairing, host::Host, net, platform};
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use bridge_relay_client::Profile;
use iroh::{Endpoint, EndpointAddr, SecretKey};
use serde_json::{Value, json};
use std::{
    io::Write,
    path::{Path, PathBuf},
    sync::Arc,
};
use tokio::{sync::Mutex, task::AbortHandle};

pub struct RelayTicket {
    pub target: Value,
    pub compatibility_root: Option<Profile>,
}

struct Joined {
    revision: String,
    profile: Profile,
    ep: Endpoint,
    listener: AbortHandle,
}
impl Drop for Joined {
    fn drop(&mut self) {
        self.listener.abort();
    }
}
// Management forms belong to the exact local configuration they opened
// against, including a previously empty slot. Never expose profile material.
struct Admin {
    profile: Option<Profile>,
    revision: String,
}
impl Admin {
    fn check(&self, request: &Value) -> Result<()> {
        ensure!(
            request
                .get("if_admin_revision")
                .is_none_or(|revision| revision == &self.revision),
            "STALE_ADMIN"
        );
        Ok(())
    }
}
pub struct Relay {
    dir: PathBuf,
    key: SecretKey,
    member: Mutex<Option<Joined>>,
    admin: Mutex<Admin>,
    // Only relay_manage may use this key, and only with its pinned profile.
    admin_key: Option<SecretKey>,
    host: Arc<Host>,
    pairing: Pairing,
}
fn read(dir: &Path, name: &str) -> Result<Option<Profile>> {
    let path = dir.join(name);
    if !path.try_exists()? {
        return Ok(None);
    }
    Ok(Some(serde_json::from_reader(platform::private_key(
        &path,
    )?)?))
}
const ADMIN: &str = "relay-owner.json";
const MEMBER: &str = "relay-host.json";
impl Relay {
    pub async fn open(
        dir: &Path,
        ep: &Endpoint,
        host: Arc<Host>,
        pairing: Pairing,
        admin_state: Option<&Path>,
    ) -> Result<Self> {
        let (admin, admin_key) = match admin_state {
            Some(root) => {
                ensure!(
                    root.is_absolute() && platform::owned_dir(root),
                    "UNSAFE_ADMIN_STATE"
                );
                platform::secure_dir(root)?;
                let profile = read(root, ADMIN)?.context("MISSING_ADMIN_PROFILE")?;
                let key = net::read_secret(root)?;
                ensure!(key.public() != ep.id(), "EXPECTED_SEPARATE_ADMIN");
                (Some(profile), Some(key))
            }
            None => (read(dir, ADMIN)?, None),
        };
        let this = Self {
            dir: dir.to_owned(),
            key: ep.secret_key().clone(),
            member: Mutex::new(None),
            admin: Mutex::new(Admin {
                profile: admin,
                revision: uuid::Uuid::new_v4().to_string(),
            }),
            admin_key,
            host,
            pairing,
        };
        if let Some(profile) = read(dir, MEMBER)? {
            *this.member.lock().await = Some(this.start(profile).await?);
        }
        Ok(this)
    }
    fn save(&self, name: &str, p: &Profile) -> Result<()> {
        let path = self.dir.join(name);
        let tmp = self.dir.join(format!("{}.tmp", uuid::Uuid::new_v4()));
        let mut f = platform::state_file(&tmp, true)?;
        f.write_all(&serde_json::to_vec(p)?)?;
        f.sync_all()?;
        drop(f);
        std::fs::rename(tmp, path)?;
        Ok(())
    }
    async fn start(&self, profile: Profile) -> Result<Joined> {
        let ep = profile
            .endpoint(self.key.clone(), vec![net::ALPN.to_vec()])
            .await?;
        let listener = tokio::spawn(net::listen(
            ep.clone(),
            self.host.clone(),
            self.pairing.clone(),
            None,
        ))
        .abort_handle();
        Ok(Joined {
            revision: uuid::Uuid::new_v4().to_string(),
            profile,
            ep,
            listener,
        })
    }
    pub async fn joined(&self) -> bool {
        self.member.lock().await.is_some()
    }
    pub async fn action(&self, v: &Value) -> Result<Value> {
        match v["op"].as_str() {
            Some("relay_info") => {
                let member = self.member.lock().await;
                let admin = self.admin.lock().await;
                Ok(
                    json!({"owner":admin.profile.is_some(),"admin_revision":admin.revision,
                    "joined":member.is_some(),
                    "separate_admin":self.admin_key.is_some(),
                    "revision":member.as_ref().map(|m|&m.revision),
                    "address":member.as_ref().map(|m|m.profile.addr())}),
                )
            }
            Some("relay_join" | "relay_preview") => {
                let (profile, token) = Profile::parse(v["code"].as_str().context("BAD_INVITE")?)?;
                let preview = v["op"] == "relay_preview";
                if token == "admin" {
                    ensure!(self.admin_key.is_none(), "DENIED");
                    profile.request(&self.key, json!({"op":"overview"})).await?;
                    let mut admin = self.admin.lock().await;
                    admin.check(v)?;
                    if !preview && admin.profile.as_ref() != Some(&profile) {
                        self.save(ADMIN, &profile)?;
                        admin.profile = Some(profile.clone());
                        admin.revision = uuid::Uuid::new_v4().to_string();
                    }
                    return Ok(
                        json!({"owner":true,"address":profile.addr(),"admin_revision":admin.revision}),
                    );
                }
                let mut member = self.member.lock().await;
                ensure!(
                    member.as_ref().is_none_or(|m| m.profile == profile),
                    "ALREADY_JOINED"
                );
                let mut result = profile
                    .request(
                        &self.key,
                        json!({"op":if preview{"preview"}else{"redeem"},"token":token}),
                    )
                    .await?;
                result["address"] = json!(profile.addr());
                if !preview && member.is_none() {
                    let joined = self.start(profile.clone()).await?;
                    self.save(MEMBER, &profile)?;
                    *member = Some(joined);
                }
                Ok(result)
            }
            Some("relay_leave") => {
                let mut slot = self.member.lock().await;
                // A reconnect to the same endpoint is also a new decision.
                if let Some(expected) = v.get("if_revision") {
                    ensure!(
                        slot.as_ref().is_some_and(|m| expected == &m.revision),
                        "STALE_RELAY"
                    );
                }
                ensure!(slot.is_some(), "DENIED");
                std::fs::remove_file(self.dir.join(MEMBER))?;
                if let Some(old) = slot.take() {
                    old.ep.close().await;
                }
                Ok(json!(true))
            }
            Some("relay_manage") => {
                let profile = {
                    let admin = self.admin.lock().await;
                    admin.check(v)?;
                    admin.profile.clone().context("DENIED")?
                };
                let cmd = &v["request"];
                ensure!(
                    matches!(
                        cmd["op"].as_str(),
                        Some(
                            "overview"
                                | "invite"
                                | "suspend"
                                | "resume"
                                | "extend"
                                | "add"
                                | "replace"
                                | "reissue"
                                | "revoke"
                                | "void"
                                | "limits"
                        )
                    ),
                    "DENIED"
                );
                let key = self.admin_key.as_ref().unwrap_or(&self.key);
                let mut reply = profile.request(key, cmd.clone()).await?;
                if let Some(token) = reply.as_object_mut().and_then(|r| r.remove("token")) {
                    reply["code"] = json!(format!(
                        "abr3_{}",
                        B64.encode(serde_json::to_vec(&json!([profile, token]))?)
                    ));
                }
                Ok(reply)
            }
            Some("relay_usage") => self.control(json!({"op":"usage"})).await,
            _ => bail!("DENIED"),
        }
    }
    pub async fn control(&self, body: Value) -> Result<Value> {
        let profile = self
            .member
            .lock()
            .await
            .as_ref()
            .context("DENIED")?
            .profile
            .clone();
        profile.request(&self.key, body).await
    }
    pub async fn ticket(&self) -> Result<Option<RelayTicket>> {
        let member = self.member.lock().await;
        let Some(m) = member.as_ref() else {
            return Ok(None);
        };
        let entry = m.profile.request(&self.key, json!({"op":"ticket"})).await?;
        let mut to = EndpointAddr::new(m.ep.id());
        let addr = m.ep.addr();
        for a in addr
            .ip_addrs()
            .filter(|a| match a {
                std::net::SocketAddr::V4(s) => s.ip().is_private(),
                std::net::SocketAddr::V6(s) => s.ip().octets()[0] & 0xe0 == 0x20,
            })
            .take(5)
        {
            to = to.with_ip_addr(*a);
        }
        // The authenticated ticket response advertises whether this relay
        // supplies the root on both transports. Always derive trust locally.
        let (v, service, compatibility_root) = if entry["qr_v4"] == true {
            (4, m.profile.pinned()?, Some(m.profile.clone()))
        } else {
            (3, m.profile.clone(), None)
        };
        Ok(Some(RelayTicket {
            target: json!({"v":v,"relay":false,"to":to,"service":service,"entry":entry["token"]}),
            compatibility_root,
        }))
    }
}
