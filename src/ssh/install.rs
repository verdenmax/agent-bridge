//! Guide: docs/components/ssh.md
//! Provision a content-addressed executable in the SSH user's own home.
use super::transport::{command, execute};
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use std::{env, path::PathBuf, time::Duration};
use tokio::{fs, time::timeout};

pub(super) async fn aliases() -> Vec<String> {
    let path = PathBuf::from(crate::platform::home()).join(".ssh/config");
    let mut result = Vec::new();
    if fs::metadata(&path)
        .await
        .is_ok_and(|s| s.is_file() && s.len() < 1024 * 1024)
        && let Ok(config) = fs::read_to_string(path).await
    {
        for line in config.lines() {
            let mut words = line
                .split('#')
                .next()
                .unwrap_or("")
                .split([' ', '\t', '='])
                .filter(|w| !w.is_empty());
            if words.next().is_some_and(|w| w.eq_ignore_ascii_case("host")) {
                for host in words {
                    if Profile::draft(&json!({"host":host,"label":"ssh"})).is_ok()
                        && !result.iter().any(|v: &String| v == host)
                    {
                        result.push(host.to_owned());
                        if result.len() >= 128 {
                            return result;
                        }
                    }
                }
            }
        }
    }
    result
}

fn powershell(script: &str) -> String {
    let script = format!("$ErrorActionPreference='Stop';{script}");
    let bytes: Vec<_> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    format!(
        "powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand {}",
        STANDARD.encode(bytes)
    )
}
async fn detect(row: &Profile) -> Result<&'static str> {
    let res = execute(command(row, false).arg("uname -sm")).await;
    match res.as_deref() {
        Ok("Linux x86_64") => return Ok("linux-x86_64"),
        Ok("Linux aarch64" | "Linux arm64") => return Ok("linux-aarch64"),
        Err(e) if e.to_string() != "SSH_CONNECT" => return Err(res.unwrap_err()),
        Ok(s) if s.starts_with("Linux ") || s.starts_with("Darwin ") => bail!("SSH_PLATFORM"),
        _ => {}
    }
    let ps = powershell(
        "[System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()",
    );
    let arch = execute(command(row, false).arg(ps))
        .await
        .context("SSH_PLATFORM")?;
    ensure!(arch.eq_ignore_ascii_case("x64"), "SSH_PLATFORM");
    Ok("windows-x86_64")
}

async fn download(name: &str, limit: usize) -> Result<Vec<u8>> {
    let tls = iroh::tls::CaTlsConfig::system().client_config(iroh::tls::default_provider())?;
    let client = reqwest::Client::builder()
        .tls_backend_preconfigured(tls)
        .https_only(true)
        .user_agent("AgentBridge-Worker")
        .timeout(Duration::from_secs(65))
        .build()?;
    let url = format!(
        "https://github.com/verdenmax/agent-bridge/releases/download/{}/{name}",
        crate::RELEASE_TAG.trim()
    );
    let mut response = client.get(url).send().await?.error_for_status()?;
    let mut data = Vec::new();
    while let Some(bytes) = response.chunk().await? {
        ensure!(data.len() + bytes.len() <= limit, "SSH_PACKAGE");
        data.extend_from_slice(&bytes);
    }
    ensure!(!data.is_empty(), "SSH_PACKAGE");
    Ok(data)
}
async fn package(platform: &str, ext: &str) -> Result<(PathBuf, String)> {
    let exe = env::current_exe()?;
    let name = format!("agent-bridge-{platform}{ext}");
    let path = if platform == format!("{}-{}", env::consts::OS, env::consts::ARCH) {
        exe
    } else if let Some(root) = env::var_os("BRIDGE_WORKER_DIR") {
        PathBuf::from(root).join(&name)
    } else {
        let root = crate::platform::default_state()
            .join("workers")
            .join(crate::RELEASE_TAG.trim());
        crate::platform::secure_dir(&root)?;
        let manifest = root.join("SHA256SUMS.txt");
        let sums = match fs::read(&manifest).await {
            Ok(data) => data,
            Err(_) => {
                let data = download("SHA256SUMS.txt", 32768).await?;
                fs::write(&manifest, &data).await?;
                data
            }
        };
        let sums = std::str::from_utf8(&sums)?;
        let expected = sums
            .lines()
            .filter_map(|l| l.split_once("  "))
            .find(|(_, n)| n == &name)
            .context("SSH_PACKAGE")?
            .0;
        let path = root.join(&name);
        if !fs::read(&path)
            .await
            .is_ok_and(|data| digest(data) == expected)
        {
            let data = download(&name, 192 * 1024 * 1024).await?;
            ensure!(digest(&data) == expected, "SSH_CHECKSUM");
            let temp = root.join(Uuid::new_v4().to_string());
            fs::write(&temp, data).await?;
            fs::rename(temp, &path).await?;
        }
        return Ok((path, expected.into()));
    };
    ensure!(path.is_absolute(), "SSH_PACKAGE");
    Ok((path.clone(), digest(fs::read(path).await?)))
}

