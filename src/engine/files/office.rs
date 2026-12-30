//! Guide: docs/components/files.md
//! An optional page renderer. Only the already-authorized bytes enter the
//! renderer. Never start an existing desktop office process or pass a host path.
use anyhow::Result;
use serde_json::Value;
use std::fs::File;

#[cfg(not(target_os = "linux"))]
pub(super) fn available() -> bool {
    false
}
#[cfg(not(target_os = "linux"))]
pub(super) fn read(_: &File, _: &str, _: &str, _: usize, _: usize) -> Result<Value> {
    anyhow::bail!("UNSUPPORTED")
}

#[cfg(target_os = "linux")]
pub(super) fn available() -> bool {
    linux::runtime().is_some()
}

#[cfg(target_os = "linux")]
pub(super) fn read(
    file: &File,
    name: &str,
    version: &str,
    offset: usize,
    length: usize,
) -> Result<Value> {
    use super::derived;
    use anyhow::{Context, ensure};
    static PDF: derived::Cache<(Vec<u8>, String)> = derived::Cache::new();
    let ext = name
        .rsplit_once('.')
        .context("UNSUPPORTED")?
        .1
        .to_ascii_lowercase();
    ensure!(
        matches!(ext.as_str(), "doc" | "docx" | "ppt" | "pptx"),
        "UNSUPPORTED"
    );
    let pdf = PDF.get(version, &ext, || {
        let bytes = linux::render(file, &ext).context("OFFICE_UNAVAILABLE")?;
        let hash = super::digest(&bytes);
        Ok((bytes, hash))
    })?;
    // Rendering the same input twice can produce distinct PDF byte offsets.
    // Clients pin the original request AND check the derived stream's stamp.
    let mut result = derived::slice(&pdf.0, &pdf.1, offset, length)?;
    result["source_version"] = Value::String(version.to_owned());
    Ok(result)
}

#[cfg(target_os = "linux")]
mod linux {
    use super::*;
    use anyhow::{Context, bail, ensure};
    use std::{
        fs,
        io::Read,
        os::unix::fs::OpenOptionsExt,
        path::{Path, PathBuf},
        process::{Command, Stdio},
        time::{Duration, Instant},
    };
    pub fn runtime() -> Option<PathBuf> {
        if !Path::new("/usr/bin/bwrap").is_file() || !Path::new("/usr/bin/prlimit").is_file() {
            return None;
        }
        let system = PathBuf::from("/usr/lib/libreoffice");
        if system.join("program/soffice").is_file() {
            return Some(system);
        }
        let private = PathBuf::from(std::env::var_os("HOME")?)
            .join(".local/share/agent-bridge/tools/libreoffice");
        private.join("program/soffice").is_file().then_some(private)
    }
    pub fn render(file: &File, ext: &str) -> Result<Vec<u8>> {
        let runtime = runtime().context("UNAVAILABLE")?;
        let stage = tempfile::Builder::new()
            .prefix("bridge-reader-")
            .tempdir()?;
        let source = stage.path().join("source");
        let output = stage.path().join("result");
        fs::create_dir(&output)?;
        let copied = std::io::copy(
            &mut file.take(super::super::DOWNLOAD as u64 + 1),
            &mut File::create(&source)?,
        )?;
        ensure!(copied <= super::super::DOWNLOAD as u64, "FILE_CHANGED");
        let name = format!("/input.{ext}");
        // No session bus, display, network, user profile or project mount.
        // A per-job PID namespace also terminates workers if the launcher exits.
        let mut cmd = Command::new("/usr/bin/bwrap");
        cmd.env_clear()
            .current_dir("/")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .args([
                "--die-with-parent",
                "--unshare-all",
                "--new-session",
                "--cap-drop",
                "ALL",
                "--ro-bind",
                "/usr",
                "/usr",
                "--tmpfs",
                "/usr/local",
                "--symlink",
                "usr/bin",
                "/bin",
                "--symlink",
                "usr/lib",
                "/lib",
                "--symlink",
                "usr/lib64",
                "/lib64",
                // Some font collections map several GiB per process. Keep
                // the bundled fonts plus bounded common Latin and CJK faces.
                "--tmpfs",
                "/usr/share/fonts",
                "--proc",
                "/proc",
                "--dev",
                "/dev",
                "--size",
                "268435456",
                "--tmpfs",
                "/tmp",
                "--ro-bind-try",
                "/etc/fonts",
                "/etc/fonts",
                "--ro-bind-try",
                "/etc/ld.so.cache",
                "/etc/ld.so.cache",
                "--setenv",
                "HOME",
                "/tmp",
                "--setenv",
                "PATH",
                "/usr/bin:/bin",
                "--setenv",
                "LANG",
                "C.UTF-8",
                "--setenv",
                "SAL_USE_VCLPLUGIN",
                "svp",
                "--setenv",
                "MALLOC_ARENA_MAX",
                "2",
                "--setenv",
                "MAX_CONCURRENCY",
                "2",
            ]);
        for path in [
            "liberation",
            "truetype/liberation",
            "truetype/liberation2",
            "truetype/dejavu",
        ] {
            let dir = Path::new("/usr/share/fonts").join(path);
            if dir.is_dir() {
                cmd.arg("--ro-bind").arg(&dir).arg(&dir);
            }
        }
        for face in [
            "NotoSansCJK-Regular.ttc",
            "NotoSansCJK-Bold.ttc",
            "NotoSerifCJK-Regular.ttc",
            "NotoSerifCJK-Bold.ttc",
            "wqy-zenhei.ttc",
        ] {
            let fonts = Path::new("/usr/share/fonts");
            if let Some(font) = [
                "noto-cjk",
                "opentype/noto",
                "truetype/wqy",
                "wenquanyi/wqy-zenhei",
            ]
            .iter()
            .map(|dir| fonts.join(dir).join(face))
            .find(|p| p.is_file())
            {
                cmd.arg("--ro-bind").arg(&font).arg(fonts.join(face));
            }
        }
        cmd.arg("--ro-bind")
            .arg(runtime)
            .arg("/office")
            .arg("--ro-bind")
            .arg(source)
            .arg(&name)
            .arg("--bind")
            .arg(&output)
            .arg("/output")
            .args([
                "--chdir",
                "/tmp",
                "/usr/bin/prlimit",
                "--cpu=16",
                "--as=2147483648",
                "--fsize=67108864",
                "--core=0",
                "--",
                "/office/program/soffice",
                "-env:UserInstallation=file:///tmp/profile",
                "--headless",
                "--norestore",
                "--nologo",
                "--nodefault",
                "--nofirststartwizard",
                "--convert-to",
                "pdf",
                "--outdir",
                "/output",
            ])
            .arg(name);
        let mut child = cmd.spawn()?;
        let start = Instant::now();
        loop {
            if let Some(status) = child.try_wait()? {
                ensure!(status.success(), "RENDER_FAILED");
                break;
            }
            if start.elapsed() > Duration::from_secs(22) {
                let _ = child.kill();
                let _ = child.wait();
                bail!("RENDER_TIMEOUT");
            }
            std::thread::sleep(Duration::from_millis(35));
        }
        let pdf = fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(output.join("input.pdf"))?;
        ensure!(pdf.metadata()?.is_file(), "RENDER_FAILED");
        let mut bytes = Vec::new();
        pdf.take(super::super::DOWNLOAD as u64 + 1)
            .read_to_end(&mut bytes)?;
        ensure!(
            bytes.len() <= super::super::DOWNLOAD && bytes.starts_with(b"%PDF-"),
            "RENDER_FAILED"
        );
        Ok(bytes)
    }
}
