//! Guide: docs/components/edge.md
//! Local owner IPC is private to one Windows user. Codex uses its existing
//! AF_UNIX socket, independent of our named pipe and of the phone transport.
use super::*;
mod identity;
mod install;
pub use install::{Installations, check_wsl};
mod storage;
use identity::{check, private, wide};
pub use identity::{identity, started};
use std::{
    ffi::OsStr,
    io,
    os::windows::io::{AsRawHandle, AsRawSocket},
    ptr::{null, null_mut},
    time::Duration,
};
pub use storage::*;
use tokio::net::windows::named_pipe::{
    ClientOptions, NamedPipeClient, NamedPipeServer, ServerOptions,
};
use windows_sys::Win32::{
    Foundation::ERROR_PIPE_BUSY,
    Networking::WinSock::{SIO_AF_UNIX_GETPEERPID, SOCKET_ERROR, WSAGetLastError, WSAIoctl},
    System::Pipes::{GetNamedPipeClientProcessId, GetNamedPipeServerProcessId},
    UI::{
        Shell::ShellExecuteW,
        WindowsAndMessaging::{MB_ICONERROR, MB_OK, MessageBoxW},
    },
};

pub fn home() -> OsString {
    std::env::var_os("USERPROFILE").expect("USERPROFILE")
}

pub async fn reveal_file(file: PathBuf) -> Result<()> {
    use windows_sys::Win32::{
        System::Com::{COINIT_APARTMENTTHREADED, CoInitializeEx, CoUninitialize},
        UI::Shell::{ILCreateFromPathW, ILFree, SHOpenFolderAndSelectItems},
    };
    tokio::task::spawn_blocking(move || {
        let path = wide(file.as_os_str());
        // With a zero item count the absolute PIDL identifies the file to
        // select in its parent. No Explorer command line or file association.
        unsafe {
            ensure!(
                CoInitializeEx(null(), COINIT_APARTMENTTHREADED as u32) >= 0,
                "COM_INIT"
            );
            let item = ILCreateFromPathW(path.as_ptr());
            let ok = if item.is_null() {
                false
            } else {
                let result = SHOpenFolderAndSelectItems(item, 0, null(), 0);
                ILFree(item);
                result >= 0
            };
            CoUninitialize();
            ensure!(ok, "FILE_MANAGER_UNAVAILABLE");
        }
        Ok(())
    })
    .await?
}
pub fn default_state() -> PathBuf {
    std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(home()).join("AppData/Local"))
        .join("AgentBridge")
}
pub fn open_browser(link: &str) {
    // Only the host-generated, loopback URL goes to ShellExecute. No command shell.
    if link.starts_with("http://127.0.0.1:") {
        let url = wide(OsStr::new(link));
        unsafe {
            ShellExecuteW(null_mut(), null(), url.as_ptr(), null(), null(), 1);
        }
    }
}

