"""Two isolated installations, real pinned WebSockets, Iroh and the native phone ABI."""
import asyncio
import base64
import hashlib
import re
import json
import io
import shutil
from PIL import Image
from playwright.async_api import async_playwright, expect
import zxingcpp
import os
import socket
import tempfile
from contextlib import AsyncExitStack
from pathlib import Path

from bridge import Bridge, fixture_path, stop_child
from clients import Phone, decode

SERVER = Path(os.environ.get("RELAY_BIN", "relay/target/debug/bridge-relay")).resolve()


async def action(host, op, error=None, **fields):
    return await host.call("action", stdin=json.dumps(dict(op=op, **fields)).encode(), error=error)


def pinned(service):
    digest = hashlib.sha256(base64.urlsafe_b64decode(service["ca"]+"==")).digest()
    return dict(addr=service["addr"], ca_sha256=base64.urlsafe_b64encode(digest).decode().rstrip("="))


def check_formats(compact, full):
    assert compact["v"] == 4 and full["v"] == 3
    assert compact == dict(full, v=4, service=pinned(full["service"]))


async def check_trust(qr, full):
    # A rejected attempt must not reserve the entry for the wrong phone.
    other = Phone()
    service = qr["service"]
    for invalid in (dict(qr, v=3), dict(full, v=4), dict(qr, relay=True),
                    dict(qr, service=dict(service, ca=full["service"]["ca"])),
                    dict(qr, service=dict(service, ca_sha256=service["ca_sha256"][:-1]))):
        other.target = invalid
        await other.call("relay_usage", error="BAD_TICKET")
    other.target = dict(qr, service=dict(service, ca_sha256="A"*43))
    await other.call("pair_claim", token=qr["token"], entry=qr["entry"], error="RELAY_CONNECT")


async def pair(host, *, legacy=False, compat=False):
    phone = Phone()
    issued = await action(host, "pair_start", workspace=True)
    qr = decode(issued)
    assert qr["v"] == (1 if legacy else 4) and not qr["relay"]
    if not legacy:
        full = decode(issued["compat"])
        check_formats(qr, full)
        assert issued["size"] < issued["compat"]["size"]
        if compat:
            qr = full
        else:
            await check_trust(qr, full)
    token = qr.pop("token")
    extra = {}
    if not legacy:
        # Initial contact must traverse the relay even when the test runs on one machine.
        qr["to"]["addrs"] = []
        extra["entry"] = qr.pop("entry")
    phone.target = qr
    claim = await phone.call("pair_claim", token=token, **extra)
    check = await action(host, "pair_check", token=token)
    assert check["code"] == claim["code"]
    result = await action(host, "pair_confirm", token=token, peer=check["peer"],
                          workspace=True, write=False, interrupt=False, seconds=300)
    assert legacy or result["relay_synced"]
    assert (await phone.call("pair_poll", token=token))["approved"]
    assert await phone.call("list") == []
    return phone


async def cancel_handshake(phone):
    # A v4 connection timeout reports RELAY_CONNECT. Explicit cancellation
    # must return OFFLINE without waiting for that timeout.
    incoming = asyncio.Queue()
    listener = await asyncio.start_server(lambda r, w: incoming.put_nowait((r, w)), "127.0.0.1", 0)
    async with listener:
        service = dict(phone.target["service"], addr="127.0.0.1:" + str(listener.sockets[0].getsockname()[1]))
        target = dict(phone.target, service=service)
        for body in [dict(op="relay_usage"), dict(op="pair_claim", token="0"*32, entry="0"*64)]:
            req = dict(action="rpc", target=target, body=body)
            call = asyncio.create_task(asyncio.to_thread(phone.native, req))
            reader, writer = await asyncio.wait_for(incoming.get(), 12)
            try:
                assert await asyncio.wait_for(reader.read(1), 12)
                assert (await asyncio.to_thread(phone.native, dict(action="disconnect")))["ok"]
                reply = await asyncio.wait_for(call, 12)
                assert not reply["ok"] and reply["error"] == "OFFLINE", body["op"]
            finally:
                writer.close()
                await writer.wait_closed()
    assert await phone.call("list") == []


