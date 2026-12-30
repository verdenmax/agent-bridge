from bridge import Bridge, stop_child, user_install
import asyncio
from contextlib import asynccontextmanager
import ctypes
import sys
import json
import os
from pathlib import Path
import re
import shutil
import signal
import struct
import tempfile
if sys.platform != "win32":
    import fcntl
    import pty
    import termios

from aiohttp import web



def check(condition, message):
    if not condition:
        raise RuntimeError(message)


TOOL = "--tool" in sys.argv
INTERRUPT = "--interrupt" in sys.argv
BASELINE = "0.177.4"
# Both startup paths install a cold service in a fresh CODEX_HOME. The CLI
# can take longer to stage that package than to answer a running daemon RPC.
COLD_START_SECONDS = 25
SERVER = "0.180.0" if "--server-180" in sys.argv else "0.179.0" if "--updated-server" in sys.argv else None
SERVER_ENV = {"0.179.0":"LAB_CODEX_SERVER","0.180.0":"LAB_CODEX_SERVER_180"}


def passed(ids):
    # Same contract for the shared daemon bundled with the CLI and after auto-update.
    suffix = f"@{SERVER}" if SERVER else ""
    print("PASS", *(case + suffix for case in ids.split()))

BASE, TARGET = "gpt-5.4", "gpt-5.5"
MARKERS = re.compile(r"PCFIRST|STEERPHONE|FROMPHONE|FROMQUEUE|PCAGAIN|STALEINPUT")


class MockModel:
    """Default to text. Each scenario arms only the interactions it will handle."""

    def __init__(self):
        self.inputs = []
        self.models = []
        self.efforts = []
        self.media = {}
        self.ask_at = set()
        self.review_at = set()
        self.approval_once = False
        self.async_at = None
        self.fail_once = False
        self.chunks = {}
        self.tool_result = []
        self.started, self.release = {}, {}

    def pause(self, n):
        self.started[n], self.release[n] = asyncio.Event(), asyncio.Event()

    async def respond(self, request):
        data = await request.json()
        # CLI 可能并行生成标题等辅助内容，不把这类请求算进对话。
        if not data.get("tools"):
            event = {"type": "response.completed", "response": {
                "id": "resp_aux", "status": "completed", "output": []}}
            return web.Response(text="data: " + json.dumps(event) + "\n\n",
                                content_type="text/event-stream")

        if self.fail_once:
            self.fail_once = False
            return web.json_response({"error":{"message":"isolated failure","type":"invalid_request_error"}},status=400)
        self.models.append(data.get("model"))
        self.efforts.append((data.get("reasoning") or {}).get("effort"))
        self.inputs.append(MARKERS.findall(json.dumps(data.get("input"))))
        n = len(self.inputs)
        if n in self.chunks:
            blocks=[p for item in data["input"] if item.get("role")=="user" for p in item.get("content",[]) if isinstance(p,dict)]
            self.media[n]=(any(p.get("type")=="input_image" and p.get("image_url","").startswith("data:image/") for p in blocks),
                           any("FILE_SENTINEL" in p.get("text","") for p in blocks))
        print(f"模型请求 {n}", self.models[-1], self.inputs[-1], flush=True)
        if n in self.started:
            self.started[n].set()
            await asyncio.wait_for(self.release[n].wait(), 20)

        text = f"MOCKREPLY{n}"
        if n in self.review_at:
            text=json.dumps(dict(findings=[],overall_correctness="patch is correct",
                                 overall_explanation="Review complete",overall_confidence_score=0.9))
        msg = {
            "id": f"msg_{n}", "type": "message", "role": "assistant", "status": "completed",
            "content": [{"type": "output_text", "text": text, "annotations": []}],
        }
        if TOOL and n in (2,4):
            matches = [t for t in data.get("tools",[]) if "echo" in json.dumps(t.get("name","")) or "lab" in str(t.get("name"))]
            check(any(t.get("name")=="mcp__lab" and any(f.get("name")=="echo" for f in t.get("tools",[])) for t in matches), "MCP 目录缺少 echo")
            msg = {"type":"function_call","id":"fc_test","call_id":"call_test",
                   "namespace":"mcp__lab","name":"echo","arguments":json.dumps({"value":"PING"}),"status":"completed"}
        if TOOL and n == 3:
            self.tool_result = [t["call_id"] for t in data["input"] if t.get("type")=="function_call_output"
                                and "LABPONG" in json.dumps(t.get("output"))]
            print("tool_result", self.tool_result, str(data["input"][-1])[:260], flush=True)
        if not TOOL and n in self.ask_at:
            msg = {"type":"function_call","id":"fc_test","call_id":f"call_ask{n}","name":"request_user_input",
                   "arguments":json.dumps({"questions":[{"id":"scope","header":"Scope","question":"Pick a scope",
                                "options":[{"label":"Project","description":"Only here."},{"label":"Other","description":"Other."}]}]}),"status":"completed"}
        if n == self.async_at:
            assert any(t.get("name")=="request_user_input_async" for t in data["tools"])
            msg={"type":"function_call","id":"fc_test","call_id":"call_followup","name":"request_user_input_async",
                 "arguments":json.dumps({"questions":[{"title":"Choose a scope?","options":["Project","Home","Account"]}]}),
                 "status":"completed"}
        if self.approval_once:
            self.approval_once = False
            assert any(t.get("name")=="exec_command" for t in data["tools"])
            msg={"type":"function_call","id":"fc_test","call_id":"call_permission","name":"exec_command",
                 "arguments":json.dumps({"cmd":"echo BRIDGE_TEST","sandbox_permissions":"require_escalated",
                 "justification":"Run isolated echo?"}),"status":"completed"}
        if n-1 in self.ask_at:
            self.answered = any(t.get("call_id")==f"call_ask{n-1}" and "Project" in json.dumps(t.get("output"))
                                for t in data["input"] if t.get("type")=="function_call_output")
        response = {
            "id": f"resp_{n}", "object": "response", "status": "completed", "output": [msg],
            "usage": {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2},
        }
        events = [
            {"type": "response.created",
             "response": {**response, "status": "in_progress", "output": []}},
            {"type": "response.output_item.added", "output_index": 0,
             "item": {**msg, "status": "in_progress", "content": []}},
            {"type": "response.output_text.delta", "item_id": msg["id"],
             "output_index": 0, "content_index": 0, "delta": text},
            {"type": "response.output_item.done", "output_index": 0, "item": msg},
            {"type": "response.completed", "response": response},
        ]
        if msg["type"]=="function_call":
            events = [events[0], {**events[1], "item":{**msg, "arguments":"", "status":"in_progress"}},
                      {"type":"response.function_call_arguments.delta","item_id":"fc_test",
                       "output_index":0,"delta":msg["arguments"]}, events[-2], events[-1]]
        body = "".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events)
        if n in self.chunks:
            stream=web.StreamResponse(headers={"Content-Type":"text/event-stream"})
            await stream.prepare(request)
            for event in events:
                await stream.write(("data: "+json.dumps(event)+"\n\n").encode())
                if event["type"]=="response.output_text.delta":
                    await asyncio.wait_for(self.chunks[n].wait(),18)
            await stream.write_eof()
            return stream
        return web.Response(text=body, content_type="text/event-stream")


async def wait_for(predicate, seconds=8):
    async with asyncio.timeout(seconds):
        while not predicate():
            await asyncio.sleep(0.05)


