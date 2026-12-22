//! Guide: docs/components/clients.md
//! Same transport for Android, iOS and the Linux integration runner.
//! The OS shell supplies its own private key bytes, never web content.
use anyhow::{Context, Result, ensure};
use iroh::{Endpoint, EndpointAddr, SecretKey, endpoint::presets};
use serde_json::{Value, json};
use std::{
    ffi::{CStr, CString, c_char},
    sync::OnceLock,
    time::Duration,
};
use tokio::{runtime::Runtime, sync::Mutex, time::timeout};

const ALPN: &[u8] = b"agent-bridge/1";
// A host opts in with its first successful reply. Old hosts serve one stream per connection.
struct Shared {
    local: iroh::EndpointId,
    target: Value,
    conn: iroh::endpoint::Connection,
}
static SHARED: Mutex<Option<Shared>> = Mutex::const_new(None);
static RT: OnceLock<Runtime> = OnceLock::new();
static ENDPOINT: Mutex<Option<(bool, Endpoint)>> = Mutex::const_new(None);
async fn endpoint(key: SecretKey, relay: bool) -> Result<Endpoint> {
    let mut slot = ENDPOINT.lock().await;
    if let Some((mode, ep)) = &*slot
        && *mode == relay
        && ep.id() == key.public()
    {
        return Ok(ep.clone());
    }
    let b = if relay {
        Endpoint::builder(presets::N0)
    } else {
        Endpoint::builder(presets::Minimal)
    };
    let ep = b.secret_key(key).bind().await?;
    *slot = Some((relay, ep.clone()));
    Ok(ep)
}
async fn call(key: SecretKey, raw: &[u8]) -> Result<Value> {
    ensure!(raw.len() <= 96 * 1024, "BAD_FRAME");
    let req: Value = serde_json::from_slice(raw)?;
    if req["action"] == "identity" {
        return Ok(json!({"ok":true,"data":key.public().to_string()}));
    }
    if req["action"] == "disconnect" {
        SHARED.lock().await.take();
        if let Some((_, ep)) = ENDPOINT.lock().await.take() {
            ep.close().await;
        }
        return Ok(json!({"ok":true,"data":true}));
    }
    ensure!(req["action"] == "rpc", "BAD_FRAME");
    let target = &req["target"];
    ensure!(target["v"] == 1, "BAD_TICKET");
    let addr: EndpointAddr = serde_json::from_value(target["to"].clone()).context("BAD_TICKET")?;
    let relay = target["relay"].as_bool().context("BAD_TICKET")?;
    ensure!(
        addr.addrs.len() <= 32
            && addr
                .addrs
                .iter()
                .all(|a| a.is_ip() || (relay && a.is_relay()))
            && addr.relay_urls().all(|u| u.scheme() == "https"),
        "BAD_TICKET"
    );
    let body = &req["body"];
    ensure!(
        matches!(
            body["op"].as_str(),
            Some(
                "pair_claim"
                    | "pair_poll"
                    | "list"
                    | "catalog"
                    | "configure"
                    | "create"
                    | "library"
                    | "transcript"
                    | "tool_detail"
                    | "resolve"
                    | "control"
                    | "alerts"
                    | "stream"
                    | "upload"
                    | "files"
                    | "read_file"
                    | "watch"
                    | "history"
                    | "models"
                    | "status"
                    | "send"
                    | "steer"
                    | "redirect"
                    | "interrupt"
            )
        ),
        "DENIED"
    );
    let data = serde_json::to_vec(body)?;
    ensure!(data.len() <= 64 * 1024, "BAD_FRAME");
    let ep = endpoint(key, relay).await?;
    let shared = SHARED
        .lock()
        .await
        .as_ref()
        .filter(|s| s.local == ep.id() && &s.target == target && s.conn.close_reason().is_none())
        .map(|s| s.conn.clone());
    let reused = shared.is_some();
    let conn = match shared {
        Some(c) => c,
        None => timeout(Duration::from_secs(12), ep.connect(addr, ALPN)).await??,
    };
    let (mut send, mut recv) = conn.open_bi().await?;
    send.write_all(&data).await?;
    send.finish()?;
    let reply = recv.read_to_end(4 * 1024 * 1024).await?;
    let mut result: Value = serde_json::from_slice(&reply)?;
    if !reused {
        if result["multiplex"] == true && result["ok"] == true {
            let mut pool = SHARED.lock().await;
            if !pool.as_ref().is_some_and(|s| {
                s.local == ep.id() && &s.target == target && s.conn.close_reason().is_none()
            }) {
                *pool = Some(Shared {
                    local: ep.id(),
                    target: target.clone(),
                    conn,
                });
            }
        } else {
            conn.close(0u32.into(), b"done");
        }
    }
    result["reused"] = json!(reused);
    Ok(result)
}
fn process(seed: &[u8], raw: &[u8]) -> String {
    let run = || -> Result<Value> {
        let key = SecretKey::from_bytes(seed.try_into()?);
        let rt = RT.get_or_init(|| {
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
                .expect("runtime")
        });
        rt.block_on(async { timeout(Duration::from_secs(35), call(key, raw)).await? })
    };
    let result = std::panic::catch_unwind(run).unwrap_or_else(|_| Err(anyhow::anyhow!("OFFLINE")));
    result
        .unwrap_or_else(|e| {
            let message = e.to_string();
            let code = match message.as_str() {
                "BAD_TICKET" | "BAD_FRAME" | "DENIED" => message.as_str(),
                _ => "OFFLINE",
            };
            json!({"ok":false,"error":code})
        })
        .to_string()
}