async def screens(admin, guest):
    # Follow the actual operator -> desktop -> camera path. Only OS integration is substituted.
    async with async_playwright() as pw:
        browser = await pw.chromium.launch(executable_path=shutil.which("chromium") or shutil.which("google-chrome"))
        async def page(host):
            url = (await host.daemon.stderr.readline()).decode().split()[1]
            view = await browser.new_page()
            view.set_default_timeout(14000)
            await view.goto(url)
            await view.locator("#settings").click()
            await view.get_by_text("网络与中继", exact=True).click()
            return view, url
        pc, _ = await page(admin)
        await pc.get_by_text("中继管理", exact=True).click()
        await pc.get_by_text("创建邀请", exact=True).click()
        await pc.locator("input[name=label]").fill("   ")
        await pc.get_by_role("button", name="创建邀请码").click()
        await expect(pc.locator("#dialogError")).to_contain_text("备注")
        await pc.locator("input[name=label]").fill("Example")
        await pc.locator("input[name=bytes]").fill("100000")
        await pc.get_by_role("button", name="创建邀请码").click()
        code = await pc.get_by_label("邀请码", exact=True).input_value()
        # Leave the owner's confirmation open while the guest redeems.
        await pc.locator("#dialogBack").click()
        member = pc.locator(".relayMember").filter(has_text="Example")
        reference = (await member.locator("small").inner_text()).strip()
        assert re.fullmatch(r"· #[0-9a-f]{8}",reference)
        await member.click()
        await expect(pc.locator(".relaySummary")).to_contain_text(reference)
        reissue = pc.get_by_role("button", name="重新生成邀请码")
        # Two taps at the same spot in split view cannot confirm the new dialog.
        assert await reissue.evaluate("""b=>{
            b.click();
            const confirm=document.querySelector("#dialogBody button");
            const locked=confirm.disabled;
            confirm.click();
            return locked;
        }""")
        await reissue.click()
        fresh = await pc.get_by_label("邀请码", exact=True).input_value()
        if fresh == code:
            raise AssertionError("Expected a new invitation")
        code = fresh
        # A successful retry replaces the error without writing an invite to the OS.
        await pc.evaluate("""()=>{
          Object.defineProperty(navigator,"clipboard",{value:{writeText:async()=>{throw Error()}},configurable:true});
          document.execCommand=()=>false;
        }""")
        copy = pc.get_by_role("button", name="复制邀请码")
        await copy.click()
        await expect(pc.locator("#dialogError")).to_contain_text("剪贴板")
        await pc.evaluate("navigator.clipboard.writeText=async()=>{}")
        await copy.click()
        await expect(pc.locator("#dialogError")).to_be_empty()
        await pc.evaluate("delete navigator.clipboard;delete document.execCommand")
        await pc.locator("#dialogBack").click()
        await member.click()
        void = pc.get_by_role("button", name="作废邀请")
        await void.click()
        other, console_url = await page(guest)
        url = console_url.split("#")[0]
        sibling = await browser.new_page()
        await sibling.goto(console_url)
        await sibling.locator("#settings").click()
        await expect(sibling.locator("#dialogBody")).to_contain_text("连接方式 · 局域网直连")
        await sibling.locator("#close").click()
        invite = other.get_by_placeholder("粘贴邀请码")
        preview = other.get_by_text("查看邀请", exact=True)
        await preview.click()
        await expect(other.locator("#dialogError")).to_contain_text("请先粘贴邀请码")
        await invite.fill(code)
        await expect(other.locator("#dialogError")).to_be_empty()
        async def edit_invite(route):
            if route.request.post_data_json.get("op") != "relay_preview":
                return await route.continue_()
            reply = await route.fetch()
            await invite.fill("replacement")
            await route.fulfill(response=reply)
        await other.route("**/rpc", edit_invite)
        await preview.click()
        await expect(invite).to_have_value("replacement")
        await expect(preview).to_be_enabled()
        await other.unroute("**/rpc", edit_invite)
        await invite.fill(code)
        await preview.click()
        # Back can reach the connection page before the relay has committed.
        async def return_during_join(route):
            if route.request.post_data_json.get("op") == "relay_join":
                await other.locator("#dialogBack").click()
            await route.continue_()
        await other.route("**/rpc", return_during_join)
        await other.get_by_role("button", name="加入中继").click()
        await expect(other.locator("#dialogTitle")).to_have_text("网络与中继")
        await expect(other.locator(".relayPanel")).to_contain_text("已加入")
        await other.unroute("**/rpc", return_during_join)
        await sibling.locator("#settings").click()
        await expect(sibling.locator("#dialogBody")).to_contain_text("连接方式 · 自建中继")
        await sibling.close()
        await void.click()
        await expect(pc.locator("#dialogTitle")).to_have_text("邀请已兑换")
        await pc.get_by_role("button", name="查看最新成员").click()
        await expect(member).to_contain_text("有效")
        await member.click()
        await expect(pc.locator("#dialogBody")).to_contain_text("已达到单个成员的流量上限")
        limits=pc.get_by_role("button",name="调整限制")
        await limits.click()
        phones=pc.locator("input[name=phones]")
        prior=await phones.input_value()
        await phones.fill("4")
        await expect(limits).to_be_enabled()
        await phones.fill(prior)
        await expect(limits).to_be_disabled()
        await pc.locator("#dialogBack").click()
        async def lose_extension(route):
            op=route.request.post_data_json.get("request", {}).get("op")
            if op=="overview":
                return await route.abort()
            if op!="extend":
                return await route.continue_()
            await expect(pc.locator("input[name=days]")).not_to_be_editable()
            assert (await (await route.fetch()).json())["ok"]
            await route.abort()
        await pc.route("**/rpc", lose_extension)
        extend = pc.get_by_role("button", name="续期")
        await extend.click()
        await extend.click()
        await expect(pc.locator("#dialogTitle")).to_have_text("请核对操作结果")
        await expect(extend).to_have_count(0)
        await pc.get_by_role("button", name="查看最新成员").click()
        # A failed read can be retried. An uncertain extension cannot.
        retry=pc.locator(".relayPanel").get_by_role("button",name="重试")
        await expect(retry).to_be_visible()
        await pc.unroute("**/rpc", lose_extension)
        await retry.click()
        await member.click()
        async with other.expect_response(lambda r: r.url.endswith("/rpc") and
                                         r.request.post_data_json.get("op") == "pair_start") as issued:
            await other.locator("#dialogBody").get_by_text("配对手机", exact=True).click()
        modules = (await (await issued.value).json())["data"]["size"] + 8
        canvas = other.locator("#dialogBody > canvas")
        qr = await canvas.screenshot()
        barcode = zxingcpp.read_barcode(Image.open(io.BytesIO(qr)))
        assert barcode
        # Dense relay codes need uniform modules on the actual display, including the quiet zone.
        pixels, displayed = await canvas.evaluate("c=>[c.width,c.getBoundingClientRect().width*devicePixelRatio]")
        assert pixels % modules == 0 and pixels >= 3 * modules and abs(pixels - displayed) < 0.5
        await other.evaluate("""Object.defineProperty(navigator,"clipboard",{
            value:{writeText:async text=>{window.copied=text}}, configurable:true})""")
        await other.get_by_role("button", name="旧版手机兼容码").click()
        compatible = zxingcpp.read_barcode(Image.open(io.BytesIO(await canvas.screenshot())))
        assert compatible
        check_formats(json.loads(barcode.text), json.loads(compatible.text))
        await other.get_by_role("button", name="复制配对信息").click()
        assert json.loads(await other.evaluate("window.copied")) == json.loads(compatible.text)
        await other.get_by_role("button", name="返回精简码").click()
        await other.get_by_role("button", name="复制配对信息").click()
        assert json.loads(await other.evaluate("window.copied")) == json.loads(barcode.text)
        await other.evaluate("delete navigator.clipboard;delete window.copied")
        original = other.viewport_size
        await other.set_viewport_size({"width":1280,"height":680})
        await canvas.click()
        await expect(canvas).to_be_in_viewport(ratio=1)
        enlarged = zxingcpp.read_barcode(Image.open(io.BytesIO(await canvas.screenshot())))
        assert enlarged and enlarged.text == barcode.text
        assert await canvas.evaluate("c=>c.width") >= pixels + modules
        await other.get_by_role("button", name="还原大小").press("Enter")
        assert await canvas.evaluate("c=>c.width") == pixels
        await other.get_by_role("button", name="放大二维码").press("Enter")
        await other.set_viewport_size({"width":704,"height":318})
        await expect(canvas).to_be_in_viewport(ratio=1)
        await expect(other.locator(".pairZoom")).to_be_hidden()
        await expect(other.locator("#dialogTitle")).to_be_focused()
        small = zxingcpp.read_barcode(Image.open(io.BytesIO(await canvas.screenshot())))
        assert small and small.text == barcode.text
        await other.set_viewport_size(original)
        app = await browser.new_page(viewport={"width":390,"height":844})
        app.set_default_timeout(14000)
        phone = Phone()
        saved = {}
        bad = json.loads(barcode.text)
        bad["service"]["ca_sha256"] = "A"*43
        scans = iter((json.dumps(bad), barcode.text))
        requests = []
        async def native(raw):
            req = json.loads(raw)
            op = req["action"]
            if op == "scan":
                return {"ok": True, "data": next(scans)}
            if op == "rpc":
                requests.append(req["body"]["op"])
                if requests[-1] == "relay_usage" and requests.count("relay_usage") == 1:
                    return {"ok": False, "error": "RELAY_CONNECT"}
            if op == "save":
                saved.update(req["target"])
            if op in ("save","load","notifications","noticeTarget"):
                return {"ok": True, "data": None}
            return await asyncio.to_thread(phone.native, req)
        await app.expose_function("osTransport", native)
        await app.add_init_script("""window.BridgeNative={post:async s=>
            window.bridgeResult(JSON.parse(s).id,await window.osTransport(s))}""")
        await app.goto(url)
        await app.locator("#scan").click()
        await expect(app.locator("#welcomeError")).to_contain_text("可信的中继连接")
        assert requests == ["pair_claim"] and not saved
        await app.locator("#scan").click()
        await other.get_by_text("确认连接", exact=True).click()
        await expect(app.locator("#shell")).to_be_visible()
        target = saved["entries"][0]["target"]
        assert set(target) == {"v","to","service","relay"} and target["v"] == 4
        assert target["service"] == json.loads(barcode.text)["service"]
        await app.evaluate("phone.settings()")
        await app.get_by_text("连接详情",exact=True).click()
        # Retrying a failed usage read must not prompt or start another pairing.
        details = app.locator(".connectionInfo")
        await expect(details).to_contain_text("无法读取中继用量")
        await expect(details).not_to_contain_text("重新扫码")
        await details.get_by_role("button", name="重试读取用量").click()
        await expect(app.locator(".connectionInfo .relaySummary")).to_contain_text("有效")
        assert requests.count("relay_usage") == 2 and requests.count("pair_claim") == 2
        await pc.locator("#dialogBack").click()
        await pc.get_by_text("Example", exact=True).click()
        await pc.get_by_text("撤销成员", exact=True).click()
        await expect(pc.locator("#dialogBody")).to_contain_text(reference)
        await pc.get_by_role("button",name="撤销成员").click()
        await expect(pc.get_by_text("创建邀请",exact=True)).to_be_visible()
        await expect(pc.get_by_text("Example",exact=True)).to_have_count(0)
        await browser.close()
        print("PASS RELAY02")


