//! Guide: docs/components/clients.md
//! Account-level observations only. Never return a native response, identity or process output.
use super::*;
use std::{
    process::Stdio,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
    sync::Mutex,
    time::timeout,
};

type Slot = Mutex<Option<(Instant, Value)>>;
#[derive(Default)]
pub struct Quotas([Slot; 3]);

impl Quotas {
    pub async fn read(
        &self,
        cfg: &Config,
        library: &library::Library,
        engine: &str,
    ) -> Result<Value> {
        let i = task::ENGINES
            .iter()
            .position(|&h| h == engine)
            .context("BAD_INPUT")?;
        // Collapse duplicate probes of one account without serializing unrelated engines.
        let mut slot = self.0[i].lock().await;
        if let Some((at, view)) = &*slot
            && at.elapsed() < Duration::from_secs(45)
        {
            return Ok(view.clone());
        }
        let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs() as i64;
        let mut view = match timeout(Duration::from_secs(8), probe(cfg, library, engine, now)).await
        {
            Ok(Ok(view)) => view,
            Ok(Err(e)) if e.to_string() == "AUTH_REQUIRED" => json!({"status":"sign_in"}),
            Ok(Err(e))
                if e.to_string() == "HARNESS_UNAVAILABLE"
                    || e.downcast_ref::<std::io::Error>()
                        .is_some_and(|io| io.kind() == std::io::ErrorKind::NotFound) =>
            {
                json!({"status":"missing"})
            }
            _ => json!({"status":"unavailable"}),
        };
        view["harness"] = json!(engine);
        view["checked"] = json!(now);
        *slot = Some((Instant::now(), view.clone()));
        Ok(view)
    }
}

async fn probe(cfg: &Config, library: &library::Library, engine: &str, now: i64) -> Result<Value> {
    match engine {
        "codex" => {
            // The desktop package can run a private stdio server even when
            // no shared control socket exists. Reserve time for both routes.
            if let Ok(Ok(data)) = timeout(Duration::from_secs(2), codex::quota(cfg)).await
                && let Some(mut view) = live_codex(&data, now)
            {
                view["source"] = json!("shared");
                return Ok(view);
            }
            let reason = match timeout(Duration::from_secs(4), task::standalone_quota(cfg)).await {
                Ok(Ok(data)) => {
                    if let Some(mut view) = live_codex(&data, now) {
                        view["source"] = json!("standalone");
                        return Ok(view);
                    }
                    "empty"
                }
                Err(_) => "timeout",
                Ok(Err(err)) => match err.to_string().as_str() {
                    "CODEX_AUTH_REQUIRED" => return Ok(json!({"status":"sign_in"})),
                    "HARNESS_UNAVAILABLE" | "HARNESS_DESKTOP_ONLY" => "missing",
                    "HARNESS_DENIED" | "HARNESS_START_FAILED" | "CODEX_EXITED" => "launch",
                    "UNSUPPORTED" => "unsupported",
                    _ => "unavailable",
                },
            };
            // Reserve a response even if the index is cold. Never send a path,
            // an upstream error message or the native account response.
            let mut view = json!({"status":"unavailable"});
            if let Ok(Ok(Some(data))) =
                timeout(Duration::from_millis(1500), library.codex_limits(cfg)).await
            {
                let sample = codex_view(&data, now);
                if sample["status"] == "ok" {
                    view = sample;
                    view["source"] = json!("history");
                }
            }
            view["live_error"] = json!(reason);
            Ok(view)
        }
        "claude" => {
            let mut c = engine_command(cfg.program("claude").await?);
            c.args([
                "-p",
                "--verbose",
                "--input-format",
                "stream-json",
                "--output-format",
                "stream-json",
                "--strict-mcp-config",
                "--no-session-persistence",
                "--setting-sources",
                "",
                "--tools",
                "",
            ])
            .env("DISABLE_AUTOUPDATER", "1")
            .env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1");
            // SDK get_usage control only. No user message or slash-command fallback.
            let request=br#"{"type":"control_request","request_id":"quota","request":{"subtype":"get_usage","skip_behaviors":true}}
"#;
            let raw = run(c, request).await?;
            let result = raw
                .split(|&b| b == b'\n')
                .filter_map(|line| quota_json(line).ok())
                .find(|v| {
                    v["type"] == "control_response"
                        && v["response"]["request_id"] == "quota"
                        && v["response"]["subtype"] == "success"
                })
                .context("UNSUPPORTED")?;
            Ok(claude_view(&result["response"]["response"], now))
        }
        "antigravity" => {
            let mut c = engine_command(cfg.program("antigravity").await?);
            c.args(["usage", "--json"]);
            let raw = run(c, &[]).await?;
            Ok(agy_view(&quota_json(&raw)?, now))
        }
        _ => bail!("BAD_INPUT"),
    }
}

