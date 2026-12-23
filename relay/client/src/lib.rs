//! Guide: docs/components/relay.md
//! Native clients share exactly one pinned relay and one typed control transport.
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use futures_util::{SinkExt, StreamExt};
use iroh::{
    Endpoint, RelayConfig, RelayMode, RelayProtocolVersion, RelayUrl, SecretKey, endpoint::presets,
};
use iroh_relay::{
    RelayQuicConfig,
    client::ClientBuilder,
    protos::relay::{ClientToRelayMsg as Up, Datagrams, RelayToClientMsg as Down},
    tls::{self, CaTlsConfig},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{net::SocketAddr, time::Duration};
use tokio::time::timeout;

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Profile {
    pub addr: SocketAddr,
    ca: String,
}
impl Profile {
    pub fn parse(code: &str) -> Result<(Self, String)> {
        ensure!(code.len() <= 4096, "BAD_INVITE");
        let data = B64
            .decode(code.trim().strip_prefix("abr3_").context("BAD_INVITE")?)
            .context("BAD_INVITE")?;
        let (profile, token): (Self, String) =
            serde_json::from_slice(&data).context("BAD_INVITE")?;
        profile.tls()?;
        ensure!(
            token == "admin" || token.len() == 64 && token.bytes().all(|b| b.is_ascii_hexdigit()),
            "BAD_INVITE"
        );
        Ok((profile, token))
    }
    pub fn url(&self) -> Result<RelayUrl> {
        Ok(format!("https://{}/", self.addr).parse()?)
    }
    fn tls(&self) -> Result<CaTlsConfig> {
        let ip = self.addr.ip();
        ensure!(
            !ip.is_unspecified()
                && !ip.is_multicast()
                && self.addr.port() > 0
                && self.ca.len() <= 2048,
            "BAD_TICKET"
        );
        let ca = B64.decode(&self.ca).context("BAD_TICKET")?;
        ensure!(!ca.is_empty(), "BAD_TICKET");
        Ok(CaTlsConfig::custom_roots([ca.into()]))
    }
    pub async fn endpoint(&self, key: SecretKey, alpns: Vec<Vec<u8>>) -> Result<Endpoint> {
        let relay = RelayConfig::new(self.url()?, Some(RelayQuicConfig::new(self.addr.port())));
        Ok(Endpoint::builder(presets::Minimal)
            .secret_key(key)
            .alpns(alpns)
            .ca_tls_config(self.tls()?)
            .min_relay_protocol_version(RelayProtocolVersion::V3)
            .relay_mode(RelayMode::Custom(relay.into()))
            .bind()
            .await?)
    }

    // One control RPC per independently authenticated socket. It is never registered
    // in the forwarding table and cannot displace the device's live connection.
    pub async fn request(&self, key: &SecretKey, body: Value) -> Result<Value> {
        timeout(Duration::from_secs(8), self.exchange(key, body))
            .await
            .context("RELAY_OFFLINE")?
    }
    async fn exchange(&self, key: &SecretKey, body: Value) -> Result<Value> {
        let id = key.public();
        let tls = self
            .tls()?
            .client_config(tls::default_provider())
            .context("BAD_TICKET")?;
        let mut io = ClientBuilder::new(self.url()?, key.clone(), iroh::dns::DnsResolver::new())
            .min_protocol_version(RelayProtocolVersion::V3)
            .tls_client_config(tls)
            .auth_token("bridge-control-v1")
            .connect()
            .await
            .context("RELAY_OFFLINE")?;
        let payload = serde_json::to_vec(&body)?;
        ensure!(payload.len() <= 4096, "BAD_FIELD");
        io.send(Up::Datagrams {
            dst_endpoint_id: id,
            datagrams: Datagrams::from(&payload),
        })
        .await
        .context("RELAY_OFFLINE")?;
        if let Some(Ok(Down::Datagrams {
            remote_endpoint_id,
            datagrams,
        })) = io.next().await
            && remote_endpoint_id == id
        {
            let mut value: Value = serde_json::from_slice(&datagrams.contents)?;
            if let Some(code) = value["error"].as_str() {
                bail!("{}", code);
            }
            return Ok(value["data"].take());
        }
        bail!("RELAY_OFFLINE")
    }
}