async def test(root):
    env = dict(HOME=str(root), PATH=fixture_path(root), TMPDIR=str(root), USER="lab")
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        addr = "127.0.0.1:" + str(listener.getsockname()[1])
    async with AsyncExitStack() as stack:
        async def desktop(name, *, admin=None, scope=stack):
            flags = ("--ui",) if admin is None else ("--ui", "--relay-admin-state", root/admin)
            return await scope.enter_async_context(Bridge(env, root, root/name, ("--network", "direct"), flags))
        consoles = await stack.enter_async_context(AsyncExitStack())
        owner = await desktop("owner", scope=consoles)
        main = await desktop("main", scope=consoles)
        personal = await pair(main, legacy=True)
        device_id = await main.call("identity")
        a, b = [await desktop(s) for s in ("a", "b")]
        async def setup(*cmd, state=root/"relay"):
            p = await asyncio.create_subprocess_exec(SERVER, "--state", state, *cmd, env=env, stdout=asyncio.subprocess.PIPE)
            result, _ = await p.communicate()
            assert p.returncode == 0
            return result.decode().strip()
        await setup("init", "--owner", await owner.call("identity"), "--public", addr)
        profile = await setup("profile")
        async def serve(state):
            proc = await asyncio.create_subprocess_exec(SERVER, "--state", state, "serve", "--bind", addr,
                    "--budget", str(1 << 29), "--bps", "20000000", env=env, stderr=asyncio.subprocess.PIPE)
            stack.push_async_callback(stop_child, proc)
            ready = await asyncio.wait_for(proc.stderr.readline(), 10)
            assert b"ready" in ready, ready
            return proc
        server = await serve(root/"relay")
        initial = (await action(owner, "relay_info"))["admin_revision"]
        joined = await action(owner, "relay_join", code=profile, if_admin_revision=initial)
        assert joined["admin_revision"] != initial
        await action(owner, "relay_join", code=profile, if_admin_revision=initial, error="STALE_ADMIN")
        await action(owner, "relay_manage", request=dict(op="overview"), if_admin_revision=initial, error="STALE_ADMIN")
        await action(a, "relay_join", code=profile, error="DENIED")
        async def manage(op, **fields):
            return await action(owner, "relay_manage", request=dict(op=op, **fields))

        async def invite(name):
            return await manage("invite", label=name, bytes=1<<24, bps=5000000, days=10, redeem_days=1, phones=2)
        existing = await pair(a, legacy=True)
        one, two = await invite("one"), await invite("two")
        for host, offer in ((a, one), (b, two)):
            preview = await action(host, "relay_preview", code=offer["code"])
            assert preview["state"] == "pending"
            assert (await action(host, "relay_join", code=offer["code"]))["id"] == offer["id"]
        # Two windows can observe the same address across a disconnect/rejoin.
        previous = (await action(a, "relay_info"))["revision"]
        await action(a, "relay_leave", if_revision=previous)
        await action(a, "relay_join", code=one["code"])
        await action(a, "relay_leave", if_revision=previous, error="STALE_RELAY")
        assert (await action(a, "relay_info"))["joined"]
        await action(b, "relay_join", code=one["code"], error="BAD_INVITE")
        await action(a, "relay_manage", request=dict(op="overview"), error="DENIED")
        assert await existing.call("list") == []
        phone_a, phone_b = await pair(a, compat=True), await pair(b)
        await cancel_handshake(phone_b)
        rows = (await manage("overview"))["members"]
        assert len(rows) == 2 and all(m["count"] == 1 and m["used"] > 0 for m in rows)
        assert "token" not in str(rows) and "digest" not in str(rows)
        # Retire the separate console. Keep both the existing phone and the server ledger.
        await consoles.aclose()
        owner = await desktop("main", admin="owner")
        assert await owner.call("identity") == device_id
        assert (await action(owner, "relay_info"))["separate_admin"]
        assert await personal.call("list") == []
        await personal.call("relay_manage", request={"op": "overview"}, error="DENIED")
        await action(owner, "relay_join", code=profile, error="DENIED")
        assert not (root/"main"/"relay-owner.json").exists()
        assert {m["id"] for m in (await manage("overview"))["members"]} == {one["id"], two["id"]}
        # Two windows opened the same limits. A phone-count edit cannot
        # silently restore the older bandwidth setting.
        assert (await manage("overview"))["compare_limits"]
        original=dict(bps=5000000,phones=2)
        await manage("limits",id=one["id"],bps=1500000,phones=2,if_limits=original)
        await action(owner,"relay_manage",request=dict(op="limits",id=one["id"],bps=5000000,
                     phones=3,if_limits=original),error="STALE_LIMITS")
        updated=next(m for m in (await manage("overview"))["members"] if m["id"]==one["id"])
        assert (updated["bps"],updated["phones"])==(1500000,2)
        await manage("revoke", id=one["id"])
        await action(a, "relay_usage", error="DENIED")
        assert await existing.call("list") == []
        assert (await phone_b.call("relay_usage"))["id"] == two["id"]
        assert await phone_b.call("list") == []
        await action(b, "revoke", peer=phone_b.native({"action":"identity"})["data"])
        await phone_b.call("relay_usage", error="DENIED")
        assert phone_a.target["to"]["id"] != phone_b.target["to"]["id"]
        await screens(owner, await desktop("ui"))
        server.terminate()
        try:
            assert await asyncio.wait_for(server.wait(), 8) == 0
        except asyncio.TimeoutError:
            await stop_child(server)
            raise
        assert await existing.call("list") == []
        # The advertised root matches the pin in both cases. The leaf must
        # still identify the ticket's IP and have been issued by that root.
        original = json.loads((root/"relay"/"service.json").read_text())
        for reason in ("wrong-ip", "wrong-issuer"):
            state = root/reason
            public = addr.replace("127.0.0.1", "127.0.0.2") if reason == "wrong-ip" else addr
            await setup("init", "--owner", original["owner"], "--public", public, state=state)
            config = state/"service.json"
            service = json.loads(config.read_text())
            service["addr"] = addr
            if reason == "wrong-issuer":
                service["ca"] = original["ca"]
            config.write_text(json.dumps(service))
            server = await serve(state)
            phone_b.target = dict(phone_b.target, service=pinned(service))
            await phone_b.call("relay_usage", error="RELAY_CONNECT")
            await stop_child(server)
        print("PASS RELAY01")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as folder:
        asyncio.run(test(Path(folder)))