@asynccontextmanager
async def external_writer(env, project, thread):
    """A second, idle Codex client owns the rollout outside the shared daemon."""
    binary=os.environ[SERVER_ENV[SERVER]] if SERVER else shutil.which("codex")
    proc=await asyncio.create_subprocess_exec(binary,"app-server","--listen","stdio://",
        cwd=project,env=env,stdin=asyncio.subprocess.PIPE,stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,limit=16<<20)
    async def call(number,method,**params):
        body={"method":method,"params":params}
        if number: body["id"]=number
        proc.stdin.write((json.dumps(body)+"\n").encode())
        await proc.stdin.drain()
        if number:
            async with asyncio.timeout(10):
                while True:
                    event=json.loads(await proc.stdout.readline())
                    if event.get("id")==number and "method" not in event:
                        assert "result" in event,event.get("error")
                        return event["result"]
    try:
        await call(1,"initialize",clientInfo={"name":"desktop_fixture","version":"1.0.0"})
        await call(None,"initialized")
        result=await call(2,"thread/resume",threadId=thread,cwd=str(project),excludeTurns=True)
        assert result["thread"]["id"]==thread and result["thread"]["status"]["type"]=="idle"
        async def continue_elsewhere():
            await call(3,"thread/name/set",threadId=thread,name="来自原生端")
            turn=await call(4,"turn/start",threadId=thread,input=[{"type":"text","text":"PCAGAIN"}])
            async with asyncio.timeout(12):
                while True:
                    event=json.loads(await proc.stdout.readline())
                    if event.get("method")=="turn/completed" and event["params"]["turn"]["id"]==turn["turn"]["id"]:
                        assert event["params"]["turn"]["status"]=="completed",event
                        return
        yield continue_elsewhere
    finally:
        await stop_child(proc)


async def interrupt_original(env, model, project, master, screen, tui):
    # PC started the turn before the bridge existed. Only the PC types into its terminal.
    async with Bridge(env, project, project.parent / "state", ("--network","direct")) as b:
        key = await b.find("codex")
        turn = (await b.call("history", key))["active_turn"]
        assert turn
        os.write(master, b"PCAGAIN")
        await asyncio.sleep(.45)
        addr = await b.call("address")
        phone = project.parent / "phone"
        peer = await b.call("identity", state=phone)
        async def remote(*args, **kwargs):
            return await b.call(*args, state=phone, to=addr, **kwargs)
        op = ("interrupt", key, turn, "--id", "stop-pc")
        await b.call("grant", peer, key)
        assert "interrupt" not in (await remote("list"))[0]["actions"]
        await remote(*op, error="DENIED")
        await b.call("grant", peer, key, "--write")
        await remote(*op, error="DENIED")
        await b.call("grant", peer, key, "--write", "--interrupt")
        assert "interrupt" in (await remote("list"))[0]["actions"]
        stale = await remote("interrupt", key, "old-turn", "--id", "stale-pc")
        assert stale["detail"] == "STALE_TURN", stale
        assert (await b.call("history",key))["active_turn"] == turn
        result = await remote(*op)
        assert result["state"] == "accepted" and result["detail"] == turn, result
        snap = await b.until(key, lambda s: not s["active_turn"])
        assert snap["last_turn"] == {"id":turn,"status":"interrupted"}, snap
        assert await remote(*op) == result
        await remote("interrupt", key, "other-turn", "--id", "stop-pc", error="ID_CONFLICT")
        model.release[1].set()
        await b.call("revoke", peer)
        await remote(*op, error="DENIED")
    assert tui.returncode is None
    os.write(master, b"\r")
    await wait_for(lambda: b"MOCKREPLY2" in screen)
    assert len(model.inputs)==2 and model.inputs[-1][-1:]==["PCAGAIN"], model.inputs
    assert tui.returncode is None
    await interrupt_managed(env,model,project,tui)
    passed("INT01/codex INT02/codex INT03/codex")


async def interrupt_managed(env,model,project,tui):
    # Stopping a managed turn must also let the engine finalize its log.
    # Otherwise the next explicit message sees a stale desktop-running hint.
    async with Bridge(env, project, project.parent / "state", ("--network","direct")) as b:
        addr = await b.call("address")
        phone = project.parent / "phone"
        peer = await b.call("identity",state=phone)
        async def remote(*args):
            return await b.call(*args,state=phone,to=addr)
        task = (await b.call("create","--harness","codex","--id","stop-task"))["session"]
        await b.call("grant",peer,task,"--write","--interrupt")
        model.pause(3)
        assert (await remote("send",task,"FROMPHONE","--id","before-stop"))["state"]=="submitted"
        await asyncio.wait_for(model.started[3].wait(),10)
        turn = (await remote("history",task))["active_turn"]
        assert turn
        op = ("interrupt",task,turn,"--id","stop-managed")
        result = await remote(*op)
        assert result["state"]=="submitted" and result["detail"]==turn
        snap = await b.until(task,lambda s:not s["active_turn"])
        assert snap["stop_reason"]=="interrupted" and not snap.get("pending"),snap
        assert "reply_at" not in snap
        model.release[3].set()
        renamed=await b.call("control",task,"rename","--argument","  继续检查  ","--id","idle-title")
        assert renamed["state"]=="accepted",renamed
        after=await b.call("history",task)
        assert after["name"]=="继续检查" and after["stop_reason"]=="interrupted"
        assert not after.get("active_turn") and "reply_at" not in after and after["events"]==snap["events"]
        assert await remote(*op)==result
        assert (await remote("interrupt",task,turn,"--id","stale-managed"))["detail"]=="STALE_TURN"
        sent = await remote("send",task,"FROMQUEUE","--id","after-stop")
        assert sent["state"]=="submitted",sent
        finished=await b.until(task,lambda s:not s["active_turn"] and "MOCKREPLY4" in str(s))
        assert (await remote("list"))[0]["reply_at"]==finished["reply_at"]
        assert len(model.inputs)==4 and model.inputs[-1]==["FROMPHONE","FROMQUEUE"]
        assert tui.returncode is None


async def branch_while_active(b, model, session, remote):
    # Check both handles through the same contract. The model holds the parent
    # open until the child has actually responded through its own native thread.
    n = len(model.inputs) + 1
    model.pause(n)
    async def row():
        return next(r for r in await remote("list") if r["session"] == session)
    available = (await remote("models",session))["models"]
    assert TARGET in available, available
    await b.call("send", session, "PCAGAIN", "--id", f"parent-{n}")
    await asyncio.wait_for(model.started[n].wait(), 10)
    try:
        parent = await row()
        actions = set(parent["actions"])
        assert {"models", "fork", "rename"} <= actions
        assert actions.isdisjoint({"send", "send_with_model", "compact", "review", "close"})
        turn = (await remote("history",session))["active_turn"]
        assert turn and (await remote("models",session))["models"] == available
        title = f"Live {n}"
        rename = ("control",session,"rename","--argument",title,"--id",f"name-{n}")
        receipt = await remote(*rename)
        assert receipt["state"] == "accepted" and await remote(*rename) == receipt, receipt
        await b.until(session,lambda s:s.get("name")==title and s["active_turn"]==turn)
        for command in ("compact","review"):
            blocked = await remote("control",session,command,"--id",f"{command}-{n}")
            assert blocked["detail"] == "BUSY", blocked
        fork = ("create","--harness","codex","--fork",session,"--id",f"fork-{n}")
        child = await remote(*fork)
        assert child["thread_ref"] != parent["thread_ref"]
        assert (await remote(*fork))["session"] == child["session"] and len(model.inputs) == n
        initial = await remote("history",child["session"])
        frame = await remote("stream",child["session"])
        assert "PCAGAIN" in str(initial) and frame["parts"] == []
        await remote("send",child["session"],"FROMQUEUE","--id",f"child-{n}")
        await b.until(child["session"], lambda s:not s["active_turn"] and f"MOCKREPLY{n+1}" in str(s))
        assert model.inputs[-1] == model.inputs[-2] + ["FROMQUEUE"]
        for settings in (initial["engine_settings"], frame):
            assert (settings["model"],settings.get("effort")) == (model.models[-1],model.efforts[-1])
        assert (await remote("history",session))["active_turn"] == turn
    finally:
        model.release[n].set()
    parent_view = await b.until(session,lambda s:not s["active_turn"] and f"MOCKREPLY{n}" in str(s))
    assert parent_view["name"] == title and f"MOCKREPLY{n+1}" not in str(parent_view)
    assert f"MOCKREPLY{n}" not in str(await remote("history",child["session"]))


