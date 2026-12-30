//! Guide: docs/components/clients.md
//! Account-level observations only. Never return a native response, identity or process output.
use super::*;
use std::{
    process::Stdio,
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
    sync::Mutex,
    time::timeout,
};

// The owner transport has a 30 s deadline. Leave room for child shutdown,
// history fallback and the reply, even when both live routes time out.
const CODEX_BUDGET: Duration = Duration::from_secs(24);
const SHARED_BUDGET: Duration = Duration::from_secs(8);

type Sample = Option<(Instant, Value)>;
fn cache_seconds(view: &Value) -> u64 {
    view["retry_after"].as_u64().unwrap_or(45)
}
#[derive(Default)]
struct Slot {
    sample: Mutex<Sample>,
    recheck: AtomicBool,
    detected: AtomicBool,
    found_since_read: AtomicBool,
}
impl Slot {
    async fn lock(&self) -> tokio::sync::MutexGuard<'_, Sample> {
        let mut sample = self.sample.lock().await;
        // Consume both observations under the probe lock. A catalog can
        // arrive after a missing CLI but before a history fallback finishes.
        let recheck = self.recheck.swap(false, Ordering::Relaxed);
        let found = self.found_since_read.swap(false, Ordering::Relaxed);
        if let Some((_, view)) = sample.as_ref() {
            let missing = view["status"] == "missing" || view["live_error"] == "missing";
            let failed = view["live_error"].is_string()
                || matches!(
                    view["status"].as_str(),
                    Some("missing" | "unavailable" | "sign_in" | "no_plan")
                );
            if (found && missing) || (recheck && failed) {
                *sample = None;
            }
        }
        sample
    }
}
#[derive(Default)]
pub struct Quotas([Slot; 3]);

fn seconds() -> i64 {
    (now_millis() / 1000) as i64
}
fn recent(observed: Option<i64>, now: i64) -> bool {
    observed.is_none_or(|at| at > now - 86400 && at <= now + 60)
}
fn current(view: &Value, now: i64) -> bool {
    recent(view["observed"].as_i64(), now)
        && view["windows"]
            .as_array()
            .into_iter()
            .flatten()
            .all(|w| w["resets"].as_i64().is_none_or(|t| t > now))
}

impl Quotas {
    // Explicit installation discovery may repair a failed live route. Keep
    // successful observations, and never queue detection behind a slow probe.
    pub fn recheck_installations(&self) {
        for entry in &self.0 {
            entry.recheck.store(true, Ordering::Relaxed);
        }
    }

    // An uninstall/reinstall can occur between identical catalogs. A fresh
    // detection supersedes "missing", but only an installation transition
    // or an explicit owner scan should retry other failures.
    pub fn observe_installations(&self, report: &Value) {
        for (entry, engine) in self.0.iter().zip(task::ENGINES) {
            let found = report[engine]["selected"].is_string();
            if !entry.detected.swap(found, Ordering::Relaxed) && found {
                entry.recheck.store(true, Ordering::Relaxed);
            }
            if found {
                entry.found_since_read.store(true, Ordering::Relaxed);
            }
        }
    }

    pub async fn read(
        &self,
        cfg: &Config,
        library: &library::Library,
        engine: &str,
        refresh: bool,
    ) -> Result<Value> {
        let i = task::ENGINES
            .iter()
            .position(|&h| h == engine)
            .context("BAD_INPUT")?;
        // Collapse duplicate probes of one account without serializing unrelated engines.
        let requested = Instant::now();
        let mut slot = self.0[i].lock().await;
        if let Some((at, view)) = &*slot
            && (!refresh || *at >= requested)
            && at.elapsed() < Duration::from_secs(cache_seconds(view))
            && current(view, seconds())
        {
            return Ok(view.clone());
        }
        let budget = match engine {
            "codex" => CODEX_BUDGET,
            "antigravity" => Duration::from_secs(12),
            _ => Duration::from_secs(8),
        };
        let mut view = match timeout(budget, probe(cfg, library, engine)).await {
            Ok(Ok(view)) => view,
            Ok(Err(e)) if e.to_string() == "AUTH_REQUIRED" => json!({"status":"sign_in"}),
            Ok(Err(e))
                if e.to_string() == "HARNESS_UNAVAILABLE"
                    || e.downcast_ref::<std::io::Error>()
                        .is_some_and(|io| io.kind() == std::io::ErrorKind::NotFound) =>
            {
                json!({"status":"missing"})
            }
            Ok(Err(error)) => json!({
                "status":"unavailable",
                "live_error": launch_error(&error.to_string())
            }),
            Err(_) => json!({"status":"unavailable","live_error":"timeout"}),
        };
        // Retry transient readings sooner, including a successful history
        // fallback. Repeated probes won't fix a missing CLI or credentials.
        if matches!(
            view["live_error"].as_str(),
            Some("timeout" | "unavailable" | "empty" | "launch")
        ) {
            view["retry_after"] = json!(5);
        }
        view["harness"] = json!(engine);
        view["checked"] = json!(seconds());
        *slot = Some((Instant::now(), view.clone()));
        Ok(view)
    }
}

