//! Guide: docs/components/edge.md
//! The host and engine layers share the same file identity and local peer checks.
use anyhow::{Context, Result, ensure};
use std::{
    ffi::OsString,
    fs::{self, File},
    path::{Path, PathBuf},
    time::SystemTime,
};
#[cfg(any(windows, test))]
pub mod engines;
#[cfg(unix)]
mod unix;
#[cfg(unix)]
pub use unix::*;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use windows::*;

#[derive(PartialEq, Eq, Clone, Copy)]
pub struct Stamp {
    pub dev: u64,
    pub ino: u64,
    pub len: u64,
    pub changed: (i64, i64),
    pub modified: SystemTime,
}
