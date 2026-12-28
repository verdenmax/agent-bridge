from bridge import Bridge, user_install
import asyncio
import fcntl
import json
import os
import pty
import re
import signal
import struct
import sys
import tempfile
import termios
import time
from pathlib import Path

from aiohttp import web

base = Path(__file__).resolve().parent
if not __debug__:
    raise RuntimeError("Please run without -O")
temp_home = tempfile.TemporaryDirectory(prefix="live-claude-")
root = Path(temp_home.name)
short = tempfile.TemporaryDirectory(prefix="cc-lab-", dir=os.environ.get("LAB_TMPDIR", "/tmp"))
run = Path(short.name)
cc = (
    Path(os.environ.get("LAB_CLAUDE", base / "package" / "claude")).resolve()
    if "old" not in sys.argv
    else Path(os.environ.get("LAB_OLD_CLAUDE", "/usr/bin/claude")).resolve()
)
HOME = root / "home"
CF = HOME / ".claude"
wd = root / "app"
for d in [CF, wd, root / "tmp", run / "tmp", run / "xdg"]:
    d.mkdir(mode=0o700, parents=True)
markers = re.compile(
    r"PCFIRST|MOBILEONE|PCDRAFT|MOBILEBUSY|MOBILEATREST|PCEND|SECONDFIRST|SECONDNEW|MAINGATE|FORKPAUSE"
)
requests = []
models = []
efforts = []
tool_result = []
tool_log = root / "calls.txt"
tool_mode = "--tool" in sys.argv
screen = bytearray()
gate = asyncio.Event()
redirect_mode = "--redirect" in sys.argv
previous_closed = asyncio.Event()
fail_turn = asyncio.Event()
ask_next = asyncio.Event()


def say(*a):
    print(*a, flush=True)


