"""A single registration and transcript, using the current platform's PID proof."""
import json
import os
from pathlib import Path
import sys
import uuid

from bridge import Bridge


async def moved_claude(env, root):
    root = (root / "changed-directory").resolve()
    old, new = root / "original", root / "current"
    home = root / ".claude"
    logs, sessions = home / "projects" / "fixture", home / "sessions"
    for folder in (old, new, sessions, logs):
        folder.mkdir(mode=0o700, parents=True)
    sid, pid = str(uuid.uuid4()), os.getpid()
    registration = dict(sessionId=sid, pid=pid, kind="interactive", version="2.1.355", status="idle")
    if sys.platform == "linux":
        registration["procStart"] = Path("/proc/self/stat").read_text().rsplit(")",1)[1].split()[19]
    def register(directory):
        (sessions / f"{pid}.json").write_text(json.dumps(dict(registration,cwd=str(directory))))
    register(old)
    message = dict(sessionId=sid, cwd=str(old), type="user", message=dict(role="user",content="original prompt"))
    (logs / f"{sid}.jsonl").write_text(json.dumps(message)+"\n")
    env = dict(env, CLAUDE_CONFIG_DIR=str(home), CODEX_HOME=str(root / ".codex"))
    async with Bridge(env,old,root/"state",("--network","direct")) as b:
        address, phone = await b.call("address"), root / "peer"
        peer = await b.call("identity",state=phone)
        async def remote(*args, **kwargs):
            return await b.call(*args,state=phone,to=address,**kwargs)
        prior, = await b.call("list")
        log, = (await b.call("library"))["items"]
        await b.call("pin",prior["session"],"--pinned","true")
        await b.call("grant",peer,prior["session"],"--write")
        register(new)
        current, = await b.call("list")
        assert current["thread_ref"] == prior["thread_ref"] == log["thread_ref"]
        assert current["pinned"] and (await b.call("library"))["items"][0]["pinned"]
        assert current["session"] != prior["session"] and Path(current["project"]) == new
        assert not await remote("list")
        await b.call("history",prior["session"],error="STALE_BINDING")
        await b.call("grant",peer,"--project",str(old),"--write")
        assert not await remote("list")
        denied = await remote("create","--resume",log["session"],"--id","denied")
        assert denied["detail"] == "DENIED",denied
        await b.call("grant",peer,"--project",str(new),"--write")
        scoped, = await remote("list")
        assert not scoped["pinned"] and not (await remote("library"))["items"]
        await remote("pin",current["session"],"--pinned","false")
        assert (await b.call("list"))[0]["pinned"]
        await remote("history",current["session"],error="STALE_BINDING")
        await b.call("grant",peer,"--machine","--write")
        await remote("pin",current["session"],"--pinned","false")
        assert not (await b.call("library"))["items"][0]["pinned"]
        attached = await remote("create","--resume",log["session"],"--id","join")
        assert attached["session"] == current["session"] and "send_peer" not in attached["actions"]
        assert "original prompt" in str(await remote("history",attached["session"]))
        assert len(await remote("list")) == 1
    print("PASS RES03/claude",flush=True)
