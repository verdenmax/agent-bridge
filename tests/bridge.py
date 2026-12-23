"""Black box. Tests use the real executable and its public client, never engine internals."""
import asyncio
import json
import os
from pathlib import Path

BIN = str(Path(os.environ.get("BRIDGE_BIN", "target/debug/agent-bridge")).resolve())


class Bridge:
    def __init__(self, env, project, state, flags=(), serve_flags=()):
        self.serve_flags = serve_flags
        self.env = env
        self.project = project
        self.state = str(state)
        self.flags = flags

    async def __aenter__(self):
        self.daemon = await asyncio.create_subprocess_exec(
            BIN, "--state", self.state, *self.flags, "serve", "--project", str(self.project), *self.serve_flags,
            env=self.env, stderr=asyncio.subprocess.PIPE)
        ready = await asyncio.wait_for(self.daemon.stderr.readline(), 10)
        assert b"ready" in ready, ready
        return self

    async def __aexit__(self, *args):
        if self.daemon.returncode is None:
            try:
                await self.call("shutdown")
                # Allow outstanding QUIC streams to drain after the last browser closes.
                await asyncio.wait_for(self.daemon.wait(), 10)
            finally:
                if self.daemon.returncode is None:
                    self.daemon.kill()
                    await self.daemon.wait()

    async def call(self, *args, error=None, state=None, to=None):
        prefix = ["--to", json.dumps(to)] if to else []
        proc = await asyncio.create_subprocess_exec(
            BIN, "--state", str(state or self.state), *prefix, *args, env=self.env,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        out, err = await asyncio.wait_for(proc.communicate(), 40)
        assert out, (args[0], err)
        v = json.loads(out)
        if error:
            assert not v["ok"] and error in v["error"], v
            return v
        assert v["ok"], (args[0], v)
        return v["data"]

    async def find(self, name):
        for _ in range(35):
            rows = [r for r in await self.call("list") if r["engine"] == name]
            if len(rows) == 1:
                print(name, rows[0]["actions"], flush=True)
                return rows[0]["session"]
            await asyncio.sleep(.08)
        raise AssertionError("unique live session missing: " + name)

    async def until(self, session, predicate):
        for _ in range(70):
            snap = await self.call("history", session)
            if predicate(snap):
                return snap
            await asyncio.sleep(.1)
        raise AssertionError("state did not converge: " + str(snap)[:600])
