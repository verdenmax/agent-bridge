//! Guide: docs/components/files.md
//! Host files on Windows. Resolve identity from an open handle; reject reparse
//! points, device names, alternate data streams and paths outside a local drive.
use super::identity::{check, owned, private, wide};
use crate::platform::{File, Path, PathBuf, Result, Stamp, ensure, fs};
use std::{
    io,
    os::windows::{
        fs::{MetadataExt, OpenOptionsExt},
        io::{AsRawHandle, FromRawHandle},
    },
    ptr::null_mut,
};
use windows_sys::Win32::{
    Foundation::{GENERIC_READ, GENERIC_WRITE, INVALID_HANDLE_VALUE},
    Storage::FileSystem::*,
};

pub fn local_drives() -> Vec<PathBuf> {
    let drives = unsafe { GetLogicalDrives() };
    (b'A'..=b'Z')
        .filter(|c| drives & (1 << (c - b'A')) != 0)
        .filter_map(|c| {
            let p = [c as u16, 58, 92, 0];
            // DRIVE_REMOVABLE and DRIVE_FIXED. A mapped network share is not a local root.
            matches!(unsafe { GetDriveTypeW(p.as_ptr()) }, 2 | 3)
                .then(|| PathBuf::from(format!("{}:\\", c as char)))
        })
        .collect()
}

pub fn native_path(s: &str) -> &str {
    s.strip_prefix(r"\\?\")
        .filter(|p| drive_path(p))
        .unwrap_or(s)
}
fn drive_path(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && matches!(b[2], b'\\' | b'/')
}
fn local(path: &Path) -> Result<()> {
    let text = path.to_str().ok_or_else(|| anyhow::anyhow!("BAD_PATH"))?;
    ensure!(
        drive_path(native_path(text)) && !text.contains('\0'),
        "LOCAL_DRIVE_REQUIRED"
    );
    Ok(())
}
pub fn canonical_project(path: &Path) -> Result<PathBuf> {
    let path = std::path::absolute(path)?;
    local(&path)?;
    let resolved = path.canonicalize()?;
    local(&resolved)?;
    Ok(PathBuf::from(native_path(resolved.to_str().unwrap())))
}
fn check_file(f: &File, directory: bool) -> Result<()> {
    let m = f.metadata()?;
    ensure!(
        m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0
            && if directory { m.is_dir() } else { m.is_file() },
        "UNSAFE_FILE"
    );
    Ok(())
}
fn directory(path: &Path, pin: bool) -> Result<File> {
    local(path)?;
    let mut op = File::options();
    op.access_mode(FILE_READ_ATTRIBUTES | READ_CONTROL)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
    if pin {
        op.share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE);
    }
    let dir = op.open(path)?;
    check_file(&dir, true)?;
    Ok(dir)
}
pub fn owned_dir(path: &Path) -> bool {
    directory(path, false)
        .and_then(|f| owned(&f, false))
        .is_ok()
}
pub fn secure_dir(path: &Path) -> Result<()> {
    let absolute = std::path::absolute(path)?;
    local(&absolute)?;
    if !absolute.try_exists()? {
        if let Some(parent) = absolute.parent() {
            fs::create_dir_all(parent)?;
        }
        let name = wide(absolute.as_os_str());
        let created = private(true, |sd| {
            check(unsafe { CreateDirectoryW(name.as_ptr(), sd) })
        });
        if let Err(err) = created
            && !absolute.try_exists()?
        {
            return Err(err);
        }
    }
    let dir = directory(&absolute, false)?;
    owned(&dir, true)?;
    // SQLite opens its own handles. Never place the database or sidecars on links.
    for name in [
        "bridge.db",
        "bridge.db-wal",
        "bridge.db-shm",
        "bridge.db-journal",
    ] {
        let p = absolute.join(name);
        if p.symlink_metadata().is_ok() {
            private_key(&p)?;
        }
    }
    Ok(())
}
pub fn state_file(path: &Path, new: bool) -> Result<File> {
    let path = std::path::absolute(path)?;
    local(&path)?;
    let name = wide(path.as_os_str());
    let f = private(false, |sd| {
        let raw = unsafe {
            CreateFileW(
                name.as_ptr(),
                GENERIC_READ | GENERIC_WRITE,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                sd,
                if new { CREATE_NEW } else { OPEN_ALWAYS },
                FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT,
                null_mut(),
            )
        };
        if raw == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        Ok(unsafe { File::from_raw_handle(raw) })
    })?;
    check_file(&f, false)?;
    owned(&f, true)?;
    ensure!(info(&f)?.nNumberOfLinks == 1, "UNSAFE_FILE");
    Ok(f)
}
pub fn checked(path: &Path) -> Result<File> {
    local(path)?;
    let f = File::options()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    check_file(&f, false)?;
    owned(&f, false)?;
    Ok(f)
}
pub fn private_key(path: &Path) -> Result<File> {
    let f = checked(&std::path::absolute(path)?)?;
    owned(&f, true)?;
    ensure!(info(&f)?.nNumberOfLinks == 1, "UNSAFE_FILE");
    Ok(f)
}
fn info(f: &File) -> Result<BY_HANDLE_FILE_INFORMATION> {
    let mut data = BY_HANDLE_FILE_INFORMATION::default();
    check(unsafe { GetFileInformationByHandle(f.as_raw_handle(), &mut data) })?;
    Ok(data)
}
pub fn file_stamp(f: &File) -> Result<Stamp> {
    let data = info(f)?;
    let mut basic = FILE_BASIC_INFO::default();
    check(unsafe {
        GetFileInformationByHandleEx(
            f.as_raw_handle(),
            FileBasicInfo,
            (&mut basic as *mut FILE_BASIC_INFO).cast(),
            size_of::<FILE_BASIC_INFO>() as u32,
        )
    })?;
    let m = f.metadata()?;
    Ok(Stamp {
        dev: data.dwVolumeSerialNumber as u64,
        ino: (u64::from(data.nFileIndexHigh) << 32) | u64::from(data.nFileIndexLow),
        len: m.len(),
        changed: (basic.ChangeTime, basic.LastWriteTime),
        modified: m.modified()?,
    })
}
pub fn path_stamp(p: &Path) -> Result<Stamp> {
    file_stamp(&checked(p)?)
}

