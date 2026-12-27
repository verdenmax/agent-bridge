"""Drive an installed release APK using a separate same-signature instrumentation APK."""
import asyncio
import json
import os
from pathlib import Path
import re
import sys
import tempfile

import aiohttp
import codex
from bridge import Bridge


async def adb(*args):
    proc = await asyncio.create_subprocess_exec(
        "adb", "-s", os.environ["ANDROID_SERIAL"], *args, stdout=-1, stderr=-1)
    try:
        out, err = await asyncio.wait_for(proc.communicate(), 300)
    finally:
        if proc.returncode is None:
            proc.kill()
            await proc.wait()
    assert proc.returncode == 0, (args[0], err[:150])
    return out


async def run_ui(engine, env, directory, state):
    async with Bridge(env, directory, state, ("--network", "direct"), ("--ui",)) as b:
        link = await asyncio.wait_for(b.daemon.stderr.readline(), 5)
        url, secret = link.decode().strip().split(" ", 1)[1].split("#")
        session = await b.find(engine)
        headers = {"Origin": url[:-1], "X-Bridge": secret}
        async with aiohttp.ClientSession(headers=headers) as http:
            async def owner(op, **args):
                async with http.post(url + "rpc", json=dict(op=op, **args)) as response:
                    value = await response.json()
                    assert value["ok"], value.get("error")
                    return value["data"]

            # ADB carries test coordination only. The app must connect to the ticket
            # as issued and see the reply from the live CLI through the production JNI.
            done = asyncio.get_running_loop().create_future()

            async def coordinate(reader, writer):
                async def step(name, response=None):
                    event = (await reader.readline()).decode().split()
                    assert event and event[0] == name, name
                    if response is not None:
                        writer.write((response + "\n").encode())
                        await writer.drain()
                    return event[1:]

                try:
                    await step("start")
                    await step("engine", engine)
                    # The probe may still be loading the speech model or checking
                    # shares. Start the real ticket lifetime only when it is ready.
                    await step("ticket")
                    q = await owner("pair_start", session=session)
                    writer.write((json.dumps(q["ticket"], separators=(",", ":")) + "\n").encode())
                    await writer.drain()
                    code, = await step("code")
                    claim = await owner("pair_check", token=q["token"])
                    assert claim["code"] == code
                    await owner("pair_confirm", token=q["token"], peer=claim["peer"],
                                session=session, write=True, interrupt=False, decide=engine=='codex', seconds=180)
                    writer.write(b"confirmed\n")
                    await writer.drain()
                    await step("received")
                    await step("sent")
                    await owner("revoke", peer=claim["peer"])
                    assert not await owner("devices")
                    writer.write(b"revoked\n")
                    await writer.drain()
                    await step("revoked")
                    done.set_result(True)
                except Exception as exc:
                    if not done.done():
                        done.set_exception(exc)
                finally:
                    writer.close()

            server = await asyncio.start_server(coordinate, "127.0.0.1", 0)
            async with server:
                port = server.sockets[0].getsockname()[1]
                await adb("reverse", "--no-rebind", "tcp:43017", f"tcp:{port}")
                try:
                    result = await adb("shell", "am", "instrument", "-w", "app.ownercheck/.Probe")
                    if b"PASS WebView" not in result:
                        line = re.search(rb"(?m)^INSTRUMENTATION_RESULT: probeLine=(\d{1,5})\s*$", result)
                        number = line[1].decode() if line else "unknown"
                        location = "mobile/android/test/Probe.java" + (f",line={number}" if line else "")
                        print(f"::error file={location}::Android {engine} WebView admission failed at Probe.java {number}")
                        raise AssertionError("Android instrumentation did not finish")
                    await asyncio.wait_for(done, 5)
                finally:
                    await adb("reverse", "--remove", "tcp:43017")


async def check_codex(env, model, project, master, screen, tui):
    model.ask_at={2}
    for gate in model.release.values():
        gate.set()
    await codex.wait_for(lambda: b"MOCKREPLY1" in screen)
    os.write(master, b"PCAGAIN")
    await asyncio.sleep(.4)
    await run_ui("codex", env, project, project.parent / "state")
    assert model.answered and tui.returncode is None and b"MOCKREPLY3" in screen
    os.write(master, b"\r")
    await codex.wait_for(lambda: b"MOCKREPLY4" in screen)
    assert model.inputs[-1] == ["PCFIRST", "FROMPHONE", "PCAGAIN"]
    assert model.models == [codex.BASE, codex.TARGET, codex.TARGET, codex.TARGET]


async def check_claude(tui):
    assert await pc.until(lambda: "MODELREPLY1" in pc.plain() and len(pc.events()) >= 2, 15)
    sid = pc.history()[0].stem
    await pc.type_pc("PCDRAFT", False)
    await run_ui("claude", pc.env, pc.wd, pc.run / "bridge")
    assert tui.returncode is None and pc.history()[0].stem == sid
    assert "MODELREPLY2" in pc.plain() and pc.requests[-1] == ["PCFIRST", "MOBILEONE"]
    await pc.type_pc("")
    assert await pc.until(lambda: "MODELREPLY3" in pc.plain())
    assert pc.requests[-1] == ["PCFIRST", "MOBILEONE", "PCDRAFT"]


if __name__ == "__main__":
    if not __debug__ or not os.environ["ANDROID_SERIAL"].startswith("emulator-"):
        raise SystemExit("Use the isolated emulator runner with assertions enabled")
    engine, = sys.argv[1:]
    if engine == "codex":
        with tempfile.TemporaryDirectory(dir=os.environ.get("LAB_TMPDIR", "/tmp"), prefix="cx-") as tmp:
            asyncio.run(codex.run(Path(tmp), check_codex))
    elif engine == "claude":
        import claude as pc
        try:
            asyncio.run(pc.main(check_claude))
        finally:
            pc.short.cleanup()
            pc.temp_home.cleanup()
    else:
        raise SystemExit("Unknown engine")
    print("PASS Android live terminal, message, revocation and original draft", engine)