// Windows launchers may prefix a JSON document or SDK frame with CRLF and a BOM.
fn quota_json(raw: &[u8]) -> serde_json::Result<Value> {
    let raw = raw.trim_ascii_start();
    serde_json::from_slice(raw.strip_prefix(b"\xef\xbb\xbf").unwrap_or(raw))
}

async fn run(mut c: Command, request: &[u8]) -> Result<Vec<u8>> {
    let mut child = c
        .current_dir(std::env::temp_dir())
        .env_remove("BRIDGE_STATE")
        .env_remove("BRIDGE_FORWARD_ADDR")
        .env_remove("UPLINK_HOST")
        .env_remove("UPLINK_PORT")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    if let Some(mut w) = child.stdin.take() {
        w.write_all(request).await?;
    }
    let mut out = child.stdout.take().context("NO_STDOUT")?.take(262145);
    let mut err = child.stderr.take().context("NO_STDERR")?.take(16385);
    let (mut bytes, mut errors) = (vec![], vec![]);
    tokio::try_join!(out.read_to_end(&mut bytes), err.read_to_end(&mut errors))?;
    ensure!(bytes.len() <= 262144 && errors.len() <= 16384, "BAD_FRAME");
    if !child.wait().await?.success() {
        let e = String::from_utf8_lossy(&errors).to_ascii_lowercase();
        if [
            "sign in",
            "log in",
            "login",
            "not authenticated",
            "not logged",
        ]
        .iter()
        .any(|s| e.contains(s))
        {
            bail!("AUTH_REQUIRED")
        }
        bail!("UNAVAILABLE")
    }
    Ok(bytes)
}

fn number(v: &Value) -> Option<f64> {
    v.as_f64()
        .or_else(|| v.as_str()?.parse().ok())
        .filter(|v| v.is_finite() && *v >= 0.0)
}
fn stamp(v: &Value) -> Option<i64> {
    v.as_i64().or_else(|| {
        chrono::DateTime::parse_from_rfc3339(v.as_str()?)
            .ok()
            .map(|d| d.timestamp())
    })
}
fn plan(v: &Value) -> Option<String> {
    let plan = v.as_str()?.to_ascii_lowercase();
    matches!(
        plan.as_str(),
        "free"
            | "go"
            | "plus"
            | "pro"
            | "prolite"
            | "pro_lite"
            | "team"
            | "business"
            | "edu"
            | "enterprise"
            | "max"
            | "ultra"
    )
    .then_some(plan)
}
#[derive(Default)]
struct Report {
    windows: Vec<Value>,
    balance: Option<f64>,
    unlimited: bool,
}
impl Report {
    fn add(
        &mut self,
        label: &str,
        pct: Option<f64>,
        count: Option<f64>,
        reset: Option<i64>,
        now: i64,
    ) {
        let pct = pct.filter(|n| (0.0..=100.0).contains(n));
        if (pct.is_none() && count.is_none())
            || reset.is_some_and(|at| at <= now)
            || self.windows.len() >= 24
        {
            return;
        }
        self.windows
            .push(json!({"label":label,"remaining":pct,"count":count,"resets":reset}));
    }
    fn view(self, plan: Option<String>) -> Value {
        let known = !self.windows.is_empty() || self.balance.is_some() || self.unlimited;
        json!({"status":if known{"ok"}else{"unavailable"},"plan":plan,
            "windows":self.windows,"credits":self.balance,"unlimited":self.unlimited})
    }
}