async def names_roundtrip(b,key,master):
    """Rename through the real TUI, then through the bridge, without adding a turn."""
    ref=next(row["thread_ref"] for row in await b.call("list") if row["session"]==key)
    history=next(r for r in (await b.call("library"))["items"] if r["thread_ref"]==ref)
    log=history["session"]
    baseline=await b.call("transcript",log)
    for name in ("From CLI","CLI 改名 "+"x"*110+" 末尾标记","Bridge lab"):
        if name=="Bridge lab":
            receipt=await b.call("control",key,"rename","--argument",name,"--id","title")
            assert receipt["state"]=="accepted",receipt
        else:
            os.write(master,("/rename "+name).encode())
            await asyncio.sleep(.35)
            os.write(master,b"\r")
        # The live name comes from Codex thread/read, independently of the archive.
        await b.until(key,lambda v:v.get("name")==name)
        assert next(r for r in await b.call("list") if r["session"]==key)["title"]==name
        change=await b.call("watch",log,"--since",baseline["observation"])
        view=change["snapshot"]
        assert view["name"]==name and view["events"]==baseline["events"]
        rows=(await b.call("library","--query",name.split()[-1] if len(name)>110 else name))["items"]
        assert [(r["session"],r["title"]) for r in rows]==[(log,name)]
        baseline=view
    assert not (await b.call("library","--query","CLI 改名"))["items"]
    return log