// Keep paths and native diagnostics on the host. A mobile owner can act
// on the same bounded launch failures as the task creation dialog.
fn launch_error(code: &str) -> &'static str {
    match code {
        "HARNESS_DENIED" => "permission",
        "HARNESS_BAD_PATH" => "bad_path",
        "HARNESS_WRAPPER_ONLY" => "wrapper",
        "HARNESS_DESKTOP_ONLY" => "desktop",
        "HARNESS_START_FAILED" => "launch",
        _ => "unavailable",
    }
}

async fn probe(cfg: &Config, library: &library::Library, engine: &str) -> Result<Value> {
    match engine {
        "codex" => {
            // The desktop package can run a private stdio server even when
            // no shared control socket exists. Reserve time for both routes.
            let started = Instant::now();
            let shared = timeout(SHARED_BUDGET, codex::quota(cfg)).await;
            if let Ok(Ok(data)) = &shared
                && let Some(mut view) = live_codex(data, seconds())
            {
                view["source"] = json!("shared");
                return Ok(view);
            }
            let reason = match task::standalone_quota(cfg).await {
                Ok(data) => {
                    if let Some(mut view) = live_codex(&data, seconds()) {
                        view["source"] = json!("standalone");
                        return Ok(view);
                    }
                    "empty"
                }
                Err(err) => match err.to_string().as_str() {
                    "TIMEOUT" => "timeout",
                    "NO_PLAN" => return Ok(json!({"status":"no_plan"})),
                    "CODEX_AUTH_REQUIRED" => return Ok(json!({"status":"sign_in"})),
                    "CODEX_QUOTA_DENIED" => "forbidden",
                    "HARNESS_UNAVAILABLE" => "missing",
                    "CODEX_EXITED" => "launch",
                    "UNSUPPORTED" => "unsupported",
                    code => launch_error(code),
                },
            };
            // A second live route may have a valid login. History cannot establish one.
            if matches!(&shared, Ok(Err(err)) if err.to_string() == "CODEX_AUTH_REQUIRED") {
                return Ok(json!({"status":"sign_in"}));
            }
            if reason == "forbidden"
                || matches!(&shared, Ok(Err(err)) if err.to_string() == "CODEX_QUOTA_DENIED")
            {
                return Ok(json!({"status":"unavailable","live_error":"forbidden"}));
            }
            // Reserve a response even if the index is cold. Never send a path,
            // an upstream error message or the native account response.
            let mut view = json!({"status":"unavailable"});
            let history =
                library.codex_limits(cfg, |at, limits| codex_report(limits, Some(at), seconds()));
            let budget = CODEX_BUDGET
                .saturating_sub(started.elapsed() + Duration::from_millis(250))
                .min(Duration::from_millis(1500));
            if !budget.is_zero()
                && let Ok(Ok(Some(sample))) = timeout(budget, history).await
            {
                view = sample;
                view["source"] = json!("history");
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
            let (raw, success) = run(c, request).await?;
            // The SDK may report a terminal login failure before acknowledging
            // get_usage. Use the same structured evidence as initialization.
            let frame = raw
                .split(|&b| b == b'\n')
                .filter_map(|line| quota_json(line).ok())
                .find(|v| {
                    v["type"] == "control_response" && v["response"]["request_id"] == "quota"
                        || v["type"] == "result" && compat::claude_login_result(v)
                })
                .context("UNSUPPORTED")?;
            if frame["type"] == "result" {
                bail!("AUTH_REQUIRED")
            }
            let result = &frame["response"];
            if result["subtype"] != "success" {
                check_usage_error(&result["error"])?;
                bail!("UNAVAILABLE")
            }
            ensure!(success, "UNAVAILABLE");
            Ok(claude_view(&result["response"], seconds()))
        }
        "antigravity" => {
            let mut c = engine_command(cfg.program("antigravity").await?);
            c.args(["usage", "--json"]);
            let (raw, success) = run(c, &[]).await?;
            let data = quota_json(&raw)?;
            check_usage_error(&data["error"])?;
            ensure!(success, "UNAVAILABLE");
            Ok(agy_view(&data, seconds()))
        }
        _ => bail!("BAD_INPUT"),
    }
}

// Windows launchers may prefix a JSON document or SDK frame with CRLF and a BOM.
fn quota_json(raw: &[u8]) -> serde_json::Result<Value> {
    let raw = raw.trim_ascii_start();
    serde_json::from_slice(raw.strip_prefix(b"\xef\xbb\xbf").unwrap_or(raw))
}

fn check_usage_error(error: &Value) -> Result<()> {
    if !error.is_null() {
        let message = error.as_str().or_else(|| error["message"].as_str());
        if error["code"] == 401 || message.is_some_and(login_required) {
            bail!("AUTH_REQUIRED")
        }
        bail!("UNAVAILABLE")
    }
    Ok(())
}

async fn run(mut c: Command, request: &[u8]) -> Result<(Vec<u8>, bool)> {
    c.current_dir(std::env::temp_dir())
        .env_remove("BRIDGE_STATE")
        .env_remove("BRIDGE_FORWARD_ADDR")
        .env_remove("UPLINK_HOST")
        .env_remove("UPLINK_PORT")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = spawn_engine(&mut c)?;
    if let Some(mut w) = child.stdin.take() {
        w.write_all(request).await?;
    }
    let mut out = child.stdout.take().context("NO_STDOUT")?.take(262145);
    let mut err = child.stderr.take().context("NO_STDERR")?.take(16385);
    let (mut bytes, mut errors) = (vec![], vec![]);
    tokio::try_join!(out.read_to_end(&mut bytes), err.read_to_end(&mut errors))?;
    ensure!(bytes.len() <= 262144 && errors.len() <= 16384, "BAD_FRAME");
    // A failed CLI may report an error on stderr or in its structured reply.
    let success = child.wait().await?.success();
    if !success && login_required(&String::from_utf8_lossy(&errors)) {
        bail!("AUTH_REQUIRED")
    }
    Ok((bytes, success))
}

fn number(v: &Value) -> Option<f64> {
    v.as_f64()
        .or_else(|| v.as_str()?.parse().ok())
        .filter(|v| v.is_finite() && *v >= 0.0)
}
fn stamp(v: &Value) -> Option<i64> {
    // The wire format and all expiry comparisons use whole Unix seconds.
    // Use the same seconds/milliseconds boundary as the two clock displays.
    let epoch = v.as_i64().or_else(|| v.as_str()?.parse::<i64>().ok());
    let at = match epoch {
        Some(ms) if ms >= 100_000_000_000 => ms / 1000,
        Some(seconds) => seconds,
        None => chrono::DateTime::parse_from_rfc3339(v.as_str()?)
            .ok()?
            .timestamp(),
    };
    (at < 100_000_000_000).then_some(at)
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
            | "promax"
            | "edu_plus"
            | "edu_pro"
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
        raw_reset: &Value,
        now: i64,
    ) {
        let reset = stamp(raw_reset);
        let pct = pct.filter(|n| (0.0..=100.0).contains(n));
        if (pct.is_none() && count.is_none())
            || (!raw_reset.is_null() && reset.is_none())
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
    let view = [&data["rateLimitsByLimitId"]["codex"], &data["rateLimits"]]
        .into_iter()
        .find_map(|limits| codex_report(limits, None, now));
    if data["ordinaryUsageAllowed"] == false {
        // This signal covers the account, even when no bucket is available.
        let mut view = view.unwrap_or_else(|| json!({}));
        view["status"] = json!("limited");
        return Some(view);
    }
    view
}

pub(super) fn codex_report(v: &Value, observed: Option<i64>, now: i64) -> Option<Value> {
    if !v.is_object()
        || ["limitId", "limit_id"]
            .iter()
            .any(|key| !v[key].is_null() && v[key] != "codex")
        || !recent(observed, now)
    {
        return None;
    }
    let mut r = Report::default();
    for (key, fallback) in [("primary", "主要限额"), ("secondary", "次要限额")] {
        let w = &v[key];
        let raw = w.get("resetsAt").unwrap_or(&w["resets_at"]);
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
        r.add(&label, pct, None, raw, now);
    }
    if v["credits"]["hasCredits"] != false && v["credits"]["has_credits"] != false {
        r.balance = number(&v["credits"]["balance"]);
    }
    r.unlimited = v["credits"]["unlimited"] == true;
    let mut view = r.view(plan(v.get("planType").unwrap_or(&v["plan_type"])));
    view["observed"] = json!(observed);
    if v["spendControlReached"] == true || v["spend_control_reached"] == true {
        view["status"] = json!("limited");
        return Some(view);
    }
    (view["status"] == "ok").then_some(view)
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
            &w["resets_at"],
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
        } else if name.contains("claude") {
            "Claude"
        } else if name.contains("gpt") {
            "GPT"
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
                &w["reset_time"],
                now,
            );
        }
    }
    r.view(plan(&data["plan"]))
}