pub(super) async fn prepare(row: &mut Profile) -> Result<()> {
    timeout(Duration::from_secs(125), install(row))
        .await
        .context("SSH_TIMEOUT")?
}
async fn install(row: &mut Profile) -> Result<()> {
    let platform = detect(row).await?;
    let win = platform.starts_with("windows");
    let ext = if win { ".exe" } else { "" };
    let (path, hash) = package(platform, ext).await.context("SSH_PACKAGE")?;
    let file = format!("ab-{hash}{ext}");
    let dir = ".agent-bridge-workers";
    let stage = format!("upload-{}", Uuid::new_v4().simple());
    // Only protocol constants, UUIDs and a locally computed digest enter these scripts.
    let (check, publish, cleanup) = if win {
        let prefix = format!(
            "$d=Join-Path $HOME '{dir}';$p=Join-Path $d '{file}';$t=Join-Path $d '{stage}';"
        );
        (
            powershell(&format!(
                "{prefix}[void][IO.Directory]::CreateDirectory($d);if ((Get-Item -Force $d).Attributes -band [IO.FileAttributes]::ReparsePoint) {{exit 1}};if(Test-Path -LiteralPath $p){{(Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash}}"
            )),
            powershell(&format!(
                "{prefix}if((Get-FileHash -LiteralPath $t -Algorithm SHA256).Hash -ne '{hash}'){{exit 1}};Move-Item -Force -LiteralPath $t -Destination $p"
            )),
            powershell(&format!("{prefix}Remove-Item -LiteralPath $t -Force")),
        )
    } else {
        let prefix = format!(
            "set -e; umask 077; cd \"$HOME\"; test ! -L {dir}; mkdir -p {dir}; chmod 700 {dir}; cd {dir}; "
        );
        (
            format!("{prefix}if test -f {file}; then sha256sum {file} | cut -c1-64; fi"),
            format!(
                "{prefix}echo '{hash}  {stage}' | sha256sum -c - >/dev/null; chmod 700 {stage}; mv -f {stage} {file}"
            ),
            format!("{prefix}rm -f {stage}"),
        )
    };
    let existing = execute(command(row, false).arg(check))
        .await
        .context("SSH_INSTALL")?;
    if !existing.eq_ignore_ascii_case(&hash) {
        let uploaded = async {
            execute(
                command(row, true)
                    .arg(path)
                    .arg(format!("{}:{dir}/{stage}", row.host)),
            )
            .await
            .context("SSH_COPY")?;
            execute(command(row, false).arg(publish))
                .await
                .context("SSH_INSTALL")
        }
        .await;
        if uploaded.is_err() {
            let _ = execute(command(row, false).arg(cleanup)).await;
        }
        uploaded?;
    }
    row.platform = platform.into();
    row.executable = if win {
        format!(".\\{dir}\\{file}")
    } else {
        format!("./{dir}/{file}")
    };
    row.version = crate::RELEASE_TAG.trim().to_owned();
    Ok(())
}
