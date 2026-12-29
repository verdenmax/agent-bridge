//! Guide: docs/components/clients.md
//! Read-only owner action. Never forward the console origin, a token, or a caller URL.
use anyhow::{Context, Result, bail, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{env, time::Duration};

const REPOSITORY: &str = "https://github.com/verdenmax/agent-bridge/releases";
const API: &str = "https://api.github.com/repos/verdenmax/agent-bridge/releases?per_page=30";
const LIMIT: usize = 2 * 1024 * 1024;

fn package(os: &str, arch: &str, launcher: bool) -> Option<&'static str> {
    match (os, arch) {
        ("windows", "x86_64") => Some("AgentBridge-Windows-x64.zip"),
        ("macos", "x86_64" | "aarch64") => Some("AgentBridge-macOS-universal.zip"),
        ("linux", "x86_64" | "aarch64") if launcher => Some("AgentBridge-Windows-WSL2.zip"),
        ("linux", "x86_64") => Some("AgentBridge-Linux-x86_64.tar.gz"),
        ("linux", "aarch64") => Some("AgentBridge-Linux-aarch64.tar.gz"),
        _ => None,
    }
}

pub(super) fn build_info() -> Value {
    let os = env::consts::OS;
    let arch = env::consts::ARCH;
    // A manually installed Linux binary inside WSL still uses the Linux package.
    let launcher = os == "linux" && env::var("BRIDGE_WSL_PACKAGE").as_deref() == Ok("1");
    json!({"version":crate::RELEASE_TAG.trim(),"platform":if launcher {"wsl2"} else {os},
           "arch":arch,"package":package(os,arch,launcher)})
}

// Same four numeric components as the mobile clients. Stable wins ties.
fn version(tag: &str) -> Option<[u32; 4]> {
    fn part(s: &str) -> Option<u32> {
        if s.len() > 6
            || (s.len() > 1 && s.starts_with('0'))
            || !s.bytes().all(|b| b.is_ascii_digit())
        {
            return None;
        }
        s.parse().ok()
    }
    let tag = tag.strip_prefix('v')?;
    let (base, beta) = match tag.split_once("-beta.") {
        Some((base, n)) => (base, part(n)?),
        None => (tag, u32::MAX),
    };
    let mut parts = base.split('.');
    let numbers = [
        part(parts.next()?)?,
        part(parts.next()?)?,
        part(parts.next()?)?,
        beta,
    ];
    parts.next().is_none().then_some(numbers)
}

#[derive(Deserialize)]
struct Release {
    draft: bool,
    tag_name: String,
    assets: Vec<Asset>,
}
#[derive(Deserialize)]
struct Asset {
    name: String,
    state: String,
    size: u64,
    browser_download_url: String,
}

impl Release {
    fn asset(&self, name: &str) -> Option<&Asset> {
        let mut matches = self.assets.iter().filter(|asset| asset.name == name);
        let asset = matches.next()?;
        let url = format!("{REPOSITORY}/download/{}/{name}", self.tag_name);
        (matches.next().is_none()
            && asset.size > 0
            && asset.state == "uploaded"
            && asset.browser_download_url == url)
            .then_some(asset)
    }
}

fn offer(input: &[u8], mut info: Value) -> Result<Value> {
    let installed =
        version(info["version"].as_str().unwrap_or_default()).context("UPDATE_VERSION")?;
    let releases: Vec<Release> = serde_json::from_slice(input).context("UPDATE_INVALID")?;
    let (latest, release) = releases
        .iter()
        .filter(|r| !r.draft)
        .filter_map(|r| Some((version(&r.tag_name)?, r)))
        .max_by_key(|(v, _)| *v)
        .context("UPDATE_EMPTY")?;
    info["latest"] = json!(release.tag_name);
    info["available"] = json!(latest > installed);
    info["release"] = json!(format!("{REPOSITORY}/tag/{}", release.tag_name));
    if latest > installed {
        let asset = info["package"]
            .as_str()
            .and_then(|name| release.asset(name));
        match (asset, release.asset("SHA256SUMS.txt")) {
            (Some(file), Some(sums)) => {
                info["download"] = json!(file.browser_download_url);
                info["size"] = json!(file.size);
                info["checksums"] = json!(sums.browser_download_url);
            }
            (None, _) if info["package"].is_null() => info["issue"] = json!("UPDATE_PLATFORM"),
            (None, _) => info["issue"] = json!("UPDATE_PACKAGE"),
            (_, None) => info["issue"] = json!("UPDATE_MANIFEST"),
        }
    }
    Ok(info)
}