/// Returns UTF-8 JSON. Call from a background queue.
///
/// # Safety
/// seed points to 32 bytes and raw to a NUL-terminated UTF-8 buffer, both valid until return.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ab_call(seed: *const u8, raw: *const c_char) -> *mut c_char {
    if seed.is_null() || raw.is_null() {
        return std::ptr::null_mut();
    }
    let out = unsafe {
        process(
            std::slice::from_raw_parts(seed, 32),
            CStr::from_ptr(raw).to_bytes(),
        )
    };
    CString::new(out).unwrap().into_raw()
}
/// # Safety
/// Pass a result of ab_call exactly once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ab_free(output: *mut c_char) {
    if !output.is_null() {
        drop(unsafe { CString::from_raw(output) })
    }
}

#[cfg(target_os = "android")]
mod android {
    use jni::{
        EnvUnowned,
        errors::ThrowRuntimeExAndDefault,
        jni_mangle,
        objects::{JByteArray, JClass, JObject},
    };

    #[jni_mangle("app.agentbridge.MainActivity")]
    pub fn init<'a>(mut env: EnvUnowned<'a>, _: JClass<'a>, ctx: JObject<'a>) {
        static DNS: std::sync::Once = std::sync::Once::new();
        env.with_env(|env| {
            let vm = env.get_java_vm()?;
            let application = env.new_global_ref(&ctx)?;
            // Iroh's Android resolver needs a live application reference until process exit.
            // The activity may be recreated. Publish exactly one process-wide global ref.
            DNS.call_once(|| unsafe {
                iroh::dns::install_android_jni_context(
                    vm.get_raw().cast(),
                    application.into_raw().cast(),
                )
            });
            rustls_platform_verifier::android::init_with_env(env, ctx)
        })
        .resolve::<ThrowRuntimeExAndDefault>()
    }

    #[jni_mangle("app.agentbridge.MainActivity")]
    pub fn transport<'a>(
        mut env: EnvUnowned<'a>,
        _: JClass<'a>,
        seed: JByteArray<'a>,
        raw: JByteArray<'a>,
    ) -> JByteArray<'a> {
        env.with_env(|env| {
            let bytes = env.convert_byte_array(&seed)?;
            let input = env.convert_byte_array(&raw)?;
            env.byte_array_from_slice(super::process(&bytes, &input).as_bytes())
        })
        .resolve::<ThrowRuntimeExAndDefault>()
    }
}