async def exercise(env, model, project, master, screen, tui):
    if INTERRUPT:
        await interrupt_original(env, model, project, master, screen, tui)
        return
    model.pause(3)
    model.pause(14)
    model.ask_at = {5, 7, 10}
    model.chunks = {n:asyncio.Event() for n in (17, 18)}
    async with Bridge(env, project.parent, project.parent / "state") as b:
        key = await b.find("codex")
        original_cli=next(r for r in await b.call("list") if r["session"]==key)
        assert original_cli["project"]==str(project)
        assert not original_cli["managed"] and "close" not in original_cli["actions"]
        await b.call("close",key,error="NOT_MANAGED")
        assert (await b.call("control",key,"observe","--id","observe"))["state"]=="accepted"
        snap = await b.call("history", key)
        assert "PCFIRST" in str(snap)
        turn = snap["active_turn"]
        assert turn, snap
        op = ("steer", key, turn, "STEERPHONE", "--id", "req-a")
        r = await b.call(*op)
        assert r["state"] == "accepted" and r["detail"] == turn, r
        assert await b.call(*op) == r
        model.release[1].set()
        if TOOL:
            model.release[3].set()
            await wait_for(lambda: len(model.inputs) == 3 and b"MOCKREPLY3" in screen)
            assert model.tool_result == ["call_test"]
            assert (project.parent / "calls.txt").read_text().splitlines() == ["PING"]
            await b.until(key,lambda s:not s["active_turn"] and any(r["kind"]=="tool" and r["status"]=="done" for r in s["events"]))
            # The next turn deliberately reuses the same native MCP call ID.
            sent=await b.call("send",key,"FROMPHONE","--id","next-tool")
            assert sent["state"]=="accepted",sent
            again=await b.until(key,lambda s:not s["active_turn"] and "MOCKREPLY5" in str(s))
            first,second=[r for r in again["events"] if r["kind"]=="tool"]
            assert first["id"]!=second["id"] and first["status"]==second["status"]=="done"
            assert (project.parent / "calls.txt").read_text().splitlines()==["PING","PING"]
            for row in (first,second):
                frame,=json.loads((await b.call("tool-detail",key,row["id"],"--raw"))["text"])
                assert frame["id"]=="call_test"
            passed("TOOL09/codex")
            return
        await wait_for(lambda: b"MOCKREPLY2" in screen)
        await b.until(key,lambda s:not s["active_turn"])
        assert TARGET in (await b.call("models",key))["models"]
        os.write(master,b"PCAGAIN")
        await asyncio.sleep(.4)
        op = ("send",key,"FROMPHONE","--id","req-b","--model",TARGET,"--effort","high")
        # A separate observer cannot rely on the sender's local settings read-back.
        async with Bridge(env,project,project.parent/"observer") as observer:
            before=await observer.call("stream",key)
            assert before["model"]==BASE
            rows = await asyncio.gather(b.call(*op),b.call(*op))
            assert all(row["state"] in ("accepted","dispatching") for row in rows), rows
            await asyncio.wait_for(model.started[3].wait(), 6)
            changed=await observer.call("stream",key,"--since",before["cursor"])
            assert changed["model"]==model.models[-1]==TARGET,changed
            assert changed["effort"]==model.efforts[-1]=="high",changed
        result = await b.call("steer",key,turn,"STALEINPUT","--id","req-c")
        assert result["detail"]=="STALE_TURN",result
        await b.call("send",key,"OTHER","--id","req-b",error="ID_CONFLICT")
        assert (await b.call("status","req-b"))["state"]=="accepted"
        model.release[3].set()
        await wait_for(lambda: b"MOCKREPLY3" in screen)
        await b.until(key,lambda s:"MOCKREPLY3" in str(s))
    assert tui.returncode is None
    os.write(master,b"\r")
    await wait_for(lambda: b"MOCKREPLY4" in screen)
    assert model.inputs==[["PCFIRST"],["PCFIRST","STEERPHONE"],
        ["PCFIRST","STEERPHONE","FROMPHONE"],["PCFIRST","STEERPHONE","FROMPHONE","PCAGAIN"]], model.inputs
    assert model.models==[BASE,BASE,TARGET,TARGET], model.models
    # Other daemon versions exercise the original PATH-based launch.
    if SERVER is None:
        env = user_install(env, "codex", shutil.which("codex"))
    async with Bridge(env, project, project.parent / "state",("--network","direct")) as b:
        key=await b.find("codex")
        phone=project.parent/"mobile"
        addr=await b.call("address")
        peer=await b.call("identity",state=phone)
        async def remote(*args,**kwargs):
            return await b.call(*args,state=phone,to=addr,**kwargs)
        await b.call("grant",peer,key,"--write","--decide")
        original_log=await names_roundtrip(b,key,master)
        assert (await b.call("control",key,"observe","--id","subscribe"))["state"]=="accepted"
        os.write(master,b"FROMQUEUE")
        await asyncio.sleep(.35)
        os.write(master,b"\r")
        await b.until(key,lambda v:v.get("pending"))
        actions=next(r["actions"] for r in await remote("list") if r["session"]==key)
        assert "receiving" in actions and "detach" not in actions and "fork" not in actions
        assert (await remote("control",key,"detach","--id","foreign-detach"))["detail"]=="DENIED"
        alerts=await remote("alerts")
        assert len(alerts["items"])==1 and "Pick a scope" not in str(alerts)
        pending=await remote("history",key)
        request=pending["pending"][0]["request"]
        assert (await remote("send",key,"STALEINPUT","--id","during-question"))["detail"]=="BUSY"
        answered=await remote("resolve",key,request,"answer","--answer","Project","--id","shared-answer")
        assert answered["state"]=="submitted",answered
        await wait_for(lambda:b"MOCKREPLY6" in screen)
        assert model.answered and tui.returncode is None
        assert not (await remote("alerts","--since",alerts["cursor"]))["items"]
        assert (await b.call("control",key,"detach","--id","detach"))["state"]=="accepted"
        model.answered=False
        created=await b.call("create","--id","make")
        assert created["engine"]=="codex"
        assert created["managed"] and "close" in created["actions"]
        task=created["session"]
        start=await b.call("send",task,"FROMPHONE","--id","new-prompt","--model",TARGET,"--effort","medium")
        assert start["state"]=="submitted",(start,await b.call("models",task))
        snap=await b.until(task,lambda v:v.get("pending") or not v["active_turn"])
        assert snap.get("pending"),snap
        assert snap["engine_settings"]["effort"]==model.efforts[-1]=="medium"
        assert (await b.call("stream",task))["effort"]=="medium"
        assert "close" not in next(r for r in await b.call("list") if r["session"]==task)["actions"]
        await b.call("close",task,error="BUSY")
        q=snap["pending"][0]
        assert q["kind"]=="question"
        assert (await b.call("resolve",task,q["request"],"answer","--answer","Project","--id","yes"))["state"]=="submitted"
        await b.until(task,lambda v:not v["active_turn"] and "MOCKREPLY8" in str(v))
        assert model.answered
        await b.call("send",task,"PCAGAIN","--id","follow")
        follow=await b.until(task,lambda v:not v["active_turn"] and "MOCKREPLY9" in str(v))
        assert follow["engine_settings"]["effort"]==model.efforts[-1]=="medium"
        assert model.inputs[-1]==["FROMPHONE","PCAGAIN"],model.inputs
        assert tui.returncode is None
        assert (await remote("control",key,"observe","--id","observe-again"))["state"]=="accepted"
        position=len(screen)
        os.write(master,b"PCAGAIN")
        await asyncio.sleep(.35)
        os.write(master,b"\r")
        q=(await b.until(key,lambda v:v.get("pending")))["pending"][0]
        await wait_for(lambda:b"Pick a scope" in screen[position:])
        await asyncio.sleep(1.2)
        os.write(master,b"\x1b[B")
        await asyncio.sleep(.3)
        os.write(master,b"\r")
        await wait_for(lambda:b"MOCKREPLY11" in screen)
        await b.until(key,lambda v:not v.get("pending"))
        late=await remote("resolve",key,q["request"],"answer","--answer","Other","--id","late")
        assert late["detail"]=="STALE_REQUEST",late
        model.approval_once = True
        await asyncio.sleep(.4)
        os.write(master,b"PCAGAIN")
        await asyncio.sleep(.35)
        os.write(master,b"\r")
        q=(await b.until(key,lambda v:v.get("pending")))["pending"][0]
        assert q["kind"]=="approval" and "BRIDGE_TEST" in str(q)
        choices=q.get("decisions",["approve","deny"])
        assert "approve" in choices and ({"deny","cancel"} & set(choices)), choices
        decline="deny" if "deny" in choices else "cancel"
        if decline=="cancel":
            # A non-interrupting refusal was not offered. Do not silently
            # upgrade an older client's refusal into an interruption.
            invalid=await remote("resolve",key,q["request"],"deny","--id","not-offered")
            assert invalid["detail"]=="BAD_DECISION",invalid
            assert (await b.call("history",key))["pending"][0]["request"]==q["request"]
        reply=await remote("resolve",key,q["request"],decline,"--id","no")
        assert reply["state"]=="submitted",reply
        if decline=="cancel":
            await b.until(key,lambda v:not v.get("pending") and not v["active_turn"])
            assert len(model.inputs)==12, "cancel should not auto-continue"
            os.write(master,b"PCAGAIN")
            await asyncio.sleep(.35)
            os.write(master,b"\r")
        await wait_for(lambda:b"MOCKREPLY13" in screen)
        assert tui.returncode is None
        passed("DEC03/codex DEC04/codex")
        before=await b.call("history",task)
        rename=("control",task,"rename","--argument","Independent","--id","rename-new")
        receipt=await b.call(*rename)
        assert receipt["state"]=="accepted" and await b.call(*rename)==receipt,receipt
        renamed=await b.call("history",task)
        assert renamed.get("name")=="Independent" and not renamed["active_turn"]
        for field in ("events","reply_at","stop_reason","engine_settings"):
            assert renamed.get(field)==before.get(field),field
        await b.call("send",task,"PCAGAIN","--id","managed-turn")
        await asyncio.wait_for(model.started[14].wait(),8)
        token=(await b.call("history",task))["active_turn"]
        async def turn_start():
            return next(r for r in await b.call("list") if r["session"]==task).get("turn_started_at")
        started=await turn_start()
        assert (await b.call("steer",task,"old","STEERPHONE","--id","wrong-turn"))["detail"]=="STALE_TURN"
        result=await b.call("steer",task,token,"STEERPHONE","--id","steer-managed")
        assert result["state"]=="accepted",result
        assert started and await turn_start()==started
        model.release[14].set()
        await b.until(task,lambda s:not s["active_turn"] and "MOCKREPLY15" in str(s))
        assert await turn_start() is None
        assert model.inputs[-1][-1]=="STEERPHONE"
        logs=await b.call("library","--project",str(project))
        assert logs["total"]>=2,logs
        original=next(row for row in logs["items"] if row["session"]==original_log)
        assert original["title"]=="Bridge lab"
        # A connected row replaces its log in the UI. Pins and forks must agree across both handles.
        assert (await b.call("pin",key,"--pinned","true"))["pinned"]
        assert next(r for r in await b.call("list") if r["session"]==key)["pinned"]
        assert (await b.call("library"))["items"][0]["session"]==original["session"]
        assert not (await b.call("pin",original["session"],"--pinned","false"))["pinned"]
        fork=("create","--harness","codex","--fork",key,"--model",TARGET,"--effort","medium","--id","branch")
        branch=await b.call(*fork)
        clone=branch["session"]
        assert branch["thread_ref"]!=original["thread_ref"] and (await b.call(*fork))["session"]==clone
        initial=await b.call("history",clone)
        frame=await b.call("stream",clone)
        assert "PCFIRST" in str(initial) and len(model.inputs)==15 and not frame["parts"]
        await b.call("send",clone,"FROMPHONE","--id","fork-send")
        await b.until(clone,lambda s:not s["active_turn"] and "MOCKREPLY16" in str(s))
        for settings in (initial["engine_settings"],frame):
            assert (settings["model"],settings["effort"])==(TARGET,"medium")==(model.models[-1],model.efforts[-1])
        assert model.inputs[-1][0]=="PCFIRST" and model.inputs[-1][-1]=="FROMPHONE"
        assert "MOCKREPLY16" not in str(await b.call("history",key))
        passed("TASK01/codex TASK03/codex")
        note_name="文"*83+"ab.txt"  # 255 UTF-8 bytes, including the extension.
        for session,n,call,reviewer in [(key,17,remote,"auto_review"),(task,18,b.call,"user")]:
            image="iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR4nGPgMnKjKWIYtWDUglELRi0YtWDUglELRi0YtWDUglELhooFAFTQCB+hW5EAAAAAAElFTkSuQmCC"
            first=await call("upload",session,"sample.png",image[:40])
            assert first["offset"]==30 and not first["finished"]
            rest=("upload",session,"sample.png",image[40:],"--token",first["token"],"--finish")
            await call(*rest,error="BAD_ATTACHMENT")
            photo=await call(*rest,"--offset","30")
            await call(*rest,"--offset","30",error="BAD_ATTACHMENT")
            await call("upload",session,"x"+note_name,"YQ==","--finish",error="BAD_ATTACHMENT")
            note=await call("upload",session,note_name,"RklMRV9TRU5USU5FTA==","--finish")
            send=("send",session,"FROMPHONE","--id",f"stream-{n}","--reviewer" if n==17 else "--permission",reviewer,
                  "--attachment",photo["token"],"--attachment",note["token"])
            start=await call(*send)
            assert (await call(*send))["state"]==start["state"]
            assert start["state"] in ["accepted","submitted"],start
            try:
                frame=await call("stream",session)
                async with asyncio.timeout(10):
                    while "MOCKREPLY"+str(n) not in str(frame):
                        frame=await call("stream",session,"--since",frame["cursor"])
                assert model.media[n]==(True,True),model.media
                if n==18:
                    stable=await call("watch",session,"--settled")
                    assert "MOCKREPLY18" not in str(stable["snapshot"])
                assert frame["parts"][0]["role"]=="assistant",frame
                assert frame.get("reviewer") in ({"auto_review","guardian_subagent"} if n==17 else {"user"}),frame
            finally:
                model.chunks[n].set()
            await b.until(session,lambda s:not s["active_turn"] and "MOCKREPLY"+str(n) in str(s))
            view=await call("history",session)
            # Both the original CLI and managed stdio must correlate the
            # live reply with the same assistant item after completion.
            reply=next(e for e in reversed(view["events"]) if "MOCKREPLY"+str(n) in e.get("text",""))
            part=frame["parts"][0]
            assert part["message_ref"].startswith("message-") and reply.get("message_ref")==part["message_ref"],(reply,part)
            event=next(e for e in reversed(view["events"]) if e.get("attachments"))
            assert event["text"]=="FROMPHONE" and [f["name"] for f in event["attachments"]]==["sample.png",note_name],event
            assert image not in str(view) and "FILE_SENTINEL" not in str(view)
            for f,expected in zip(event["attachments"],[image,"RklMRV9TRU5USU5FTA=="]):
                part=await call("attachment",session,f["id"])
                assert part["data"]==expected and part["next"] is None
            if n==17:
                await b.call("attachment",clone,event["attachments"][0]["id"],error="DENIED")
        assert (await remote("control",key,"detach","--id","refresh-reviewer"))["state"]=="accepted"
        actual=await remote("stream",key)
        print("routing on rejoin",actual.get("reviewer"),flush=True)
        assert actual["reviewer"] in {"auto_review","guardian_subagent"}
        passed("LIVE04/codex DEC05/codex")
        # Parent continued after the branch. A cold history read must respect the fork boundary.
        await b.call("close",clone)
        logs=await b.call("library","--project",str(project))
        fork_log=next(row for row in logs["items"] if row["thread_ref"]==branch["thread_ref"])
        inherited=str(await b.call("transcript",fork_log["session"]))
        assert "PCFIRST" in inherited and "MOCKREPLY16" in inherited and "MOCKREPLY17" not in inherited
        transcript=await b.call("transcript",original["session"])
        restored=next(e for e in reversed(transcript["events"]) if e.get("attachments"))
        assert [f["name"] for f in restored["attachments"]]==["sample.png",note_name],restored
        assert (await b.call("attachment",original["session"],restored["attachments"][0]["id"]))["data"]==image
        displayed=transcript["engine_settings"]
        assert displayed["model"]==actual["model"]==TARGET,displayed
        assert displayed["reviewer"] in {"auto_review","guardian_subagent"}
        linked=await b.call("create","--resume",original["session"],"--id","live-link")
        assert linked["session"]==key and len(model.inputs)==18
        ref=next(r["thread_ref"] for r in await b.call("list") if r["session"]==task)
        prior=next(r for r in logs["items"] if r["thread_ref"]==ref)
        displayed=(await b.call("transcript",prior["session"]))["engine_settings"]
        assert (displayed["model"],displayed["effort"],displayed["reviewer"])==(TARGET,"medium","user"),displayed
        closed=await b.call("close",task)
        assert closed["closed"] and closed["history"]["session"]==prior["session"]
        active={r["session"] for r in await b.call("list")}
        assert key in active and task not in active and tui.returncode is None
        attached=await b.call("create","--resume",prior["session"],"--id","resume-1")
        resumed=attached["session"]
        assert len(model.inputs)==18 and attached["thread_ref"]==ref
        assert (await b.call("create","--resume",prior["session"],"--id","resume-2"))["session"]==resumed
        assert "MOCKREPLY18" in str(await b.call("history",resumed))
        # A separate writer can retain an idle rollout even when the shared daemon
        # does not list it. Exercise the real fork with exclusive ownership held.
        home=Path(env["CODEX_HOME"])
        rollout=next(f for f in (home/"sessions").rglob("*.jsonl") if "MOCKREPLY18" in f.read_text())
        native=json.loads(rollout.read_text().splitlines()[0])["payload"]["id"]
        async with external_writer(env,project,native) as continue_elsewhere:
            busy=next(r for r in await b.call("list") if r["session"]==resumed)
            assert busy["readonly_reason"]=="WRITER_BUSY" and "send" not in busy["actions"]
            assert (await b.call("create","--resume",prior["session"],"--id","held-link"))["detail"]=="WRITER_BUSY"
            assert (await b.call("send",resumed,"UNSENT","--id","held-send"))["detail"]=="WRITER_BUSY"
            branch=await b.call("create","--harness","codex","--fork",resumed,"--id","held-fork")
            assert branch["thread_ref"]!=ref and len(model.inputs)==18
            forked=await b.call("history",branch["session"])
            assert "MOCKREPLY18" in str(forked) and "UNSENT" not in str(forked)
            inherited=next(e for e in forked["events"] if e.get("attachments"))
            assert [f["name"] for f in inherited["attachments"]]==["sample.png",note_name]
            assert "_media_scope" not in str(forked)
            assert (await b.call("transcript",prior["session"]))["writer_busy"]
            await continue_elsewhere()
        assert not (await b.call("transcript",prior["session"]))["writer_busy"]
        # Reuse the original binding without losing an intervening native turn.
        again=await b.call("create","--resume",prior["session"],"--id","resume-after-cli")
        assert again["session"]==resumed and again["title"]=="来自原生端",again
        assert "MOCKREPLY19" in str(await b.call("history",resumed))
        assert (await b.call("send",resumed,"FROMPHONE","--id","resume-msg"))["state"]=="submitted"
        latest=await b.until(resumed,lambda s:not s["active_turn"] and "MOCKREPLY20" in str(s))
        assert str(latest["events"]).count("MOCKREPLY19")==1 and latest["name"]=="来自原生端"
        assert model.inputs[-1]==model.inputs[-2]+["FROMPHONE"],model.inputs[-2:]
        assert tui.returncode is None
        observed=await b.call("stream",resumed)
        assert model.models[-1]==displayed["model"]==observed["model"]
        assert (observed["effort"],observed["reviewer"])==("medium","user"),observed
        await remote("create","--harness","codex","--fork",key,"--id","unauthorized",error="DENIED")
        await b.call("grant",peer,"--workspace","--write")
        new = await b.call("create","--harness","codex","--id","fresh-live")
        assert "fork" not in new["actions"]
        for source in (new["session"], key):
            await branch_while_active(b,model,source,remote)
        assert tui.returncode is None
        passed("RES01/codex RES02/codex FORK01/codex")
        await async_question(b,env,model,remote)
        passed("DEC06/codex")
        await recover_turn(b,model,key,remote)
        passed("REC01/codex")
        await permission_roundtrip(b,model,peer,remote,[key,new["session"]])
        passed("POL08/codex")
        await managed_controls(b,model,new["session"])
        await shared_review(b,model,key)
        await attachment_labels(b,model,key,original["session"],image,peer,remote)
        passed("FILE02/codex")
        last_name=(await b.call("history",key))["name"]
        assert last_name.startswith("Live ")
    # Neither a live TUI nor an in-memory Bridge name cache is required.
    await stop_child(tui)
    async with Bridge(env, project, project.parent / "reopened") as b:
        archived=(await b.call("library","--query",last_name))["items"]
        # A fork may contain its parent's name. Compare by native identity.
        source=[r for r in archived if r["thread_ref"]==original["thread_ref"]]
        assert [(r["session"],r["title"]) for r in source]==[(original_log,last_name)], (
            last_name,original_log,[(r["session"],r["title"]) for r in archived])
        assert (await b.call("transcript",original_log))["name"]==last_name
    passed("NAME01/codex")
    passed("ENG01/codex ENG02/codex ENG03/codex CX01 CX02 MOD02 MOD03 SEND01/codex SEND02/codex")