#[test]
fn codex_quota_tracks_the_correct_bucket_and_reset() {
    let other = json!({"limitId":"code_review","primary":{"usedPercent":93}});
    assert!(live_codex(&json!({"rateLimits":other}), 10).is_none());
    let data = json!({"rateLimits":other, "rateLimitsByLimitId":{"codex":{
        "primary":{"usedPercent":99,"resetsAt":25},
        "secondary":{"usedPercent":24,"resetsAt":100},
        "credits":{"hasCredits":false,"balance":"10"}}}});
    let first = live_codex(&data, 10).unwrap();
    assert_eq!(first["windows"].as_array().unwrap().len(), 2);
    assert!(first["credits"].is_null() && current(&first, 24) && !current(&first, 25));
    let next = live_codex(&data, 25).unwrap();
    assert_eq!(next["windows"][0]["remaining"], 76.0);
    assert!(live_codex(&data, 100).is_none());
    let mut denied = data;
    denied["ordinaryUsageAllowed"] = json!(false);
    for now in [10, 100] {
        assert_eq!(live_codex(&denied, now).unwrap()["status"], "limited");
    }
}

#[tokio::test]
async fn installation_scan_retires_even_a_late_failed_probe() {
    let quotas = Quotas::default();
    let [live, missing, slow] = &quotas.0;
    *live.lock().await = Some((Instant::now(), json!({"status":"ok"})));
    *missing.lock().await = Some((Instant::now(), json!({"status":"missing"})));
    let installed = json!({"claude":{"selected":"path"}});
    quotas.observe_installations(&installed);
    assert!(missing.lock().await.is_none());
    *missing.lock().await = Some((Instant::now(), json!({"status":"unavailable"})));
    quotas.observe_installations(&installed);
    assert!(missing.lock().await.is_some());
    // No catalog saw the uninstall, but the quota probe did. Reinstall
    // completes before the probe has published its historical fallback.
    let mut probing = missing.lock().await;
    quotas.observe_installations(&installed);
    *probing = Some((
        Instant::now(),
        json!({"status":"ok","live_error":"missing"}),
    ));
    drop(probing);
    assert!(missing.lock().await.is_none());
    *missing.lock().await = Some((Instant::now(), json!({"status":"sign_in"})));
    let mut pending = slow.lock().await;
    quotas.recheck_installations();
    *pending = Some((
        Instant::now(),
        json!({"source":"history","live_error":"launch"}),
    ));
    drop(pending);
    assert!(live.lock().await.is_some());
    assert!(missing.lock().await.is_none());
    assert!(slow.lock().await.is_none());
    // A failure from the new installation is cached as usual.
    *slow.lock().await = Some((Instant::now(), json!({"status":"missing"})));
    assert!(slow.lock().await.is_some());
}

