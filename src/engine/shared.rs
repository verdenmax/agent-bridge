//! Guide: docs/components/antigravity.md
//! Local, interactive Google CLI handoff. An open file is not a project-scoped grant.
use super::*;
use std::{collections::HashSet, io::IsTerminal, process::Stdio};
use tokio::{
    io::AsyncReadExt,
    time::{Duration, timeout},
};
use uuid::Uuid;

// The local join is a standalone command, separate from the running host.
// Resolve once so that help, status and join address the same program.
async fn program() -> Result<PathBuf> {
    #[cfg(windows)]
    return crate::platform::Installations::default()
        .program(Path::new("agy"), "antigravity")
        .await;
    #[cfg(unix)]
    Ok("agy".into())
}

async fn read(exe: &Path, args: &[&str]) -> Result<String> {
    timeout(Duration::from_secs(12), async {
        let mut child = engine_command(exe)
            .args(args)
            .env("NO_COLOR", "1")
            .env("LANG", "C.UTF-8")
            .stdin(Stdio::null())
            .stderr(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()?;
        let mut out = Vec::new();
        let mut err = Vec::new();
        let mut stdout = child.stdout.take().unwrap().take(4_194_305);
        let mut stderr = child.stderr.take().unwrap().take(4_194_305);
        tokio::try_join!(stdout.read_to_end(&mut out), stderr.read_to_end(&mut err))?;
        ensure!(out.len() + err.len() <= 4_194_304, "AGY_OUTPUT_TOO_LARGE");
        ensure!(child.wait().await?.success(), "AGY_UNAVAILABLE");
        // Some CLI builds write all human-readable output to stderr.
        let bytes = if out.is_empty() { err } else { out };
        Ok(String::from_utf8(bytes)?.trim().to_string())
    })
    .await?
}

fn uuid(s: &str) -> bool {
    Uuid::parse_str(s).is_ok_and(|id| id.to_string() == s)
}

// Parse only the documented fixed columns. Never match "active" inside a title.
pub(crate) fn active_ids(output: &str) -> Result<Vec<String>> {
    Ok(statuses(output)?
        .into_iter()
        .filter_map(|(id, active)| active.then_some(id))
        .collect())
}
pub(super) async fn idle(exe: &Path, id: &str) -> Result<bool> {
    let output = read(exe, &["conversations", "list", "--limit", "0"]).await?;
    let active = statuses(&output)?
        .into_iter()
        .find(|(s, _)| s == id)
        .context("NO_HISTORY")?
        .1;
    Ok(!active)
}
fn statuses(output: &str) -> Result<Vec<(String, bool)>> {
    if output.trim() == "No saved conversations found." {
        return Ok(Vec::new());
    }
    let mut lines = output.lines();
    ensure!(
        lines.any(|l| l
            .split_whitespace()
            .eq(["ID", "SIZE", "MODIFIED", "STATUS", "TITLE"])),
        "UNKNOWN_AGY_FORMAT"
    );
    let mut ids = Vec::new();
    let mut seen = HashSet::new();
    for line in lines {
        if line.trim().is_empty() {
            break;
        }
        let fields: Vec<_> = line.split_whitespace().take(7).collect();
        ensure!(
            fields.len() >= 5 && uuid(fields[0]) && seen.insert(fields[0]),
            "UNKNOWN_AGY_FORMAT"
        );
        let status = if fields[1].parse::<f64>().is_ok()
            && matches!(
                fields[2],
                "B" | "KB" | "MB" | "GB" | "TB" | "KiB" | "MiB" | "GiB" | "TiB"
            ) {
            5
        } else {
            4
        };
        match fields.get(status).copied() {
            Some("active") => ids.push((fields[0].to_owned(), true)),
            Some("idle") => ids.push((fields[0].to_owned(), false)),
            _ => bail!("UNKNOWN_AGY_FORMAT"),
        }
    }
    Ok(ids)
}

async fn check_join(exe: &Path, target: &str) -> Result<()> {
    let help = read(exe, &["--help"]).await?;
    let declares = |key: &str| {
        help.lines()
            .any(|line| line.split_whitespace().next() == Some(key))
    };
    ensure!(declares("--server") && declares(target), "UNSUPPORTED");
    Ok(())
}

pub async fn active() -> Result<Value> {
    inspect(&program().await?).await
}

async fn inspect(exe: &Path) -> Result<Value> {
    let state = read(exe, &["server", "status"]).await?;
    let status = state
        .lines()
        .find_map(|l| l.trim().strip_prefix("Status: "))
        .unwrap_or("");
    let server = match status {
        "inactive" => "inactive",
        "running" | "active" => "running",
        _ => "unknown",
    };
    let ids = active_ids(&read(exe, &["conversations", "list", "--limit", "0"]).await?)?;
    Ok(json!({"scope":"local_account","shared_server":server,"active_ids":ids}))
}

pub async fn join(id: Option<&str>) -> Result<()> {
    ensure!(
        std::io::stdin().is_terminal() && std::io::stdout().is_terminal(),
        "TERMINAL_REQUIRED"
    );
    let exe = program().await?;
    let mut client = engine_command(&exe).into_std();
    // This flag makes an absent daemon fatal instead of starting a second runtime.
    client.arg("--server");
    if let Some(id) = id {
        ensure!(uuid(id), "BAD_SESSION");
        check_join(&exe, "--conversation").await?;
        let found = inspect(&exe).await?;
        ensure!(found["shared_server"] == "running", "NO_SHARED_SERVER");
        ensure!(
            found["active_ids"]
                .as_array()
                .unwrap()
                .iter()
                .any(|v| v == id),
            "NOT_ACTIVE"
        );
        client.args(["--conversation", id]);
    } else {
        check_join(&exe, "agentview").await?;
        client.arg("agentview");
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        Err(client.exec().into())
    }
    #[cfg(windows)]
    {
        ensure!(client.status()?.success(), "HARNESS_UNAVAILABLE");
        Ok(())
    }
}