async def attachment_labels(b,model,key,archive,image,peer,remote):
    # The same bytes can have different text filenames. A caption can also
    # look like the legacy attachment header, even beside a genuine image.
    caption = "附件 例子.txt\n这是正文"
    long = "a"*4096
    cases = [("one.txt","YWJj",""),("two.txt","YWJj","  "),("三个.png",image,caption),
             ("four.png",image,long+"4"),("five.png",image,long+"5"),
             ("six.png",image,"# AGENTS.md instructions for sample\n普通用户正文"),
             ("seven.png",image,"# AGENTS.md instructions for sample\r\n普通用户正文")]
    for name, data, text in cases:
        file = await b.call("upload",key,name,data,"--finish")
        n = len(model.inputs)+1
        sent = await b.call("send",key,text,"--id",f"file-{n}","--attachment",file["token"])
        assert sent["state"]=="accepted",(name,sent["state"],sent.get("detail"))
        current = await b.until(key,lambda s:not s["active_turn"] and f"MOCKREPLY{n}" in str(s))
    await b.call("grant",peer,key)
    limited = await remote("history",key)
    for page in [current,await b.call("transcript",archive),limited]:
        users = [e for e in page["events"] if e.get("role")=="user"][-len(cases):]
        assert len(users)==len(cases)
        for e,(name,_,text) in zip(users,cases):
            assert [f["name"] for f in e.get("attachments",[])]==[name]
            assert e["text"]==(text[:4096] if page is limited else text).replace("\r","").strip()
            assert "_caption_hash" not in e and "_requires_label" not in e
        assert users[0]["attachments"][0]["id"] == users[1]["attachments"][0]["id"]


