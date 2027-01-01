"""ArkWeb message contract. Real N-API, Rust, encrypted book and loopback host.
Only the system QR reader, Asset Store and WebView are substituted on Linux.
"""
import asyncio
import itertools
import json
import os
import runpy
import shutil
import signal
import subprocess
from pathlib import Path

import aiohttp
from playwright.async_api import async_playwright, expect

from clients import LIB, ROOT, decode, main


async def scenario(b, link):
    folder = b.project / "app"
    folder.mkdir()
    resources = folder / "ui"
    runpy.run_path(str(ROOT / "mobile/harmony/bundle.py"))["stage"](resources)
    module = folder / "bridge.node"
    node = Path(shutil.which("node")).resolve()
    include = node.parents[1] / "include/node"
    lib = Path(LIB).resolve()
    subprocess.run(["cc", "-std=c11", "-D_POSIX_C_SOURCE=200809L", "-DBRIDGE_NODE_TEST",
                    "-I" + str(include), "-Wall", "-Werror", "-fPIC", "-shared",
                    str(ROOT / "mobile/harmony/entry/src/main/cpp/bridge.c"), str(lib),
                    "-o", str(module)], check=True)
    runner = await asyncio.create_subprocess_exec(
        node, ROOT / "tests/harmony.cjs", module, folder, stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE, limit=4*1024*1024,
        start_new_session=os.name == "posix")
    pending = {}
    ids = itertools.count()

    async def receive():
        try:
            while line := await runner.stdout.readline():
                reply = json.loads(line)
                future = pending.pop(reply["id"])
                if not future.done():
                    future.set_result(reply["result"])
        finally:
            for future in pending.values():
                if not future.done():
                    future.set_exception(RuntimeError("native runner stopped"))

    async def invoke(raw):
        seq = next(ids)
        pending[seq] = future = asyncio.get_running_loop().create_future()
        runner.stdin.write((json.dumps(dict(id=seq, raw=raw))+"\n").encode())
        return await asyncio.wait_for(future, 40)

    reader = asyncio.create_task(receive())
    try:
        async with aiohttp.ClientSession() as http, async_playwright() as pw:
            addr, secret = link.split("#")
            headers = {"Origin": addr.rstrip("/"), "X-Bridge": secret}

            async def local(op, **fields):
                async with http.post(addr+"rpc", headers=headers, json=dict(op=op, **fields)) as resp:
                    result = await resp.json()
                    assert result["ok"], op
                    return result["data"]

            task = (await local("new"))["session"]
            qr = await local("pair_start", session=task)
            ticket = decode(qr)
            target = {k: v for k, v in ticket.items() if k != "token"}

            async def post(raw):
                action = json.loads(raw)["action"]
                if action == "scan":
                    return dict(ok=True, data=json.dumps(ticket))
                if action == "appInfo":
                    return dict(ok=True, data=dict(name="Agent Bridge", version="v0.1.0"))
                return await invoke(raw)

            async def remote(op):
                return await invoke(json.dumps(dict(action="rpc", target=target, body=dict(op=op))))

            browser = await pw.chromium.launch(executable_path=shutil.which("chromium") or shutil.which("google-chrome"))
            try:
                page = await browser.new_page(viewport=dict(width=360, height=780), has_touch=True, is_mobile=True)
                errors = []
                page.on("pageerror", lambda err: errors.append(err.name))
                await page.expose_function("postNative", post)
                await page.add_init_script("""window.HarmonyBridge={post(raw) {
                  const id=JSON.parse(raw).id;
                  window.postNative(raw).then(reply=>window.bridgeResult(id,reply));
                }};""")
                await page.goto((resources / "index.html").as_uri())
                await expect(page.locator("#scan")).to_be_enabled()
                assert await page.evaluate("typeof window.BridgeNative === 'undefined'")
                await page.locator("#scan").click(timeout=8000)
                await expect(page.locator("#digits")).to_be_visible()
                claim = await local("pair_check", token=qr["token"])
                assert await page.locator("#digits").text_content() == claim["code"]
                assert (await remote("list"))["error"] == "DENIED"
                await local("pair_confirm", token=qr["token"], session=task, peer=claim["peer"],
                            seconds=90, write=True, interrupt=False)
                await page.get_by_role("button", name="跳过", exact=True).click(timeout=15000)
                await expect(page.locator("#text")).to_be_editable(timeout=15000)
                await expect(page.locator("#mic")).to_be_hidden()
                text = "鸿蒙消息 👋"
                await page.locator("#text").fill(text)
                await page.locator("#send").click(timeout=5000)
                await b.until(task, lambda s: text in str(s) and not s["active_turn"])
                await expect(page.locator("#messages")).to_contain_text(text)
                assert ticket["to"]["id"].encode() not in (folder/"computers").read_bytes()
                await local("send", session=task, id="fromhost", text="from desktop")
                await expect(page.locator("#messages")).to_contain_text("from desktop")
                await page.reload()
                await expect(page.locator("#messages")).to_contain_text(text, timeout=10000)
                await expect(page.locator("#messages")).to_contain_text("from desktop")
                await expect(page.locator("#mic")).to_be_hidden()
                await local("revoke", peer=claim["peer"])
                await expect(page.locator("#scan")).to_be_visible(timeout=15000)
                assert (await remote("list"))["error"] == "DENIED"
                assert not errors, errors
                print("PASS HM01")
            finally:
                await browser.close()
    finally:
        if runner.returncode is None:
            if os.name == "posix":
                try:
                    os.killpg(runner.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
            else:
                runner.terminate()
        try:
            await asyncio.wait_for(runner.wait(), 5)
        except asyncio.TimeoutError:
            if os.name == "posix":
                try:
                    os.killpg(runner.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            else:
                runner.kill()
            await runner.wait()
        await reader


if __name__ == "__main__":
    asyncio.run(main(scenario))
