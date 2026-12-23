//! Guide: docs/components/relay.md
//! Reuse iroh-relay URL-bound authentication, frame codec and endpoint identities.
use crate::router::{Bus, Event, Session};
use anyhow::{Context, Result, bail, ensure};
use bytes::Bytes;
use futures_util::{Sink, SinkExt, Stream, StreamExt};
use iroh_base::EndpointId as Id;
use iroh_relay::{
    ExportKeyingMaterial, KeyCache,
    http::{CLIENT_AUTH_HEADER, ProtocolVersion, RELAY_RELATIVE_PATH},
    protos::{
        handshake::{RelayUrls, serverside_url_bound},
        relay::{ClientToRelayMsg as Up, Datagrams, RelayToClientMsg as Down},
        streams::StreamError,
    },
    server::{Access, streams::RelayedStream},
};
use serde_json::{Value, json};
use std::{
    pin::Pin,
    task::{Context as Task, Poll, ready},
    time::Duration,
};
use tokio::{
    net::TcpStream,
    sync::oneshot,
    time::{interval, timeout},
};
use tokio_rustls::{TlsAcceptor, server::TlsStream};
use tokio_tungstenite::{
    WebSocketStream, accept_hdr_async_with_config,
    tungstenite::{
        Message,
        handshake::server::{Request, Response},
        http::header::{AUTHORIZATION, SEC_WEBSOCKET_PROTOCOL},
        protocol::WebSocketConfig,
    },
};

struct Socket(WebSocketStream<TlsStream<TcpStream>>);
type StreamIO = RelayedStream<Socket>;
impl ExportKeyingMaterial for Socket {
    fn export_keying_material<T: AsMut<[u8]>>(
        &self,
        out: T,
        label: &[u8],
        ctx: Option<&[u8]>,
    ) -> Option<T> {
        self.0
            .get_ref()
            .get_ref()
            .1
            .export_keying_material(out, label, ctx)
            .ok()
    }
}
impl Stream for Socket {
    type Item = Result<Bytes, StreamError>;
    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Task<'_>) -> Poll<Option<Self::Item>> {
        match ready!(Pin::new(&mut self.0).poll_next(cx)) {
            Some(Ok(Message::Binary(bytes))) => Poll::Ready(Some(Ok(bytes))),
            _ => Poll::Ready(None),
        }
    }
}
impl Sink<Bytes> for Socket {
    type Error = StreamError;
    fn poll_ready(mut self: Pin<&mut Self>, cx: &mut Task<'_>) -> Poll<Result<(), Self::Error>> {
        Pin::new(&mut self.0)
            .poll_ready(cx)
            .map_err(|e| n0_error::anyerr!(e))
    }
    fn start_send(mut self: Pin<&mut Self>, bytes: Bytes) -> Result<(), Self::Error> {
        Pin::new(&mut self.0)
            .start_send(Message::Binary(bytes))
            .map_err(|e| n0_error::anyerr!(e))
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Task<'_>) -> Poll<Result<(), Self::Error>> {
        Pin::new(&mut self.0)
            .poll_flush(cx)
            .map_err(|e| n0_error::anyerr!(e))
    }
    fn poll_close(mut self: Pin<&mut Self>, cx: &mut Task<'_>) -> Poll<Result<(), Self::Error>> {
        Pin::new(&mut self.0)
            .poll_close(cx)
            .map_err(|e| n0_error::anyerr!(e))
    }
}
async fn setup(
    tcp: TcpStream,
    tls: TlsAcceptor,
    urls: &RelayUrls,
    bus: &Bus,
    seq: u64,
) -> Result<(Id, StreamIO, Option<Session>)> {
    tcp.set_nodelay(true)?;
    let conn = tls.accept(tcp).await?;
    let mut control = false;
    let mut header = None;
    #[allow(clippy::result_large_err)]
    let respond = |req: &Request, mut res: Response| {
        let v = ProtocolVersion::V3;
        if req.uri().path().strip_prefix('/') != Some(RELAY_RELATIVE_PATH)
            || req.uri().query().is_some()
            || !req
                .headers()
                .get_all(SEC_WEBSOCKET_PROTOCOL)
                .iter()
                .filter_map(|h| h.to_str().ok())
                .any(|s| s.split(',').any(|p| p.trim() == v.to_str()))
        {
            return Err(tokio_tungstenite::tungstenite::http::Response::builder()
                .status(400)
                .body(None)
                .unwrap());
        }
        res.headers_mut()
            .insert(SEC_WEBSOCKET_PROTOCOL, v.to_header_value());
        control = req
            .headers()
            .get(AUTHORIZATION)
            .is_some_and(|h| h == "Bearer bridge-control-v1");
        header = req.headers().get(CLIENT_AUTH_HEADER).cloned();
        Ok(res)
    };
    let config = WebSocketConfig::default()
        .max_message_size(Some(1024 * 1024))
        .max_frame_size(Some(1024 * 1024));
    let mut io = Socket(accept_hdr_async_with_config(conn, respond, Some(config)).await?);
    let proof = serverside_url_bound(&mut io, header, urls).await?;
    let key = proof.client_key;
    let session = if !control {
        let (tx, rx) = oneshot::channel();
        bus.send(Event::Open(key, seq, tx))
            .await
            .ok()
            .context("BUSY")?;
        let Ok(s) = rx.await? else {
            proof
                .authorize_if(Access::Deny { reason: None }, &mut io)
                .await?;
            bail!("DENIED")
        };
        Some(s)
    } else {
        None
    };
    proof.authorize_if(Access::Allow, &mut io).await?;
    Ok((key, RelayedStream::new(io, KeyCache::new(16)), session))
}