async def managed_controls(b,model,key):
    # Inline review has a different completion ID from its running turn.
    for interrupt in (True,False):
        n=len(model.inputs)+1
        model.review_at.add(n)
        if interrupt:
            model.pause(n)
        op=("control",key,"review","--id",f"review-{n}")
        start=await b.call(*op)
        assert start["state"]=="submitted" and await b.call(*op)==start
        try:
            if interrupt:
                await asyncio.wait_for(model.started[n].wait(),8)
                stop=await b.call("interrupt",key,start["marker"],"--id","stop-review")
                assert stop["state"]=="submitted",stop
            end=await b.until(key,lambda s:not s["active_turn"])
            assert end["stop_reason"]==("interrupted" if interrupt else "completed"),end["stop_reason"]
            assert len(model.inputs)==n
        finally:
            if interrupt:
                model.release[n].set()
    assert (await b.call("control",key,"compact","--id","compact"))["state"]=="submitted"
    end=await b.until(key,lambda s:not s["active_turn"])
    assert end["stop_reason"]=="completed"
    assert sum(e.get("text")=="已压缩上下文" for e in end["events"])==1


async def shared_review(b,model,key):
    async def wait_idle(action):
        # thread/turns/list can finish before thread/read reports idle.
        # Wait for the live session before submitting each command once.
        async with asyncio.timeout(8):
            while True:
                row=next(r for r in await b.call("list") if r["session"]==key)
                if row["state"]=="idle":
                    assert action in row["actions"],action
                    return
                assert row["state"]=="active",(action,row["state"])
                await asyncio.sleep(.05)

    # 0.177.4 can keep resume active even after the review has finished.
    for interrupt in (False,True):
        await wait_idle("review")
        previous=(await b.call("history",key))["last_turn"]["id"]
        n=len(model.inputs)+1
        model.review_at.add(n)
        model.pause(n)
        try:
            op=("control",key,"review","--id",f"shared-review-{n}")
            receipt=await b.call(*op)
            assert receipt["state"]=="accepted",(n,receipt["state"],receipt.get("detail"))
            assert await b.call(*op)==receipt,("review replay",n)
            await asyncio.wait_for(model.started[n].wait(),8)
            running=await b.until(key,lambda s:s["active_turn"])
            blocked=await b.call("send",key,"STALEINPUT","--id",f"during-review-{n}")
            assert blocked["detail"]=="BUSY" and len(model.inputs)==n
            if interrupt:
                stop=await b.call("interrupt",key,running["active_turn"],"--id","stop-shared-review")
                assert stop["state"]=="accepted",stop
            else:
                model.release[n].set()
            # An idle review worker can precede the final root turn. A stop
            # must finish without letting the model complete normally.
            expected="interrupted" if interrupt else "completed"
            def finished(s):
                last=s.get("last_turn") or {}
                return (not s["active_turn"] and last.get("status")==expected
                        and last.get("id") not in (None,previous,running["active_turn"]))
            await b.until(key,finished)
        finally:
            model.release[n].set()
        await wait_idle("send")
        op=("send",key,"FROMQUEUE","--id",f"after-review-{n}")
        sent=await b.call(*op)
        assert sent["state"]=="accepted",(n,sent["state"],sent.get("detail"))
        assert await b.call(*op)==sent,("send replay",n)
        await b.until(key,lambda s:not s["active_turn"] and f"MOCKREPLY{n+1}" in str(s)
                      and s.get("last_turn")=={"id":sent["detail"],"status":"completed"})
        assert len(model.inputs)==n+1 and model.inputs[-1][-1]=="FROMQUEUE"


