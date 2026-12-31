"""Local console, QR pixels, real Iroh and the mobile Rust ABI. No logged-in apps."""
import asyncio
import base64
import ctypes
import json
import os
import socket
import tempfile
import runpy
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import aiohttp
from aiohttp import web
from PIL import Image
import zxingcpp
from bridge import Bridge, fixture_path

ROOT = Path(__file__).resolve().parents[1]
LIB = os.environ.get("MOBILE_LIB", ROOT / "mobile/core/target/debug/libbridge_mobile.so")
core = ctypes.CDLL(str(LIB))
core.ab_call.argtypes = [ctypes.c_char_p, ctypes.c_char_p]
core.ab_call.restype = ctypes.c_void_p
core.ab_free.argtypes = [ctypes.c_void_p]
core.ab_free.restype = None


class Phone:
    def __init__(self):
        self.key = os.urandom(32)

    def native(self, req):
        out = core.ab_call(self.key, json.dumps(req, ensure_ascii=False).encode())
        assert out
        try:
            return json.loads(ctypes.string_at(out))
        finally:
            core.ab_free(out)

    async def call(self, op, error=None, **data):
        r = await asyncio.to_thread(self.native, dict(action="rpc", target=self.target, body=dict(op=op, **data)))
        if error:
            assert not r["ok"] and r["error"] == error, (op, r)
        else:
            assert r["ok"], (op, r)
            return r["data"]


def claim_on_mobile_stack(phone, token):
    # Desktop worker stacks can hide native crashes on a phone. Exercise both
    # the local action and the first network request on one limited stack.
    previous=threading.stack_size(512 * 1024)
    try:
        with ThreadPoolExecutor(max_workers=1) as pool:
            identity=pool.submit(phone.native,dict(action="identity")).result()
            assert identity["ok"] and identity["data"]
            claim=pool.submit(phone.native,dict(action="rpc",target=phone.target,
                              body=dict(op="pair_claim",token=token))).result()
            assert claim["ok"]
            return identity["data"],claim["data"]
    finally:
        threading.stack_size(previous)


