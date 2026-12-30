"""Black box. Tests use the real executable and its public client, never engine internals."""
import asyncio
from contextlib import suppress
import json
import os
import shutil
from pathlib import Path
import sys

if not __debug__:
    raise SystemExit("Assertions must be enabled")

BIN = str(Path(os.environ.get("BRIDGE_BIN", "target/debug/agent-bridge")).resolve())


def user_install(env, name, binary):
    """Desktop services have a HOME, but may start without the interactive PATH."""
    local = Path(env["HOME"]) / ".local" / "bin"
    local.mkdir(parents=True, exist_ok=True)
    (local / name).symlink_to(Path(binary).resolve(strict=True))
    search = os.pathsep.join(d for d in env["PATH"].split(os.pathsep)
                             if d and not (Path(d) / name).is_file())
    assert not shutil.which(name, path=search)
    return {**env, "PATH": search}


def fixture_path(root):
    """Keep catalog probes in synthetic suites off the operator's PATH."""
    tools = root / "bin"
    tools.mkdir(mode=0o700)
    (tools / "python3").symlink_to(sys.executable)
    (tools / "agy").symlink_to(Path(__file__).resolve().with_name("acp_stub.py"))
    # The host's stdio fallback needs a model list for the history picker.
    stub = tools / "codex"
    stub.write_text("""#!/usr/bin/env python3
import json, sys
assert sys.argv[1:] == ["app-server", "--listen", "stdio://"]
for line in sys.stdin:
    req = json.loads(line)
    if req["method"] == "initialized":
        continue
    if req["method"] == "initialize":
        from pathlib import Path
        result = {} if Path("bad-handshake").exists() else {"userAgent": "catalog-fixture"}
    elif req["method"] == "account/rateLimits/read":
        from pathlib import Path
        if Path("quota-auth").exists():
            print(json.dumps({"id":req["id"],"error":{"code":-32600,"message":"Login required"}}),flush=True)
            continue
        if not Path("quota-live").exists():
            print(json.dumps({"id":req["id"],"error":{"code":-32601,"message":"unsupported"}}),flush=True)
            continue
        with Path("quota-reads").open("a") as out: print(req["method"],file=out)
        if Path("slow-quota").exists():
            import time
            time.sleep(4.4)
        if reply:=Path("quota-live").read_text():
            print(json.dumps({"id":req["id"],**json.loads(reply)}),flush=True)
            continue
        result={"rateLimitsByLimitId":{"codex":{"planType":"pro","primary":{"usedPercent":17,"windowDurationMins":300},
                "private":"not-public"},"other":{"primary":{"usedPercent":93}}}}
    elif req["method"] == "account/read":
        assert req["params"] == {"refreshToken":False}
        result={"account":None,"requiresOpenaiAuth":Path("quota-auth").read_text()=="login","userId":"not-public"}
    elif req["method"] == "thread/start":
        from pathlib import Path
        case=Path("startup").read_text()
        with Path("opened").open("a") as out:print(case,file=out)
        if case in ("early-completion","late-failure","late-interruption","live-controls"):
            thread={"id":"00000000-0000-4000-8000-000000000097","cwd":req["params"]["cwd"],"status":{"type":"idle"}}
            print(json.dumps({"id":req["id"],"result":{"thread":thread}}),flush=True)
            continue
        if case in ("refuse-permission","unknown-state"):
            if case=="refuse-permission":
                assert req["params"]["sandbox"]=="danger-full-access" and req["params"]["approvalPolicy"]=="never"
            status="idle" if case=="refuse-permission" else "futureState"
            print(json.dumps({"id":req["id"],"result":{"thread":{"id":"00000000-0000-4000-8000-000000000099",
                "cwd":req["params"]["cwd"],"status":{"type":status}},"sandbox":{"type":"readOnly"},"approvalPolicy":"never"}}),flush=True)
            continue
        if case=="exit": sys.exit(7)
        if case=="invalid": print("private diagnostics",flush=True);sys.exit()
        if case=="truncated": sys.stdout.write('{"id":2,');sys.exit()
        if case=="auth":
            print(json.dumps({"id":req["id"],"error":{"code":401,"message":"private credentials"}}),flush=True)
            continue
        if case=="missing":
            print(chr(13),flush=True)
            print(chr(0xfeff)+json.dumps({"id":req["id"],"result":{}})+chr(13),flush=True)
            continue
        raise AssertionError(case)
    elif req["method"] == "turn/start":
        from pathlib import Path
        if case not in ("early-completion","late-failure","late-interruption","live-controls"):
            Path("unexpected-turn").touch()
            sys.exit(1)
        def notify(method,**payload):
            print(json.dumps({"method":method,"params":{"threadId":thread["id"],**payload}}),flush=True)
        if case=="live-controls":
            notify("item/started",turnId="current",item={"type":"plan","id":"step","text":""})
            notify("item/plan/delta",turnId="current",itemId="step",delta="draft")
        # Old output and an old completion may precede the start receipt.
        for turn in ("previous","current"):
            notify("item/completed",turnId=turn,item={"type":"agentMessage","text":turn})
            if turn=="previous" or case=="early-completion":
                notify("turn/completed",turn={"id":turn,"status":"completed"})
        print(json.dumps({"id":req["id"],"result":{"turn":{"id":"current"}}}),flush=True)
        if case in ("late-failure","late-interruption"):
            notify("item/started",turnId="current",item={"type":"commandExecution","id":"call","status":"inProgress"})
            notify("turn/completed",turn={"id":"current","status":"failed" if case=="late-failure" else "interrupted"})
        continue
    elif req["method"] == "turn/steer":
        assert case=="live-controls" and req["params"]["expectedTurnId"]=="current"
        notify("item/completed",turnId="current",item={"type":"plan","id":"step","text":"final"})
        refused={"id":req["id"],"error":{"code":-32601,"message":"unsupported"}}
        for _ in range(2):print(json.dumps(refused),flush=True)
        continue
    elif req["method"] == "thread/name/set" and not Path("hold-name-index").exists():
        assert case=="live-controls"
        print(json.dumps({"id":req["id"],"result":{},"error":{"code":-32601}}),flush=True)
        notify("turn/completed",turn={"id":"current","status":"completed"})
        continue
    elif req["method"] == "thread/resume":
        assert req["params"]["excludeTurns"]
        # The UI can inspect the real lock between preflight and the reply.
        from pathlib import Path
        if Path("hold-name-index").exists():
            p=req["params"]
            assert set(p)=={"threadId","cwd","excludeTurns"}
            thread={"id":p["threadId"],"cwd":p["cwd"],"status":{"type":"idle"}}
            print(json.dumps({"id":req["id"],"result":{"thread":thread}}),flush=True)
            continue
        gate=Path("hold-resume")
        if gate.exists():
            import time
            Path("resume-started").touch()
            while gate.exists():time.sleep(.01)
        # A different writer arrived after the host's preflight.
        print(json.dumps({"id":req["id"],"error":{"code":-32600,
            "message":"thread private-native-id already has an active writer"}}),flush=True)
        continue
    elif req["method"] == "thread/name/set":
        assert Path("hold-name-index").exists() and req["params"]["threadId"]==thread["id"]
        # The test controls when the acknowledged edit reaches session_index.
        result={}
    elif req["method"] == "thread/fork":
        from pathlib import Path
        cwd = Path(req["params"]["cwd"])
        source = cwd/".codex"/"sessions"/"2026"/"01"/"01"/"rollout-0.jsonl"
        parent = req["params"]["threadId"]
        assert parent == json.loads(source.read_text().splitlines()[0])["payload"]["id"]
        child = "00000000-0000-4000-8000-000000000009"
        header = {"type":"session_meta","payload":{"id":child,"forked_from_id":parent,"cwd":str(cwd)}}
        source.with_name("branch.jsonl").write_text(json.dumps(header)+chr(10)+source.read_text())
        # A successful fork can precede publication of the child's index entry.
        result = {"thread":{"id":child,"forkedFromId":parent,"cwd":str(cwd),
                            "name":"原生分支名称","status":{"type":"idle"}}}
    else:
        assert req["method"] == "model/list"
        from pathlib import Path
        if Path("model-probes").exists():
            with Path("model-probes").open("a") as out: print(req["method"],file=out)
        if Path("bad-model-page").exists():
            print(json.dumps({"id":req["id"],"result":{"data":None}}),flush=True)
            continue
        model = "gpt-5.7" if Path("alternate-model").exists() else "gpt-5.5"
        result = {"data": [{"id": model, "defaultReasoningEffort": "medium",
                            "supportedReasoningEfforts": [{"reasoningEffort": level}
                                for level in ("low", "medium", "high", "xhigh")]}], "nextCursor": None}
    print(json.dumps({"id": req["id"], "result": result}), flush=True)
""")
    stub.chmod(0o700)
    return str(tools)