async def message(req):
    if not req.path.endswith("/messages"):
        if req.path.endswith("/count_tokens"):
            return web.json_response({"input_tokens": 1})
        return web.json_response({"data": []})
    obj = await req.json()
    text = json.dumps(obj.get("messages", []), ensure_ascii=False)
    marks = markers.findall(text)
    tools = len(obj.get("tools") or [])
    ordinary = bool(marks) and tools > 3
    say("REQUEST", req.path, obj.get("model"), tools, marks, "stream", obj.get("stream"))
    if ordinary:
        if fail_turn.is_set():
            return web.json_response({"type":"error","error":{"type":"invalid_request_error","message":"fixture failure"}},status=400)
        if len(requests)==8 and marks[-1]=="SECONDNEW":
            assert "FILE_SENTINEL" in text
            assert any(p.get("type")=="image" and p["source"]["media_type"]=="image/png"
                       for p in obj["messages"][-1]["content"])
        requests.append(marks)
        models.append(obj['model'])
        efforts.append((obj.get("output_config") or {}).get("effort"))

        reply = "MODELREPLY" + str(len(requests))
        if marks[-1]=="FORKPAUSE":
            await asyncio.wait_for(gate.wait(), 25)
        elif "MAINGATE" in marks and not gate.is_set():
            if redirect_mode:
                if len(requests) == 2:
                    async with asyncio.timeout(25):
                        while req.transport is not None and not req.transport.is_closing():
                            if gate.is_set():
                                break
                            await asyncio.sleep(.02)
                        if not gate.is_set():
                            previous_closed.set()
            else:
                await asyncio.wait_for(gate.wait(), 25)
    else:
        reply = "test"
    data = {
        "id": "msg_probe" + str(time.time_ns()),
        "type": "message",
        "role": "assistant",
        "model": obj.get("model"),
        "content": [{"type": "text", "text": reply}],
        "stop_reason": "end_turn",
        "stop_sequence": None,
        "usage": {
            "input_tokens": 20,
            "output_tokens": 5,
            "cache_creation_input_tokens": 0,
            "cache_read_input_tokens": 0,
        },
    }
    if ordinary and ask_next.is_set():
        ask_next.clear()
        data["content"]=[{"type":"tool_use","id":"toolu_ask","name":"AskUserQuestion",
            "input":{"questions":[{"question":"Pick a scope","header":"Scope","multiSelect":False,
                      "options":[{"label":"Project","description":"Only here."},{"label":"Other","description":"Other."}]}]}}]
        data["stop_reason"]="tool_use"
    if ordinary and len(requests)==8 and marks==["SECONDFIRST"]:
        assert "Project" in json.dumps(obj["messages"][-1])
    if tool_mode and ordinary:
        if len(requests) == 2:
            names = [t.get("name") for t in obj["tools"]]
            say("MCP names", [n for n in names if n and "echo" in n])
            assert "mcp__lab__echo" in names, names
            data["content"] = [{"type":"tool_use", "id":"toolu_lab01", "name":"mcp__lab__echo",
                                "input":{"value":"PING"}}]
            data["stop_reason"] = "tool_use"
        if len(requests) == 3:
            res = obj["messages"][-1]["content"]
            tool_result.extend(b.get("tool_use_id") for b in res if b.get("type") == "tool_result"
                               and "LABPONG" in json.dumps(b) and not b.get("is_error"))
    if not obj.get("stream"):
        return web.json_response(data)
    events = [
        dict(type="message_start", message={**data, "content": [], "stop_reason": None}),
        dict(type="content_block_start", index=0, content_block={"type": "text", "text": ""}),
        dict(type="content_block_delta", index=0, delta=dict(type="text_delta", text=reply)),
        dict(type="content_block_stop", index=0),
        dict(
            type="message_delta",
            delta={"stop_reason": "end_turn", "stop_sequence": None},
            usage={"output_tokens": 5},
        ),
        dict(type="message_stop"),
    ]
    if data["stop_reason"] == "tool_use":
        events[1]["content_block"] = {**data["content"][0], "input":{}}
        events[2]["delta"] = {"type":"input_json_delta", "partial_json":json.dumps(data["content"][0]["input"])}
        events[4]["delta"]["stop_reason"] = "tool_use"
    return web.Response(
        text="".join("event: " + e["type"] + "\ndata: " + json.dumps(e) + "\n\n" for e in events),
        content_type="text/event-stream",
    )


async def until(pred, seconds=7):
    for _ in range(int(seconds * 20)):
        if pred():
            return True
        await asyncio.sleep(0.05)
    return False


def read_screen(master, screen):
    try:
        data = os.read(master, 65536)
        if not data:
            raise OSError
        screen.extend(data)
        for q, a in [
            (b"\033[6n", b"\033[1;1R"),
            (b"\033[c", b"\033[?1;2c"),
            (b"\033[?u", b"\033[?0u"),
        ]:
            if q in data:
                os.write(master, a)
    except OSError:
        asyncio.get_running_loop().remove_reader(master)


def plain(screen=screen):
    return re.sub(
        r"\x1b\[[?0-9;><:]*[a-zA-Z]|\x1b\][^\x07]*\x07", "", screen.decode(errors="ignore")
    )


async def type_pc(text, submit=True):
    await type_text(master, text, submit)


async def type_text(master, text, submit=True):
    if text:
        os.write(master, text.encode())
        await asyncio.sleep(0.45)
    if submit:
        os.write(master, b"\r")


def history():
    return list((CF / "projects").glob("*/*.jsonl"))


def entries():
    return list((CF / "sessions").glob("*.json"))


def events():
    out = []
    for p in history():
        for line in p.read_text(errors="replace").splitlines():
            try:
                x = json.loads(line)
            except ValueError:
                continue
            typ = x.get("type")
            if typ == "assistant":
                for block in x["message"]["content"]:
                    if block.get("type") == "text" and block["text"].startswith("MODELREPLY"):
                        out.append(["Claude", block["text"]])
            if typ == "user":
                origin = x.get("origin") or {}
                value = origin.get("body") or str(x["message"]["content"])
                for m in markers.findall(value):
                    out.append(["Phone" if origin.get("kind") == "peer" else "PC", m])
    return out