def decode(q):
    n = q["size"]
    assert len(q["bits"]) == n*n
    img = Image.new("L", (n+8,n+8), 255)
    for i, b in enumerate(q["bits"]):
        if b == "1":
            img.putpixel((4+i%n, 4+i//n), 0)
    return json.loads(zxingcpp.read_barcode(img.resize((500,500),Image.Resampling.NEAREST)).text)


async def observer_pressure(phone, b, key):
    # Hold ten unchanged cursors across a resume, independent of how many
    # workers Python selects for user commands on the CI machine.
    cursor = (await phone.call("alerts"))["cursor"]
    # A burst of previews and the approval polls share one transport.
    path = "preview.txt"
    blocks = [bytes([i]) * (192 * 1024) for i in range(16)]
    (b.project / path).write_bytes(b"".join(blocks))
    first = await phone.call("file_chunk", session=key, path=path)
    async def read(i):
        page = await phone.call("file_chunk", session=key, path=path,
                                offset=i * first["next"], version=first["version"])
        assert base64.b64decode(page["data"]) == blocks[i]

    poll = dict(action="rpc", target=phone.target, body=dict(op="alerts", since=cursor))
    loop = asyncio.get_running_loop()
    with ThreadPoolExecutor(max_workers=10) as readers:
        pending = [loop.run_in_executor(readers, phone.native, poll) for _ in range(10)]
        try:
            await asyncio.sleep(.25)
            sent, _ = await asyncio.gather(
                phone.call("send", session=key, id="resume1", text="resume-probe"),
                asyncio.gather(*(read(i) for i in range(len(blocks)))))
            assert sent["state"] == "submitted"
            assert (await phone.call("watch", session=key))["snapshot"]
            assert (await phone.call("alerts"))["cursor"] == cursor
            assert not any(p.done() for p in pending)
        finally:
            await asyncio.to_thread(phone.native, dict(action="disconnect"))
            replies = await asyncio.gather(*pending)
    assert all(r.get("error") == "OFFLINE" for r in replies)
    assert (await phone.call("status", id="resume1"))["state"] == "submitted"
    await b.until(key, lambda s: not s["active_turn"])
    assert Path(b.project, "calls").read_text().count("resume-probe ") == 1


async def background_dial(phone):
    async def invoke(target, op, **fields):
        req = dict(action="rpc", target=target, body=dict(op=op, **fields))
        return await asyncio.to_thread(phone.native, req)

    cursor = (await phone.call("alerts"))["cursor"]
    await asyncio.to_thread(phone.native, dict(action="disconnect"))
    poll = asyncio.create_task(invoke(phone.target, "alerts", since=cursor))
    await asyncio.sleep(.2)
    assert (await invoke(phone.target, "list"))["ok"] and not poll.done()
    # The same host may resume waiting on the foreground link.
    assert (await poll)["data"]["cursor"] == cursor
    assert (await invoke(phone.target, "list"))["reused"]

    # A stalled poll for another PC must not serialize foreground actions,
    # nor may it dial again and take the active route back.
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sink:
        sink.bind(("127.0.0.1", 0))
        sink.settimeout(10)
        previous = dict(v=2, relay=False, to=dict(id=Phone().native(dict(action="identity"))["data"], addrs=[]),
                        rendezvous="127.0.0.1:" + str(sink.getsockname()[1]))
        old = asyncio.create_task(invoke(previous, "alerts"))
        probe, _ = await asyncio.to_thread(sink.recvfrom, 64)
        assert probe.startswith(b"ABQ2")
        assert (await invoke(phone.target, "list"))["reused"]
        assert (await old)["error"] == "OFFLINE"
        assert (await invoke(phone.target, "list"))["reused"]


async def protocol(b, link):
    addr, secret = link.split("#")
    url = addr+"rpc"
    headers = {"Origin":addr.rstrip("/"), "X-Bridge":secret}
    async with aiohttp.ClientSession() as http:
        async def local(op, error=None, **kw):
            async with http.post(url, headers=headers, json=dict(op=op, **kw)) as resp:
                r = await resp.json()
                if error:
                    assert r.get("error") == error, r
                else:
                    assert r["ok"], r
                    return r["data"]

        for bad in ({}, {"Origin":"https://invalid.example"}, {"X-Bridge":"bad"}, {"Host":"invalid.example"}):
            async with http.post(url, headers={**headers,**bad} if bad else {}, json={"op":"list"}) as res:
                assert res.status == 403
        await local("grant", error="DENIED")
        await local("shutdown", error="DENIED")
        about = await local("about")
        assert about["network"]=="direct" and about["version"].startswith("v") and about["platform"]
        assert about["defer_models"] is True
        base=await local("catalog",defer_models=True)
        assert base["defaults"]["harness"]=="codex" and base["harnesses"]["codex"]
        assert "deferred_models" not in base
        await local("catalog",scope_only=True,defer_models=True,error="BAD_INPUT")
        await local("catalog",project=str(b.project),defer_models=True,error="BAD_INPUT")
        assert {"check_update","engine_check","reveal_file"} <= (await local("actions")).keys()
        for op in ("check_update","engine_check"):
            await local(op,error="BAD_FIELD",url="https://example.invalid/")
        assert {"codex","claude","antigravity"} == (await local("engine_check")).keys()
        assert not await local("list")
        await local("pair_start",error="BAD_SESSION")
        await local("pair_start",workspace=True,session="invalid",error="BAD_SESSION")
        phone=Phone()
        q=await local("pair_start",workspace=True)
        phone.target=decode(q)
        token=phone.target.pop("token")
        peer,claim=claim_on_mobile_stack(phone,token)
        check=await local("pair_check",token=token)
        assert peer==check["peer"]
        assert check["code"]==claim["code"]
        grant=dict(token=token,peer=check["peer"],write=False,interrupt=False,seconds=60)
        await local("pair_confirm",**grant,workspace=True,session="other",error="MISMATCH")
        await local("pair_confirm",**grant,error="BAD_GRANT")
        await phone.call("library",error="DENIED")
        await local("pair_confirm",**grant,workspace=True)
        assert await local("pair_check",token=token)=={"approved":True,"peer":check["peer"]}
        # The next QR may be issued before the previous phone polls.
        other_phone=Phone()
        other_phone.target=decode(await local("pair_start",workspace=True))
        pending_token=other_phone.target.pop("token")
        await other_phone.call("pair_claim",token=pending_token)
        await other_phone.call("pair_poll",token=token,error="DENIED")
        await phone.call("pair_poll",token=pending_token,error="DENIED")
        await phone.call("pair_withdraw",token=pending_token,error="DENIED")
        assert not (await other_phone.call("pair_poll",token=pending_token))["approved"]
        pending_claim=await local("pair_check",token=pending_token)
        assert (await other_phone.call("pair_withdraw",token=pending_token))["withdrawn"]
        assert (await local("pair_check",token=pending_token))=={"withdrawn":True}
        await local("pair_confirm",token=pending_token,peer=pending_claim["peer"],workspace=True,
            seconds=60,write=False,interrupt=False,error="EXPIRED")
        await other_phone.call("list",error="DENIED")
        await local("pair_cancel",token=pending_token)
        assert (await phone.call("pair_poll",token=token))["approved"]
        assert (await phone.call("pair_withdraw",token=token))["approved"]
        assert not await phone.call("list")
        assert (await phone.call("library"))["total"]==0
        await phone.call("quota",harness="codex",error="DENIED")
        await phone.call("quota",harness="codex",refresh=True,error="DENIED")
        await phone.call("create",id="blocked",error="DENIED")
        temp=(await local("new"))["session"]
        row,=await phone.call("list")
        assert row["workspace"] and row["session"]==temp and "send" not in row["actions"]
        await phone.call("pin",session=temp,pinned=True,error="DENIED")
        await phone.call("send",session=temp,text="NO",id="blocked",error="DENIED")
        # Both application errors must leave the phone able to read chunks.
        await b.call("scope",peer,"--workspace","--files")
        await phone.call("files",after=3,error="BAD_FIELD")
        for op in ("check_update","engine_check"):
            await phone.call(op,error="DENIED")
        path = "records.txt"
        (b.project/path).write_bytes(b"\x1e" * (1 << 20))
        await phone.call("reveal_file",path=path,error="DENIED")
        for call in (local, phone.call):
            await call("read_file",path=path,error="FRAME_TOO_LARGE")
            page = await call("file_chunk",path=path)
            assert page["offset"] == 0 and page["next"] == 192 * 1024
        await local("revoke",peer=check["peer"])
        await local("pair_check",token=token,error="EXPIRED")
        await phone.call("pair_poll",token=token,error="EXPIRED")
        await phone.call("list",error="DENIED")
        await b.call("close",temp)
        key = (await local("new"))["session"]
        other = (await local("new"))["session"]
        phone = Phone()
        q = await local("pair_start", session=key)
        phone.target = decode(q)
        token = phone.target.pop("token")
        await local("pair_cancel", token=token)
        await phone.call("pair_claim", token=token, error="EXPIRED")
        q = await local("pair_start", session=key)
        phone.target = decode(q)
        token = phone.target.pop("token")
        assert token == q["token"]
        peer = phone.native({"action":"identity"})["data"]
        await phone.call("pair_claim", token=token, peer=peer, error="BAD_FIELD")
        code = (await phone.call("pair_claim", token=token))["code"]
        await phone.call("pair_claim", token=token, error="CLAIMED")
        assert await local("pair_check", token=token) == {"code":code, "peer":peer}
        assert not (await phone.call("pair_poll",token=token))["approved"]
        await phone.call("list", error="DENIED")
        await local("pair_confirm", token=token, session=other, peer=peer, error="MISMATCH")
        args = dict(token=token, session=key, peer=peer, write=True, interrupt=False, seconds=60)
        await local("pair_confirm", **args)
        await local("pair_confirm", error="CLAIMED", **args)
        assert (await phone.call("pair_poll", token=token))["approved"]
        assert (await local("devices"))[0]["session"] == key
        await phone.call("alerts", error="DENIED")
        row, = await phone.call("list")
        assert row["session"] == key and "send" in row["actions"]
        assert row["managed"] and "close" not in row["actions"]
        await phone.call("close", session=key, error="DENIED")
        await phone.call("watch", session=other, error="DENIED")
        await phone.call("watch", session=key, since="bad", error="BAD_CURSOR")
        start = await phone.call("watch", session=key)
        waiting = asyncio.create_task(phone.call("watch", session=key, since=start["cursor"]))
        await asyncio.sleep(.2)
        during=await asyncio.to_thread(phone.native,dict(action="rpc",target=phone.target,body=dict(op="list")))
        assert during.get("reused") and during["ok"] and not waiting.done(),during
        await local("send", session=key, id="owner1", text="from desktop")
        update = await asyncio.wait_for(waiting, 10)
        assert "from desktop" in str(update["snapshot"]) and update["cursor"] != start["cursor"]
        await b.until(key,lambda s:not s["active_turn"])
        result = await phone.call("send",session=key,id="phone1",text="来自手机 👋",model="b")
        assert result["state"]=="submitted"
        await b.until(key,lambda s:"used b" in str(s))
        before = await phone.call("watch",session=key)
        wait = asyncio.create_task(phone.call("watch",session=key,since=before["cursor"],error="DENIED"))
        await asyncio.sleep(.25)
        await local("revoke",peer=peer)
        await wait
        assert not await local("devices")
        await phone.call("history",session=key,error="DENIED")
        await b.call("grant", peer, key, "--workspace", "--write", "--decide", "--files")
        await background_dial(phone)
        await observer_pressure(phone, b, key)
        await b.call("revoke", peer)
        await b.call("close",key)
        await b.call("close",other)
        print("PASS UI01 PAIR05 PAIR06 PAIR07 LIVE01 LIVE02 NET03")


rendezvous=runpy.run_path(str(ROOT/"packaging/rendezvous.py"))


class Direct(asyncio.DatagramProtocol):
    mode = "1"

    def connection_made(self, transport):
        self.transport=transport
        self.endpoint=transport.get_extra_info("sockname")
        self.address="%s:%s" % self.endpoint
        self.probes=0
        self.unexpected=0

    def datagram_received(self,data,address):
        self.probes+=1
        if not self.broker.receive(self.transport,data,address,self.desktop.start):
            self.unexpected+=1


async def direct(b,link,root):
    host=await b.call("address")
    port=next(int(a["Ip"].split(":")[1]) for a in host["addrs"] if "Ip" in a and "[" not in a["Ip"])
    root.broker=rendezvous["Broker"](host["id"],local_test=True)
    root.desktop=rendezvous["Desktop"](root.endpoint,("127.0.0.1",port))
    url,secret=link.split("#")
    async with aiohttp.ClientSession(headers={"X-Bridge":secret,"Origin":url[:-1]}) as http:
        async def local(op,**args):
            async with http.post(url+"rpc",json=dict(op=op,**args)) as r:
                reply=await r.json()
                assert reply["ok"],op
                return reply["data"]
        assert (await local("about"))["network"]=="p2p"
        phone=Phone()
        phone.target=decode(await local("pair_start",workspace=True))
        token=phone.target.pop("token")
        assert phone.target["v"]==2 and phone.target["relay"] is False
        assert phone.target["rendezvous"]==root.address and root.address not in str(phone.target["to"])
        advertised=json.loads(json.dumps(phone.target))
        # Simulate disjoint LANs. The only reachable candidate must come from rendezvous.
        phone.target["to"]["addrs"]=[]
        phone.target["relay"]=True
        await phone.call("pair_claim",token=token,error="BAD_TICKET")
        phone.target["relay"]=False
        code=await phone.call("pair_claim",token=token)
        claim=await local("pair_check",token=token)
        assert code["code"]==claim["code"] and root.probes and not root.unexpected
        stages=root.desktop.statistics()
        assert all(stages.get(key)==1 for key in ("started","candidate_sent","peer_probe","quic_initial","host_reply")),stages
        root.transport.close()
        await phone.call("list",error="DENIED")
        await local("pair_confirm",token=token,peer=claim["peer"],workspace=True,machine=True,
                    write=True,interrupt=False,seconds=60)
        assert (await phone.call("pair_poll",token=token))["approved"]
        scope=await phone.call("catalog",scope_only=True)
        assert scope["machine"] and "harnesses" not in scope
        assert scope["direct_target"]==advertised
        assert scope["connection_path"] in ("p2p", "lan", "ipv6")
        key=(await local("new"))["session"]
        await phone.call("send",id="direct",session=key,text="direct only")
        await b.until(key,lambda s:"used a" in str(s))
        assert "direct only" in str(await phone.call("history",session=key))
        await local("revoke",peer=claim["peer"])
        await phone.call("history",session=key,error="DENIED")
        await b.call("close",key)
        await asyncio.to_thread(phone.native,dict(action="disconnect"))
        await phone.call("list",error="DIRECT_FAILED")
        print("PASS NET04")


class Forward(asyncio.DatagramProtocol):
    """A single synthetic phone. Forward only to the isolated daemon's UDP port."""
    upstream = None
    client = None

    def connection_made(self, transport):
        self.transport = transport
        self.address = "127.0.0.1:" + str(transport.get_extra_info("sockname")[1])

    def datagram_received(self, data, address):
        if address == self.upstream:
            self.transport.sendto(data, self.client)
        elif self.upstream and address[0] == "127.0.0.1":
            self.client = address
            self.transport.sendto(data, self.upstream)


class Gateway(Forward):
    """Same UDP socket for coordination and fallback, with an independent direct path."""
    mode = "auto"
    reachable = False
    forwarded = 0

    async def setup(self, b):
        host = await b.call("address")
        port = next(int(a["Ip"].split(":")[1]) for a in host["addrs"] if "Ip" in a and "[" not in a["Ip"])
        self.upstream = ("127.0.0.1", port)
        self.broker = rendezvous["Broker"](host["id"], local_test=True)
        self.desktop = rendezvous["Desktop"](("127.0.0.1", int(self.address.split(":")[1])), self.upstream)

    async def restore_direct(self, phone, **fields):
        self.reachable = True
        async with asyncio.timeout(32):
            while (await phone.call("catalog", **fields))["connection_path"] not in ("p2p", "lan", "ipv6"):
                await asyncio.sleep(.2)

    async def wait_path(self, phone, expected, **fields):
        # Route changes are reported after the failed transfer has been
        # replayed. Poll the catalog instead of asserting on the first frame
        # while the mobile transport is still switching paths. A native RPC
        # itself has a 35-second deadline, so the outer bound must include one
        # completed retry before declaring the route stuck.
        async with asyncio.timeout(90):
            while (await phone.call("catalog", **fields))["connection_path"] != expected:
                await asyncio.sleep(.2)

    def datagram_received(self, data, address):
        if len(data) == 36 and data[:4] in (b"ABQ2", b"ABR2", b"ABH2"):
            if self.reachable:
                self.broker.receive(self.transport, data, address, self.desktop.start)
            return
        self.forwarded += len(data)
        super().datagram_received(data, address)


async def interrupted_download(b, phone, gateway):
    # Put a removable UDP hop on the punched path only. Blackhole it after
    # the first chunk without telling the mobile library about the outage.
    await asyncio.to_thread(phone.native, dict(action="disconnect"))
    hop, direct = await asyncio.get_running_loop().create_datagram_endpoint(
        Forward, local_addr=("127.0.0.1", 0))
    direct.upstream = gateway.upstream
    gateway.desktop.destination = hop.get_extra_info("sockname")
    path = "download.txt"
    content = b"a" * (192 * 1024) + b"after-failover"
    (b.project / path).write_bytes(content)
    try:
        # The synthetic hop is installed immediately after disconnect.  On a
        # busy CI runner the automatic punch can still be in flight here, so
        # wait for the same direct-path condition used by the recovery check
        # instead of turning a harmless scheduling delay into a flaky failure.
        await gateway.restore_direct(phone, scope_only=True)
        assert (await phone.call("catalog", scope_only=True))["connection_path"] in ("p2p", "lan", "ipv6")
        head = await phone.call("file_chunk", path=path)
        # Keep the coordinator and relay reachable while cutting only the
        # punched data hop. Turning the whole gateway off also prevents the
        # fallback path from being established, which is a different failure
        # mode from a direct transport loss.
        direct.upstream = None
        # Drop the stale QUIC endpoint as well. This makes the next read use
        # the same automatic reconnect path as a phone waking after a real
        # network loss, instead of allowing buffered bytes on the old socket
        # to hide the route transition.
        await asyncio.to_thread(phone.native, dict(action="disconnect"))
        tail = await phone.call("file_chunk", path=path, offset=head["next"], version=head["version"])
        assert base64.b64decode(head["data"]) + base64.b64decode(tail["data"]) == content
        await gateway.wait_path(phone, "forward", scope_only=True)
    finally:
        gateway.desktop.destination = gateway.upstream
        hop.close()
    await gateway.restore_direct(phone, scope_only=True)


async def automatic(b, link, root):
    await root.setup(b)
    addr, secret = link.split("#")
    async with aiohttp.ClientSession(headers={"X-Bridge":secret, "Origin":addr[:-1]}) as http:
        async def local(op, **args):
            async with http.post(addr+"rpc", json=dict(op=op, **args)) as res:
                result = await res.json()
                assert result["ok"], op
                return result["data"]

        assert (await local("about"))["network"] == "auto"
        phone = Phone()
        phone.target = decode(await local("pair_start", workspace=True))
        token = phone.target.pop("token")
        assert phone.target["fallback"] == "forward" and phone.target["relay"] is False
        phone.target["to"]["addrs"] = []
        phone.target["fallback"] = "untrusted"
        await phone.call("pair_claim", token=token, error="BAD_TICKET")
        phone.target["fallback"] = "forward"
        code = await phone.call("pair_claim", token=token)
        claim = await local("pair_check", token=token)
        assert code["code"] == claim["code"] and root.forwarded
        await local("pair_confirm", token=token, peer=claim["peer"], workspace=True,
                    machine=True, write=True, files=True, interrupt=False, seconds=120)
        scope = await phone.call("catalog", scope_only=True)
        assert scope["connection_path"] == "forward" and scope["direct_target"]["fallback"] == "forward"
        key = (await local("new"))["session"]
        first = await phone.call("watch", session=key)
        pending = asyncio.create_task(phone.call("watch", session=key, since=first["cursor"]))
        await asyncio.sleep(.1)
        assert not pending.done()
        await root.restore_direct(phone, scope_only=True)
        await phone.call("send", id="once", session=key, text="seamless")
        await pending
        await b.until(key, lambda s:"used a" in str(s))
        assert Path(b.project, "calls").read_text().splitlines() == ["seamless a"]
        await interrupted_download(b, phone, root)
        root.transport.close()
        assert "seamless" in str(await phone.call("history", session=key))
        # A history watch verifies and replays ACP. A slow engine response on
        # a healthy direct connection must not trigger a relay redial.
        (b.project/"acp-startup").write_text("archive")
        archived,=(await phone.call("library"))["items"]
        delay=b.project/"acp-handshake-delay"
        delay.write_text("3.4")
        watched=await phone.call("watch",session=archived["session"])
        delay.unlink()
        assert watched["snapshot"]["events"][-1]["text"]=="replayed"
        await local("revoke", peer=claim["peer"])
        await phone.call("history", session=key, error="DENIED")
        await b.call("close", key)
        await asyncio.to_thread(phone.native, dict(action="disconnect"))
        print("PASS NET05")


async def forwarded(b, link, root):
    host = await b.call("address")
    ip = next(a["Ip"] for a in host["addrs"] if "Ip" in a and ":" in a["Ip"] and "[" not in a["Ip"])
    root.upstream = ("127.0.0.1", int(ip.rsplit(":",1)[1]))
    url, secret = link.split("#")
    async with aiohttp.ClientSession(headers={"X-Bridge":secret, "Origin":url[:-1]}) as http:
        async def local(op, **fields):
            async with http.post(url+"rpc", json=dict(op=op, **fields)) as reply:
                result = await reply.json()
                assert result["ok"], op
                return result["data"]

        assert (await local("about"))["network"] == "forward"
        key = (await local("new"))["session"]
        phone = Phone()
        q = await local("pair_start", session=key)
        phone.target = decode(q)
        token = phone.target.pop("token")
        assert phone.target == {"v":1, "relay":False, "to":{"id":host["id"], "addrs":[{"Ip":root.address}]}}
        code = (await phone.call("pair_claim", token=token))["code"]
        claim = await local("pair_check", token=token)
        assert root.client and code == claim["code"]
        await phone.call("list", error="DENIED")
        await local("pair_confirm",token=token,peer=claim["peer"],session=key,write=False,interrupt=False,seconds=60)
        assert (await phone.call("pair_poll",token=token))["approved"]
        assert (await phone.call("list"))[0]["session"]==key
        scope=await phone.call("catalog",scope_only=True)
        assert scope["forward_target"]==root.address and "direct_target" not in scope
        await phone.call("send",session=key,text="NO",id="no",error="DENIED")
        await local("revoke",peer=claim["peer"])
        await phone.call("list",error="DENIED")
        await b.call("close",key)
        print("PASS NET02")


async def main(experiment=protocol, forward=None):
    with tempfile.TemporaryDirectory(dir=os.environ.get("LAB_TMPDIR","/tmp")) as tmp:
        root = Path(tmp)
        env = dict(HOME=tmp, PATH=fixture_path(root), TMPDIR=tmp, USER="lab")
        if forward:
            env["BRIDGE_FORWARD_ADDR"] = forward.address
            if hasattr(forward, "mode"):
                env["BRIDGE_DIRECT_PAIR"] = forward.mode
        async with Bridge(env,root,root/"svc",("--network","direct"), ("--ui",)) as b:
            # --ui is a serve option. The bridge fixture appends it after the subcommand.
            link = (await asyncio.wait_for(b.daemon.stderr.readline(), 5)).decode().strip()
            assert link.startswith("Open http://127.0.0.1:")
            args = (forward,) if forward else ()
            await experiment(b, link.split(" ",1)[1], *args)


async def codex_receipts(b, _link):
    # Simulate a resident CLI whose full transcript no longer fits a WebSocket
    # frame. No history payload belongs on the path to a user write.
    folder = b.project/".codex"/"app-server-control"
    folder.mkdir(parents=True,exist_ok=True)
    thread = dict(id="20000000-0000-4000-8000-000000000001",cwd=str(b.project),source="cli",
                  createdAt=1767312000,forkedFromId="20000000-0000-4000-8000-000000000002",
                  historyMode="paginated",preview="long",status={"type":"idle"})
    entries = [dict(turnId="old",startedAtMs=1720000000000,
                    item=dict(type="agentMessage",id=str(n),text=str(n))) for n in reversed(range(151))]
    writes, full, retries, actions = [], [], [], []
    version, resumed = "99.42.0", None
    stop = "never"
    head = "old"
    headers = []
    missing, misses, reviews = {"thread/compact/start"}, [], []
    observer = None

    async def serve(request):
        nonlocal observer
        ws = web.WebSocketResponse()
        await ws.prepare(request)
        reading_history = False
        async for message in ws:
            req = message.json()
            method, params = req["method"], req.get("params",{})
            if reading_history:
                assert method in ("thread/items/list","thread/turns/list")
            if method == "initialized":
                continue
            if method in missing:
                misses.append(method)
                await ws.send_json({"id":req["id"],"error":{"code":-32601,"message":"Method not found"}})
                continue
            if method == "initialize":
                result = {"userAgent":"codex/"+version} if version else {"userAgent":None}
            elif method=="account/rateLimits/read":
                # Do not discard a shared observation that takes over two seconds.
                await asyncio.sleep(2.4)
                result={"rateLimits":{"primary":{"usedPercent":36,"windowDurationMins":300}}}
            elif method == "thread/loaded/list":
                result = {"data":[{} if stop=="unknown-row" else thread["id"]]}
            elif method == "config/read":
                assert params["includeLayers"] is False and params["excludeOrigins"]
                provider="second" if params["cwd"]==str(b.project/"next") else "first"
                result={"config":{"model_provider":provider,"private":"never-emit"}}
            elif method == "model/list":
                result = {"data":[{"id":params.get("modelProvider") or "other","hidden":stop=="hidden-models"}]}
            elif method in ("thread/read","thread/resume"):
                if method == "thread/resume" and stop == "before":
                    break
                if method == "thread/resume":
                    observer = ws
                result = {"thread":dict(thread,status=resumed) if method=="thread/resume" and resumed else thread}
                if params.get("includeTurns") or method == "thread/resume" and not params.get("excludeTurns"):
                    full.append(method)
                    result = {"thread":dict(thread,turns=[{"text":"x"*(16<<20)}])}
            elif method == "thread/turns/list":
                assert params["itemsView"] == "notLoaded"
                assert params["limit"] in (1,64)
                reading_history = params["limit"] > 1
                result = {"data":[dict(id=head,rootTurnId=head,status=latest),*headers][:params["limit"]]}
            elif method == "review/start":
                reviews.append(stop)
                result = {"reviewThreadId":thread["id"],"turn":{"id":"old"}}
                if stop=="wrong-review":
                    result["reviewThreadId"]="sibling"
                if stop=="empty-review":
                    result["turn"]={}
            elif method == "thread/items/list":
                assert params["sortDirection"] == "desc" and 0 < params["limit"] <= 64
                if stop == "large-page" and params["limit"] > 16:
                    retries.append(params["cursor"])
                    result = {"data":[],"padding":"x"*(16<<20)}
                elif stop == "bad-page":
                    result = {"data":None}
                else:
                    end = int(params.get("cursor") or len(entries))
                    page = [e for e in entries if int(e["item"]["id"]) < end][:params["limit"]]
                    cursor = page[-1]["item"]["id"]
                    result = {"data":page,"nextCursor":cursor if cursor != "0" else None}
            elif method == "turn/start":
                writes.append(params["clientUserMessageId"])
                if stop == "change-grant":
                    # The native writer has received the message. Rotate the grant
                    # before its acknowledgement, retaining access to this project.
                    await b.call("grant",peer,"--machine","--write","--decide")
                if stop == "after":
                    break
                result = {"turn":{"id":"" if stop=="empty-turn" else "new-turn"}}
            elif method == "turn/steer":
                assert params["expectedTurnId"]=="old"
                actions.append(method)
                result = {} if stop=="missing-turn" else {"turnId":"sibling"}
            elif method == "turn/interrupt":
                assert params["turnId"]=="old"
                actions.append(method)
                result = {}
            else:
                raise AssertionError(method)
            try:
                await ws.send_json(dict(id=req["id"],result=result))
            except ConnectionError:
                # A reader rejecting the oversized frame may close before the body drains.
                if "padding" not in result and stop!="large-attachment":
                    raise
                break
        await ws.close()
        return ws

    app = web.Application()
    app.router.add_get("/",serve)
    server = web.AppRunner(app)
    await server.setup()
    try:
        await web.UnixSite(server,str(folder/"app-server-control.sock")).start()
        (b.project/"quota-live").touch()
        report=await b.call("quota","codex")
        assert report["source"]=="shared" and report["windows"][0]["remaining"]==64 and not (b.project/"quota-reads").exists()
        row, = await b.call("list")
        assert row["thread_origin"]==dict(forked=True,created_at=1767312000000)
        latest="completed"
        # A shared daemon has its own cwd. Resolve the target provider without
        # disclosing project settings or changing an existing session.
        project=b.project/"next"
        project.mkdir()
        for path,expected in [(b.project,"first"),(project,"second")]:
            catalog=await b.call("catalog","--project",str(path))
            assert catalog["harnesses"]["codex"][0]["id"]==expected and "never-emit" not in str(catalog)
        assert "compact" in row["actions"] and "send" in row["actions"]
        version=""
        r=await b.call("send",row["session"],"sample","--id","broken-init")
        assert r["state"]=="rejected" and not writes,r
        version="99.42.0"
        stop="unknown-row"
        r=await b.call("send",row["session"],"sample","--id","unknown-owner")
        assert r["state"]=="rejected" and not writes,r
        stop="never"
        for i in range(2):
            r=await b.call("control",row["session"],"compact","--id",f"compact-{i}")
            assert (r["state"],r["detail"])==("rejected","UNSUPPORTED"),r
            after,=await b.call("list")
            assert set(after["actions"])==set(row["actions"])-{"compact"},after
        assert misses==["thread/compact/start"] and not writes
        # A catalog with no visible entries cannot prove a chosen model is absent.
        for stop,reason in [("hidden-models","CODEX_MODELS_FAILED"),("other-model","BAD_MODEL")]:
            args=("send",row["session"],"sample","--model","chosen","--id",stop)
            receipt=await b.call(*args)
            assert (receipt["state"],receipt["detail"])==("rejected",reason),receipt
            assert await b.call("status",stop)==receipt and not writes
        for stop, state, detail, count in [("never","accepted","new-turn",1),
                ("before","rejected","CODEX_PREFLIGHT_FAILED",1),("after","unknown","DISCONNECTED",2),
                ("empty-turn","unknown","UNKNOWN_RESULT",3)]:
            args = ("send",row["session"],"sample","--id","long-"+stop)
            receipt = await b.call(*args)
            assert not full, full
            assert (receipt["state"],receipt["detail"]) == (state,detail), receipt
            assert await b.call(*args) == receipt and len(writes) == count
        # The native echo may already be visible when the receipt confirms a
        # text-only upload. The watch cursor must reflect the resulting card.
        stop, previous = "never", entries
        body = "note"*1200
        note = await b.call("upload",row["session"],"note.txt",base64.b64encode(body.encode()).decode(),"--finish")
        entries = [dict(turnId="old",item=dict(type="userMessage",id="0",
                   content=[dict(type="text",text="附件 note.txt\n"+body)]))]
        early = await b.call("watch",row["session"])
        assert body in early["snapshot"]["events"][0]["text"]
        receipt = await b.call("send",row["session"],"","--id","late-label","--attachment",note["token"])
        assert receipt["state"]=="accepted"
        changed = await b.call("watch",row["session"],"--since",early["cursor"])
        assert changed["snapshot"]["revision"] != early["snapshot"]["revision"]
        event, = changed["snapshot"]["events"]
        assert not event["text"] and event["attachments"][0]["name"]=="note.txt"
        entries = previous
        sent_before_move = len(writes)
        latest="inProgress"
        thread["status"]={"type":"active","activeFlags":[]}
        for stop in ("missing-turn","wrong-turn"):
            args=("steer",row["session"],"old","sample","--id",stop)
            receipt=await b.call(*args)
            assert (receipt["state"],receipt["detail"])==("unknown","UNKNOWN_RESULT"),receipt
            assert await b.call("status",stop)==receipt==await b.call(*args)
        # An empty object is a valid interrupt acknowledgement.
        result=await b.call("interrupt",row["session"],"old","--id","interrupt")
        assert result["state"]=="accepted" and result["detail"]=="old"
        assert actions==["turn/steer","turn/steer","turn/interrupt"]
        # A still-running turn on its own cannot authorize control. Check both
        # sides of resume even when an older client kept an enabled button.
        key=row["session"]
        for before,after in [("futureState","active"),("active","futureState"),
                             ("active","notLoaded"),("active","idle"),("idle","active")]:
            thread["status"],resumed={"type":before},{"type":after}
            for command,text in [("steer",["sample"]),("interrupt",[])]:
                args=(command,key,"old",*text,"--id",f"{command}-{before}-{after}")
                blocked=await b.call(*args)
                assert (blocked["state"],blocked["detail"])==("rejected","STALE_TURN"),blocked
            if after=="idle":
                assert (await b.call("send",key,"unsent","--id","changed-state"))["detail"]=="BUSY"
                assert (await b.call("control",key,"review","--id","changed-review"))["detail"]=="BUSY"
        assert actions==["turn/steer","turn/steer","turn/interrupt"] and not reviews
        thread["status"],resumed,latest={"type":"idle"},None,"completed"
        for stop in ("wrong-review","empty-review","valid-review"):
            args=("control",key,"review","--id",stop)
            receipt=await b.call(*args)
            expected=("accepted","review") if stop=="valid-review" else ("unknown","UNKNOWN_RESULT")
            assert (receipt["state"],receipt["detail"])==expected,receipt
            assert await b.call("status",stop)==receipt==await b.call(*args)
        assert reviews==["wrong-review","empty-review","valid-review"]
        # The stale resume exception is specific to a confirmed 0.177.4 review.
        version, latest = "0.177.4", "completed"
        thread["status"]={"type":"idle"}
        busy={"type":"active","activeFlags":[]}
        resumed=busy
        assert (await b.call("send",row["session"],"unsent","--id","untracked"))["detail"]=="BUSY"
        resumed=None
        assert (await b.call("control",row["session"],"review","--id","review"))["state"]=="accepted"
        for version,latest,flags in [("0.177.4","inProgress",[]),("0.177.4","completed",["waitingOnApproval"]),
                                    ("0.180.0","completed",[])]:
            resumed=dict(busy,activeFlags=flags)
            args=("send",row["session"],"unsent","--id",version+latest)
            assert (await b.call(*args))["detail"]=="BUSY"
        assert not full and len(writes)==sent_before_move
        resumed=None
        print("PASS SEND13/codex")
        key = row["session"]
        thread["status"]={"type":"active","activeFlags":["waitingOnUserInput","waitingOnApproval"]}
        waiting=await b.call("history",key)
        assert waiting["waiting_on"]=="both" and not waiting.get("pending")
        thread["status"]={"type":"idle"}
        recent = await b.call("history",key)
        assert not recent.get("waiting_on")
        assert len(recent["events"]) == 128 and recent["events"][-1]["timestamp"] == 1720000000000
        entries.insert(0,dict(turnId="old",item=dict(type="agentMessage",id="151",text="new")))
        # Only an older batch overflows. Retry a smaller read on the same cursor.
        stop="large-page"
        older = await b.call("transcript",key,"--before",str(recent["before"]))
        assert len(retries) == 1 and len(writes) == sent_before_move
        assert [int(e["text"]) for e in older["events"]+recent["events"]] == list(range(151))
        assert not older.get("before")
        # A stopped CLI turn may follow an unread answer. Only assistant
        # messages on this page can confirm a reply already known to the UI.
        stop,previous,head="never",entries,"new"
        entries=[dict(turnId=head,item=dict(type="agentMessage",id="128",text="Partial")),
                 dict(turnId="blank",item=dict(type="agentMessage",id="127",text=" ")),
                 dict(turnId="user",item=dict(type="userMessage",id="126",content=[dict(type="text",text="hi")])),
                 dict(turnId="stream",item=dict(type="agentMessage",id="125",text="Draft",streaming=True))]
        entries.extend(dict(turnId="old" if i else "older",item=dict(type="agentMessage",id=str(i),text=str(i)))
                       for i in reversed(range(125)))
        latest="unknown"
        prior=await b.call("watch",key)
        assert "visible_reply_refs" not in prior["snapshot"]
        latest="inProgress"
        thread["status"]={"type":"active","activeFlags":["waitingOnApproval"]}
        prior=await b.call("watch",key,"--since",prior["cursor"])
        active=prior["snapshot"]
        assert active["active_turn"]==head and active["waiting_on"]=="approval" and "visible_reply_refs" not in active
        thread["status"]={"type":"idle"}
        for latest in ("interrupted","failed"):
            prior=await b.call("watch",key,"--since",prior["cursor"])
            stopped=prior["snapshot"]
            assert stopped["last_turn"]=={"id":head,"status":latest} and not stopped["active_turn"]
            events=stopped["events"]
            assert len(events)==128
            assert [e["turn"] for e in events if e.get("notice")=="turn_aborted"]==([head] if latest=="interrupted" else [])
            assert "reply_ref" not in stopped and stopped["visible_reply_refs"]==[recent["reply_ref"]]
        tail=await b.call("transcript",key,"--before",str(stopped["before"]))
        assert len(tail["visible_reply_refs"])==1 and recent["reply_ref"] not in tail["visible_reply_refs"]
        # The native turn and item reads are separate. Never move an
        # interruption onto a different turn when no item matches.
        head,latest="absent","interrupted"
        assert not any(e.get("notice") for e in (await b.call("history",key))["events"])
        head,latest="following","completed"
        headers=[dict(id="new",status="interrupted")]
        entries.insert(0,dict(turnId=head,item=dict(type="agentMessage",id="129",text="Done")))
        history=(await b.call("history",key))["events"]
        assert [e["turn"] for e in history if e.get("notice")=="turn_aborted"]==["new"]
        assert history[-1]["text"]=="Done"
        headers=[]
        entries,head,latest=previous,"old","completed"
        # The item proving that a next page exists must not evict the newest
        # attachment from a full page of 128 messages with eight images each.
        def image(n,j):
            return base64.b64encode(b"\x89PNG\r\n\x1a\n"+bytes([n,j])).decode()
        stop, previous = "never", entries
        entries = [dict(turnId="old",item=dict(type="userMessage",id=str(n),content=[
            dict(type="image",url="data:image/png;base64,"+image(n,j)) for j in range(8)
        ])) for n in reversed(range(129))]
        dense = await b.call("history",key)
        assert len(dense["events"]) == 128 and dense["before"]
        images=await b.call("outline",key)
        assert len(images["items"])==128 and images["items"][-1]["images"]==8
        assert dense["events"][-1]["attachments"][0]["id"] not in str(images)
        newest = dense["events"][-1]["attachments"][0]
        assert (await b.call("attachment",key,newest["id"]))["data"] == image(128,0)
        rest = await b.call("transcript",key,"--before",str(dense["before"]))
        assert len(rest["events"]) == 1 and not rest.get("before")
        # Revisiting the same native page can recover an evicted attachment.
        old_file = rest["events"][0]["attachments"][0]
        await b.call("history",key)
        await b.call("attachment",key,old_file["id"],error="FILE_EXPIRED")
        restored = await b.call("transcript",key,"--before",str(dense["before"]))
        assert restored["events"][0]["attachments"][0] == old_file
        assert (await b.call("attachment",key,old_file["id"]))["data"] == image(0,0)
        # The last item of an interrupted turn is an image at the cursor.
        # Seeking past the image must also skip its already delivered notice.
        head,headers="newer",[dict(id="old",status="interrupted")]
        for entry in entries[:126]:
            entry["turnId"]=head
        dense=await b.call("history",key)
        rest=await b.call("transcript",key,"--before",str(dense["before"]))
        assert dense["events"][1]["notice"]=="turn_aborted" and len(rest["events"])==2
        head,headers,entries="old",[],previous
        # Reducing a batch to one cannot split a single native user message.
        # Recover its full set of cards without repeating the send.
        stop="large-attachment"
        entries=[dict(turnId=head,item=dict(type="userMessage",id="0",content=[
            dict(type="text",text=f"附件 {j}.txt\n"+str(j)*(4<<20)) for j in range(5)
        ]+[dict(type="text",text="caption")]))]
        count=len(writes)
        echoed,=(await b.call("history",key))["events"]
        assert echoed["text"]=="caption" and len(writes)==count
        assert [part["size"] for part in echoed["attachments"]]==[4<<20]*5
        entries=previous
        # A failed page may only fall back to the validated, project-scoped log.
        stop="bad-page"
        logs=b.project/".codex"/"sessions"
        logs.mkdir(exist_ok=True)
        records=[dict(type="session_meta",payload=dict(id=thread["id"],cwd=str(b.project)))]
        records.extend(dict(type="response_item",payload=dict(type="message",role="user",
                          content=[dict(type="input_text",text=str(n))])) for n in range(101))
        (logs/"fallback.jsonl").write_text("".join(json.dumps(v)+"\n" for v in records))
        recent=await b.call("history",key)
        assert recent["partial"] and recent["before"] >= 2**52
        older=await b.call("transcript",key,"--before",str(recent["before"]))
        assert [int(e["text"]) for e in older["events"]+recent["events"]] == list(range(101))
        assert not full
        print("PASS PAGE01/codex")

        # The same loaded thread changes cwd without changing its log or server.
        stop="never"
        old,=(await b.call("library"))["items"]
        await b.call("pin",old["session"],"--pinned","true")
        assert (await b.call("control",key,"observe","--id","before-move"))["state"]=="accepted"
        # The pending file approval must reference the exact visible tool row.
        item=dict(type="fileChange",id="152",status="inProgress",changes=[])
        for turn in ("prior","old"):
            entries.insert(0,dict(turnId=turn,item=dict(type="agentMessage",id="153",text="text")))
        entries.insert(0,dict(turnId="prior",item=dict(item,status="completed")))
        entries.insert(0,dict(turnId="old",item=item))
        params=dict(threadId=thread["id"],turnId="old",itemId=item["id"])
        patch="item/fileChange/outputDelta"
        await observer.send_json(dict(method=patch,params=dict(params,delta="first")))
        await observer.send_json(dict(method="item/agentMessage/delta",params=dict(params,itemId="153",delta="text")))
        await observer.send_json(dict(id=73,method="item/fileChange/requestApproval",params=params))
        approval=await b.until(key,lambda h:h.get("pending"))
        previous,current=approval["events"][-2:]
        assert previous["id"]!=current["id"]==approval["pending"][0]["item"]
        stream=await b.call("stream",key)
        assert [(p["role"],p["id"]) for p in stream["parts"]]==[("patch",current["id"]),("assistant","153")]
        earlier,answer=approval["events"][-4:-2]
        part=stream["parts"][1]
        assert part["turn"]=="old" and earlier["message_ref"]!=answer["message_ref"]==part["message_ref"]
        await observer.send_json(dict(method=patch,params=dict(params,delta="next")))
        await observer.send_json(dict(method="serverRequest/resolved",params=dict(threadId=thread["id"],requestId=73)))
        await b.until(key,lambda h:not h.get("pending"))
        streamed=await b.call("stream",key,"--since",stream["cursor"])
        delta=streamed["parts"][0]
        assert delta["id"]==current["id"] and delta["append"] and delta["text"]=="next"
        assert stream["parts"][0]["turn"]==delta["turn"]=="old"
        await observer.send_json(dict(method="item/completed",params=dict(params,item=dict(item,status="completed"))))
        finished=await b.call("stream",key,"--since",streamed["cursor"])
        assert [p["id"] for p in finished["parts"]]==["153"]
        # Proposed text can change on completion and item IDs recur in later turns.
        for turn in ("prior","old"):
            entries.insert(0,dict(turnId=turn,item=dict(type="plan",id="154",text="final")))
        await observer.send_json(dict(method="item/plan/delta",params=dict(params,itemId="154",delta="draft")))
        feed=await b.call("stream",key,"--since",finished["cursor"])
        earlier,plan=(await b.call("history",key))["events"][-2:]
        assert feed["parts"][-1]["role"]==plan["role"]=="plan"
        assert earlier["id"]!=plan["id"]==feed["parts"][-1]["id"]
        other=b.project/"moved"
        other.mkdir()
        thread.update(cwd=str(other),name="Current title")
        live,=await b.call("list")
        assert old["thread_ref"]==live["thread_ref"]==row["thread_ref"]
        assert live["pinned"]
        assert live["project"]==str(other) and live["session"]!=key
        assert (await b.call("send",key,"stale","--id","old-route"))["detail"]=="STALE_BINDING"
        assert (await b.call("control",key,"observe","--id","old-feed"))["detail"]=="STALE_BINDING"
        assert (await b.call("control",live["session"],"observe","--id","new-feed"))["state"]=="accepted"
        phone=Phone()
        peer=phone.native(dict(action="identity"))["data"]
        phone.target=dict(v=1,to=await b.call("address"),relay=False)
        await b.call("grant",peer,"--project",str(b.project),"--write")
        assert not await phone.call("list")
        await phone.call("history",session=live["session"],error="DENIED")
        denied=await phone.call("create",resume=old["session"],id="wrong-project")
        assert denied["detail"]=="DENIED",denied
        await b.call("grant",peer,"--project",str(other),"--write")
        remote,=await phone.call("list")
        assert remote["session"]==live["session"]
        scope=await phone.call("catalog",scope_only=True)
        assert not scope["files"] and scope["grant_revision"]==remote["grant_revision"]
        assert scope["attachment_ranges"] and "file_policy" not in scope
        assert scope["event_cache"]["version"]==1 and scope["event_cache"]["expires"]>0
        entries.insert(0,dict(turnId="old",item=dict(type="userMessage",id="155",content=[dict(type="text",text="Find me")])))
        async def cached(base):
            return (await phone.call("watch",session=live["session"],event_base=base))["snapshot"]
        full=await cached("0")
        assert full["events"] and full["grant_revision"]==scope["grant_revision"]
        hit=await cached(full["event_version"])
        assert hit["events"]==[] and hit["reused_events"]==len(full["events"])
        assert not (await phone.call("library"))["items"]
        await phone.call("transcript",session=old["session"],error="DENIED")
        await phone.call("outline",session=old["session"],error="DENIED")
        await phone.call("around",session=old["session"],target="0"*64,error="DENIED")
        directory=await phone.call("outline",session=live["session"])
        assert directory["items"][-1]["text"]=="Find me"
        selected=directory["items"][-1]
        page=await phone.call("around",session=live["session"],target=selected["target"])
        assert page["events"][page["index"]]["role"]=="user"
        await b.call("grant",peer,"--machine","--write")
        updated,=await phone.call("list")
        assert updated["pinned"] and updated["grant_revision"]!=remote["grant_revision"]
        await phone.call("around",session=live["session"],target=selected["target"],error="STALE_BINDING")
        replaced=await cached(full["event_version"])
        assert replaced["events"] and "reused_events" not in replaced
        assert updated["grant_revision"]==(await phone.call("catalog"))["grant_revision"]
        await phone.call("pin",session=live["session"],pinned=False)
        assert not (await b.call("library"))["items"][0]["pinned"]
        link=await phone.call("create",resume=old["session"],id="moved")
        assert link["session"]==live["session"] and link["project"]==str(other),link
        assert "send" in link["actions"] and len(writes)==sent_before_move
        sent=await phone.call("send",session=link["session"],text="from phone",id="moved-send")
        assert sent["state"]=="accepted" and len(writes)==sent_before_move+1
        assert len(await b.call("list"))==1
        stop="bad-page"
        fallback=await phone.call("history",session=live["session"])
        assert fallback["partial"] and fallback["events"][-1]["text"]=="100"
        stop="never"
        assert (await b.call("control",live["session"],"detach","--id","detach-moved"))["state"]=="accepted"
        # A stale thread error cannot override a newer running or unrecognized turn.
        thread["status"]={"type":"systemError"}
        for latest in ("inProgress","futureTurn"):
            blocked=await phone.call("send",session=live["session"],text="unsent",id="conflict-"+latest)
            assert blocked["state"]=="rejected" and len(writes)==sent_before_move+1,blocked
        thread["status"]={"type":"futureState"}
        unknown,=await phone.call("list")
        assert "send" not in unknown["actions"] and unknown["state"]!="offline"
        assert (await phone.call("send",session=live["session"],text="unsent",id="unknown"))["state"]=="rejected"
        assert len(writes)==sent_before_move+1
        thread["status"]={"type":"idle"}
        stop,latest="change-grant","completed"
        await phone.call("send",session=live["session"],text="received",id="rotated",error="RECEIPT_WITHHELD")
        assert (await phone.call("status",id="rotated"))["state"]=="accepted"
        assert len(writes)==sent_before_move+2
        # Missing turn metadata leaves both native items and the verified
        # local log readable. Never infer a usable turn ID from either.
        key,stop,latest=live["session"],"never","inProgress"
        missing.add("thread/turns/list")
        thread["status"]={"type":"active","activeFlags":["waitingOnApproval"]}
        native=await b.call("history",key)
        assert not native["active_turn"] and native["waiting_on"]=="approval"
        assert "visible_reply_refs" not in native
        assert any(e.get("text")=="text" for e in native["events"])
        active,=await b.call("list")
        assert {"stream","observe","rename","models"} <= set(active["actions"])
        assert not {"steer","interrupt","send","upload"} & set(active["actions"])
        thread["historyMode"]="legacy"
        local=await b.call("history",key)
        assert not local["active_turn"] and local["partial"] and local["events"][-1]["text"]=="100"
        thread["historyMode"]="paginated"
        thread["status"]={"type":"systemError"}
        failed,=await b.call("list")
        assert {"stream","observe","fork","models","history"} <= set(failed["actions"])
        assert not {"send","send_with_model","compact","review","rename","permission"} & set(failed["actions"])
        blocked=await b.call("send",key,"unsent","--id","no-turn-status")
        assert blocked["detail"]=="UNSUPPORTED" and len(writes)==sent_before_move+2
        thread["status"]={"type":"idle"}
        restored,=await b.call("list")
        assert {"send","send_with_model","review","rename","permission"} <= set(restored["actions"])
        missing.add("model/list")
        await b.call("models",key,error="UNSUPPORTED")
        default,=await b.call("list")
        assert set(default["actions"])==set(restored["actions"])-{"models","send_with_model"}
        sent=await b.call("send",key,"without-model","--id","no-model-list")
        assert sent["state"]=="accepted" and len(writes)==sent_before_move+3
        assert misses==["thread/compact/start","thread/turns/list","model/list"]
        print("PASS RES03/codex")
    finally:
        await server.cleanup()


async def with_gateway(experiment):
    transport, gateway = await asyncio.get_running_loop().create_datagram_endpoint(
        Gateway, local_addr=("127.0.0.1", 0))
    try:
        await main(experiment, gateway)
    finally:
        transport.close()


async def check_routes():
    await main(codex_receipts)
    await main()
    transport, forward = await asyncio.get_running_loop().create_datagram_endpoint(
        Forward, local_addr=("127.0.0.1", 0))
    try:
        await main(forwarded, forward)
    finally:
        transport.close()
    await with_gateway(automatic)
    transport, coordinator = await asyncio.get_running_loop().create_datagram_endpoint(
        Direct, local_addr=("127.0.0.1", 0))
    try:
        await main(direct,coordinator)
    finally:
        transport.close()


if __name__ == "__main__":
    asyncio.run(check_routes())
