//! Guide: docs/architecture.md
use crate::wire::*;
use anyhow::{Context, Result, bail, ensure};
use serde::Serialize;
use serde_json::{Value, json};
use std::path::PathBuf;

pub mod agy;
pub mod claude;
pub mod codex;
pub mod decision;
pub mod files;
pub mod library;
pub mod live;
pub mod shared;
pub mod task;

#[derive(Clone)]
pub struct Config {
    pub project: PathBuf,
    pub codex: PathBuf,
    pub claude: PathBuf,
    pub agy: PathBuf,
}
// Observations only. Never deserialize a saved transcript as a send option or grant.
#[derive(Default, Serialize, Clone)]
pub(super) struct EngineSettings {
    model: Option<String>,
    effort: Option<String>,
    reviewer: Option<String>,
    approval_policy: Option<String>,
    permission_mode: Option<String>,
}
fn setting(value: &Value) -> Option<String> {
    value.as_str().filter(|s| identifier(s)).map(String::from)
}
#[derive(Serialize)]
pub struct Info {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project: Option<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub session: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thread_ref: Option<String>,
    pub engine: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub readonly_reason: Option<&'static str>,
    pub actions: Vec<&'static str>,
    pub state: String,
}
impl Info {
    fn new(
        engine: &'static str,
        instance: &str,
        id: &str,
        actions: Vec<&'static str>,
        state: &str,
    ) -> Self {
        Self {
            project: None,
            title: None,
            updated: None,
            session: binding(engine, instance, id),
            thread_ref: Some(binding("ref", engine, id)),
            engine,
            readonly_reason: None,
            actions,
            state: state.into(),
        }
    }
}