async def redirect_original(tui):
    sid=history()[0].stem
    await type_pc("MAINGATE")
    assert await until(lambda:len(requests)==2)
    async with Bridge(env,wd,run/"b",("--network","direct")) as b:
        key=await b.find("claude")
        turn=(await b.until(key,lambda s:s["active_turn"]))["active_turn"]
        await type_pc("PCDRAFT",False)
        addr,phone=await b.call("address"),run/"phone"
        peer=await b.call("identity",state=phone)
        async def remote(*args,**kwargs):
            return await b.call(*args,to=addr,state=phone,**kwargs)
        op=("redirect",key,turn,"MOBILEBUSY","--id","redirect1")
        await b.call("grant",peer,key,"--write")
        assert "redirect" not in (await remote("list"))[0]["actions"]
        await remote(*op,error="DENIED")
        await b.call("grant",peer,key,"--write","--interrupt")
        assert "redirect" in (await remote("list"))[0]["actions"]
        assert (await remote("interrupt",key,turn,"--id","stop"))["detail"]=="UNSUPPORTED"
        assert (await remote("redirect",key,"old","STALE","--id","bad"))["detail"]=="STALE_TURN"
        assert len(requests)==2 and not previous_closed.is_set()
        result=await remote(*op)
        await asyncio.wait_for(previous_closed.wait(),5)
        assert await until(lambda:"MODELREPLY3" in plain() and len(requests)==3)
        assert requests[-1]==["PCFIRST","MAINGATE","MOBILEBUSY"] and not gate.is_set()
        assert (await remote(*op))["marker"]==result["marker"]
        snap=await b.until(key,lambda s:not s["active_turn"] and result["marker"] in str(s))
        assert any(e.get("marker")==result["marker"] and e["role"]=="peer" for e in snap["events"])
        assert (await remote("redirect",key,turn,"LATE","--id","late"))["detail"]=="STALE_TURN"
    assert tui.returncode is None and history()[0].stem==sid
    await type_pc("")
    assert await until(lambda:"MODELREPLY4" in plain() and len(requests)==4)
    assert requests[-1][-1:]==["PCDRAFT"] and history()[0].stem==sid
    print("PASS RED01/claude RED02/claude RED03/claude")


async def native_controls(tui):
    # The original terminal and peer input have different control permissions.
    sid=history()[0].stem
    async with Bridge(env,wd.parent,run/"b") as b:
        key=await b.find("claude")
        assert "opus" in models[0]
        assert (await b.call("history",key))["last_model"]==models[0]
        await b.call("send",key,"/model sonnet","--id","peer-model")
        assert await until(lambda:len(requests)==2 and "MODELREPLY2" in plain())
        assert models[1]==models[0]
        await asyncio.sleep(.3)
        await type_pc("/remote-control")
        assert await until(lambda:"needs a Claude subscription" in plain() or "ANTHROPIC_AUTH_TOKEN" in plain()),plain()[-300:]
        assert len(requests)==2
        await type_pc("/model sonnet")
        def switched():
            return "setmodeltosonnet" in "".join(plain().lower().split())
        assert await until(lambda:switched() or "Switch model?" in plain()),plain()[-360:]
        if not switched():
            await type_pc("")
        assert await until(switched),plain()[-360:]
        await asyncio.sleep(.6)
        await type_pc("PCEND")
        assert await until(lambda:len(requests)==3 and "MODELREPLY3" in plain(),10),plain()[-360:]
        assert "sonnet" in models[2] and models[2]!=models[0], models
        await b.until(key,lambda s:s["last_model"]==models[2])
    assert tui.returncode is None and history()[0].stem==sid
    print("PASS MOD06/claude RC01/claude")