async def recover_turn(b,model,key,remote):
    # A real failed turn leaves the loaded thread in systemError.
    model.fail_once=True
    start=await remote("send",key,"Fail this turn","--id","fail-once")
    assert start["state"] in ("accepted","submitted"),start
    live=key.startswith("codex-")
    def failed(view):
        return view.get("last_turn",{}).get("status")=="failed" if live else view.get("stop_reason")=="failed"
    await b.until(key,lambda v: not v["active_turn"] and failed(v))
    row=next(r for r in await remote("list") if r["session"]==key)
    assert row["state"]=="idle" and "send" in row["actions"] and "interrupt" not in row["actions"],row
    n=len(model.inputs)+1
    result=await remote("send",key,"PCAGAIN","--id","recover-once")
    assert result["state"] in ("accepted","submitted"),result
    await b.until(key,lambda v:not v["active_turn"] and f"MOCKREPLY{n}" in str(v))
    assert len(model.inputs)==n and model.inputs[-1][-1]=="PCAGAIN"


async def permission_roundtrip(b,model,peer,remote,sessions,*,workspace="workspaceWrite"):
    # Read native settings after an actual turn, never infer success from the receipt.
    await b.call("grant",peer,"--machine","--write","--decide")
    async def denied():
        await remote("send",sessions[0],"unsent","--permission","full_access","--id","no-sandbox-"+workspace,error="DENIED")
    await denied()
    await b.call("scope",peer,"--workspace","--decide","--sandbox")
    for i,key in enumerate(sessions):
        assert "permission" in next(r["actions"] for r in await remote("list") if r["session"]==key)
        for mode,sandbox,approval in [("full_access","dangerFullAccess","never"),("user",workspace,"on-request")]:
            await remote("stream",key)
            n=len(model.inputs)+1
            sent=await remote("send",key,"FROMPHONE","--permission",mode,"--id",f"preset-{workspace}-{i}-{mode}")
            assert sent["state"] in ("submitted","accepted"),sent
            history=await b.until(key,lambda v:not v["active_turn"] and f"MOCKREPLY{n}" in str(v))
            frame=await remote("stream",key)
            for actual in (frame,history.get("engine_settings",frame)):
                assert (actual.get("sandbox"),actual.get("approval_policy"))==(sandbox,approval),actual
            assert len(model.inputs)==n
    await b.call("scope",peer,"--workspace","--decide")
    await denied()


def check_request_coverage(path):
    # Newly introduced server requests need an explicit forwarding or refusal
    # decision in native_interactions_round_trip, even when old flows still pass.
    methods = {method for entry in json.loads(path.read_text())["oneOf"]
               for method in entry["properties"]["method"]["enum"]}
    interactive = {"item/commandExecution/requestApproval", "item/fileChange/requestApproval",
                   "item/tool/requestUserInput", "item/permissions/requestApproval",
                   "mcpServer/elicitation/request", "applyPatchApproval", "execCommandApproval"}
    local_only = {"item/tool/call", "account/chatgptAuthTokens/refresh", "attestation/generate"}
    changed = methods ^ (interactive | local_only)
    check(not changed, f"Review Codex request coverage and native decision tests: {sorted(changed)}")


async def async_question(b,env,model,remote):
    # Ask the actual CLI to emit a non-blocking question. No account catalog,
    # recorded prompts or private models are needed for the capability flag.
    home=Path(env["CODEX_HOME"])
    catalog=home/"test-models.json"
    catalog.write_text(json.dumps({"models":[dict(slug=BASE,display_name="Lab",description="Fixture",
        default_reasoning_level="medium",supported_reasoning_levels=[dict(effort="medium",description="Lab")],
        shell_type="unified_exec",visibility="list",supported_in_api=True,priority=1,base_instructions="Test",
        supports_reasoning_summaries=False,support_verbosity=False,truncation_policy=dict(mode="tokens",limit=10000),
        context_window=128000,experimental_supported_tools=["request_user_input_async"],input_modalities=["text"])]}))
    config=home/"config.toml"
    config.write_text(f"model_catalog_json = {json.dumps(str(catalog))}\n"+config.read_text())
    model.ask_at.clear()
    model.async_at=len(model.inputs)+1
    session=(await b.call("create","--harness","codex","--id","followup-task"))["session"]
    receipt=await b.call("send",session,"FROMPHONE","--id","followup-q")
    assert receipt["state"]=="submitted",receipt
    await b.until(session,lambda s:not s["active_turn"])
    def check_card(view):
        q,=[e["followup"] for e in view["events"] if "followup" in e]
        assert not view.get("pending") and q["questions"]==[{"question":"Choose a scope?",
              "options":[{"label":s} for s in ("Project","Home","Account")]}]
    check_card(await remote("history",session))
    assert (await remote("send",session,"PCAGAIN","--id","followup-a"))["state"]=="submitted"
    await b.until(session,lambda s:not s["active_turn"])
    assert model.inputs[-1][-1]=="PCAGAIN"
    log=(await b.call("close",session))["history"]["session"]
    check_card(await remote("transcript",log))


def isolated_children(home):
    # A detached updater changes process group and can outlive "daemon stop".
    # Only consider children adopted by this fixture, never a system-wide name match.
    ids = set()
    for file in Path("/proc/self/task").glob("*/children"):
        try:
            ids.update(map(int, file.read_text().split()))
        except FileNotFoundError:
            pass
    for pid in ids:
        p = Path("/proc") / str(pid)
        try:
            if os.waitpid(pid, os.WNOHANG)[0]:
                continue
            with_pid = os.pidfd_open(pid)
        except (ChildProcessError, ProcessLookupError):
            continue
        try:
            try:
                path = (p / "exe").readlink()
                if p.stat().st_uid != os.getuid():
                    continue
                if not path.is_relative_to(home) and b"CODEX_HOME=" + os.fsencode(home) not in (p / "environ").read_bytes().split(b"\0"):
                    continue
            except (FileNotFoundError, ProcessLookupError):
                continue
            yield with_pid
        finally:
            os.close(with_pid)


async def reap_fixture(home):
    # The parent may itself have children. Recheck after reparenting, including on failure.
    quiet = 0
    for attempt in range(60):
        quiet += 1
        for pidfd in isolated_children(home):
            quiet = 0
            try:
                signal.pidfd_send_signal(pidfd, signal.SIGTERM if attempt < 30 else signal.SIGKILL)
            except ProcessLookupError:
                pass
        if quiet >= 3:
            print("隔离测试后台进程已回收")
            return
        await asyncio.sleep(.05)
    raise RuntimeError("test-owned process survived teardown")


async def reap_macos(home):
    # macOS has no prctl or pidfds. Match the exact executable under this
    # freshly created temporary package root, and recheck the path before signaling.
    lib=ctypes.CDLL("/usr/lib/libproc.dylib")
    def executable(pid):
        buf=ctypes.create_string_buffer(4096)
        if lib.proc_pidpath(pid,buf,len(buf))<=0:
            return None
        return Path(os.fsdecode(buf.value))
    def owned(pid):
        binary=executable(pid)
        return binary is not None and binary.name=="codex" and binary.is_relative_to(home/"packages"/"app-server-daemon")
    check(executable(os.getpid()) is not None,"cannot inspect macOS executable paths")
    quiet=0
    for attempt in range(30):
        proc=await asyncio.create_subprocess_exec("/bin/ps","-x","-U",str(os.getuid()),"-o","pid=",stdout=asyncio.subprocess.PIPE)
        try:
            lines,_=await asyncio.wait_for(proc.communicate(),3)
        finally:
            await stop_child(proc)
        check(proc.returncode==0,"cannot inspect fixture teardown")
        children=[pid for pid in map(int,lines.split()) if owned(pid)]
        quiet=0 if children else quiet+1
        if quiet>=3:
            return
        for pid in children:
            try:
                if owned(pid):
                    os.kill(pid,signal.SIGTERM if attempt<20 else signal.SIGKILL)
            except ProcessLookupError:
                pass
        await asyncio.sleep(.1)
    raise RuntimeError("test-owned macOS package survived teardown")