async def stop_child(proc):
    if proc.returncode is None:
        with suppress(ProcessLookupError):
            proc.kill()
        # Drain pipes too. wait() alone can block on a large, interrupted response.
        await proc.communicate()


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
        try:
            ready = await asyncio.wait_for(self.daemon.stderr.readline(), 10)
            assert b"ready" in ready, ready
        except BaseException:
            # A failed __aenter__ never receives __aexit__.
            await stop_child(self.daemon)
            raise
        return self

    async def __aexit__(self, *args):
        if self.daemon.returncode is None:
            try:
                await asyncio.wait_for(self.call("shutdown"), 6)
                # Allow outstanding QUIC streams to drain after the last browser closes.
                await asyncio.wait_for(self.daemon.wait(), 10)
            finally:
                await stop_child(self.daemon)

    async def call(self, *args, error=None, state=None, to=None, stdin=None):
        prefix = ["--to", json.dumps(to)] if to else []
        proc = await asyncio.create_subprocess_exec(
            BIN, "--state", str(state or self.state), *prefix, *args, env=self.env,
            stdin=asyncio.subprocess.PIPE if stdin is not None else None,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        try:
            out, err = await asyncio.wait_for(proc.communicate(stdin), 40)
        finally:
            await stop_child(proc)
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


async def archive_chunks(call,project):
    """One protocol for the directory, pinned slices and version drift."""
    import base64, gzip, io, tarfile, tempfile
    text=b"example"*48000
    with tempfile.TemporaryDirectory(dir=project) as tmp:
        folder=Path(tmp)
        for fmt in ("tar","tar.gz","tar.bz2","tar.xz","gz"):
            path=folder/("报告."+fmt)
            if fmt=="gz":
                path.write_bytes(gzip.compress(text))
            else:
                # Older Chinese tools can write a USTAR filename without
                # declaring its encoding. The same item must remain readable.
                legacy=dict(format=tarfile.USTAR_FORMAT,encoding="gb18030") if fmt=="tar" else {}
                with tarfile.open(path,"w:"+fmt.partition(".")[2],**legacy) as pack:
                    for name,data in [("目录/报告.txt",text),("../skip",b"!"),("next",b"other")]:
                        info=tarfile.TarInfo(name)
                        info.size=len(data)
                        pack.addfile(info,io.BytesIO(data))
                    link=tarfile.TarInfo("link")
                    link.type=tarfile.SYMTYPE
                    link.linkname="next"
                    pack.addfile(link)
            op=("file-chunk",path.relative_to(project).as_posix())
            meta=await call(*op,"--length","0")
            args=(*op,"--version",meta["version"],"--archive-entry")
            page=await call(*args,"0")
            listing=json.loads(base64.b64decode(page["data"]))
            assert listing["skipped"]==(0 if fmt=="gz" else 2)
            assert listing["items"][0]==dict(path="报告" if fmt=="gz" else "目录/报告.txt",size=len(text),entry=1)
            part=await call(*args,"1","--offset","230021","--length","18")
            assert part["version"]==meta["version"] and part["size"]==len(text)
            assert base64.b64decode(part["data"])==text[230021:230039]
            if fmt=="tar.gz":
                await call(*op,"--archive-entry","1",error="FILE_CHANGED")
                await call(*args,"3",error="BAD_CURSOR")
                path.write_bytes(b"truncated")
                await call(*args,"1",error="FILE_CHANGED")
                newer=await call(*op,"--length","0")
                await call(*op,"--version",newer["version"],"--archive-entry","0",error="BAD_ARCHIVE")


async def file_chunks(call,project):
    """The CLI, owner API and phone must agree on byte offsets and immutable versions."""
    import base64
    import tempfile
    await archive_chunks(call,project)
    # Generated reports and dependency docs use the same scoped reads as source.
    with tempfile.TemporaryDirectory(dir=project) as tmp:
        root=Path(tmp)
        for name in ("target","node_modules"):
            folder=root/name
            folder.mkdir()
            (folder/"report.md").write_bytes(b"report")
            (folder/"credentials.json").write_bytes(b"private")
            base=folder.relative_to(project).as_posix()
            assert [r["name"] for r in (await call("files","--folder",base))["items"]]==["report.md"]
            assert (await call("read-file",base+"/report.md"))["text"]=="report"
            part=await call("file-chunk",base+"/report.md","--length","3")
            assert base64.b64decode(part["data"])==b"rep"
            await call("file-chunk",base+"/credentials.json",error="DENIED")
        assert {r["name"] for r in (await call("files","--folder",root.name))["items"]}=={"target","node_modules"}
    with tempfile.TemporaryDirectory(dir=project,prefix="目录 ") as tmp:
        folder=Path(tmp)
        (folder/"子目录").mkdir()
        sample=folder/"计划.pptx"
        sample.write_bytes(b"original")
        op=("file-chunk",sample.relative_to(project).as_posix())
        stamp=(await call(*op,"--length","0"))["version"]
        await call(*op,"--office-pdf",error="FILE_CHANGED")
        sample.write_bytes(b"new original")
        await call(*op,"--version",stamp,"--office-pdf",error="FILE_CHANGED")
        sample.unlink()
        names=[f"{n:03}.md" for n in range(501)]
        if os.name=="nt":
            names.append("文"*90+".md")
        for entry in reversed(names):
            (folder/entry).write_text(entry,encoding="utf-8")
        os.link(folder/"001.md",folder/"alias.md")
        args=("files","--folder",folder.name)
        page=await call(*args)
        assert page["partial"] and len(page["items"])==500
        # One conditional read covers the entire prefix, including the tail.
        ordered=(*args,"--sort","name")
        first=await call(*ordered)
        revision=first["listing_revision"]
        assert (await call(*ordered,"--after",first["next"]))["listing_revision"]==revision
        validate=(*ordered,"--listing-base",revision)
        assert await call(*validate)=={"unchanged":True,"listing_revision":revision}
        assert (await call(*validate,"--query","000.md"))["items"][0]["name"]=="000.md"
        # In-place writes don't change the parent directory mtime.
        (folder/names[-1]).write_text("updated tail",encoding="utf-8")
        changed=await call(*validate)
        assert changed["items"]==first["items"] and changed["listing_revision"]!=revision
        (folder/names[-1]).write_text(names[-1],encoding="utf-8")
        # Removing an earlier file cannot cause a later one to be skipped.
        (folder/"000.md").unlink()
        end=await call(*args,"--after",page["next"])
        assert not end["partial"] and not end["next"]
        assert [x["name"] for x in page["items"]+end["items"]]==["子目录"]+[n for n in names if n!="001.md"]
        last=end["items"][-1]["name"]
        assert (await call("read-file",folder.name+"/"+last))["text"]==last
        await call(*args,"--after","not-a-cursor",error="BAD_CURSOR")
    # A directory probe reads no contents. The same handle version bounds
    # exact, non-sequential reads at the 64 MiB limit on every platform.
    path=project/"字节范围.zip"
    limit=64*1024*1024
    with path.open("wb") as stream:
        stream.seek(limit-8)
        stream.write(b"END.zip!")
    meta=await call("file-chunk",path.name,"--length","0")
    assert meta["size"]==limit and not meta["data"] and meta["next"]==0
    args=("file-chunk",path.name,"--version",meta["version"],"--offset",str(limit-8))
    part=await call(*args,"--length","3")
    assert base64.b64decode(part["data"])==b"END" and part["next"]==limit-5
    with path.open("ab") as stream:stream.write(b"!")
    await call("file-chunk",path.name,"--length","0",error="FILE_TOO_LARGE")
    path.unlink()
    name="分块 测试.bin"
    path=project/name
    data=bytes(range(256))*1000
    path.write_bytes(data)
    start=await call("file-chunk",name)
    assert 0<start["next"]<start["size"]==len(data)
    args=("file-chunk",name,"--offset",str(start["next"]))
    await call(*args,error="FILE_CHANGED")
    end=await call(*args,"--version",start["version"])
    assert not end["next"] and base64.b64decode(start["data"])+base64.b64decode(end["data"])==data
    # An editor may atomically replace a file without changing its size or mtime.
    replacement=project/"edited.bin"
    replacement.write_bytes(data[::-1])
    stamp=path.stat().st_mtime_ns
    os.utime(replacement,ns=(stamp,stamp))
    replacement.replace(path)
    await call(*args,"--version",start["version"],error="FILE_CHANGED")
    fresh=await call("file-chunk",name)
    assert fresh["version"]!=start["version"] and fresh["next"]==start["next"]
    assert base64.b64decode(fresh["data"])==data[::-1][:fresh["next"]]
    path.write_bytes(data+b"x")
    await call(*args,"--version",fresh["version"],error="FILE_CHANGED")
    path.unlink()