async def exercise(tui):
    assert await until(lambda: len(requests)==1 and "MODELREPLY1" in plain() and len(events())>=2,14)
    if "--native-controls" in sys.argv:
        return await native_controls(tui)
    if redirect_mode:
        return await redirect_original(tui)
    async with Bridge(env,wd,run/"b") as b:
        key=await b.find("claude")
        sid=history()[0].stem
        rows=await b.call("history",key)
        assert "PCFIRST" in str(rows)
        if "old" in sys.argv:
            r=await b.call("send",key,"MOBILEONE","--id","x")
            assert r["detail"]=="READ_ONLY",r
            print("PASS CC04")
            return
        if "refuse" in sys.argv:
            r=await b.call("send",key,"MOBILEONE","--id","x")
            assert r["detail"]=="PEER_REFUSED" and len(requests)==1,r
            print("PASS CC03")
            return
        if not tool_mode:
            await type_pc("PCDRAFT",False)
        op=("send",key,"MOBILEONE","--id","cc-1")
        r=await b.call(*op)
        say("delivery",r["state"],r["detail"])
        assert await until(lambda: len(requests)>=2,6),plain()[-600:]
        snap=await b.until(key,lambda s:r["marker"] in str(s))
        assert any(e.get("marker")==r["marker"] and e["role"]=="peer" for e in snap["events"])
        assert (await b.call("status","cc-1"))["state"]=="recorded"
        assert (await b.call(*op))["marker"]==r["marker"]
        await b.call("send",key,"DIFFERENT","--id","cc-1",error="ID_CONFLICT")
        if tool_mode:
            assert await until(lambda: len(requests)==3 and "MODELREPLY3" in plain(),10)
            assert tool_log.read_text().splitlines()==["PING"] and tool_result==["toolu_lab01"]
            await b.until(key,lambda s:any(e["kind"]=="tool" and e["status"]=="done" for e in s["events"]))
            print("PASS TOOL09/claude")
            return
        assert await until(lambda:"MODELREPLY2" in plain())
        assert requests[1]==["PCFIRST","MOBILEONE"]
        r=await b.call("send",key,"SHOULDNOTSEND","--id","invalid","--model","other")
        assert r["detail"]=="UNSUPPORTED" and len(requests)==2,r
        await asyncio.sleep(.35)
        await type_pc("")
        assert await until(lambda:"MODELREPLY3" in plain())
        assert requests[2]==["PCFIRST","MOBILEONE","PCDRAFT"]
        await asyncio.sleep(.35)
        await type_pc("MAINGATE")
        assert await until(lambda:len(requests)==4)
        await b.call("send",key,"MOBILEBUSY","--id","cc-2")
        assert len(requests)==4
        gate.set()
        assert await until(lambda:len(requests)==5 and "MODELREPLY5" in plain(),8)
        assert requests[4][-1]=="MOBILEBUSY"
    assert tui.returncode is None and history()[0].stem==sid
    await asyncio.sleep(.35)
    await type_pc("PCEND")
    assert await until(lambda:"MODELREPLY6" in plain(),8)
    assert requests[-1]==["PCFIRST","MOBILEONE","PCDRAFT","MAINGATE","MOBILEBUSY","PCEND"]
    live_context = requests[-1]
    async with Bridge(user_install(env, "claude", cc), wd, run/"managed") as b:
        created=await b.call("create","--id","make","--harness","claude","--model","sonnet","--effort","medium")
        key=created["session"]
        ask_next.set()
        # The first submission precedes Claude's native UUID. Verify the label
        # survives the transition from the managed session to the archive.
        first=await b.call("upload",key,"初稿.txt","U0VDT05ERklSU1Q=","--finish")
        assert (await b.call("send",key,"","--id","new","--attachment",first["token"]))["state"]=="submitted"
        snap=await b.until(key,lambda s:s.get("pending") or not s["active_turn"])
        assert snap.get("pending"),snap
        assert snap["engine_settings"]["permission_mode"]=="default",snap["engine_settings"]
        q=snap["pending"][0]
        assert q["kind"]=="question"
        active = next(r for r in await b.call("list") if r["session"] == key)
        assert "models" in active["actions"] and "send_with_model" not in active["actions"]
        assert "sonnet" in (await b.call("models",key))["models"]
        assert (await b.call("resolve",key,q["request"],"answer","--answer","Project","--id","reply"))["state"]=="submitted"
        await b.until(key,lambda s:not s["active_turn"] and "MODELREPLY8" in str(s))
        assert "upload" in next(r for r in await b.call("list") if r["session"]==key)["actions"]
        note=await b.call("upload",key,"note.txt","RklMRV9TRU5USU5FTA==","--finish")
        image="iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR4nGPgMnKjKWIYtWDUglELRi0YtWDUglELRi0YtWDUglELhooFAFTQCB+hW5EAAAAAAElFTkSuQmCC"
        photo=await b.call("upload",key,"示例.png",image,"--finish")
        await b.call("send",key,"SECONDNEW","--id","continue","--attachment",note["token"],"--attachment",photo["token"])
        await b.until(key,lambda s:not s["active_turn"] and "MODELREPLY9" in str(s))
        assert requests[-1]==["SECONDFIRST","SECONDNEW"] and tui.returncode is None
        view=await b.call("history",key)
        logs=(await b.call("library","--project",str(wd)))["items"]
        rows=await b.call("list")
        live=next(r for r in rows if r["session"].startswith("claude-"))
        log=next(l for l in logs if l["thread_ref"]==live["thread_ref"])
        assert (await b.call("create","--resume",log["session"],"--id","link"))["session"]==live["session"]
        ref=next(r["thread_ref"] for r in rows if r["session"]==key)
        prior=next(l for l in logs if l["thread_ref"]==ref)
        archive=await b.call("transcript",prior["session"])
        for handle,page in [(key,view),(prior["session"],archive)]:
            first,part=[e for e in page["events"] if e.get("attachments")]
            assert not first["text"] and first["attachments"][0]["name"]=="初稿.txt"
            assert part["text"]=="SECONDNEW" and [f["name"] for f in part["attachments"]]==["note.txt","示例.png"]
            for file,data in zip(first["attachments"]+part["attachments"],["U0VDT05ERklSU1Q=","RklMRV9TRU5USU5FTA==",image]):
                assert (await b.call("attachment",handle,file["id"]))["data"]==data
        print("PASS TASK01/claude")
        displayed=archive["engine_settings"]
        assert displayed["model"]==models[-1] and displayed["effort"]==efforts[-1]=="medium",displayed
        assert displayed["permission_mode"]=="default" and displayed["reviewer"] is None
        assert view["engine_settings"]==displayed,view["engine_settings"]
        await b.call("close",key)
        resumed=await b.call("create","--resume",prior["session"],"--id","resume")
        assert resumed["thread_ref"]==ref and len(requests)==9
        assert "MODELREPLY9" in str(await b.call("history",resumed["session"]))
        assert (await b.call("send",resumed["session"],"SECONDNEW","--id","continued"))["state"]=="submitted"
        await b.until(resumed["session"],lambda s:not s["active_turn"] and "MODELREPLY10" in str(s))
        assert requests[-1]==["SECONDFIRST","SECONDNEW","SECONDNEW"] and tui.returncode is None
        assert models[-1]==displayed["model"],models
        # A connected session replaces its log in the task list. Both sources
        # must still support native branching without sending to the parent.
        for parent in (live,resumed):
            expected = live_context
            if parent is resumed:
                gate.clear()
                await b.call("send",parent["session"],"FORKPAUSE","--id","fork-pause")
                assert await until(lambda:requests[-1][-1]=="FORKPAUSE")
                expected = requests[-1]
            source = next(r for r in await b.call("list") if r["session"] == parent["session"])
            assert "fork" in source["actions"]
            fork = ("create","--harness","claude","--fork",parent["session"],"--id","fork-"+parent["session"])
            child = (await b.call(*fork))["session"]
            assert child != parent["session"] and (await b.call(*fork))["session"] == child
            await b.call("send",child,"SECONDNEW","--id","send-"+child)
            result = await b.until(child,lambda s:not s["active_turn"])
            assert result["stop_reason"]=="completed" and requests[-1] == expected+["SECONDNEW"], requests[-1]
            fresh = next(r for r in await b.call("list") if r["session"] == child)
            assert fresh["thread_ref"] != parent["thread_ref"] and tui.returncode is None
        assert (await b.call("history",resumed["session"]))["active_turn"]
        gate.set()
        await b.until(resumed["session"],lambda s:not s["active_turn"])
        print("PASS RES01/claude RES02/claude FORK01/claude")
        session=resumed["session"]
        fail_turn.set()
        await b.call("send",session,"SECONDNEW","--id","fail-turn")
        await b.until(session,lambda s:not s["active_turn"] and s["stop_reason"]=="failed")
        fail_turn.clear()
        row=next(r for r in await b.call("list") if r["session"]==session)
        assert row["state"]=="idle" and "send" in row["actions"]
        await b.call("send",session,"SECONDNEW","--id","next-turn")
        await b.until(session,lambda s:not s["active_turn"] and s["stop_reason"]=="completed")
        stopped=await interrupt_managed(b)
        await archived_tools(b,stopped)
        print("PASS REC01/claude")
    print("PASS ENG01/claude ENG02/claude ENG03/claude CC01 CC02 MOD05 SEND01/claude SEND02/claude")


