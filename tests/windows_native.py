"""Run from an unpacked Windows build with no WSL or Linux host binary."""
import asyncio
from moved import moved_claude
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import uuid

from aiohttp import ClientSession, ClientTimeout, web
from bridge import BIN, Bridge
from codex import BASE, MockModel, async_question, branch_while_active, recover_turn, permission_roundtrip


async def exercise(root, model, port):
    project = root / "原生 项目"
    profile = root / "profile"
    state = root / "bridge state"
    project.mkdir()
    cx = profile / ".codex"
    cx.mkdir(parents=True)
    env = {k: os.environ[k] for k in ("SYSTEMROOT", "WINDIR", "TEMP", "TMP", "PATH", "COMSPEC", "PATHEXT",
                                         "USERNAME", "SystemDrive", "ProgramData", "ProgramFiles", "ProgramFiles(x86)") if k in os.environ}
    env.update(HOME=str(profile), USERPROFILE=str(profile), CODEX_HOME=str(cx),
               LOCALAPPDATA=str(profile/"local"), APPDATA=str(profile/"roaming"),
               CLAUDE_CONFIG_DIR=str(profile/".claude"))
    (cx/"config.toml").write_text(f'''model = "{BASE}"
model_provider = "localmock"
check_for_update_on_startup = false
sandbox_mode = "read-only"
approval_policy = "never"
[model_providers.localmock]
name = "Local mock"
base_url = "http://127.0.0.1:{port}/v1"
wire_api = "responses"
requires_openai_auth = false
[features]
plugins = false
remote_plugin = false
[analytics]
enabled = false
[projects.{json.dumps(str(project),ensure_ascii=False)}]
trust_level = "trusted"
''', encoding="utf-8")
    sid = str(uuid.uuid4())
    archive = cx/"archived_sessions"
    archive.mkdir()
    history = [dict(type="session_meta",payload=dict(id=sid,cwd=str(project))),
               dict(type="response_item",payload=dict(type="message",role="user",
                    content=[dict(type="input_text",text="桌面记录")]))]
    (archive/"native.jsonl").write_text("".join(json.dumps(v)+"\n" for v in history), encoding="utf-8")
    (project/"notes.txt").write_text("中文预览",encoding="utf-8")
    (root/"outside").mkdir()
    (root/"outside/private.txt").write_text("not in project")
    os.link(root/"outside/private.txt",project/"alias.txt")
    subprocess.run(["cmd.exe","/d","/c","mklink","/J",str(project/"junction"),str(root/"outside")],check=True)

    # Keep the real pinned Windows binary but remove its directory from PATH.
    # Installing the payload after an initial failure exercises refresh in the same host.
    cli=Path(shutil.which("codex.exe",path=env["PATH"]))
    npm=profile/"npm 包"
    npm.mkdir()
    (npm/"codex.cmd").write_text("@exit /b 73")
    (npm/"codex.ps1").write_text("exit 73")
    env["PATH"]=os.pathsep.join([str(npm),str(Path(env["SYSTEMROOT"])/"System32")])
    payload=npm/"node_modules/@openai/codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin"
    async def inspect(bridge):
        rows=await bridge.call("action",stdin=b'{"op":"engine_check"}')
        return rows["codex"]

    async with Bridge(env,project,state,("--network","direct"),("--ui",)) as b:
        link=(await asyncio.wait_for(b.daemon.stderr.readline(),10)).decode().strip().split(" ",1)[1]
        base,token=link.split("/#")
        async with ClientSession(timeout=ClientTimeout(total=15)) as web_client:
            async with web_client.get(base+"/") as page:
                assert page.status==200 and "Agent Bridge" in await page.text()
            async with web_client.post(base+"/rpc",json={"op":"list"},headers={"Origin":base}) as denied:
                assert denied.status==403
            async with web_client.post(base+"/rpc",json={"op":"list"},headers={"Origin":base,"X-Bridge":token}) as ok:
                assert (await ok.json(content_type=None))["ok"]
        # Exercise the same binary over the SSH worker's framed stdio with
        # a running owner. Do not install an SSH service on the runner.
        worker=await asyncio.create_subprocess_exec(BIN,"--state",str(state),"worker",env=env,
            stdin=asyncio.subprocess.PIPE,stdout=asyncio.subprocess.PIPE)
        try:
            hello=json.loads(await asyncio.wait_for(worker.stdout.readline(),10))
            assert hello["ok"] and hello["data"]["protocol"]==1
            body=dict(node=hello["data"]["node"],caller=None,request=dict(op="list"))
            worker.stdin.write(json.dumps(dict(seq=1,body=body)).encode()+b"\n")
            await worker.stdin.drain()
            reply=json.loads(await asyncio.wait_for(worker.stdout.readline(),10))
            assert reply["seq"]==1 and reply["response"]["ok"]
        finally:
            worker.stdin.close()
            try:
                await asyncio.wait_for(worker.wait(),10)
            except asyncio.TimeoutError:
                worker.kill()
                await worker.wait()
        # Hold the original server. Another process must not replace its pipe.
        other=await asyncio.create_subprocess_exec(BIN,"--state",str(state),"serve","--project",str(project),env=env,
                                                   stdout=asyncio.subprocess.DEVNULL,stderr=asyncio.subprocess.PIPE)
        try:
            _,err=await asyncio.wait_for(other.communicate(),10)
        except asyncio.TimeoutError:
            other.kill()
            _,err=await other.communicate()
        assert other.returncode and b"another bridge" in err,err
        host_identity=await b.call("identity")
        log,=(await b.call("library"))["items"]
        assert log["title"]=="桌面记录" and Path(log["project"])==project
        assert "桌面记录" in str(await b.call("transcript",log["session"]))
        assert (await b.call("action",stdin=json.dumps({"op":"pin","session":log["session"],"pinned":True}).encode()))["pinned"]
        assert (await b.call("read-file","notes.txt"))["text"]=="中文预览"
        volume=next(v for v in (await b.call("file-roots"))["roots"]
                    if v["volume"] and Path(v["path"])==Path(project.anchor))
        relative=(project/"notes.txt").relative_to(project.anchor).as_posix()
        assert (await b.call("read-file",relative,"--root",volume["id"]))["text"]=="中文预览"
        (project/"hidden.txt").write_text("private")
        subprocess.run(["attrib","+H",str(project/"hidden.txt")],check=True)
        assert "hidden.txt" not in {v["name"] for v in (await b.call("files"))["items"]}
        await b.call("read-file","hidden.txt",error="DENIED")
        await b.call("reveal-file","hidden.txt",error="DENIED")
        from bridge import file_chunks
        await file_chunks(b.call,project)
        extended="\\\\?\\"+str(project)
        # Extended drive paths and ordinary selectors must target the same files.
        assert (await b.call("read-file","notes.txt","--project",extended))["text"]=="中文预览"
        for args in (("files",),("file-chunk","notes.txt")):
            assert await b.call(*args,"--project",extended)==await b.call(*args,"--project",str(project))
        await b.call("read-file","hidden.txt","--project",extended,error="DENIED")
        for name in ("../outside/private.txt","junction/private.txt","alias.txt","notes.txt:other","CON","notes.txt."):
            await b.call("read-file",name,error="DENIED")
            await b.call("file-chunk",name,error="DENIED")
            await b.call("reveal-file",name,error="DENIED")
        print("PASS Windows console, owner IPC, project files and history",flush=True)
        phone=root/"phone"
        peer=await b.call("identity",state=phone)
        addr=await b.call("address")
        assert "engine_check" in await b.call("actions")
        initial=await inspect(b)
        assert initial["status"]=="incomplete" and initial["selected"] is None,initial
        # Install after the host starts, without editing PATH. Discovery must
        # identify each CLI without executing these deliberately inert files.
        paths={"codex":profile/"local/Programs/OpenAI/Codex/bin/codex.exe",
               "antigravity":profile/"local/agy/bin/agy.exe",
               "claude":profile/".local/bin/claude.exe"}
        for exe in paths.values():
            exe.parent.mkdir(parents=True,exist_ok=True)
            exe.write_bytes(b"inventory only")
        installed=await b.call("action",stdin=b'{"op":"engine_check"}')
        for key,exe in paths.items():
            assert installed[key]["selected"]=="native" and Path(installed[key]["path"])==exe,installed
            exe.unlink()
            exe.parent.rmdir()  # The restart below installs a junction at .local/bin.
        assert await inspect(b)==initial
        blocked=await b.call("create","--harness","codex","--id","before-install")
        assert blocked["detail"]=="HARNESS_WRAPPER_ONLY" and not await b.call("list"),blocked
        # A launchable exe can still exit before the handshake. The packaged
        # binary rejects "app-server" during argument parsing, before opening any state.
        wrong=npm/"codex.exe"
        shutil.copyfile(BIN,wrong)
        assert (await inspect(b))["selected"]=="native"
        empty=(await b.call("create","--harness","codex","--id","wrong-cli"))["session"]
        failed=await b.call("send",empty,"never delivered","--id","startup-exit")
        assert (failed["state"],failed["detail"])==("rejected","CODEX_EXITED"),failed
        assert failed==await b.call("status","startup-exit")
        assert not (await b.call("history",empty))["events"] and not model.inputs
        await b.call("close",empty)
        # Change the installation between create and send. A directory at the
        # previous location must not count as a working exe during the cache TTL.
        row=await b.call("create","--harness","codex","--project",extended,"--id","windows-task")
        assert row["project"]==str(project)
        session=row["session"]
        spare=npm/"not-a-cli.exe"
        wrong.rename(spare)
        wrong.mkdir()
        shutil.copytree(cli.parent,payload)
        await b.call("grant",peer,session,"--write")
        remote=dict(state=phone,to=addr)
        assert (await b.call("list",**remote))[0]["session"]==session
        await b.call("library",error="DENIED",**remote)
        note=await b.call("upload",session,"输入.txt","RklMRV9TRU5USU5FTA==","--finish",**remote)
        first_send=("send",session,"PCFIRST","--id","first","--attachment",note["token"])
        outcome=await b.call(*first_send,**remote)
        assert outcome["state"] in {"accepted","submitted"},outcome
        assert outcome==await b.call("status","first",**remote)
        assert outcome==await b.call(*first_send,**remote)
        await b.until(session,lambda v:"MOCKREPLY1" in str(v) and not v["active_turn"])
        assert model.inputs==[["PCFIRST"]]
        view=await b.call("history",session,**remote)
        part=next(e["attachments"][0] for e in view["events"] if e.get("attachments"))
        assert part["name"]=="输入.txt"
        assert (await b.call("attachment",session,part["id"],**remote))["data"]=="RklMRV9TRU5USU5FTA=="
        await b.call("file-chunk","notes.txt",error="DENIED",**remote)
        catalog=await b.call("catalog")
        assert "path" not in catalog["installations"]["codex"]
        assert catalog["installations"]["codex"]["selected"]=="npm"
        assert catalog["harnesses"]["codex"],"npm CLI failed model discovery"
        result=await inspect(b)
        assert result["selected"]=="npm" and Path(result["path"])==payload/"codex.exe",result
        # The lower-priority npm CLI remains launchable throughout. The first
        # refresh must not pair its models with the newly chosen native exe.
        wrong.rmdir()
        for args in [(),("--project",str(project))]:
            spare.rename(wrong)
            changed=await b.call("catalog",*args)
            assert changed["installations"]["codex"]["selected"]=="native"
            assert changed["harnesses"]["codex"]==[]
            wrong.rename(spare)
            assert (await inspect(b))["selected"]=="npm"
        print("PASS Windows wrapper rejection, early exit and refreshed npm launch",flush=True)
        await b.call("create","--harness","codex","--fork",session,"--id","scope",error="DENIED",**remote)
        await b.call("revoke",peer)
        await b.call("list",error="DENIED",**remote)
        await b.call("status","first",error="DENIED",**remote)
        await b.call("attachment",session,part["id"],error="DENIED",**remote)
        saved=(await b.call("close",session))["history"]
        assert "MOCKREPLY1" in str(await b.call("transcript",saved["session"]))
        print("PASS Windows native Codex turn, remote scope and revocation",flush=True)
    # Simulate a GUI restart after a per-user install, without refreshing PATH.
    local=profile/".local"/"bin"
    local.parent.mkdir(exist_ok=True)
    subprocess.run(["cmd.exe","/d","/c","mklink","/J",str(local),str(cli.parent)],check=True)
    assert shutil.which("codex.exe",path=env["PATH"]) is None
    async with Bridge(env,project,state,("--network","direct")) as b:
        native=await inspect(b)
        assert native["selected"]=="native" and "npm" in native["sources"],native
        assert Path(native["path"]).samefile(cli)
        assert await b.call("identity")==host_identity
        assert (await b.call("library"))["items"][0]["pinned"]
        reopened=await b.call("create","--resume",saved["session"],"--id","resume")
        assert reopened["thread_ref"]==saved["thread_ref"] and len(model.inputs)==1
        key=reopened["session"]
        again=await b.call("send",key,"PCAGAIN","--id","second")
        assert again["state"]=="submitted",again
        await b.until(key,lambda v:"MOCKREPLY2" in str(v) and not v["active_turn"])
        assert model.inputs==[["PCFIRST"],["PCFIRST","PCAGAIN"]],model.inputs
        print("PASS Windows restart, persistence and original Codex conversation",flush=True)
        remote = dict(state=phone,to=await b.call("address"))
        await b.call("grant",peer,"--workspace","--write")
        async def call(*args,**kwargs):
            return await b.call(*args,**remote,**kwargs)
        await branch_while_active(b,model,key,call)
        await async_question(b,env,model,call)
        print("PASS DEC06/codex Windows native",flush=True)
        await recover_turn(b,model,key,call)
        # Without sandbox setup Windows limits workspace writes to read-only.
        # Use only a disposable CLI profile. No commands or privileged setup.
        await permission_roundtrip(b,model,peer,call,[key],workspace="readOnly")
        with (cx/"config.toml").open("a",encoding="utf-8") as cfg:
            print('[windows]', 'sandbox = "unelevated"',sep="\n",file=cfg)
        await permission_roundtrip(b,model,peer,call,[key])
        print("PASS REC01/codex POL08/codex Windows native",flush=True)
        await b.call("revoke",peer)
        print("PASS FORK01/codex Windows native",flush=True)


    await moved_claude(env,root)


async def main(root):
    assert os.name=="nt" and Path(BIN).name=="AgentBridge.exe"
    model=MockModel()
    app=web.Application()
    app.router.add_post("/v1/responses",model.respond)
    runner=web.AppRunner(app)
    await runner.setup()
    try:
        site=web.TCPSite(runner,"127.0.0.1",0)
        await site.start()
        await asyncio.wait_for(exercise(root,model,runner.addresses[0][1]),300)
    finally:
        await runner.cleanup()


if __name__=="__main__":
    # The system temp folder may itself be under protected AppData.
    with tempfile.TemporaryDirectory(dir=Path.cwd()) as tmp:
        asyncio.run(main(Path(tmp).resolve()))