#[test]
fn quota_windows_share_expiry_rules() {
    let now = 1_800_000_000i64;
    let future = (now + 90) * 1000;
    for bad in [json!("bad"), json!(i64::MAX), json!((now - 1) * 1000)] {
        let codex = codex_report(
            &json!({
                "primary":{"usedPercent":95,"resetsAt":bad},
                "secondary":{"usedPercent":75,"resetsAt":future}
            }),
            None,
            now,
        )
        .unwrap();
        let claude = claude_view(
            &json!({"rate_limits":{
                "five_hour":{"utilization":95,"resets_at":bad},
                "seven_day":{"utilization":75,"resets_at":future}
            }}),
            now,
        );
        let agy = agy_view(
            &json!({"command":{"name":"usage","data":{"groups":[
                {"name":"Claude","buckets":[{"remaining_fraction":0.05,"reset_time":bad}]},
                {"name":"GPT","buckets":[{"remaining_fraction":0.25,"reset_time":future}]}
            ]}}}),
            now,
        );
        assert_eq!(agy["windows"][0]["label"], "GPT · 限额");
        for view in [codex, claude, agy] {
            let windows = view["windows"].as_array().unwrap();
            assert_eq!(windows.len(), 1);
            assert_eq!(windows[0]["remaining"], 25.0);
            assert_eq!(windows[0]["resets"], now + 90);
            assert!(!current(&view, now + 90));
        }
    }
}

#[test]
fn unavailable_plan_has_no_remaining_quota() {
    let mut usage = json!({"rate_limits":{"five_hour":{"utilization":13,"resets_at":42}}});
    let view = claude_view(&usage, 0);
    assert_eq!(view["windows"][0]["remaining"], 87.0);
    assert!(current(&view, 41));
    assert!(!current(&view, 42));
    usage["rate_limits_available"] = json!(false);
    let view = claude_view(&usage, 0);
    assert_eq!(view["status"], "no_plan");
    assert_eq!(view["windows"], json!([]));
}
