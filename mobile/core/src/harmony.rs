//! Guide: docs/components/clients.md
//! HarmonyOS supplies the app-private root and a separate Asset Store key.
//! Only fixed names and validated slots are addressable from the page.
use super::*;
use ring::{
    aead,
    rand::{SecureRandom, SystemRandom},
};
use std::{
    fs,
    io::{ErrorKind, Read, Write},
    path::Path,
};

const LIMIT: usize = 642 * 1024;
const TAG: usize = 16;
static STORAGE: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn read(path: &Path, key: &aead::LessSafeKey, label: &str) -> Result<Option<Vec<u8>>> {
    let file = match fs::File::open(path) {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        file => file?,
    };
    let mut bytes = Vec::new();
    file.take((LIMIT + 12 + TAG + 1) as u64)
        .read_to_end(&mut bytes)?;
    ensure!((12 + TAG..=LIMIT + 12 + TAG).contains(&bytes.len()));
    let (iv, cipher) = bytes.split_at_mut(12);
    let plain = key.open_in_place(
        aead::Nonce::try_assume_unique_for_key(iv)?,
        aead::Aad::from(label),
        cipher,
    )?;
    Ok(Some(plain.to_vec()))
}
fn write(path: &Path, key: &aead::LessSafeKey, label: &str, mut bytes: Vec<u8>) -> Result<()> {
    ensure!(bytes.len() <= LIMIT);
    let mut iv = [0; 12];
    SystemRandom::new().fill(&mut iv)?;
    key.seal_in_place_append_tag(
        aead::Nonce::assume_unique_for_key(iv),
        aead::Aad::from(label),
        &mut bytes,
    )?;
    let temp = path.with_extension("next");
    let mut file = fs::File::create(&temp)?;
    file.write_all(&iv)?;
    file.write_all(&bytes)?;
    file.sync_data()?;
    fs::rename(temp, path)?;
    Ok(())
}
fn checked(value: &Value, len: usize) -> Result<&str> {
    let s = value.as_str().context("BAD_INPUT")?;
    ensure!(
        s.len() == len
            && s.bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()),
        "BAD_INPUT"
    );
    Ok(s)
}
fn active(book: &Value) -> Result<&str> {
    let id = checked(&book["active"], 64)?;
    let rows = book["entries"].as_array().context("BAD_TICKET")?;
    ensure!(
        rows.iter()
            .filter(|r| r["target"]["to"]["id"] == id)
            .count()
            == 1,
        "BAD_TICKET"
    );
    Ok(id)
}
fn storage(root: &Path, secret: &[u8], req: &Value) -> Result<Value> {
    let _lock = STORAGE
        .lock()
        .map_err(|_| anyhow::anyhow!("DEVICE_STORAGE"))?;
    let key = aead::LessSafeKey::new(aead::UnboundKey::new(&aead::AES_256_GCM, secret)?);
    let book = root.join("computers");
    let load = || -> Result<Value> {
        let Some(bytes) = read(&book, &key, "computers")? else {
            return Ok(Value::Null);
        };
        let saved = serde_json::from_slice(&bytes)?;
        active(&saved)?;
        Ok(saved)
    };
    let files = match req["action"].as_str() {
        Some("load") => return load(),
        Some("save") => {
            let next = &req["target"];
            let id = active(next)?;
            if req["routeOnly"] == true {
                ensure!(load()?["active"] == id, "STALE_BINDING");
            }
            write(&book, &key, "computers", serde_json::to_vec(next)?)?;
            return Ok(json!(true));
        }
        Some("forget") => {
            if book.try_exists()? {
                fs::remove_file(book)?;
            }
            return Ok(json!(true));
        }
        Some("takeTour") => {
            let tour = root.join("tour-v1");
            if tour.try_exists()? {
                return Ok(json!(false));
            }
            fs::File::create_new(tour)?;
            return Ok(json!(true));
        }
        Some("historyCache") => false,
        Some("fileCache") => true,
        _ => anyhow::bail!("UNSUPPORTED"),
    };
    let peer = checked(&req["peer"], 64)?;
    let prefix = if files { "files-1" } else { "history-1" };
    let dir = root.join(format!("{prefix}-{peer}"));
    let op = req["op"].as_str().context("BAD_INPUT")?;
    if op == "clear" {
        if dir.try_exists()? {
            fs::remove_dir_all(dir)?;
        }
        return Ok(json!(true));
    }
    if files && op == "prune" {
        let keep = req["keep"]
            .as_array()
            .context("BAD_INPUT")?
            .iter()
            .map(|v| checked(v, 32))
            .collect::<Result<std::collections::HashSet<_>>>()?;
        if dir.try_exists()? {
            for file in fs::read_dir(dir)? {
                let file = file?;
                let name = file.file_name();
                let name = name.to_string_lossy();
                if name != "-1" && !keep.contains(name.split('-').next().unwrap_or("")) {
                    fs::remove_file(file.path())?;
                }
            }
        }
        return Ok(json!(true));
    }
    let slot = req["slot"].as_i64().context("BAD_INPUT")?;
    ensure!(
        if files {
            (-1..342).contains(&slot)
        } else {
            (-129..1024).contains(&slot)
        },
        "BAD_INPUT"
    );
    let binary = files && slot >= 0;
    let name = if binary {
        format!("{}-{slot}", checked(&req["token"], 32)?)
    } else {
        slot.to_string()
    };
    let label = format!("{prefix}-{peer}-{name}");
    let path = dir.join(name);
    match op {
        "read" => Ok(match read(&path, &key, &label)? {
            Some(data) => Value::String(String::from_utf8(data)?),
            None => Value::Null,
        }),
        "write" => {
            // File chunks arrive as base64. Keep that representation encrypted.
            let data = req["data"].as_str().context("BAD_INPUT")?;
            ensure!(
                data.len() <= if binary { 256 * 1024 } else { 300 * 1024 },
                "BAD_INPUT"
            );
            fs::create_dir_all(dir)?;
            write(&path, &key, &label, data.as_bytes().to_vec())?;
            Ok(json!(true))
        }
        _ => anyhow::bail!("BAD_INPUT"),
    }
}

