//! Guide: docs/components/edge.md
//! Local Windows identity. Match the token user and elevation of both endpoints.
use anyhow::{Result, ensure};
use std::{
    ffi::{OsStr, OsString, c_void},
    io,
    mem::size_of,
    os::windows::{
        ffi::{OsStrExt, OsStringExt},
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    ptr::{addr_of, null_mut},
    sync::OnceLock,
    time::Duration,
};
use windows_sys::Win32::{
    Foundation::{FILETIME, HANDLE, LocalFree},
    Security::{Authorization::*, *},
    System::Threading::*,
};

pub(super) fn wide(s: &OsStr) -> Vec<u16> {
    s.encode_wide().chain(Some(0)).collect()
}
pub(super) fn check(success: i32) -> io::Result<()> {
    if success == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}
// LocalFree owns the descriptor or SID text returned by the Win32 conversion APIs.
struct Local(*mut c_void);
impl Drop for Local {
    fn drop(&mut self) {
        unsafe {
            LocalFree(self.0);
        }
    }
}
unsafe fn sid_text(sid: PSID) -> Result<String> {
    ensure!(!sid.is_null(), "NO_OWNER");
    let mut ptr = null_mut();
    unsafe {
        check(ConvertSidToStringSidW(sid, &mut ptr))?;
        let _text = Local(ptr.cast());
        let mut n = 0;
        while *ptr.add(n) != 0 {
            n += 1;
        }
        Ok(OsString::from_wide(std::slice::from_raw_parts(ptr, n))
            .into_string()
            .map_err(|_| anyhow::anyhow!("INVALID_SID"))?)
    }
}
#[derive(PartialEq)]
struct User {
    sid: String,
    elevated: bool,
}
fn user(process: HANDLE) -> Result<User> {
    let mut raw = null_mut();
    // The API returns one owned handle. The SID points into aligned, caller-owned storage.
    unsafe {
        check(OpenProcessToken(process, TOKEN_QUERY, &mut raw))?;
        let token = OwnedHandle::from_raw_handle(raw);
        let mut n = 0;
        let mut buf = [0u64; 16];
        check(GetTokenInformation(
            token.as_raw_handle(),
            TokenUser,
            buf.as_mut_ptr().cast(),
            size_of_val(&buf) as u32,
            &mut n,
        ))?;
        let sid = sid_text((*buf.as_ptr().cast::<TOKEN_USER>()).User.Sid)?;
        let mut elevation = TOKEN_ELEVATION::default();
        check(GetTokenInformation(
            token.as_raw_handle(),
            TokenElevation,
            (&mut elevation as *mut TOKEN_ELEVATION).cast(),
            size_of::<TOKEN_ELEVATION>() as u32,
            &mut n,
        ))?;
        Ok(User {
            sid,
            elevated: elevation.TokenIsElevated != 0,
        })
    }
}
fn owner() -> Result<&'static User> {
    static CURRENT: OnceLock<User> = OnceLock::new();
    if let Some(value) = CURRENT.get() {
        return Ok(value);
    }
    let actor = user(unsafe { GetCurrentProcess() })?;
    Ok(CURRENT.get_or_init(|| actor))
}
pub fn started(pid: u32) -> Result<Duration> {
    ensure!(pid > 0, "BAD_PID");
    unsafe {
        let raw = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if raw.is_null() {
            return Err(io::Error::last_os_error().into());
        }
        let process = OwnedHandle::from_raw_handle(raw);
        ensure!(&user(process.as_raw_handle())? == owner()?, "WRONG_OWNER");
        let [mut created, mut end, mut kernel, mut cpu] = [FILETIME::default(); 4];
        check(GetProcessTimes(
            process.as_raw_handle(),
            &mut created,
            &mut end,
            &mut kernel,
            &mut cpu,
        ))?;
        let ticks = (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
        let unix = ticks
            .checked_sub(116444736000000000)
            .ok_or_else(|| anyhow::anyhow!("BAD_PID"))?;
        Ok(Duration::from_nanos(unix * 100))
    }
}
pub fn identity(pid: u32) -> Result<String> {
    Ok(format!("windows:{pid}:{}", started(pid)?.as_nanos()))
}

/// Apply the ACL at object creation, before a pipe or a key becomes accessible.
pub(super) fn private<T>(
    inherit: bool,
    make: impl FnOnce(*mut SECURITY_ATTRIBUTES) -> io::Result<T>,
) -> Result<T> {
    let sid = &owner()?.sid;
    let flags = if inherit { "OICI" } else { "" };
    let sddl = wide(OsStr::new(&format!("O:{sid}D:P(A;{flags};FA;;;{sid})")));
    let mut ptr = null_mut();
    unsafe {
        check(ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            SDDL_REVISION_1,
            &mut ptr,
            null_mut(),
        ))?;
    }
    let _descriptor = Local(ptr);
    let mut attrs = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: ptr,
        bInheritHandle: 0,
    };
    Ok(make(&mut attrs)?)
}
/// Check the opened object itself. Never grant users access just because they
/// share a directory with the bridge. Standard system/admin maintenance ACEs are OK.
pub(super) fn owned(file: &std::fs::File, private: bool) -> Result<()> {
    let mut sid = null_mut();
    let mut descriptor = null_mut();
    let mut acl = null_mut();
    let who = owner()?;
    unsafe {
        let flags = OWNER_SECURITY_INFORMATION
            | if private {
                DACL_SECURITY_INFORMATION
            } else {
                0
            };
        let result = GetSecurityInfo(
            file.as_raw_handle(),
            SE_FILE_OBJECT,
            flags,
            &mut sid,
            null_mut(),
            if private { &mut acl } else { null_mut() },
            null_mut(),
            &mut descriptor,
        );
        if result != 0 {
            return Err(io::Error::from_raw_os_error(result as i32).into());
        }
        let _guard = Local(descriptor);
        let actual = sid_text(sid)?;
        ensure!(
            actual == who.sid || (who.elevated && actual == "S-1-5-32-544"),
            "WRONG_OWNER"
        );
        if private {
            ensure!(!acl.is_null(), "UNSAFE_ACL");
            for i in 0..(*acl).AceCount {
                let mut raw = null_mut();
                check(GetAce(acl, i as u32, &mut raw))?;
                let ace = raw.cast::<ACCESS_ALLOWED_ACE>();
                ensure!((*ace).Header.AceType == 0, "UNSAFE_ACL");
                let text = sid_text(addr_of!((*ace).SidStart).cast_mut().cast())?;
                ensure!(
                    text == who.sid || matches!(text.as_str(), "S-1-5-18" | "S-1-5-32-544"),
                    "UNSAFE_ACL"
                );
            }
        }
    }
    Ok(())
}