pub fn startup_error(error: &anyhow::Error) {
    let message = format!(
        "Agent Bridge 启动失败\n\n{error}\n\n如果刚刚升级过，请先关闭旧的 AgentBridge 进程，再从完整的 Windows 原生压缩包中启动。"
    );
    let message = wide(OsStr::new(&message));
    let title = wide(OsStr::new("Agent Bridge"));
    unsafe {
        MessageBoxW(
            null_mut(),
            message.as_ptr(),
            title.as_ptr(),
            MB_OK | MB_ICONERROR,
        );
    }
}
fn pipe_name(path: &Path) -> Result<String> {
    let state = path.parent().context("BAD_STATE")?.canonicalize()?;
    let name = crate::wire::digest(state.as_os_str().as_encoded_bytes());
    Ok(format!(r"\\.\pipe\agent-bridge-{name}"))
}
fn pipe(name: &str, first: bool) -> Result<NamedPipeServer> {
    private(false, |attrs| unsafe {
        ServerOptions::new()
            .first_pipe_instance(first)
            .reject_remote_clients(true)
            .create_with_security_attributes_raw(name, attrs.cast())
    })
}
pub struct Owner {
    server: NamedPipeServer,
    name: String,
}
impl Owner {
    pub fn bind(path: &Path) -> Result<Self> {
        let name = pipe_name(path)?;
        Ok(Self {
            server: pipe(&name, true)?,
            name,
        })
    }
    pub async fn accept(&mut self) -> Result<NamedPipeServer> {
        loop {
            let connected = self.server.connect().await;
            let next = pipe(&self.name, false)?;
            let client = std::mem::replace(&mut self.server, next);
            match connected {
                Ok(()) => return Ok(client),
                Err(e) if e.kind() == io::ErrorKind::BrokenPipe => continue,
                Err(e) => return Err(e.into()),
            }
        }
    }
    pub fn close(self, _: &Path) -> Result<()> {
        drop(self);
        Ok(())
    }
}
pub fn trusted(stream: &NamedPipeServer) -> bool {
    let mut pid = 0;
    (unsafe { GetNamedPipeClientProcessId(stream.as_raw_handle(), &mut pid) != 0 })
        && started(pid).is_ok()
}
pub async fn connect(path: &Path) -> Result<NamedPipeClient> {
    let name = pipe_name(path)?;
    for _ in 0..50 {
        match ClientOptions::new().open(&name) {
            Ok(stream) => {
                let mut pid = 0;
                check(unsafe { GetNamedPipeServerProcessId(stream.as_raw_handle(), &mut pid) })?;
                started(pid)?;
                return Ok(stream);
            }
            Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY as i32) => {
                tokio::time::sleep(Duration::from_millis(10)).await
            }
            Err(e) => return Err(e.into()),
        }
    }
    anyhow::bail!("BUSY")
}

// The Winsock stream is already connected. Tokio's stream wrapper supplies
// async reads/writes via IOCP and does not dial a TCP address.
pub type Control = tokio::net::TcpStream;
pub async fn codex(path: &Path) -> Result<(Control, String)> {
    use socket2::{Domain, SockAddr, Socket, Type};
    if !path.try_exists()? {
        return Err(io::Error::from(io::ErrorKind::NotFound).into());
    }
    let address = SockAddr::unix(path)?;
    let (socket, instance) = tokio::task::spawn_blocking(move || -> Result<_> {
        let socket = Socket::new(Domain::UNIX, Type::STREAM, None)?;
        socket.connect(&address)?;
        let mut pid = 0u32;
        let mut bytes = 0;
        // SIO_AF_UNIX_GETPEERPID returns the process at the other end of this socket.
        let status = unsafe {
            WSAIoctl(
                socket.as_raw_socket() as _,
                SIO_AF_UNIX_GETPEERPID,
                null(),
                0,
                (&mut pid as *mut u32).cast(),
                size_of::<u32>() as u32,
                &mut bytes,
                null_mut(),
                None,
            )
        };
        if status == SOCKET_ERROR {
            return Err(io::Error::from_raw_os_error(unsafe { WSAGetLastError() }).into());
        }
        let instance = identity(pid)?;
        socket.set_nonblocking(true)?;
        Ok((socket, instance))
    })
    .await??;
    Ok((Control::from_std(socket.into())?, instance))
}

// Exercise real Windows AF_UNIX and peer PID discovery independently of the
// model. The shared protocol itself is exercised by the terminal matrix.
#[cfg(test)]
#[tokio::test]
async fn local_codex_transport() {
    use socket2::{Domain, SockAddr, Socket, Type};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("cx.sock");
    let listener = Socket::new(Domain::UNIX, Type::STREAM, None).unwrap();
    listener.bind(&SockAddr::unix(&path).unwrap()).unwrap();
    listener.listen(2).unwrap();
    let peer = tokio::task::spawn_blocking(move || {
        use std::io::{Read, Write};
        let (mut s, _) = listener.accept().unwrap();
        let mut data = [0u8; 4];
        s.read_exact(&mut data).unwrap();
        s.write_all(&data).unwrap();
    });
    let (mut socket, instance) = codex(&path).await.unwrap();
    assert_eq!(instance, identity(std::process::id()).unwrap());
    socket.write_all(b"ping").await.unwrap();
    let mut reply = [0; 4];
    socket.read_exact(&mut reply).await.unwrap();
    assert_eq!(&reply, b"ping");
    peer.await.unwrap();
}