async def interrupt_managed(b):
    # Killing the first process before it flushes its session breaks --resume.
    key=(await b.call("create","--id","stop-task","--harness","claude",
                      "--model","sonnet","--effort","medium"))["session"]
    expected=[]
    for text in ("FORKPAUSE","SECONDFIRST"):
        if text=="FORKPAUSE":
            gate.clear()
        else:
            ask_next.set()
        try:
            sent=await b.call("send",key,text,"--id","before-"+text)
            assert sent["state"]=="submitted"
            expected.append(text)
            assert await until(lambda:requests[-1]==expected)
            if text=="SECONDFIRST":
                pending=await b.until(key,lambda s:s.get("pending"))
                request=pending["pending"][0]["request"]
            op=("interrupt",key,sent["marker"],"--id","stop-"+text)
            stopped=await b.call(*op)
            assert stopped["state"]=="submitted" and await b.call(*op)==stopped
            view=await b.until(key,lambda s:not s["active_turn"])
            assert view["stop_reason"]=="interrupted" and not view.get("pending")
        finally:
            gate.set()
            ask_next.clear()
        if text=="SECONDFIRST":
            assert view["engine_settings"]["effort"]==efforts[-1]=="medium",view["engine_settings"]
            late=await b.call("resolve",key,request,"answer","--answer","Project","--id","late-stop")
            assert late["detail"]=="STALE_REQUEST"
        n=len(requests)
        await b.call("send",key,"PCEND","--id","after-"+text)
        result=await b.until(key,lambda s:not s["active_turn"])
        expected.append("PCEND")
        assert result["stop_reason"]=="completed" and len(requests)==n+1 and requests[-1]==expected
        assert next(r for r in await b.call("list") if r["session"]==key)["reply_at"]==result["reply_at"]
    return key


