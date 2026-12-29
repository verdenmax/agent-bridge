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
use sha2::{Digest, Sha256};
use std::{net::SocketAddr, time::Duration};
use tokio::time::{Instant, timeout_at};

mod pin;

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(untagged, deny_unknown_fields)]
pub enum Profile {
    Full { addr: SocketAddr, ca: String },
    Pinned { addr: SocketAddr, ca_sha256: String },
}
impl Profile {
    pub fn addr(&self) -> SocketAddr {
        match self {
            Self::Full { addr, .. } | Self::Pinned { addr, .. } => *addr,
        }
    }
    pub fn pinned(&self) -> Result<Self> {
        let Self::Full { addr, ca } = self else {
            bail!("BAD_TICKET")
        };
        let der = B64.decode(ca).context("BAD_TICKET")?;
        ensure!(!der.is_empty() && der.len() <= 1536, "BAD_TICKET");
        Ok(Self::Pinned {
            addr: *addr,
            ca_sha256: B64.encode(Sha256::digest(der)),
        })
    }
    pub fn from_target(target: &Value) -> Result<Self> {
        let profile: Self =
            serde_json::from_value(target["service"].clone()).context("BAD_TICKET")?;
        ensure!(
            matches!(
                (target["v"].as_u64(), &profile),
                (Some(3), Self::Full { .. }) | (Some(4), Self::Pinned { .. })
            ),
            "BAD_TICKET"
        );
        profile.tls()?;
        Ok(profile)
    }
    pub fn parse(code: &str) -> Result<(Self, String)> {
        ensure!(code.len() <= 4096, "BAD_INVITE");
        let data = B64
            .decode(code.trim().strip_prefix("abr3_").context("BAD_INVITE")?)
            .context("BAD_INVITE")?;
        let (profile, token): (Self, String) =
            serde_json::from_slice(&data).context("BAD_INVITE")?;
        ensure!(matches!(profile, Self::Full { .. }), "BAD_INVITE");
        profile.tls()?;
        ensure!(
            token == "admin" || token.len() == 64 && token.bytes().all(|b| b.is_ascii_hexdigit()),
            "BAD_INVITE"
        );
        Ok((profile, token))
    }
    pub fn url(&self) -> Result<RelayUrl> {
        Ok(format!("https://{}/", self.addr()).parse()?)
    }
    fn tls(&self) -> Result<CaTlsConfig> {
        let ip = self.addr().ip();
        ensure!(
            !ip.is_unspecified() && !ip.is_multicast() && self.addr().port() > 0,
            "BAD_TICKET"
        );
        match self {
            Self::Full { ca, .. } => {
                ensure!(!ca.is_empty() && ca.len() <= 2048, "BAD_TICKET");
                let ca = B64.decode(ca).context("BAD_TICKET")?;
                Ok(CaTlsConfig::custom_roots([ca.into()]))
            }
            Self::Pinned { ca_sha256, .. } => {
                ensure!(ca_sha256.len() == 43, "BAD_TICKET");
                let digest = B64
                    .decode(ca_sha256)
                    .context("BAD_TICKET")?
                    .try_into()
                    .map_err(|_| anyhow::anyhow!("BAD_TICKET"))?;
                Ok(pin::config(ip, digest))
            }
        }
    }
    pub async fn endpoint(&self, key: SecretKey, alpns: Vec<Vec<u8>>) -> Result<Endpoint> {
        let relay = RelayConfig::new(self.url()?, Some(RelayQuicConfig::new(self.addr().port())));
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
        let deadline = Instant::now() + Duration::from_secs(8);
        // Before a verified connection, no claim was submitted. Avoid
        // starting receipt recovery on a failed or stalled v4 handshake.
        let connect_error = match self {
            Self::Pinned { .. } => "RELAY_CONNECT",
            Self::Full { .. } => "RELAY_OFFLINE",
        };
        let id = key.public();
        let tls = self
            .tls()?
            .client_config(tls::default_provider())
            .context("BAD_TICKET")?;
        let builder = ClientBuilder::new(self.url()?, key.clone(), iroh::dns::DnsResolver::new())
            .min_protocol_version(RelayProtocolVersion::V3)
            .tls_client_config(tls)
            .auth_token("bridge-control-v1");
        let mut io = timeout_at(deadline, builder.connect())
            .await
            .context(connect_error)?
            .context(connect_error)?;
        let payload = serde_json::to_vec(&body)?;
        ensure!(payload.len() <= 4096, "BAD_FIELD");
        timeout_at(
            deadline,
            io.send(Up::Datagrams {
                dst_endpoint_id: id,
                datagrams: Datagrams::from(&payload),
            }),
        )
        .await
        .context("RELAY_OFFLINE")?
        .context("RELAY_OFFLINE")?;
        if let Some(Ok(Down::Datagrams {
            remote_endpoint_id,
            datagrams,
        })) = timeout_at(deadline, io.next())
            .await
            .context("RELAY_OFFLINE")?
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
