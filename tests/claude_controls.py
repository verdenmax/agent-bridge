"""Compare actual model transports. Seeing the same session UUID proves very little."""
import asyncio
import json
import os
import shutil
import signal
from pathlib import Path

import claude as pc

started = {}
closed = set()


async def model(request):
    if request.path.endswith("/messages"):
        body = await request.json()
        marks = pc.markers.findall(json.dumps(body.get("messages", [])))
        if marks and len(body.get("tools", [])) > 3 and marks[-1] in {"MAINGATE", "SECONDFIRST"}:
            label = marks[-1]
            assert label not in started
            started[label] = body["model"]
            async with asyncio.timeout(45):
                while request.transport is not None and not request.transport.is_closing():
                    await asyncio.sleep(.025)
            closed.add(label)
            return pc.web.Response(status=204)
    return await pc.message(request)


async def experiment(tui):
    pc.gate.set()  # The two independent HTTP requests above provide the gates.
    assert await pc.until(lambda: "MODELREPLY1" in pc.plain() and len(pc.events()) >= 2, 15)
    sid = pc.history()[0].stem
    await pc.type_pc("MAINGATE")
    assert await pc.until(lambda: "MAINGATE" in started)
    await pc.type_pc("PCDRAFT", False)
    sdk = Path(os.environ["LAB_SDK_ENTRY"]).resolve(strict=True)
    proc = await asyncio.create_subprocess_exec(
        shutil.which("node"), pc.base / "claude_sdk.mjs", sid, pc.cc, sdk,
        env=pc.env, cwd=pc.wd, stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE, start_new_session=True)

    async def expect(prefix):
        async with asyncio.timeout(15):
            while True:
                line = await proc.stdout.readline()
                assert line, f"SDK closed before {prefix}"
                if line.decode().strip().startswith(prefix):
                    return line.decode().strip()

    async def command(line):
        proc.stdin.write((line + "\n").encode())
        await proc.stdin.drain()

    try:
        assert int((await expect("PROCESS ")).split()[1]) != tui.pid
        await expect("READY")
        await command("STOP")
        await expect("RECEIPT")
        assert not closed
        await command("SECONDFIRST")
        assert await pc.until(lambda: "SECONDFIRST" in started)
        assert "sonnet" in started["SECONDFIRST"] and "opus" in started["MAINGATE"]
        await command("STOP")
        await expect("RECEIPT")
        assert await pc.until(lambda: "SECONDFIRST" in closed)
        await command("SECONDNEW")
        await expect("RESULT success")
        assert "PCFIRST" in pc.requests[-1] and "SECONDNEW" in pc.requests[-1]
        assert pc.models[-1] == started["SECONDFIRST"]
        proc.stdin.close()
        assert await asyncio.wait_for(proc.wait(), 10) == 0
    finally:
        if proc.returncode is None:
            os.killpg(proc.pid, signal.SIGTERM)
            await proc.wait()
    assert closed == {"SECONDFIRST"} and tui.returncode is None
    # Simulated owner presses Esc in the original terminal, then submits the old draft.
    await pc.type_pc("\x1b", False)
    assert await pc.until(lambda: "MAINGATE" in closed)
    await pc.type_pc("")
    assert await pc.until(lambda: "MODELREPLY3" in pc.plain())
    assert pc.requests[-1] == ["PCFIRST", "MAINGATE", "PCDRAFT"]
    assert pc.models[-1] == started["MAINGATE"]
    assert tui.returncode is None and pc.history()[0].stem == sid
    print("PASS SDK01/claude SDK02/claude")


if __name__ == "__main__":
    try:
        asyncio.run(pc.main(experiment, model))
    finally:
        pc.short.cleanup()
        pc.temp_home.cleanup()