async def archived_tools(b,key):
    # This question deliberately reuses the interrupted call's native ID.
    ask_next.set()
    await b.call("send",key,"MOBILEONE","--id","again")
    request=(await b.until(key,lambda s:s.get("pending")))["pending"][0]["request"]
    await b.call("resolve",key,request,"answer","--answer","Project","--id","again-answer")
    live=await b.until(key,lambda s:not s["active_turn"])
    saved=(await b.call("close",key))["history"]["session"]
    def tools(view):
        calls=[e for e in view["events"] if e["kind"]=="tool"]
        assert [e["status"] for e in calls]==["failed","done"] and calls[0]["id"]!=calls[1]["id"]
        return calls
    tools(live)
    for call in tools(await b.call("transcript",saved)):
        detail=await b.call("tool-detail",saved,call["id"],"--raw")
        start,end=json.loads(detail["text"])
        assert start["id"]==end["tool_use_id"]=="toolu_ask"
        assert bool(end.get("is_error"))==(call["status"]=="failed")


async def main(experiment=exercise, handler=message):
    global env, master
    app = web.Application(client_max_size=12800000)
    app.router.add_route("*", "/{tail:.*}", handler)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    url = "http://127.0.0.1:" + str(runner.addresses[0][1])
    env = dict(
        PATH="/usr/bin:/bin:/usr/local/bin",
        HOME=str(HOME),
        USER="lab",
        CLAUDE_CONFIG_DIR=str(CF),
        XDG_RUNTIME_DIR=str(run / "xdg"),
        XDG_CONFIG_HOME=str(HOME / ".config"),
        XDG_CACHE_HOME=str(HOME / ".cache"),
        TMPDIR=str(run / "tmp"),
        TERM="xterm-256color",
        LANG="C.UTF-8",
        ANTHROPIC_BASE_URL=url,
        ANTHROPIC_AUTH_TOKEN="local-stub-test-only",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1",
        DISABLE_AUTOUPDATER="1",
        DISABLE_UPDATES="1",
        DISABLE_INSTALLATION_CHECKS="1",
        DISABLE_TELEMETRY="1",
        DISABLE_ERROR_REPORTING="1",
        CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY="1",
        DISABLE_NON_ESSENTIAL_MODEL_CALLS="1",
    )
    flags = []
    if tool_mode:
        env["ENABLE_TOOL_SEARCH"] = "false"
        cfg = {"mcpServers":{"lab":{"type":"stdio","command":sys.executable,
                                "args":[str(base/"echo_mcp.py"),str(tool_log)]}}}
        flags = ["--strict-mcp-config","--mcp-config",json.dumps(cfg),
                 "--allowedTools", "mcp__lab__echo"]
    config = {
        "hasCompletedOnboarding": True,
        "lastOnboardingVersion": "2.1.355",
        "theme": "dark",
        "projects": {
            str(wd): {
                "hasTrustDialogAccepted": True,
                "projectOnboardingSeenCount": 4,
                "hasCompletedProjectOnboarding": True,
            }
        },
    }
    for fp in [HOME / ".claude.json", CF / ".claude.json"]:
        fp.write_text(json.dumps(config))
    if "refuse" in sys.argv:
        (CF / "settings.json").write_text(json.dumps({"crossSessionInbound": "refuse"}))
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 48, 152, 0, 0))
    loop = asyncio.get_running_loop()
    tui = await asyncio.create_subprocess_exec(
        cc,
        "PCFIRST",
        *flags,
        cwd=wd,
        env=env,
        stdin=slave,
        stdout=slave,
        stderr=slave,
        start_new_session=True,
    )
    os.close(slave)
    loop.add_reader(master, read_screen, master, screen)
    try:
        await experiment(tui)
    finally:
        gate.set()
        await asyncio.sleep(0.3)
        (root / "screen").write_text(plain())
        if not requests:
            say("screen", plain()[-750:])
        loop.remove_reader(master)
        if tui.returncode is None:
            os.killpg(tui.pid, signal.SIGTERM)
            try:
                await asyncio.wait_for(tui.wait(), 3)
            except asyncio.TimeoutError:
                os.killpg(tui.pid, signal.SIGKILL)
                await tui.wait()
        os.close(master)
        await runner.cleanup()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    finally:
        short.cleanup()
        temp_home.cleanup()