async fn control(mut io: StreamIO, key: Id, bus: &Bus) -> Result<()> {
    let Some(Ok(Up::Datagrams {
        dst_endpoint_id,
        datagrams,
    })) = io.next().await
    else {
        bail!("BAD_REQUEST")
    };
    ensure!(
        key == dst_endpoint_id && datagrams.contents.len() <= 4096,
        "BAD_REQUEST"
    );
    let body: Value = serde_json::from_slice(&datagrams.contents)?;
    let (tx, rx) = oneshot::channel();
    bus.send(Event::Control(key, body, tx))
        .await
        .ok()
        .context("BUSY")?;
    let reply = match rx.await? {
        Ok(v) => json!({"data":v}),
        Err(e) => {
            let msg = e.to_string();
            let code = if msg.len() < 48 && msg.bytes().all(|b| b.is_ascii_uppercase() || b == b'_')
            {
                &msg
            } else {
                "DENIED"
            };
            json!({"error":code})
        }
    };
    let bytes = serde_json::to_vec(&reply)?;
    io.send(Down::Datagrams {
        remote_endpoint_id: key,
        datagrams: Datagrams::from(&bytes),
    })
    .await?;
    Ok(())
}

async fn pump(mut io: StreamIO, key: Id, seq: u64, mut session: Session, bus: &Bus) -> Result<()> {
    let mut tick = interval(Duration::from_secs(15));
    let mut idle = 0;
    loop {
        let send = tokio::select! {
            _=session.stop.changed()=>break,
            packet=session.queue.recv()=>{
                let Some(out)=packet else{break};
                if !out.valid(){continue}
                out.frame
            }
            _=tick.tick()=>{idle+=1;if idle>4{break} Down::Ping(seq.to_be_bytes())}
            msg=io.next()=>{
                idle=0;
                match msg {
                    Some(Ok(Up::Datagrams{dst_endpoint_id,datagrams}))=>{
                        bus.send(Event::Packet(key,seq,dst_endpoint_id,datagrams)).await.ok().context("BUSY")?;continue
                    }
                    Some(Ok(Up::Ping(x)))=>Down::Pong(x),
                    Some(Ok(Up::Pong(_)))=>continue,
                    _=>break,
                }
            }
        };
        tokio::select! {
            biased;
            _=session.stop.changed()=>break,
            r=timeout(Duration::from_secs(5),io.send(send))=>r??,
        }
    }
    Ok(())
}
pub async fn serve(
    tcp: TcpStream,
    tls: TlsAcceptor,
    urls: RelayUrls,
    bus: Bus,
    seq: u64,
) -> Result<()> {
    let (key, io, session) =
        timeout(Duration::from_secs(10), setup(tcp, tls, &urls, &bus, seq)).await??;
    match session {
        None => timeout(Duration::from_secs(6), control(io, key, &bus)).await?,
        Some(s) => {
            let r = pump(io, key, seq, s, &bus).await;
            let _ = bus.send(Event::Close(key, seq)).await;
            r
        }
    }
}