fn component(name: &str) -> bool {
    if name.contains([':', '~']) || name.ends_with([' ', '.']) {
        return false;
    }
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    !matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) && !["COM", "LPT"].iter().any(|prefix| {
        stem.strip_prefix(prefix).is_some_and(|n| {
            matches!(
                n,
                "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
    })
}
// Hold each directory without FILE_SHARE_DELETE until the read handle is
// acquired. Recheck the handle's resolved name, including any 8.3 expansion.
pub fn browse(
    root: &Path,
    relative: &str,
    file: bool,
    listing: &mut crate::engine::files::Listing,
) -> Result<Option<File>> {
    let mut path = root.to_owned();
    let mut ancestors = vec![directory(&path, true)?];
    ensure!(canonical_project(root)? == root, "DENIED");
    let hidden = listing.hidden;
    let visible = |m: &fs::Metadata| {
        let flags = m.file_attributes();
        flags & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_SYSTEM) == 0
            && (hidden || flags & FILE_ATTRIBUTE_HIDDEN == 0)
    };
    if !relative.is_empty() {
        let mut parts = relative.split('/').peekable();
        while let Some(name) = parts.next() {
            ensure!(component(name), "DENIED");
            path.push(name);
            if file && parts.peek().is_none() {
                let f = checked(&path)?;
                ensure!(
                    visible(&f.metadata()?) && info(&f)?.nNumberOfLinks == 1,
                    "DENIED"
                );
                let mut buf = vec![0u16; 32768];
                let len = unsafe {
                    GetFinalPathNameByHandleW(
                        f.as_raw_handle(),
                        buf.as_mut_ptr(),
                        buf.len() as u32,
                        0,
                    )
                } as usize;
                ensure!(
                    len > 0
                        && len < buf.len()
                        && Path::new(native_path(&String::from_utf16(&buf[..len])?)) == path,
                    "DENIED"
                );
                return Ok(Some(f));
            }
            let dir = directory(&path, true)?;
            ensure!(visible(&dir.metadata()?), "DENIED");
            ancestors.push(dir);
            ensure!(canonical_project(&path)? == path, "DENIED");
        }
    }
    for item in fs::read_dir(&path)? {
        let item = item?;
        let Ok(name) = item.file_name().into_string() else {
            continue;
        };
        if !component(&name) {
            continue;
        }
        let Ok(m) = item.metadata() else { continue };
        if visible(&m) && (m.is_file() || m.is_dir()) {
            listing.consider(m.is_file(), &name, || {
                if m.is_file() && info(&checked(&item.path()).ok()?).ok()?.nNumberOfLinks != 1 {
                    return None;
                }
                let modified = m
                    .modified()
                    .ok()?
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default();
                Some((m.len(), modified.as_millis() as u64))
            });
        }
    }
    Ok(None)
}