async def run(root, scenario=None):
    # Standalone test runner, also used by the Android emulator and macOS gates.
    root = root.resolve()
    check(root.name.startswith("cx-") and not any(root.iterdir()), "expected a fresh test root")
    if sys.platform=="linux":
        check(Path(f"/proc/self/task/{os.getpid()}/children").is_file(), "cannot inspect adopted children")
        subreaper = 36  # Linux PR_SET_CHILD_SUBREAPER
        check(ctypes.CDLL(None).prctl(subreaper, 1, 0, 0, 0) == 0, "cannot track detached children")
    else:
        check(sys.platform=="darwin","no fixture teardown on this platform")
    loop = asyncio.get_running_loop()
    task = asyncio.create_task(experiment(root, scenario or exercise))
    loop.add_signal_handler(signal.SIGTERM, task.cancel)
    try:
        # Reserve teardown time before the outer CI process timeout.
        await asyncio.wait_for(task, 140 if scenario is None else 420)
    finally:
        reap = reap_fixture if sys.platform=="linux" else reap_macos
        try:
            await reap(root / "home" / ".codex")
        finally:
            loop.remove_signal_handler(signal.SIGTERM)


async def experiment(root, exercise):
    exe = shutil.which("codex")
    check(exe, "请先安装 Codex CLI")
    home, project, tmp = root / "home", root / "project", root / "tmp"
    codex_home = home / ".codex"
    for path in (codex_home, project, tmp):
        path.mkdir(mode=0o700, parents=True)
    socket_path = codex_home / "app-server-control" / "app-server-control.sock"
    env = {
        "HOME": str(home), "CODEX_HOME": str(codex_home), "PATH": os.environ["PATH"],
        "XDG_CONFIG_HOME": str(home / ".config"), "XDG_DATA_HOME": str(home / ".local"),
        "XDG_CACHE_HOME": str(home / ".cache"), "TMPDIR": str(tmp),
        "TERM": "xterm-256color", "LANG": "C.UTF-8", "USER": "tester",
    }
    children = []

    async def spawn(*args, terminal=None, binary=exe):
        dest = terminal if terminal is not None else asyncio.subprocess.PIPE
        process = await asyncio.create_subprocess_exec(
            binary, *args, cwd=project, env=env, start_new_session=True,
            stdin=terminal if terminal is not None else asyncio.subprocess.DEVNULL,
            stdout=dest, stderr=dest)
        children.append(process)
        return process

    model = MockModel()
    model.pause(1)
    app = web.Application()
    app.router.add_post("/v1/responses", model.respond)
    runner = web.AppRunner(app)
    await runner.setup()
    await web.TCPSite(runner, "127.0.0.1", 0).start()
    port = runner.addresses[0][1]
    (codex_home / "config.toml").write_text(f'''model = "{BASE}"
model_provider = "localmock"
check_for_update_on_startup = false
sandbox_mode = "read-only"
approval_policy = "{'never' if TOOL or INTERRUPT else 'on-request'}"
[features]
default_mode_request_user_input = true
plugins = false
remote_plugin = false
[analytics]
enabled = false
[model_providers.localmock]
name = "Local mock"
base_url = "http://127.0.0.1:{port}/v1"
wire_api = "responses"
requires_openai_auth = false
[projects."{project}"]
trust_level = "trusted"
''')
    if TOOL:
        with (codex_home / "config.toml").open("a") as config:
            config.write(f"""
[mcp_servers.lab]
command = {json.dumps(sys.executable)}
args = {json.dumps([str(Path(__file__).resolve().with_name("echo_mcp.py")),str(root/"calls.txt")])}
required = true
""")
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 38, 124, 0, 0))
    loop = asyncio.get_running_loop()
    screen = bytearray()

    def read_screen():
        try:
            data = os.read(master, 32768)
            screen.extend(data)
            for question, answer in ((b"\x1b[6n", b"\x1b[1;1R"), (b"\x1b[c", b"\x1b[?1;2c"),
                                     (b"\x1b[?u", b"\x1b[?0u")):
                if question in data:
                    os.write(master, answer)
        except OSError:
            loop.remove_reader(master)

    loop.add_reader(master, read_screen)
    try:
        if not TOOL and not INTERRUPT:
            schema = root / "protocol"
            generate = await spawn("app-server", "generate-json-schema", "--out", str(schema),
                                   binary=os.environ[SERVER_ENV[SERVER]] if SERVER else exe)
            _, stderr = await asyncio.wait_for(generate.communicate(), 15)
            check(generate.returncode == 0, f"Cannot inspect Codex requests {stderr!r}")
            check_request_coverage(schema / "ServerRequest.json")
        if SERVER:
            starter = await spawn("app-server", "daemon", "start",
                                  binary=os.environ[SERVER_ENV[SERVER]])
            stdout, stderr = await asyncio.wait_for(starter.communicate(), COLD_START_SECONDS)
            check(starter.returncode == 0, f"临时服务启动失败 {stderr!r}")
        tui = await spawn("PCFIRST", terminal=slave)
        os.close(slave)
        await wait_for(lambda: model.started[1].is_set() or tui.returncode is not None, COLD_START_SECONDS)
        if not model.started[1].is_set():
            check(b"no complete local package" not in screen,
                  "Codex needs the full codex-package distribution to start the shared server")
            raise RuntimeError(f"Codex exited before the first model request ({tui.returncode})")
        check(socket_path.is_socket(), "没有发现本次隔离实验的共享服务")
        version = await spawn("app-server", "daemon", "version")
        stdout, stderr = await asyncio.wait_for(version.communicate(), 12)
        check(version.returncode == 0, f"读取临时服务版本失败 {stderr!r}")
        versions = json.loads(stdout)
        check(versions["cliVersion"] == BASELINE and versions["appServerVersion"] == (SERVER or BASELINE),
              "没有复现指定的 CLI 与共享服务版本组合")
        await exercise(env, model, project, master, screen, tui)
    finally:
        for gate in [*model.release.values(),*model.chunks.values()]:
            gate.set()
        loop.remove_reader(master)
        os.close(master)
        try:
            # 只为本次全新临时 CODEX_HOME 请求关闭测试服务。
            if socket_path.is_socket():
                stop = await spawn("app-server", "daemon", "stop")
                stdout, stderr = await asyncio.wait_for(stop.communicate(), 12)
                check(stop.returncode == 0, f"临时服务关闭失败 {stderr!r}")
                print("临时服务", json.loads(stdout).get("status"))
        finally:
            for p in children:
                if p.returncode is None:
                    try:
                        os.killpg(p.pid, signal.SIGTERM)
                    except ProcessLookupError:
                        pass
                    try:
                        await asyncio.wait_for(p.wait(), 2)
                    except asyncio.TimeoutError:
                        p.kill()
                        await p.wait()
            await runner.cleanup()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(dir=os.environ.get("LAB_TMPDIR", "/tmp"), prefix="cx-") as temp:
        asyncio.run(run(Path(temp)))
