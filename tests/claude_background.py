"""Use only synthetic terminals and a private Claude daemon in the temporary HOME."""
import asyncio
from contextlib import asynccontextmanager
import fcntl
import json
import os
import pty
import signal
import struct
import sys
import termios

import claude as pc
from bridge import BIN, Bridge


async def run(*args, error=None):
    proc = await asyncio.create_subprocess_exec(
        *args, cwd=pc.wd, env=pc.env, stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT, start_new_session=True)
    try:
        out, _ = await asyncio.wait_for(proc.communicate(), 20)
        if error is None:
            assert proc.returncode == 0, out[:350]
        else:
            assert proc.returncode != 0 and error in out, out[:350]
        return out
    finally:
        if proc.returncode is None:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            await proc.wait()


@asynccontextmanager
async def terminal(*args, error=None):
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 48, 162, 0, 0))
    loop = asyncio.get_running_loop()
    data = bytearray()
    def text():
        return pc.plain(data)

    try:
        proc = await asyncio.create_subprocess_exec(
            *args, cwd=pc.wd, env=pc.env, stdin=slave, stdout=slave, stderr=slave,
            start_new_session=True)
    finally:
        os.close(slave)
    loop.add_reader(master, pc.read_screen, master, data)
    try:
        if error:
            assert await asyncio.wait_for(proc.wait(), 10) != 0
            assert await pc.until(lambda: error in text(), 1), text()[-360:]
        else:
            assert await pc.until(lambda: "❯" in text(), 18), text()[-360:]
            assert proc.returncode is None
        yield master, proc, text
    finally:
        loop.remove_reader(master)
        os.close(master)
        if proc.returncode is None:
            try:
                os.killpg(proc.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            try:
                await asyncio.wait_for(proc.wait(), 5)
            except asyncio.TimeoutError:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                await proc.wait()


@asynccontextmanager
async def background():
    # No pre-existing daemon or other workers in this fixture.
    await run(pc.cc, "daemon", "status", error=b"not running")
    try:
        await run(pc.cc, "--bg", "SECONDFIRST")
        assert await pc.until(lambda: ["Claude", "MODELREPLY2"] in pc.events(), 18)
        rows = json.loads(await run(pc.cc, "agents", "--json"))
        job, = [r for r in rows if r["kind"] == "background"]
        assert job["cwd"] == str(pc.wd)
        yield job
    finally:
        await run(pc.cc, "daemon", "stop", "--any")


gated = []
closed = asyncio.Event()


async def model(req):
    if req.path.endswith("/messages"):
        body = await req.json()
        marks = pc.markers.findall(json.dumps(body.get("messages", [])))
        if marks and marks[-1] == "MAINGATE" and len(body.get("tools", [])) > 3:
            gated.append(body["model"])
            async with asyncio.timeout(30):
                while req.transport is not None and not req.transport.is_closing():
                    await asyncio.sleep(.025)
            closed.set()
            return pc.web.Response(status=204)
    return await pc.message(req)


async def migrate(tui, sid):
    # A user explicitly runs /bg in a disposable terminal. Production never does this.
    await run(pc.cc, "daemon", "status", error=b"not running")
    async with Bridge(pc.env, pc.wd, pc.run / "b", ("--network", "direct")) as b:
        old = await b.find("claude")
        phone = pc.run / "phone"
        peer = await b.call("identity", state=phone)
        addr = await b.call("address")

        async def remote(*args, **kwargs):
            return await b.call(*args, state=phone, to=addr, **kwargs)

        await b.call("grant", peer, old, "--write", "--interrupt")
        assert (await remote("list"))[0]["session"] == old
        try:
            await pc.type_pc("/bg")
            assert await asyncio.wait_for(tui.wait(), 15) == 0
            key = await b.find("claude")
            assert old != key
            rows = json.loads(await run(pc.cc, "agents", "--json"))
            job, = [r for r in rows if r["kind"] == "background"]
            assert job["pid"] != tui.pid and job["sessionId"] != sid
            assert await remote("list") == []
            await remote("history", key, error="DENIED")
            await remote("send", key, "FORBIDDEN", "--id", "migrate", error="DENIED")
            await remote("history", old, error="STALE_BINDING")
            async with terminal(BIN, "claude-join", key) as (master, owner, _):
                await b.call("grant", peer, key, "--write", "--interrupt")
                await pc.type_text(master, "MAINGATE")
                assert await pc.until(lambda: gated)
                snap = await b.until(key, lambda s: s["active_turn"])
                assert "redirect" in (await remote("list"))[0]["actions"]
                result = await remote("redirect", key, snap["active_turn"], "MOBILEBUSY", "--id", "dir")
                await asyncio.wait_for(closed.wait(), 6)
                await b.until(key, lambda s: result["marker"] in str(s) and "MODELREPLY2" in str(s))
                assert pc.requests == [["PCFIRST"], ["PCFIRST", "MAINGATE", "MOBILEBUSY"]]
                os.write(master, b"\x1a")
                assert await asyncio.wait_for(owner.wait(), 6) == 0
        finally:
            await run(pc.cc, "daemon", "stop", "--any")
    print("PASS BG05/claude BG06/claude")


async def exercise(tui):
    pc.env["PATH"] = str(pc.cc.parent) + ":" + pc.env["PATH"]
    pc.gate.set()
    assert await pc.until(lambda: "MODELREPLY1" in pc.plain() and len(pc.events()) >= 2, 15)
    sid = pc.history()[0].stem
    if "--migrate" in sys.argv:
        return await migrate(tui, sid)
    await run(pc.cc, "attach", sid, error=b"No session matching")
    async with background() as job, terminal(pc.cc, "attach", job["id"]) as (a, first, _):
        # The bridge starts last, with the original owner client attached already.
        async with Bridge(pc.env, pc.wd, pc.run / "b", ("--network", "direct")) as b:
            rows = [r for r in await b.call("list") if r["engine"] == "claude"]
            print("claude actions", [r["actions"] for r in rows], flush=True)
            bg, = [r for r in rows if "claude_join" in r["actions"]]
            fg, = [r for r in rows if "claude_join" not in r["actions"]]
            key = bg["session"]
            assert "send_peer" in bg["actions"]
            assert "SECONDFIRST" in str(await b.call("history", key))
            async with terminal(BIN, "claude-join", fg["session"], error="NOT_BACKGROUND"):
                pass
            await run(BIN, "--to", "{}", "claude-join", key, error=b"LOCAL_ONLY")
            await run(BIN, "claude-join", key, error=b"TERMINAL_REQUIRED")
            phone = pc.run / "phone"
            peer = await b.call("identity", state=phone)
            await b.call("grant", peer, key, "--write", "--interrupt")
            addr = await b.call("address")

            async def remote(*args):
                return await b.call(*args, state=phone, to=addr)

            row, = await remote("list")
            assert row["session"] == key and "claude_join" not in row["actions"]
            result = await remote("send", key, "MOBILEONE", "--id", "bg-send")
            assert result.get("marker"), result
            await b.until(key, lambda s: result["marker"] in str(s) and "MODELREPLY3" in str(s))
            assert pc.requests[-1] == ["SECONDFIRST", "MOBILEONE"]
            assert "opus" in pc.models[-1]
            async with terminal(BIN, "claude-join", key, "--project", pc.wd) as (m, second, text):
                await pc.type_text(m, "/model sonnet")
                def switched():
                    return "setmodeltosonnet" in "".join(text().lower().split())
                assert await pc.until(lambda: switched() or "Switch model?" in text()), text()[-360:]
                if not switched():
                    await pc.type_text(m, "")
                assert await pc.until(switched), text()[-360:]
                await pc.type_text(a, "MAINGATE")
                assert await pc.until(lambda: gated)
                assert "sonnet" in gated[0]
                await pc.type_text(a, "PCDRAFT", False)
                assert await pc.until(lambda: "PCDRAFT" in text())
                assert not closed.is_set()
                os.write(m, b"\x1b")
                await asyncio.wait_for(closed.wait(), 6)
                await b.until(key, lambda s: not s["active_turn"])
                os.write(m, b"\x1a")
                assert await asyncio.wait_for(second.wait(), 6) == 0
            assert len(pc.requests) == 3 and len(gated) == 1
            assert first.returncode is None
            await pc.type_text(a, "")
            await b.until(key, lambda s: "MODELREPLY4" in str(s) and s["last_model"] == gated[0])
            assert pc.requests[-1] == ["SECONDFIRST", "MOBILEONE", "MAINGATE", "PCDRAFT"]
            assert pc.models[-1] == gated[0]
            active = json.loads(await run(pc.cc, "agents", "--json"))
            assert any(r["pid"] == job["pid"] and r["sessionId"] == job["sessionId"] for r in active)
            assert "MOBILEONE" not in str(await b.call("history", fg["session"]))
            os.write(a, b"\x1a")
            assert await asyncio.wait_for(first.wait(), 6) == 0
    async with terminal(BIN, "claude-join", key, error="STALE_BINDING"):
        pass
    assert tui.returncode is None and sid in {p.stem for p in pc.history()}
    print("PASS BG01/claude BG02/claude BG03/claude BG04/claude")


if __name__ == "__main__":
    try:
        asyncio.run(pc.main(exercise, model))
    finally:
        pc.short.cleanup()
        pc.temp_home.cleanup()