fn live_codex(data: &Value, now: i64) -> Option<Value> {
    // Prefer the named bucket. Other metered products have unrelated limits.
    [&data["rateLimitsByLimitId"]["codex"], &data["rateLimits"]]
        .into_iter()
        .filter(|v| v.is_object())
        .map(|limits| codex_report(limits, None, now))
        .find(|view| view["status"] == "ok")
}

fn codex_view(data: &Value, now: i64) -> Value {
    codex_report(&data["rateLimits"], data["observed"].as_i64(), now)
}
fn codex_report(v: &Value, observed: Option<i64>, now: i64) -> Value {
    if observed.is_some_and(|t| t > now + 60 || now - t > 86400) {
        return json!({"status":"unavailable"});
    }
    let mut r = Report::default();
    for (key, fallback) in [("primary", "主要限额"), ("secondary", "次要限额")] {
        let w = &v[key];
        let label = match w
            .get("windowDurationMins")
            .unwrap_or(&w["window_minutes"])
            .as_u64()
        {
            Some(10080) => "每周限额".into(),
            Some(1440) => "每日限额".into(),
            Some(m) if m > 0 && m % 60 == 0 => format!("{} 小时限额", m / 60),
            Some(m) if m > 0 => format!("{m} 分钟限额"),
            _ => fallback.into(),
        };
        let pct = number(w.get("usedPercent").unwrap_or(&w["used_percent"])).map(|p| 100.0 - p);
        r.add(
            &label,
            pct,
            None,
            stamp(w.get("resetsAt").unwrap_or(&w["resets_at"])),
            now,
        );
    }
    r.balance = number(&v["credits"]["balance"]);
    r.unlimited = v["credits"]["unlimited"] == true;
    let mut view = r.view(plan(v.get("planType").unwrap_or(&v["plan_type"])));
    view["observed"] = json!(observed);
    view
}

fn claude_view(v: &Value, now: i64) -> Value {
    let mut r = Report::default();
    let subscription = plan(&v["subscription_type"]);
    // The SDK can retain utilization from a plan that is no longer available.
    if v["rate_limits_available"] == false {
        let mut view = r.view(subscription);
        view["status"] = json!("no_plan");
        return view;
    }
    for (key, label) in [
        ("five_hour", "5 小时限额"),
        ("seven_day", "每周限额"),
        ("seven_day_opus", "Opus 每周限额"),
        ("seven_day_sonnet", "Sonnet 每周限额"),
        ("seven_day_oauth_apps", "应用每周限额"),
        ("extra_usage", "额外用量"),
    ] {
        let w = &v["rate_limits"][key];
        if w["is_enabled"] == false {
            continue;
        }
        r.add(
            label,
            number(&w["utilization"]).map(|p| 100.0 - p),
            None,
            stamp(&w["resets_at"]),
            now,
        );
    }
    r.view(subscription)
}

fn agy_view(v: &Value, now: i64) -> Value {
    let mut r = Report::default();
    if v["command"]["name"] != "usage" {
        return r.view(None);
    }
    let data = &v["command"]["data"];
    for group in data["groups"].as_array().into_iter().flatten() {
        let name = group["name"].as_str().unwrap_or("").to_ascii_lowercase();
        let family = if name.contains("gemini") {
            "Gemini"
        } else if name.contains("claude") && name.contains("gpt") {
            "Claude / GPT"
        } else {
            "模型"
        };
        for w in group["buckets"].as_array().into_iter().flatten() {
            let period = match w["window"].as_str() {
                Some("weekly") => "每周",
                Some("5h") => "5 小时",
                Some("daily") => "每日",
                _ => "限额",
            };
            r.add(
                &format!("{family} · {period}"),
                number(&w["remaining_fraction"]).map(|p| p * 100.0),
                number(&w["remaining_amount"]),
                stamp(&w["reset_time"]),
                now,
            );
        }
    }
    r.view(plan(&data["plan"]))
}

#[test]
fn unavailable_plan_has_no_remaining_quota() {
    let mut usage = json!({"rate_limits":{"five_hour":{"utilization":13}}});
    assert_eq!(claude_view(&usage, 0)["windows"][0]["remaining"], 87.0);
    usage["rate_limits_available"] = json!(false);
    let view = claude_view(&usage, 0);
    assert_eq!(view["status"], "no_plan");
    assert_eq!(view["windows"], json!([]));
}
