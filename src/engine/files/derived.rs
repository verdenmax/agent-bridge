//! Guide: docs/components/files.md
//! One bounded, idle-expiring snapshot per expensive representation. Read
//! permission and identity of the open handle are rechecked by project_chunk.
use super::chunk;
use anyhow::{Result, ensure};
use serde_json::Value;
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

struct Cached<T> {
    key: (String, String),
    last: Instant,
    value: Arc<T>,
}
pub(super) struct Cache<T>(Mutex<Option<Cached<T>>>);
impl<T: Send + Sync + 'static> Cache<T> {
    pub const fn new() -> Self {
        Self(Mutex::new(None))
    }
    pub fn get(
        &'static self,
        version: &str,
        variant: &str,
        build: impl FnOnce() -> Result<T>,
    ) -> Result<Arc<T>> {
        let mut slot = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(item) = slot.as_mut()
            && item.key.0 == version
            && item.key.1 == variant
        {
            item.last = Instant::now();
            return Ok(item.value.clone());
        }
        *slot = None;
        let value = Arc::new(build()?);
        let key = (version.to_owned(), variant.to_owned());
        *slot = Some(Cached {
            key: key.clone(),
            last: Instant::now(),
            value: value.clone(),
        });
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move {
                let idle = Duration::from_secs(60);
                loop {
                    tokio::time::sleep(idle).await;
                    let Ok(mut slot) = self.0.try_lock() else {
                        continue;
                    };
                    let Some(s) = slot.as_ref() else { break };
                    if s.key != key {
                        break;
                    }
                    if s.last.elapsed() >= idle {
                        *slot = None;
                        break;
                    }
                }
            });
        }
        Ok(value)
    }
}
pub(super) fn slice(data: &[u8], version: &str, offset: usize, length: usize) -> Result<Value> {
    ensure!(data.len() <= super::DOWNLOAD, "FILE_TOO_LARGE");
    ensure!(offset == 0 || offset < data.len(), "BAD_CURSOR");
    let end = (offset + length).min(data.len());
    Ok(chunk(&data[offset..end], offset, data.len(), version))
}