/// # Safety
/// The native worker supplies a private 32-byte key and two live C strings.
/// Free the returned buffer with ab_free.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ab_store(
    key: *const u8,
    dir: *const c_char,
    raw: *const c_char,
) -> *mut c_char {
    if key.is_null() || dir.is_null() || raw.is_null() {
        return std::ptr::null_mut();
    }
    let result = std::panic::catch_unwind(|| -> Result<Value> {
        let (secret, path, text) = unsafe {
            (
                std::slice::from_raw_parts(key, 32),
                CStr::from_ptr(dir).to_str()?,
                CStr::from_ptr(raw).to_bytes(),
            )
        };
        ensure!(text.len() <= LIMIT, "BAD_INPUT");
        storage(Path::new(path), secret, &serde_json::from_slice(text)?)
    });
    let reply = match result {
        Ok(Ok(data)) => json!({"ok":true,"data":data}),
        other => {
            let message = other.ok().and_then(Result::err).map(|e| e.to_string());
            let code = message
                .as_deref()
                .filter(|s| matches!(*s, "STALE_BINDING" | "BAD_INPUT" | "UNSUPPORTED"))
                .unwrap_or("DEVICE_STORAGE");
            json!({"ok":false,"error":code})
        }
    };
    CString::new(reply.to_string()).unwrap().into_raw()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn private_book_and_slots() {
        let root =
            std::env::temp_dir().join(format!("bridge-ohos-{}", SecretKey::generate().public()));
        fs::create_dir(&root).unwrap();
        let run = |q: Value| storage(&root, &[3; 32], &q);
        let a = "a".repeat(64);
        let b = "b".repeat(64);
        let save = |id: &str, route: bool| json!({"action":"save","routeOnly":route,"target":{"active":id,"entries":[{"target":{"to":{"id":id}}}]}});
        assert_eq!(run(json!({"action":"load"})).unwrap(), Value::Null);
        run(save(&a, false)).unwrap();
        assert!(run(save(&b, true)).is_err());
        assert_eq!(run(json!({"action":"load"})).unwrap()["active"], a);
        let slot = |op: &str, n: i32| json!({"action":"historyCache","op":op,"slot":n,"peer":a,"data":"private"});
        run(slot("write", -129)).unwrap();
        assert_eq!(run(slot("read", -129)).unwrap(), "private");
        assert!(run(slot("write", -130)).is_err());
        let dir = root.join(format!("history-1-{a}"));
        fs::copy(dir.join("-129"), dir.join("0")).unwrap();
        assert!(run(slot("read", 0)).is_err());
        assert!(storage(&root, &[4; 32], &slot("read", -129)).is_err());
        run(slot("clear", 0)).unwrap();
        assert_eq!(run(slot("read", -129)).unwrap(), Value::Null);
        let file = |op: &str| json!({"action":"fileCache","op":op,"slot":0,"peer":b,"token":"5".repeat(32),"data":"eA==","keep":[]});
        run(file("write")).unwrap();
        assert_eq!(run(file("read")).unwrap(), "eA==");
        run(file("prune")).unwrap();
        assert_eq!(run(file("read")).unwrap(), Value::Null);
        assert!(run(json!({"action":"fileCache","op":"clear","peer":"../computers"})).is_err());
        run(json!({"action":"forget"})).unwrap();
        assert_eq!(run(json!({"action":"load"})).unwrap(), Value::Null);
        fs::remove_dir_all(root).unwrap();
    }
}