pub(super) async fn check() -> Result<Value> {
    // Use the existing verified system roots without changing the process TLS defaults.
    let tls = iroh::tls::CaTlsConfig::system()
        .client_config(iroh::tls::default_provider())
        .context("UPDATE_NETWORK")?;
    let client = reqwest::Client::builder()
        .tls_backend_preconfigured(tls)
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .user_agent("AgentBridge-Desktop")
        .timeout(Duration::from_secs(12))
        .build()
        .context("UPDATE_NETWORK")?;
    let mut response = client
        .get(API)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .context("UPDATE_NETWORK")?;
    match response.status().as_u16() {
        200 => (),
        429 => bail!("UPDATE_LIMIT"),
        403 if response
            .headers()
            .get("x-ratelimit-remaining")
            .is_some_and(|v| v == "0")
            || response.headers().contains_key("retry-after") =>
        {
            bail!("UPDATE_LIMIT")
        }
        403 => bail!("UPDATE_DENIED"),
        _ => bail!("UPDATE_SERVICE"),
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.context("UPDATE_NETWORK")? {
        ensure!(bytes.len() + chunk.len() <= LIMIT, "UPDATE_INVALID");
        bytes.extend_from_slice(&chunk);
    }
    offer(&bytes, build_info())
}

#[test]
fn desktop_release_contract() {
    let tag = crate::RELEASE_TAG.trim();
    assert!(version(tag).is_some());
    assert_eq!(
        include_str!("../../docs/releases/desktop.md")
            .lines()
            .next()
            .unwrap(),
        format!("# Agent Bridge {tag}")
    );
    assert!(
        include_str!("../../mobile/android/AndroidManifest.xml")
            .contains(&format!("android:versionName=\"{}\"", &tag[1..]))
    );
    for bad in [
        "v0.01.0",
        "v1.0",
        "v1.0.0-beta.01",
        "v1.0.0-alpha.1",
        "v1.0.0/other",
        "v1.0.0-beta.1000000",
    ] {
        assert!(version(bad).is_none());
    }
    let installed = json!({"version":"v0.1.0-beta.9"});
    let release = |tag: &str, draft: bool| json!({"tag_name":tag,"draft":draft,"assets":[]});
    let mut feed = json!([
        release("v0.1.0-beta.10", false),
        release("v1.0.0", true),
        release("v0.1.0-beta.9", false),
        release("invalid", false)
    ]);
    let check = |feed: &Value, info: Value| offer(feed.to_string().as_bytes(), info).unwrap();
    assert_eq!(check(&feed, installed.clone())["latest"], "v0.1.0-beta.10");
    feed[2] = release("v0.1.0", false);
    assert_eq!(check(&feed, installed.clone())["latest"], "v0.1.0");
    for current in ["v0.1.0", "v0.2.0-beta.1"] {
        assert_eq!(check(&feed, json!({"version":current}))["available"], false);
    }
    assert_eq!(
        offer(b"[]", installed.clone()).unwrap_err().to_string(),
        "UPDATE_EMPTY"
    );
    assert_eq!(
        offer(b"{}", installed.clone()).unwrap_err().to_string(),
        "UPDATE_INVALID"
    );
    assert_eq!(check(&feed, installed.clone())["issue"], "UPDATE_PLATFORM");
    let files = [
        ("windows", "x86_64", false, "Windows-x64.zip"),
        ("macos", "aarch64", false, "macOS-universal.zip"),
        ("macos", "x86_64", false, "macOS-universal.zip"),
        ("linux", "x86_64", false, "Linux-x86_64.tar.gz"),
        ("linux", "aarch64", false, "Linux-aarch64.tar.gz"),
        ("linux", "x86_64", true, "Windows-WSL2.zip"),
    ];
    let asset = |name: &str| json!({"name":name,"size":123,"state":"uploaded","browser_download_url":format!("{REPOSITORY}/download/v0.1.0/{name}")});
    for (os, arch, wsl, suffix) in files {
        let name = package(os, arch, wsl).unwrap();
        assert_eq!(name, format!("AgentBridge-{suffix}"));
        let mut info = installed.clone();
        info["package"] = json!(name);
        let assets = &mut feed[2]["assets"];
        *assets = json!([asset(name), asset("SHA256SUMS.txt")]);
        assert_eq!(check(&feed, info.clone())["size"], 123);
        feed[2]["assets"] = json!([asset(name)]);
        let incomplete = check(&feed, info.clone());
        assert_eq!(incomplete["issue"], "UPDATE_MANIFEST");
        assert!(incomplete.get("download").is_none());
        for bad in [
            json!([asset(name), asset(name), asset("SHA256SUMS.txt")]),
            json!([asset("other"), asset("SHA256SUMS.txt")]),
        ] {
            feed[2]["assets"] = bad;
            let incomplete = check(&feed, info.clone());
            assert_eq!(incomplete["issue"], "UPDATE_PACKAGE");
            assert!(incomplete.get("download").is_none());
        }
        feed[2]["assets"] = json!([asset(name), asset("SHA256SUMS.txt")]);
        feed[2]["assets"][0]["browser_download_url"] = json!("https://example.org/download");
        assert!(check(&feed, info).get("download").is_none());
    }
    assert!(package("windows", "aarch64", false).is_none());
}
