"""Run against a real process on local sockets and optionally a real agy handshake."""
from bridge import Bridge, fixture_path
from pathlib import Path
import asyncio
import base64
from moved import moved_claude
import json
import os
import sys
import tempfile


async def claude_contract(b,root,key):
    # A compatible CLI may drop one effort or add a model. Wrong ACKs and
    # incompatible settings must never receive a user payload.
    binary=root/"bin"/"claude"
    binary.write_text("""#!/usr/bin/env python3
import json,sys,uuid
from pathlib import Path
request=json.loads(sys.stdin.readline())
assert request["type"]=="control_request" and request["request"]["subtype"]=="initialize"
mode=Path("sdk-mode").read_text()
cid="wrong" if mode in ("mismatch","auth-mismatch") else request["request_id"]
sid=str(uuid.uuid4())
if mode=="startup-auth":
    print(json.dumps(dict(type="result",subtype="error_during_execution",is_error=True,
                          startup_failure_reason="org_signin_ended",errors=["private"])),flush=True)
    sys.exit()
if mode=="identity":
    print(json.dumps(dict(type="system",subtype="init",session_id="invalid")),flush=True)
elif mode=="resume":
    sid=Path("sdk-session").read_text()
    assert sys.argv[sys.argv.index("--resume")+1]==sid
elif mode!="recover":
    Path("sdk-session").write_text(sid)
    print(json.dumps(dict(type="system",subtype="init",session_id=sid,model="sonnet",permissionMode="plan")),flush=True)
choices=[dict(value="sonnet",supportsEffort=True,supportedEffortLevels=["low"]),
         dict(value="opus[1m]",supportedEffortLevels=["low","low","medium","high","xhigh","max"])]
result=dict(request_id=cid,subtype="success",response=dict(models=choices,account="private"))
if mode in ("auth","auth-mismatch","network"):
    reason="Cannot reach login server" if mode=="network" else "Not logged in · Please run /login"
    result=dict(request_id=cid,subtype="error",error=reason+" private")
print(json.dumps(dict(type="control_response",response=result)),flush=True)
if not sys.stdin.readline(): sys.exit()
if mode in ("identity","mismatch","narrow","auth","auth-mismatch","network"):
    Path("unexpected-turn").touch()
    sys.exit(1)
if mode=="recover":
    assert "--resume" not in sys.argv
    assert sys.argv[sys.argv.index("--model")+1]=="opus[1m]"
    assert sys.argv[sys.argv.index("--effort")+1]=="max"
    print(json.dumps(dict(type="system",subtype="init",session_id=sid,model="opus[1m]")),flush=True)
    print(json.dumps(dict(type="result",subtype="success",session_id=sid)),flush=True)
    sys.exit()
if mode=="changed":
    sid=str(uuid.uuid4())
if mode=="changed-control":
    print(json.dumps(dict(type="control_request",session_id=str(uuid.uuid4()),request_id="foreign",
                          request=dict(subtype="can_use_tool",tool_name="Read",input={}))),flush=True)
reply=dict(type="assistant",message=dict(model="sonnet",content="Synthetic reply"))
end=dict(type="result",subtype="success")
if mode!="early":
    reply["session_id"]=end["session_id"]=sid
if mode=="error":end["subtype"]="error_during_execution"
if mode=="late-auth":end.update(is_error=True,api_error_status=401,result="private")
if mode=="late-login":end.update(subtype="error_during_execution",is_error=True,errors=["Login required: private"])
if mode=="late-sdk":
    reply.update(error="authentication_failed",message=dict(content="private"))
    end.update(is_error=True)
if mode=="early":end["result"]="This is an example of Login required"
if mode=="future":end["subtype"]="future_result"
if mode=="malformed":end["is_error"]="false"
print(json.dumps(reply),flush=True)
print(json.dumps(end),flush=True)
""")
    binary.chmod(0o700)
    for case,reason in [("mismatch","CLAUDE_UNSUPPORTED_PROTOCOL"),
                        ("auth-mismatch","CLAUDE_UNSUPPORTED_PROTOCOL"),("network","CLAUDE_INIT_FAILED"),
                        ("auth","CLAUDE_AUTH_REQUIRED"),("startup-auth","CLAUDE_AUTH_REQUIRED"),
                        ("identity","STALE_BINDING"),("narrow","BAD_EFFORT")]:
        (root/"sdk-mode").write_text(case)
        op=("send",key,"never delivered","--id","sdk-"+case)
        receipt=await b.call(*op)
        assert (receipt["state"],receipt["detail"])==("rejected",reason),receipt
        assert await b.call(*op)==receipt==await b.call("status",op[-1])
        assert "private" not in str(receipt) and not (root/"unexpected-turn").exists()
    history=await b.call("history",key)
    assert not history["events"] and history["model_revision"] and history["model_choice_required"]
    assert not history.get("engine_settings")
    models=await b.call("models",key)
    reset,*choices=models["options"]
    assert reset["reset"] and reset["id"]=="default"
    assert choices==[dict(id="sonnet",efforts=["low"]),
                     dict(id="opus[1m]",efforts=["low","medium","high","xhigh","max"])]
    assert "private" not in str(models)
    (root/"sdk-mode").write_text("recover")
    op=("send",key,"recover","--model","opus[1m]","--effort","max","--id","sdk-recover")
    receipt=await b.call(*op)
    assert receipt["state"]=="submitted" and receipt==await b.call(*op),receipt
    for _ in range(100):
        history=await b.call("history",key)
        if not history.get("active_turn"):
            break
        await asyncio.sleep(.02)
    assert history["stop_reason"]=="completed" and not history.get("model_choice_required"),history
    assert history["settings"]["model"]=="opus[1m]"
    # A single early init can be the only session evidence. Neither a later
    # frame nor an approval request may move a turn onto another session.
    for case in ("early","changed","changed-control","error","late-auth","late-login","late-sdk","future","malformed"):
        (root/"sdk-mode").write_text(case)
        fresh=(await b.call("create","--harness","claude","--model","sonnet","--effort","low",
                            "--id","sdk-new-"+case))["session"]
        op=("send",fresh,"prompt","--id","sdk-"+case)
        receipt=await b.call(*op)
        assert receipt["state"]=="submitted" and await b.call(*op)==receipt
        page=await b.until(fresh,lambda s:not s.get("active_turn"))
        row=next(r for r in await b.call("list") if r["session"]==fresh)
        assert row["state"]=="idle" and row["thread_ref"] and "send" in row["actions"]
        assert page["engine_settings"]["permission_mode"]=="plan"
        assert page["stop_reason"]==("completed" if case=="early" else "failed"),page
        if case.startswith("late-"):
            assert "Claude Code 需要登录" in str(page) and "private" not in str(page),page
            assert await b.call("status",op[-1])==receipt
        assert bool(row.get("reply_at"))==(case=="early"),row
        if case.startswith("changed"):
            assert "Synthetic reply" not in str(page) and "会话编号不一致" in str(page)
        if case in ("early","changed"):
            (root/"sdk-mode").write_text("resume")
            await b.call("send",fresh,"continue","--id","sdk-continue-"+case)
            continued=await b.until(fresh,lambda s:not s.get("active_turn"))
            assert continued["stop_reason"]=="completed",continued
        await b.call("close",fresh)


async def reveal_file(b,root,session):
    # A real owner dispatch with a directory handler substituted on PATH.
    opener=root/"bin"/"xdg-open"
    opener.write_text("""#!/usr/bin/env python3
import json,sys
from pathlib import Path
with (Path.home()/"revealed").open("a") as out:
    print(json.dumps(sys.argv[1:]),file=out)
sys.exit(int((Path.home()/"fail-open").exists()))
""")
    opener.chmod(0o700)
    with tempfile.TemporaryDirectory(dir=root,prefix="工作区 ' & ") as directory:
        target=Path(directory)/"large.txt"
        with target.open("wb") as f:f.truncate(64*1024*1024+1)
        path=target.relative_to(root).as_posix()
        assert await b.call("reveal-file",path,"--session",session)=={"requested":True}
        # A desktop that supports selection gets one encoded URI, including
        # the filename. A missing service still uses the directory handler.
        bus=root/"bin"/"busctl"
        bus.write_text(opener.read_text().replace('"revealed"','"selected"').replace('"fail-open"','"no-service"'))
        bus.chmod(0o700)
        item=target.with_name("图 #1%?.txt")
        target.rename(item)
        path=item.relative_to(root).as_posix()
        assert await b.call("reveal-file",path,"--session",session)=={"requested":True}
        (root/"no-service").touch()
        (root/"fail-open").touch()
        request=dict(op="reveal_file",project=str(root),path=path)
        await b.call("action",stdin=json.dumps(request).encode(),error="FILE_MANAGER_UNAVAILABLE")
        from urllib.parse import unquote
        selected=[json.loads(s) for s in (root/"selected").read_text().splitlines()]
        service="org.freedesktop.FileManager1"
        assert len(selected)==2 and selected[0]==selected[1]
        assert selected[0][:-2]==["--user","call",service,"/"+service.replace(".","/"),service,"ShowItems","ass","1"]
        assert unquote(selected[0][-2])=="file://"+str(item) and selected[0][-1]==""
        assert "#" not in selected[0][-2] and "?" not in selected[0][-2]
        assert [json.loads(s) for s in (root/"revealed").read_text().splitlines()]==[[directory],[directory]]


async def workspace(b,root,session,other,peer,remote):
    # Exercise public owner, agent and paired phone transports using the same operations.
    actions=await b.call("actions")
    assert all(op in actions for op in ["catalog","pin","quota","create","resolve","pair_start","tool_detail","cancel","file_roots"])
    assert not {"grant","shutdown","address"} & actions.keys()
    catalog=await b.call("action",stdin=b'{"op":"catalog"}')
    assert catalog["defaults"]["harness"]=="codex"
    # No CLI must not leave a phantom managed conversation. Distinguish
    # missing from non-executable, and notice installation without a restart.
    cli=root/"bin"/"claude"
    before={row["session"] for row in await b.call("list")}
    for status,error in [("not_found","HARNESS_UNAVAILABLE"),("denied","HARNESS_DENIED")]:
        item=(await b.call("catalog"))["installations"]["claude"]
        assert item["status"]==status and not item["selected"] and "path" not in item
        op=("create","--harness","claude","--id","install-"+status)
        rejected=await b.call(*op)
        assert (rejected["state"],rejected["detail"])==("rejected",error),rejected
        assert rejected==await b.call("status",op[-1])==await b.call(*op)
        cli.write_text("#!/bin/sh\nexit 1\n")
    assert before=={row["session"] for row in await b.call("list")}
    cli.chmod(0o700)
    assert (await b.call("catalog"))["installations"]["claude"]["selected"]=="path"
    model,=catalog["harnesses"]["codex"]
    assert model["id"]=="gpt-5.5" and model["efforts"]==["low","medium","high","xhigh"]
    await remote("quota","codex",error="DENIED")
    await remote("library",error="DENIED")
    await remote("tool-detail",session,"x","--raw",error="DENIED")
    await remote("create","--id","make",error="DENIED")
    await b.call("send",other,"ask","--id","ask")
    q=(await b.until(other,lambda s:s.get("pending")))["pending"][0]["request"]
    # Both ACP processes use request 902. Stop one while the other remains actionable.
    await b.call("send",session,"stop-ask","--id","stop-ask")
    pending=await b.until(session,lambda s:s.get("pending"))
    request=pending["pending"][0]["request"]
    stop=("interrupt",session,pending["active_turn"],"--id","stop-pending")
    sent=await remote(*stop)
    assert sent["state"]=="submitted" and await remote(*stop)==sent
    late=await b.call("resolve",session,request,"approve","--id","after-interrupt")
    assert late["detail"]=="STALE_REQUEST"
    finished=await b.until(session,lambda s:not s["active_turn"])
    assert finished["stop_reason"]=="end_turn" and not finished.get("pending")
    assert (await b.call("history",other))["pending"][0]["request"]==q
    await remote("alerts",error="DENIED")
    await remote("send",session,"invalid","--id","auto","--reviewer","auto_review",error="DENIED")
    await remote("files",error="DENIED")
    folder=root/"manual"
    folder.mkdir()
    (folder/"readme.md").write_text("project preview")
    (folder/".env").write_text("hidden")
    (folder/"link").symlink_to(folder/"readme.md")
    (folder/"alias").symlink_to(folder,target_is_directory=True)
    await b.call("scope",peer,"--workspace","--files")
    assert (await remote("files","--folder","manual"))["items"]==[{"name":"readme.md","directory":False}]
    assert (await remote("read-file","manual/readme.md"))["text"]=="project preview"
    assert catalog["file_policy"]["reveal"] and "reveal" not in (await remote("catalog","--scope-only"))["file_policy"]
    await remote("reveal-file","manual/readme.md",error="DENIED")
    if sys.platform.startswith("linux"):
        await reveal_file(b,root,session)
    from bridge import file_chunks
    await file_chunks(remote,root)
    for path in ["manual/link","manual/.env","manual/alias/readme.md","../anything","/absolute","manual/../manual/readme.md"]:
        await remote("read-file",path,error="DENIED")
        await remote("file-chunk",path,error="DENIED")
        await b.call("reveal-file",path,error="DENIED")
    # An old project grant must not become a general filesystem selector.
    await remote("file-roots",error="DENIED")
    assert (await remote("read-file","manual/readme.md","--session",session))["text"]=="project preview"
    await remote("files","--project",str(root.parent),error="DENIED")
    await b.call("scope",peer,"--workspace","--files","--file-mode","custom",error="BAD_GRANT")
    (folder/".ssh").mkdir()
    await b.call("scope",peer,"--workspace","--files","--file-mode","custom","--file-root",str(folder/".ssh"),error="BAD_GRANT")
    await b.call("scope",peer,"--workspace","--files","--file-mode","custom","--file-root",str(folder)+"//.",
                 "--hidden-files","--preview-only")
    location,=(await remote("file-roots"))["roots"]
    assert location["path"]==str(folder)
    selector=("--root",location["id"])
    await remote("files","--session",session,error="DENIED")
    await remote("file-chunk","manual/readme.md",error="DENIED")
    (folder/".editorconfig").write_text("safe")
    (folder/"more.MD").write_bytes(b"x"*200000)
    assert {x["name"] for x in (await remote("files",*selector))["items"]}=={"readme.md",".editorconfig","more.MD"}
    page=await remote("files",*selector,"--query",".md","--sort","size")
    assert [x["name"] for x in page["items"]]==["more.MD","readme.md"] and page["items"][0]["size"]==200000
    # A recently updated file must win over alphabetical order within a second.
    for name,ms in [("more.MD",100),("readme.md",900)]:
        ns=(1_700_000_000_000+ms)*1_000_000
        os.utime(folder/name,ns=(ns,ns))
    newest=(await remote("files",*selector,"--query",".md","--sort","modified"))["items"]
    assert [x["name"] for x in newest]==["readme.md","more.MD"]
    assert newest[0]["modified"]-newest[1]["modified"]==800
    for name in [".env","link","../other","alias/readme.md"]:
        await remote("file-chunk",name,*selector,error="DENIED")
    part=await remote("file-chunk","more.MD",*selector)
    await b.call("scope",peer,"--workspace","--files","--file-mode","machine")
    await remote("file-chunk","more.MD",*selector,"--offset",str(part["next"]),"--version",part["version"],error="DENIED")
    volume=next(v for v in (await remote("file-roots"))["roots"] if v["volume"])
    assert volume["path"]=="/"
    path=(folder/"readme.md").relative_to("/").as_posix()
    assert (await remote("read-file",path,"--root",volume["id"]))["text"]=="project preview"
    await remote("read-file","../manual/readme.md","--session",session,error="DENIED")
    await remote("files","--root",volume["id"],"--folder","proc",error="DENIED")
    await b.call("scope",peer,"--workspace")
    await remote("files","--root",volume["id"],error="DENIED")
    await remote("read-file","manual/readme.md",error="DENIED")
    await remote("file-chunk","manual/readme.md",error="DENIED")
    print("PASS FILE01 POL07")
    assert not (await remote("history",other)).get("pending")
    answer=("resolve",other,q,"approve","--id","answer")
    await remote(*answer,error="DENIED")
    await b.call("scope",peer,"--workspace","--decide")
    assert (await remote("history",other))["pending"][0]["request"]==q
    assert (await remote("resolve",session,q,"approve","--id","wrong"))["detail"]=="STALE_REQUEST"
    assert (await remote(*answer))["state"]=="submitted"
    assert (await remote(*answer))["state"]=="submitted"
    assert (await b.call("resolve",other,q,"approve","--id","late"))["detail"]=="STALE_REQUEST"
    await b.until(other,lambda s:"allowed once" in str(s))
    await acp_question(b,remote,other)
    await acp_receipts(b,remote,root)
    await acp_options(b,remote,root)
    print("PASS DEC01 DEC02 ACT01")

    records=root/".codex"/"sessions"/"2026"/"01"/"01"
    records.mkdir(parents=True)
    native="10000000-0000-4000-8000-000000000001"
    def log(kind,**p):
        return json.dumps(dict(type=kind,payload=p),ensure_ascii=False)+"\n"
    output="本机"*13000+"END"
    data=log("session_meta",id=native,cwd=str(root))
    data+=log("event_msg",type="user_message",message="Find me")
    data+=log("response_item",type="function_call",call_id="z",name="read",arguments='{"secret":"PRIVATE"}')
    data+=log("response_item",type="function_call_output",call_id="z",output=output)
    path=records/"test.jsonl"
    path.write_text(data)
    (records/"symlink.jsonl").symlink_to(path)
    cfg=root/".claude"/"projects"/"other"
    cfg.mkdir(parents=True)
    elsewhere=root/"foreign"
    elsewhere.mkdir()
    (cfg/(native+".jsonl")).write_text(json.dumps(dict(sessionId=native,cwd=str(elsewhere),type="user",message={"content":[
        {"type":"text","text":"附件 note.txt\nnot-in-the-title"},{"type":"text","text":"Foreign"}]}))+"\n")
    archive=await remote("library")
    assert archive["total"]==2 and set(archive["projects"])=={str(root),str(elsewhere)},archive
    local=(await remote("library","--project",str(root),"--query","find"))["items"][0]
    foreign=(await remote("library","--project",str(elsewhere)))["items"][0]
    for query in (" Claude Code ",foreign["session"],"#"+foreign["session"].rsplit("-",1)[-1][:8]):
        matches=await remote("library","--query",query)
        assert [row["session"] for row in matches["items"]]==[foreign["session"]]
    assert not (await remote("library","--query","中"*256))["items"]
    await remote("library","--query","中"*257,error="BAD_INPUT")
    assert local["can_fork"] and not foreign["can_fork"]
    await remote("pin",foreign["session"],"--pinned","true",error="DENIED")
    assert await remote("pin",local["session"],"--pinned","true")=={"pinned":True}
    assert await b.call("pin",local["session"],"--pinned","true")=={"pinned":True}
    first=(await b.call("library","--sort","recent"))["items"][0]
    assert first["session"]==local["session"] and first["pinned"]
    assert await b.call("pin",local["session"],"--pinned","false")=={"pinned":False}
    assert not any(r["pinned"] for r in (await remote("library"))["items"])
    assert (await remote("create","--harness","claude","--fork",foreign["session"],"--id","wrong-fork"))["detail"]=="STALE_BINDING"
    assert foreign["can_resume"] and not foreign["same_project"] and local["same_project"]
    assert [r["title"] for r in (await remote("library","--sort","title"))["items"]]==["Find me","Foreign"]
    # Same native UUID in another engine. Only the Codex archive adopts the name.
    names=root/".codex"/"session_index.jsonl"
    def name_line(title):
        return json.dumps(dict(id=native,thread_name=title,updated_at="2026-01-01T00:00:00Z"))+"\n"
    names.write_text(name_line("old")+name_line("Zulu")+name_line(" ")+'{"id":')
    renamed=(await remote("library","--sort","title"))["items"]
    assert [r["title"] for r in renamed]==["Foreign","Zulu"]
    assert renamed[1]["session"]==local["session"] and renamed[1]["updated"]==local["updated"]
    assert (await remote("transcript",local["session"]))["name"]=="Zulu"
    names.unlink()
    assert (await remote("library","--query","find"))["items"][0]["title"]=="Find me"
    ordered=(await remote("library","--sort","oldest"))["items"]
    assert ordered[0]["updated"]<=ordered[1]["updated"]
    await remote("library","--sort","bad",error="BAD_INPUT")
    assert (await remote("create","--resume",foreign["session"],"--id","ext"))["detail"]=="DENIED"
    outside=await b.call("create","--resume",foreign["session"],"--id","owner-ext")
    assert outside["external"] and outside["project"]==str(elsewhere)
    assert "Foreign" in str(await b.call("history",outside["session"]))
    assert outside["session"] not in str(await remote("list"))
    await remote("history",outside["session"],error="DENIED")
    await remote("send",outside["session"],"blocked","--id","other-project",error="DENIED")
    # The original Claude client may append after an idle resume. The
    # managed reader follows only complete turns, including a last line
    # longer than the cheap 64 KiB library activity scan.
    bound=outside["session"]
    previous=await b.call("watch",bound)
    log_path=cfg/(native+".jsonl")
    answer="revised report "+"x"*70000
    def external(text,**fields):
        return json.dumps(dict(type="assistant",sessionId=native,cwd=str(elsewhere),
                        timestamp="2026-01-01T00:00:00Z",**fields,
                        message=dict(model="opus",content=text,stop_reason="end_turn")))
    with log_path.open("a") as f:
        print(external("side reply",isSidechain=True),file=f)
        f.write(external(answer))
    await b.call("create","--id","refresh-claude-partial","--resume","log-absent")
    assert (await b.call("history",bound))["events"]==previous["snapshot"]["events"]
    with log_path.open("a") as f:
        f.write("\n")
        print(json.dumps(dict(type="user",sessionId=native,message=dict(content="unfinished"))),file=f)
    await b.call("create","--id","refresh-claude-complete","--resume","log-absent")
    latest=(await b.call("watch",bound,"--since",previous["cursor"]))["snapshot"]
    assert [e.get("text") for e in latest["events"]]==["Foreign",answer]
    assert latest["engine_settings"]["model"]=="opus" and latest["reply_at"]==1767225600000
    assert next(row for row in await b.call("list") if row["session"]==bound)["reply_at"]==latest["reply_at"]
    await remote("history",bound,error="DENIED")
    await b.call("grant",peer,"--project",str(elsewhere),"--write","--files")
    await remote("files","--session",local["session"],error="DENIED")
    await remote("transcript",local["session"],error="DENIED")
    await remote("watch",local["session"],error="DENIED")
    await remote("outline",local["session"],error="DENIED")
    await remote("around",local["session"],"0"*64,error="DENIED")
    owner_tool=(await b.call("transcript",local["session"]))["events"][0]["id"]
    await remote("tool-detail",local["session"],owner_tool,"--raw",error="DENIED")
    assert "Foreign" in str(await remote("transcript",foreign["session"]))
    query,=(await remote("outline",foreign["session"],"--query","FOREIGN"))["items"]
    assert query["text"]=="Foreign"
    result=await remote("around",foreign["session"],query["target"])
    assert result["events"][result["index"]]["text"]=="Foreign"
    assert (await remote("create","--id","there","--resume",foreign["session"]))["session"]==outside["session"]
    assert [e.get("text") for e in (await remote("history",bound))["events"]]==["Foreign",answer]
    await b.call("grant",peer,session,"--write","--workspace")
    info=(await remote("catalog"))["installations"]["claude"]
    assert info["selected"]=="path" and "path" not in info
    await b.call("close",outside["session"])
    key=local["session"]
    view=await remote("transcript",key)
    # An open tab follows native archive/unarchive on the same file. Neither
    # an old action menu nor an automation client can resume the archived row.
    archived=root/".codex"/"archived_sessions"/path.name
    archived.parent.mkdir(exist_ok=True)
    path.rename(archived)
    frozen=(await remote("watch",key,"--since",view["observation"]))["snapshot"]
    assert frozen["events"] and frozen["resume_error"]=="ARCHIVED",frozen.keys()
    for reader,mode in [(remote,"resume"),(b.call,"fork")]:
        item,=(await reader("library","--query","find"))["items"]
        assert item["archived"] and not item["can_fork"] and not item["can_resume"]
        denied=await reader("create","--"+mode,key,"--id","archived-"+mode)
        assert denied["state"]=="rejected" and denied["detail"]=="ARCHIVED",denied
    archived.rename(path)
    restored=(await remote("watch",key,"--since",frozen["observation"]))["snapshot"]
    assert restored["can_fork"] and restored["can_resume"] and not restored.get("resume_error")
    assert "PRIVATE" not in str(view) and "_native" not in str(view) and view["events"][0]["truncated"]
    tool_id=view["events"][0]["id"]
    assert tool_id==owner_tool
    full=""
    while True:
        page=await remote("tool-detail",key,tool_id,"--raw","--offset",str(len(full.encode())))
        full+=page["text"]
        if page["next"] is None: break
        assert page["next"]==len(full.encode())
    frames=json.loads(full)
    assert [frame["call_id"] for frame in frames]==["z","z"]
    assert "PRIVATE" in full and frames[1]["output"]==output
    assert "PRIVATE" not in (await remote("tool-detail",key,tool_id))["text"]
    # Imported standalone records have no call ID. Equal records stay
    # distinct, and an unlabelled result must never join a nearby input.
    search=log("response_item",type="web_search_call",action={"query":"lookup"})
    loose=log("response_item",type="function_call",name="read",arguments="{}")
    loose+=log("response_item",type="function_call_output",output="independent")
    path.write_text(data+search*2+loose)
    items=(await remote("transcript",key))["events"][-4:]
    assert len({e["id"] for e in items})==4 and all(e["status"]=="unknown" for e in items)
    assert [e["name"] for e in items[:3]]==["web_search","web_search","read"]
    for row,kind in zip(items,["web_search_call"]*2+["function_call","function_call_output"],strict=True):
        raw=json.loads((await remote("tool-detail",key,row["id"]))["text"])
        assert [r["type"] for r in raw]==[kind]
    path.write_text(data+search.replace("lookup","edited")+search+loose)
    await remote("tool-detail",key,items[0]["id"],error="NO_HISTORY")
    # Place the tool result on the 96th row. Its call must stay with it across the page edge.
    tail=log("response_item",type="message",role="user",content=[{"text":"tail"}])
    path.write_text(data+tail*95)
    # A smaller first paint is the same history, with the same positions.
    normal=await remote("transcript",key)
    compact=await remote("transcript",key,"--tail-messages","16")
    previous=await remote("transcript",key,"--before",str(compact["before"]))
    # Repeated inputs have their own identity. Resolve a page without
    # streaming the intervening tool history to the client.
    prompts=await remote("outline",key,"--before",str(compact["before"]))
    assert prompts["items"] and "PRIVATE" not in str(prompts)
    matches=[e for e in prompts["items"] if e["text"]=="tail"]
    assert len(matches)==79 and len({e["target"] for e in matches})==79
    match=matches[17]
    around=await remote("around",key,match["target"],"--before",str(compact["before"]))
    assert around["events"]==previous["events"] and around["events"][around["index"]]["position"]==match["position"]
    await remote("around",key,"0"*64,error="STALE_BINDING")
    assert len(compact["events"])==16
    assert previous["events"]+compact["events"]==normal["events"]
    older=await remote("transcript",key,"--before",str(compact["before"]),"--tail-messages","16")
    assert older["events"]==previous["events"][-16:]
    same=await remote("watch",key,"--since",compact["observation"],"--tail-messages","16")
    assert "snapshot" not in same
    full_page=await remote("watch",key,"--since",compact["observation"])
    assert full_page["snapshot"]["events"]==normal["events"]
    raw=(await remote("tool-detail",key,tool_id,"--raw"))["text"]
    assert '"arguments"' in raw and '"output"' in raw
    # A phone can retain short exchanges offline without laying out
    # a whole page of dense replies up front. The cursor keeps every row.
    short=await remote("transcript",key,"--tail-messages","96")
    assert short["events"]==normal["events"]
    path.write_text(data+tail.replace("tail","编号 | 内容 "*80)*48)
    dense=await remote("transcript",key)
    head=await remote("transcript",key,"--tail-messages","96")
    assert 30<len(head["events"])<len(dense["events"])
    earlier=await remote("transcript",key,"--before",str(head["before"]),"--tail-messages","96")
    assert earlier["events"]+head["events"]==dense["events"]
    # A page cut must not strand the interruption away from the call.
    stop=log("event_msg",type="turn_aborted",turn_id="first")
    path.write_text(data+stop+tail*95)
    latest=await remote("transcript",key)
    previous=await remote("transcript",key,"--before",str(latest["before"]))
    call,notice=previous["events"]
    assert len(latest["events"])==95 and call["id"]==tool_id
    assert notice["notice"]=="turn_aborted" and not notice.get("turn_boundary")
    # Cutting inside the same interrupted group would make the earlier
    # unanswered call look active again. Exercise the second page as well.
    waiting_call=log("response_item",type="function_call",call_id="waiting",name="read",arguments="{}")
    failed_call=log("response_item",type="function_call",call_id="failed",name="read",arguments="{}")
    failed_call+=log("response_item",type="function_call_output",call_id="failed",output={"is_error":True})
    # The continued scan for turn metadata must ignore blank lines.
    interrupted=data+"\n"+waiting_call+failed_call+stop
    path.write_text(interrupted+tail*94)
    assert len((await remote("transcript",key))["events"])==94
    path.write_text(interrupted+tail*190)
    latest=await remote("transcript",key)
    middle=await remote("transcript",key,"--before",str(latest["before"]))
    assert (len(latest["events"]),len(middle["events"]))==(96,94)
    before=str(middle["before"])
    call,waiting,failed,notice=(await remote("transcript",key,"--before",before))["events"]
    assert call["id"]==tool_id and waiting["status"]=="running" and failed["status"]=="failed"
    assert notice["notice"]=="turn_aborted"
    raw=(await remote("tool-detail",key,failed["id"],"--before",before,"--raw"))["text"]
    assert [frame["call_id"] for frame in json.loads(raw)]==["failed","failed"]
    # A silent turn has no visible user line to separate it from the old call.
    path.write_text(data+log("event_msg",type="task_started",turn_id="second")+
                    log("event_msg",type="turn_aborted",turn_id="second"))
    assert (await remote("transcript",key))["events"][-1]["turn_boundary"]
    # Parallel calls can return out of order and reuse a previous turn's ID.
    again=log("response_item",type="function_call",call_id="z",name="read",arguments='{"path":"other"}')
    path.write_text(data+tail+again)
    waiting=(await remote("transcript",key))["events"][-1]
    assert waiting["status"]=="running"
    with path.open("a") as f:
        f.write(log("response_item",type="custom_tool_call",call_id="y",name="list",input="here"))
        f.write(log("response_item",type="custom_tool_call_output",call_id="y",output="found"))
        f.write(log("response_item",type="function_call_output",call_id="z",output={"is_error":True}))
    calls=[e for e in (await remote("transcript",key))["events"] if e["kind"]=="tool"]
    assert [e["status"] for e in calls]==["done","failed","done"]
    assert len({e["id"] for e in calls})==3 and calls[0]["id"]==tool_id
    assert calls[1]["id"]==waiting["id"]
    first,last=json.loads((await remote("tool-detail",key,waiting["id"],"--raw"))["text"])
    assert first["call_id"]==last["call_id"]=="z" and "other" in first["arguments"] and last["output"]["is_error"]
    # Rewriting an existing inode must not redirect an issued log key to a different project.
    path.write_text(data.replace(str(root),str(elsewhere)))
    await remote("transcript",key,error="STALE_BINDING")
    # Forced re-indexing must not turn the old log key into a grant for a new project.
    assert (await b.call("create","--resume",key,"--id","moved"))["state"] == "rejected"
    path.write_text(data)
    # A healthy preview can go stale before the first send.
    assert not view.get("resume_error")
    bound=await remote("create","--resume",key,"--id","healthy")
    # The first rename can be acknowledged before the native index catches
    # up. No list or history read has observed this external title yet.
    names.write_text(name_line("旧标题"))
    held=root/"hold-name-index"
    held.touch()
    try:
        for i,title in enumerate(("中间名称","本机确认")):
            receipt=await b.call("control",bound["session"],"rename","--argument",title,"--id",f"delayed-name-{i}")
            assert receipt["state"]=="accepted",receipt
    finally:
        held.unlink()
    async def bound_title():
        return next(r for r in await remote("list") if r["session"]==bound["session"])["title"]
    assert await bound_title()=="本机确认"
    before=await remote("history",bound["session"])
    assert before["name"]=="本机确认" and not before["active_turn"]
    names.unlink()
    assert await bound_title()=="本机确认"
    names.write_text(name_line("旧标题"))
    assert await bound_title()=="本机确认"
    # Moving the old row in a rebuilt index is not a new edit.
    other_name=name_line("其他任务").replace(native,"10000000-0000-4000-8000-000000000009")
    names.write_text(other_name+name_line("旧标题"))
    assert await bound_title()=="本机确认"
    with names.open("a") as f:
        f.write(name_line("中间名称"))
    assert await bound_title()=="本机确认"
    # A later external rename can restore the old spelling between polls.
    with names.open("a") as f:
        f.write(name_line("本机确认")+name_line("旧标题"))
    assert (await remote("history",bound["session"]))=={**before,"name":"旧标题"}
    duplicate=records/"duplicate.jsonl"
    duplicate.write_text(log("session_meta",id=native,cwd=str(elsewhere)))
    names.write_text(name_line("不能串到其他项目"))
    assert await bound_title()=="旧标题"
    duplicate.unlink()
    names.write_text(name_line("外部改名"))
    assert await bound_title()=="外部改名"
    names.unlink()
    assert (await remote("history",bound["session"]))=={**before,"name":"外部改名"}
    path.rename(archived)
    idle=next(row for row in await remote("list") if row["session"]==bound["session"])
    assert idle["readonly_reason"]=="ARCHIVED" and not {"send","fork"}&set(idle["actions"])
    assert (await remote("send",bound["session"],"not sent","--id","late-archive"))["detail"]=="ARCHIVED"
    archived.rename(path)
    idle=next(row for row in await remote("list") if row["session"]==bound["session"])
    assert {"send","fork"}<=set(idle["actions"])
    moved=path.with_suffix(".temporary")
    path.rename(moved)
    path.write_text(data)
    refused=await remote("create","--fork",bound["session"],"--id","replaced-parent")
    assert refused["detail"]=="STALE_BINDING",refused
    path.unlink()
    moved.rename(path)
    with path.open("a") as f: f.write("{incomplete\n")
    assert (await remote("create","--resume",key,"--id","damaged"))["detail"]=="CORRUPT_HISTORY"
    late=await remote("send",bound["session"],"do not launch","--id","late-damage")
    assert late["detail"]=="CORRUPT_HISTORY",late
    await b.call("close",bound["session"])
    damaged=await remote("transcript",key)
    assert damaged["resume_error"]=="CORRUPT_HISTORY" and damaged["events"]
    path.rename(records/"original")
    path.symlink_to(records/"original")
    await remote("transcript",key,error="UNAVAILABLE")
    print("PASS LIB01 LIB02 LIB03 TOOL10")

    # One empty task remains reusable. No startup failure may reach turn/start,
    # publish a user message, leak upstream text, or be replayed by a receipt read.
    task=(await b.call("create","--harness","codex","--id","boot"))["session"]
    (root/"bad-handshake").touch()
    invalid=await b.call("send",task,"never delivered","--id","boot-init")
    assert (invalid["state"],invalid["detail"])==("rejected","CODEX_INVALID_RESPONSE"),invalid
    assert not (root/"opened").exists()
    (root/"bad-handshake").unlink()
    cases={"exit":"CODEX_EXITED","invalid":"CODEX_INVALID_RESPONSE",
           "missing":"CODEX_NO_THREAD","truncated":"CODEX_TRUNCATED","auth":"CODEX_AUTH_REQUIRED",
           "unknown-state":"CODEX_INVALID_THREAD"}
    for case,reason in cases.items():
        (root/"startup").write_text(case)
        op=("send",task,"never delivered","--id","boot-"+case)
        receipt=await b.call(*op)
        assert (receipt["state"],receipt["detail"])==("rejected",reason),receipt
        assert receipt==await b.call("status",op[-1])==await b.call(*op)
    assert (root/"opened").read_text().splitlines()==list(cases)
    (root/"startup").write_text("refuse-permission")
    blocked=await b.call("send",task,"never delivered","--permission","full_access","--id","blocked")
    assert (blocked["state"],blocked["detail"])==("rejected","CODEX_PERMISSION_UNCONFIRMED"),blocked
    assert not (root/"unexpected-turn").exists()
    assert not (await b.call("history",task))["events"]
    await b.call("close",task)
    # Explicit model validation distinguishes a broken list from an absent model.
    option=("create","--harness","codex","--model","no-such-model","--id")
    (root/"bad-model-page").touch()
    assert (await b.call(*option,"no-list"))["detail"]=="CODEX_MODELS_FAILED"
    (root/"bad-model-page").unlink()
    assert (await b.call(*option,"no-model"))["detail"]=="BAD_MODEL"
    # The server launched for Send owns the catalog, including inherited settings.
    outcomes={"early-completion":"completed","late-failure":"failed","late-interruption":"interrupted"}
    for case,outcome in outcomes.items():
        (root/"startup").write_text(case)
        check_task=(await b.call("create","--harness","codex","--model","gpt-5.5","--id",case))["session"]
        if case=="early-completion":
            (root/"alternate-model").touch()
            stale=("send",check_task,"withheld","--id","inherited-stale")
            assert (await b.call(*stale))["detail"]=="BAD_MODEL"
            (root/"alternate-model").unlink()
            assert (await b.call(*stale))["detail"]=="BAD_MODEL"
            rejected=await b.call("history",check_task)
            assert not rejected["events"] and rejected["model_choice_required"]
            # The daemon has already changed back. Offer the actual writer's
            # negotiated replacement, not the model it just refused.
            assert (await b.call("models",check_task))["models"]==["gpt-5.7"]
        assert (await b.call("send",check_task,"deliver","--id","prompt-"+case))["state"]=="submitted"
        view=await b.until(check_task,lambda s:not s["active_turn"])
        assert view["stop_reason"]==outcome
        assert [e["notice"] for e in view["events"] if e.get("notice")]==(["turn_aborted"] if outcome=="interrupted" else [])
        if outcome=="interrupted":
            assert view["events"][-2]["kind"]=="tool" and not view.get("reply_at")
        assert [e["text"] for e in view["events"] if e.get("role")=="assistant"]==["current"]
        if case=="early-completion":
            assert view["model_revision"]!=rejected["model_revision"] and not view.get("model_choice_required")
            assert "gpt-5.5" in (await b.call("models",check_task))["models"]
            # A delayed rollout must match the acknowledged native turn.
            late=records/"late.jsonl"
            late.write_text(log("session_meta",id="00000000-0000-4000-8000-000000000097",cwd=str(root)))
            await b.call("create","--resume","log-absent","--id","index-metadata")
            binding=next(r for r in await b.call("list") if r["session"]==check_task)
            empty=next(r for r in (await b.call("library","--query","未命名任务"))["items"]
                       if r["thread_ref"]==binding["thread_ref"])
            assert empty["untitled"] and binding.get("message_preview") and not binding.get("title")
            with late.open("a") as out:
                out.write(log("event_msg",type="user_message",message="late-rollout"))
            await b.call("create","--resume","log-absent","--id","index-late")
            item,=(await b.call("library","--query","late-rollout"))["items"]
            assert item["session"]==empty["session"] and not item.get("untitled")
            reopen=("create","--resume",item["session"])
            assert (await b.call(*reopen,"--id","before-marker"))["detail"]=="STALE_BINDING"
            with late.open("a") as out:
                out.write(log("event_msg",type="task_complete",turn_id="current")+
                          log("response_item",type="message",role="assistant",content=[{"text":"outside reply"}]))
            assert (await b.call(*reopen,"--id","after-marker"))["session"]==check_task
            seen=await b.call("history",check_task)
            assert [e["text"] for e in seen["events"] if e["role"]=="assistant"]==["current","outside reply"]
            late.unlink()
        await b.call("close",check_task)
    assert (root/"opened").read_text().splitlines()==[*cases,"refuse-permission",*outcomes]
    # A duplicated refusal retires only that control, not the active turn.
    (root/"startup").write_text("live-controls")
    key=(await b.call("create","--harness","codex","--id","live-controls"))["session"]
    start=await b.call("send",key,"begin","--id","live-start")
    await b.until(key,lambda s:any(e.get("text")=="current" for e in s["events"]))
    plan,=(await b.call("stream",key))["parts"]
    assert plan["turn"]==start["detail"] and plan["role"]=="plan" and plan["text"]=="draft"
    refused=await b.call("steer",key,start["detail"],"withheld","--id","live-refused")
    assert refused["detail"]=="UNSUPPORTED" and refused==await b.call("status","live-refused")
    recorded,=[e for e in (await b.call("history",key))["events"] if e.get("role")=="plan"]
    assert recorded["id"]==plan["id"] and recorded["text"]=="final"
    actions=next(r for r in await b.call("list") if r["session"]==key)["actions"]
    assert "steer" not in actions and {"rename","interrupt"}<=set(actions)
    conflict=await b.call("control",key,"rename","--argument","unconfirmed","--id","live-conflict")
    assert conflict["state"]=="unknown"
    ended=await b.until(key,lambda s:not s["active_turn"])
    assert ended["stop_reason"]=="completed" and "withheld" not in str(ended["events"])
    await b.call("close",key)
    (root/"startup").write_text("refuse-permission")
    await remote("configure","claude","--model","sonnet","--effort","high")
    assert (await remote("create","--harness","claude","--model","haiku","--effort","high","--id","bad-effort"))["detail"]=="BAD_EFFORT"
    new=await remote("create","--id","make")
    assert await remote("create","--id","make")==new
    assert (await b.call("history",new["session"]))["settings"]["effort"]=="high"
    assert new["managed"] and "close" not in new["actions"]
    await claude_contract(b,root,new["session"])
    await remote("close",new["session"],error="DENIED")
    assert await b.call("close",new["session"])=={"closed":True}
    new=await remote("create","--harness","antigravity","--model","b","--id","agy")
    assert (await remote("history",new["session"]))["current_model"]=="b"
    await b.call("close",new["session"])
    await b.call("scope",peer)
    await remote("transcript",key,error="DENIED")
    await remote("history",other,error="DENIED")
    print("PASS TASK02 POL06")

    # Scope grants must apply even to direct RPCs using keys obtained before a re-pair.
    probe=("catalog","--project",str(elsewhere))
    (elsewhere/"alternate-model").touch()
    await remote(*probe,error="DENIED")  # single task
    await b.call("grant",peer,"--machine")
    await remote(*probe,error="DENIED")  # read-only
    await b.call("grant",peer,"--machine","--write","--files")
    base=await remote("catalog")
    assert base["machine"] and base["model_project"]==str(root)
    selected=await remote(*probe)
    assert selected["project"]==str(root) and selected["model_project"]==str(elsewhere)
    assert "projects" not in selected and selected["defaults"]==base["defaults"]
    assert [v["id"] for v in selected["harnesses"]["codex"]]==["gpt-5.7"]
    assert [v["id"] for v in base["harnesses"]["codex"]]==["gpt-5.5"]
    await b.call("action",stdin=json.dumps(dict(op="catalog",scope_only=True,project=str(root))).encode(),error="BAD_INPUT")
    await remote("file-roots",error="DENIED")
    (elsewhere/"history.txt").write_text("other project")
    assert (await remote("read-file","history.txt","--session",foreign["session"]))["text"]=="other project"
    await remote("files","--project",str(root.parent),error="DENIED")
    revision=base["defaults"]["revision"]
    saved=await remote("configure","claude","--model","sonnet","--effort","high","--if-revision",revision)
    assert saved["revision"]!=revision
    await remote("configure","codex","--if-revision",revision,error="STALE_DEFAULTS")
    new=await remote("create","--id","else","--project",str(elsewhere))
    assert new["project"]==str(elsewhere)
    assert (await remote("history",new["session"]))["settings"]["model"]=="sonnet"
    await b.call("grant",peer,"--project",str(elsewhere),"--write","--files")
    scoped=await remote("catalog")
    await remote("quota","codex",error="DENIED")
    assert not scoped["machine"] and scoped["projects"]==[str(elsewhere)]
    assert (await remote(*probe))["harnesses"]["codex"]==scoped["harnesses"]["codex"]
    for path in (root,root/"missing"):
        await remote("catalog","--project",str(path),error="DENIED")
    assert (await remote("library"))["projects"]==[str(elsewhere)]
    assert [s["session"] for s in await remote("list")]==[new["session"]]
    await remote("history",other,error="DENIED")
    await remote("status","else",error="DENIED")
    await remote("files","--project",str(root),error="DENIED")
    assert (await remote("create","--id","bypass","--project",str(root)))["detail"]=="DENIED"
    await remote("configure","codex")
    assert (await b.call("catalog"))["defaults"]["harness"]=="claude"
    await b.call("scope",peer,"--workspace")
    assert not (await remote("catalog"))["files"]
    await b.call("close",new["session"])
    print("PASS SCOPE01")

    # Codex forks can contain inherited session_meta headers before any user text.
    parent="10000000-0000-4000-8000-000000000002"
    child ="10000000-0000-4000-8000-000000000003"
    original=log("session_meta",id=parent,cwd=str(root),timestamp="2026-01-01T00:00:00Z")+log("event_msg",type="user_message",message="parent")
    (records/"parent.jsonl").write_text(original)
    agent="10000000-0000-4000-8000-000000000004"
    header=log("session_meta",id=agent,cwd=str(root),thread_source="subagent",agent_path="/root/audit",parent_thread_id=parent,forked_from_id=parent,subagent_history_start_ordinal=3)
    for role in ("review","compact","memory_consolidation"):
        (records/(role+".jsonl")).write_text(log("session_meta",id=parent,cwd=str(root),source={"subagent":role})+original)
    (records/"guardian.jsonl").write_text(log("session_meta",id="10000000-0000-4000-8000-000000000005",cwd=str(root),thread_source="guardian_review",source={"subagent":{"other":"guardian_review"}},parent_thread_id=parent))
    worker=root/".codex"/"sessions"/"agent.jsonl"
    worker.parent.mkdir(exist_ok=True)
    worker.write_text(header+log("session_meta",id=parent,cwd=str(root))+
        log("event_msg",type="task_started",turn_id="inherited")+
        log("response_item",type="message",role="assistant",content=[{"text":"Analysis finished"}]))
    with (records/"parent.jsonl").open("a") as f:
        for name in ("spawn_agent","other"):
            f.write(log("response_item",type="function_call",name=name,call_id=name,arguments="{}"))
            f.write(log("response_item",type="function_call_output",call_id=name,output=json.dumps({"agent_id":agent})))
    (records/"child.jsonl").write_text(log("session_meta",id=child,cwd=str(elsewhere),
        timestamp="2026-01-02T00:00:00Z",forked_from_id=parent)+original)
    # A resume attempt explicitly refreshes the index.
    await b.call("create","--resume","log-absent","--id","invalidate")
    rows=(await b.call("library","--query","parent"))["items"]
    assert len(rows)==2 and len({r["thread_ref"] for r in rows})==2
    for row in rows:
        forked=row["project"]==str(elsewhere)
        assert row["title"].startswith("分支") == forked
        assert row["thread_origin"]==dict(forked=forked,created_at=1767312000000 if forked else 1767225600000)
        assert not (await b.call("transcript",row["session"])).get("resume_error")
    main=next(r for r in rows if r["project"]==str(root))
    child,=(await b.call("library","--parent",main["thread_ref"]))["items"]
    assert child["subagent"] and not child["can_resume"] and "audit" in child["title"]
    assert "thread_origin" not in child
    assert child["agent_status"]=="unknown"
    tools=[e for e in (await b.call("transcript",main["session"]))["events"] if e["kind"]=="tool"]
    assert [(e["name"],e["agent_ref"]) for e in tools if "agent_ref" in e]==[("spawn_agent",child["thread_ref"])]
    for event,state in (("task_started","running"),("task_complete","completed"),("shutdown_complete","stopped")):
        with worker.open("a") as f:f.write(log("event_msg",type=event,turn_id="own"))
        await b.call("create","--resume","log-absent","--id","refresh-"+state)
        page=await b.call("library","--parent",main["thread_ref"])
        assert page["agent_running"]==int(state=="running") and not page["desktop_active"]
        assert page["items"][0]["agent_status"]==state
    assert "Analysis finished" in str(await b.call("transcript",child["session"]))
    assert (await b.call("create","--resume",child["session"],"--id","child-write"))["detail"]=="READ_ONLY"
    assert not (await remote("library","--parent",main["thread_ref"]))["items"]
    initial=await b.call("transcript",main["session"])
    (records/"copy.jsonl").write_text(original)
    rejected=await b.call("create","--id","ambiguous","--resume",main["session"])
    assert rejected["detail"]=="AMBIGUOUS_HISTORY",rejected
    # No append to the selected thread. Watch must still report changes
    # to its resume conditions and suppress unchanged snapshots.
    blocked=await b.call("watch",main["session"],"--since",initial["observation"])
    assert blocked["snapshot"]["resume_error"]=="AMBIGUOUS_HISTORY"
    (records/"copy.jsonl").unlink()
    await b.call("create","--resume","log-absent","--id","invalidate-copy")
    restored=await b.call("watch",main["session"],"--since",blocked["cursor"])
    assert not restored["snapshot"].get("resume_error")
    unchanged=await b.call("watch",main["session"],"--since",restored["cursor"])
    assert "snapshot" not in unchanged
    # Hidden entries are cached only while unchanged. A rewrite must be reclassified.
    hidden=records/"guardian.jsonl"
    hidden.write_text(log("session_meta",id="10000000-0000-4000-8000-000000000005",cwd=str(root))+
                      log("event_msg",type="user_message",message="index-reclassified")+
                      log("response_item",type="message",role="user",content=[
                          {"type":"input_image","image_url":"data:image/png;base64,iVBORw0KGgo="},
                          {"type":"input_text","text":"<environment_context>private fixture</environment_context>"}]))
    await b.call("create","--resume","log-absent","--id","invalidate-guardian")
    checked,=(await b.call("library","--query","index-reclassified"))["items"]
    unlabelled=await b.call("transcript",checked["session"])
    assert "private fixture" not in str(unlabelled) and "_requires_label" not in str(unlabelled)
    assert unlabelled["events"][0]["attachments"][0]["mime"]=="image/png"
    # A large first input can put Claude's project and the title beyond 512 KiB.
    # An incomplete append is never enough to publish that project.
    wide="10000000-0000-4000-8000-000000000099"
    blocks=[dict(type="text",text=f"附件 {i}.txt\n"+"a"*180000) for i in range(3)]
    blocks.append(dict(type="text",text="large-first-caption"))
    first=cfg/(wide+".jsonl")
    first.write_text(json.dumps(dict(type="user",sessionId=wide,message=dict(content=blocks),cwd=str(root))))
    await b.call("create","--resume","log-absent","--id","refresh-incomplete")
    assert not (await b.call("library","--query","large-first-caption"))["items"]
    with first.open("a") as f:
        f.write("\n")
    await b.call("create","--resume","log-absent","--id","refresh-complete")
    large,=(await b.call("library","--query","large-first-caption"))["items"]
    assert large["project"]==str(root) and large["can_resume"]
    message,=(await b.call("transcript",large["session"]))["events"]
    assert message["text"]=="large-first-caption" and [f["size"] for f in message["attachments"]]==[180000]*3
    # The latest 96 visible events can end before the 4 MiB window. A
    # partial line at its left edge does not mean the log is damaged.
    # Two pages of distinct native images exceed the shared blob cache.
    def sample(i,j):
        return base64.b64encode(b"\x89PNG\r\n\x1a\n"+bytes([i,j])).decode()
    wide_row=first.read_text()
    with first.open("a") as f:
        for _ in range(7):
            f.write(wide_row)
        for i in range(193):
            parts=[dict(type="image",source=dict(type="base64",media_type="image/png",data=sample(i,j))) for j in range(6)]
            parts.append(dict(type="text",text=f"follow-{i}"))
            print(json.dumps(dict(type="user",sessionId=wide,message=dict(content=parts))),file=f)
    latest=await b.call("transcript",large["session"])
    assert not latest.get("resume_error") and len(latest["events"])==96
    older=await b.call("transcript",large["session"],"--before",str(latest["before"]))
    image=older["events"][-2]["attachments"][0]
    assert (await b.call("attachment",large["session"],image["id"]))["data"]==sample(95,0)
    oldest=await b.call("transcript",large["session"],"--before",str(older["before"]))
    assert oldest["events"][-1]["text"]=="follow-0" and oldest["events"][-2]["attachments"]
    print("PASS LIB04")

    # Activity in a Desktop log is observable but never a shared server binding.
    desktop=root/".codex"/"sessions"/"desktop.jsonl"
    desktop.parent.mkdir(exist_ok=True)
    desktop_id="10000000-0000-4000-8000-000000000006"
    data=log("session_meta",id=desktop_id,cwd=str(root),timestamp="2025-12-31T12:00:00Z",
             source="vscode",originator="Codex Desktop",thread_source="user")
    data+=log("event_msg",type="user_message",message="desktop-active")
    started=log("event_msg",type="task_started",turn_id="first")
    dated=json.dumps(dict(timestamp="2026-01-01T00:00:00.123Z",type="event_msg",
                          payload=dict(type="task_started",turn_id="first")))+"\n"
    desktop.write_text(data+dated+log("response_item",type="message",text="task_complete"))
    async def activity():
        # Refresh the index without waiting for the cache TTL.
        await b.call("create","--resume","log-absent","--id","refresh-"+str(desktop.stat().st_mtime_ns))
        page=await b.call("library","--query","desktop-active")
        row,=page["items"]
        assert page["desktop_active"]==([row["session"]] if row["desktop_running"] else [])
        assert page["desktop_tasks"]==([row] if row["desktop_running"] else [])
        return row
    with desktop.open("a") as out:
        # Complete tool output may push the lifecycle marker past the latest 4 MiB page.
        out.write(log("response_item",type="message",role="assistant",text="x"*65536)*68)
    row=await activity()
    assert row["desktop_running"] and row["state"]=="history" and row["actions"]==["transcript"]
    assert row["turn_started_at"]==1767225600123
    view=await b.call("transcript",row["session"])
    assert view["desktop_running"]
    older=("transcript",row["session"],"--before",str(view["before"]))
    assert (await b.call(*older))["desktop_running"]
    observed=await b.call("watch",row["session"],"--since",view["observation"])
    assert observed=={"cursor":view["observation"]}
    with desktop.open("a") as file:
        file.write(log("response_item",type="message",role="assistant",content=[{"text":"Desktop update"}]))
    change=await b.call("watch",row["session"],"--since",observed["cursor"])
    assert change["snapshot"]["events"][-1]["text"]=="Desktop update"
    assert change["cursor"]!=observed["cursor"]
    assert (await b.call("create","--resume",row["session"],"--id","busy-desktop"))["detail"]=="BUSY"
    with desktop.open("a") as out:
        out.write(log("event_msg",type="task_complete",turn_id="first"))
    assert not (await b.call(*older))["desktop_running"]
    assert "turn_started_at" not in await activity()
    def marker(kind,turn,day="01",**extra):
        return json.dumps(dict(timestamp=f"2026-01-{day}T00:00:00.123Z",
            type="event_msg",payload=dict(type=kind,turn_id=turn,**extra)))+"\n"
    async def receipt(records):
        desktop.write_text(records)
        ended=await activity()
        assert not ended["desktop_running"] and "turn_started_at" not in ended
        latest=await b.call("transcript",ended["session"])
        fields=("reply_at","reply_ref")
        result=tuple(ended.get(k) for k in fields)
        assert result==tuple(latest.get(k) for k in fields)
        return result
    # A stopped turn changes activity, never the identity of an unread answer.
    answer=data+started+log("response_item",type="message",role="assistant",content=[{"text":"First answer"}])
    completed=answer+marker("task_complete","first")
    first=await receipt(completed)
    assert first[0]==1767225600123 and first[1]
    aborted=marker("turn_started","second","02")+marker("turn_aborted","second","02")
    assert await receipt(completed+aborted)==first
    assert await receipt(completed+aborted+marker("shutdown_complete","second","02"))==first
    assert await receipt(completed+marker("thread_rolled_back","first","02")+aborted)==(None,None)
    assert await receipt(answer+marker("task_complete","first",last_agent_message=None)+aborted)==(None,None)
    assert await receipt(answer+marker("turn_aborted","first"))==(None,None)
    # Late native refusal is a rejected write. Neither a fake user turn nor the
    # raw native error belongs in the timeline.
    resumed=await b.call("create","--resume",row["session"],"--id","late-writer")
    binding=resumed["session"]
    assert resumed["thread_origin"]==row["thread_origin"]==dict(forked=False,created_at=1767182400000)
    prior=await b.call("history",binding)
    message=("send",binding,"unsent draft","--id","writer-race")
    refused=await b.call(*message)
    assert refused["state"]=="rejected" and refused["detail"]=="WRITER_BUSY",refused
    assert await b.call(*message)==refused and await b.call("history",binding)==prior
    # An outside turn may publish a name before the reply is complete.
    with desktop.open("a") as out:
        out.write(started+log("response_item",type="message",role="assistant",content=[{"text":"Outside reply"}]))
    with (root/".codex"/"session_index.jsonl").open("a") as out:
        print(json.dumps(dict(id=desktop_id,thread_name="desktop-active renamed")),file=out)
    active=await b.call("history",binding)
    assert active["name"]=="desktop-active renamed" and active["events"]==prior["events"]
    with desktop.open("a") as out:
        out.write(log("event_msg",type="task_complete",turn_id="first"))
    await activity()
    received=await b.call("history",binding)
    assert received["events"][:-1]==prior["events"]
    assert received["events"][-1]["text"]=="Outside reply"
    # Archive and restore move the same file. Both retain the original binding.
    archived=root/".codex"/"archived_sessions"/desktop.name
    archived.parent.mkdir(exist_ok=True)
    for src,dst,action in ((desktop,archived,"archived"),(archived,desktop,"restored")):
        src.rename(dst)
        reopened=await b.call("create","--resume",row["session"],"--id","reopen-"+action)
        if action=="archived":
            assert reopened["detail"]=="ARCHIVED",reopened
            archived_row=next(item for item in await b.call("list") if item["session"]==binding)
            assert archived_row["readonly_reason"]=="ARCHIVED" and "send" not in archived_row["actions"]
        else:
            assert reopened["session"]==binding,reopened
        assert (await b.call("history",binding))["events"]==received["events"]
    # Same path and UUID on a replacement file do not revive an old handle.
    replaced=desktop.with_suffix(".tmp")
    replaced.write_text(data)
    replaced.replace(desktop)
    assert (await b.call("send",binding,"do not redirect","--id","replaced"))["detail"]=="STALE_BINDING"
    assert (await b.call("history",binding))["events"]==received["events"]
    await b.call("close",binding)
    # A CLI-origin user thread can continue outside the loaded server.
    for origin,source in (("codex-tui","vscode"), ("codex-tui","cli"), ("other","exec"),
                          ("other","mcp"), ("other","custom")):
        meta=data.replace("Codex Desktop",origin).replace("vscode",source)
        desktop.write_text(meta+started)
        assert (await activity())["desktop_running"]
    desktop.write_text(data.replace('"thread_source": "user"','"thread_source": "automation"')+started)
    assert (await activity())["desktop_running"]
    legacy=log("session_meta",id=parent,cwd=str(root),source="cli")+log("event_msg",type="user_message",message="desktop-active")
    desktop.write_text(legacy+started.replace("task_started","turn_started"))
    assert (await activity())["desktop_running"]
    desktop.write_text(legacy+started+log("event_msg",type="turn_complete",turn_id="first"))
    assert not (await activity())["desktop_running"]
    fork=log("session_meta",id="10000000-0000-4000-8000-000000000006",cwd=str(root),source="vscode",thread_source="user",
             timestamp="2026-01-02T00:00:00Z",forked_from_id=parent)+log("event_msg",type="user_message",message="desktop-active")
    assert await receipt(fork+marker("task_complete","parent")+aborted)==(None,None)
    for day,expected in (("01",False),("03",True)):
        event=json.loads(started)
        event["timestamp"]=f"2026-01-{day}T00:00:00Z"
        desktop.write_text(fork+json.dumps(event)+"\n")
        assert (await activity())["desktop_running"] is expected
    desktop.write_text(data+started)
    os.utime(desktop,(1,1))
    assert not (await activity())["desktop_running"]
    print("PASS LIB05")


async def acp_receipts(b,remote,root):
    gate=root/"acp-startup"
    calls=root/"calls"
    # An error after the prompt was written is a turn outcome, not a new
    # receipt. Only a safe explanation belongs in the shared transcript.
    gate.write_text("1.6.4")
    key=(await b.call("new"))["session"]
    for case,hint in (("prompt-login","登录"),("prompt-sign-in","登录"),
                      ("prompt-unsupported","不支持"),("prompt-refused","未能完成")):
        op=("send",key,case,"--id",case)
        receipt=await remote(*op)
        state=await b.until(key,lambda s:not s["active_turn"])
        assert state["stop_reason"]=="error" and not state["offline"] and not state.get("reply_at")
        note=state["events"][-1]
        assert note["role"]=="system" and hint in note["text"] and "private diagnostic" not in str(state)
        assert receipt["state"]=="submitted" and receipt==await remote("status",case)==await remote(*op)
        assert calls.read_text().splitlines().count(case+" a")==1
    await remote("send",key,"after-refusal","--id","after-refusal")
    assert (await b.until(key,lambda s:s["stop_reason"]=="end_turn"))["reply_at"]
    await b.call("close",key)
    for case in ("invalid-prompt-version","conflicting-prompt"):
        gate.write_text(case)
        key=(await b.call("new"))["session"]
        op=("send",key,case,"--id",case)
        receipt=await remote(*op)
        state=await b.until(key,lambda s:not s["active_turn"])
        assert state["offline"] and state["stop_reason"]=="unknown" and not state.get("reply_at")
        assert state["events"][-1]["text"]=="partial" and receipt["state"]=="submitted"
        assert receipt==await remote("status",case)==await remote(*op)
        assert calls.read_text().splitlines().count(case+" a")==1
        await b.call("close",key)

    gate.write_text("interleaved")
    key=(await b.call("new"))["session"]
    assert (await remote("models",key))["models"]==["a","b"]
    assert (await remote("history",key))["usage"]==dict(used=20,size=500)
    await remote("send",key,"wait","--id","wait-steers")
    turn=(await remote("history",key))["active_turn"]
    for text in ("deferred","uncertain","late"):
        op=("steer",key,turn,text,"--id","steer-"+text)
        receipt=await remote(*op)
        assert receipt["state"]=="submitted" and receipt==await remote(*op)
        if text=="uncertain":
            state=await b.until(key,lambda s:s["events"][-1]["text"]=="partial")
            assert state["active_turn"]==turn and state["events"][-2]["delivery"]=="unknown"
    done=await b.until(key,lambda s:not s["active_turn"] and s["events"][-1].get("delivery")=="rejected")
    assert done["stop_reason"]=="end_turn" and not done["offline"]
    op=("send",key,"obsolete-model","--model","b","--id","obsolete")
    refused=await remote(*op)
    assert (refused["state"],refused["detail"])==("rejected","NATIVE_REJECTED")
    assert refused==await remote("status","obsolete")==await remote(*op)
    state=await remote("history",key)
    assert not state["offline"] and state["name"]=="Updated" and state["stop_reason"]=="end_turn"
    assert (await remote("models",key))["models"]==["a","c"]
    assert "rename" in next(r for r in await remote("list") if r["session"]==key)["actions"]
    assert [(e["text"],e["delivery"]) for e in state["events"] if "delivery" in e]==[
        ("deferred","rejected"),("uncertain","unknown"),("late","rejected")]
    assert calls.read_text().splitlines()[-4:]==["wait a","deferred a","uncertain a","late a"]
    await b.call("close",key)
    gate.unlink()

async def acp_options(b,remote,root):
    gate=root/"acp-startup"
    # Configuration announcements cannot establish a binding on their own.
    gate.write_text("invalid-resume")
    await b.call("new","--resume","invalid-resume",error="STALE_BINDING")

    gate.write_text("options")
    key=(await b.call("new"))["session"]
    models=await remote("models",key)
    assert models["models"]==["a","b"] and models["current"]=="a"
    assert all(not m["efforts"] for m in models["options"])
    initial=(await remote("history",key))["model_revision"]
    assert (await b.call("history",key))["modes"]==["default","plan","auto","accept-edits"]
    invalid=("control",key,"mode","--argument","future","--id","invalid-mode")
    refusal=await b.call(*invalid)
    assert refusal["state"]=="rejected" and refusal["detail"]=="BAD_PERMISSION"
    assert refusal==await b.call("status",invalid[-1])==await b.call(*invalid)
    mode=("control",key,"mode","--argument","plan","--id","plan")
    await remote(*mode,error="DENIED")
    enabled=await b.call("control",key,"mode","--argument","accept-edits","--id","offered-mode")
    assert enabled["state"]=="accepted"
    assert (await b.call("history",key))["engine_settings"]["permission_mode"]=="accept-edits"
    assert (await b.call(*mode))["state"]=="accepted"
    result=await remote("send",key,"try","--model","b","--effort","high","--id","level")
    assert result["state"]=="submitted",result
    result=await b.until(key,lambda s:not s["active_turn"])
    assert result["events"][-1]["text"]=="try b high plan"
    assert result["model_revision"]!=initial
    plan,=[e for e in result["events"] if e["kind"]=="tool"]
    assert plan["name"]=="执行计划" and plan["status"]=="done" and "Read" in plan["output"]
    assert result["engine_settings"]==dict(model="b",effort="high",permission_mode="plan")
    assert result["name"]=="Options task" and result["usage"]["used"]==77
    assert (await remote("models",key))["options"][1]["efforts"]==["low","high"]
    assert (await remote("send",key,"dont","--model","b","--effort","max","--id","bad-level"))["detail"]=="BAD_EFFORT"
    assert "dont" not in str((await b.call("history",key))["events"])
    second=await b.call("create","--harness","antigravity","--model","b","--effort","high","--id","new-options")
    assert (await b.call("history",second["session"]))["engine_settings"]["effort"]=="high"
    await b.call("close",second["session"])
    row=next(r for r in await remote("list") if r["session"]==key)
    assert "compact" in row["actions"] and "review" not in row["actions"] and "mode" not in row["actions"]
    assert "rename" in row["actions"]
    assert row["title"]=="Options task" and "message_preview" not in row
    title="议"*110+"🌷上海末尾"
    rename=("control",key,"rename","--argument",title,"--id","rename-options")
    receipt=await remote(*rename)
    assert receipt["state"]=="submitted" and await remote(*rename)==receipt
    renamed=await b.until(key,lambda s:not s["active_turn"])
    assert renamed["name"]==title and next(r for r in await remote("list") if r["session"]==key)["title"]==title
    await remote("control",key,"compact","--id","compact-options")
    await b.until(key,lambda s:not s["active_turn"] and "/compact b high plan" in str(s))
    await b.call("close",key)

    # The second acknowledgement confirms high but switches back to a.
    gate.write_text("model-drift")
    key=(await b.call("new"))["session"]
    # Same protocol, different session. This writer never offered accept-edits.
    denied=await b.call("control",key,"mode","--argument","accept-edits","--id","absent-mode")
    assert (denied["state"],denied["detail"])==("rejected","BAD_PERMISSION")
    assert denied==await b.call("status","absent-mode")
    selection=("--model","b","--effort","high")
    op=("send",key,"wrong-model",*selection,"--id","drift")
    rejected=await remote(*op)
    assert (rejected["state"],rejected["detail"])==("rejected","NATIVE_REJECTED")
    assert rejected==await remote("status","drift")==await remote(*op)
    state=await remote("history",key)
    assert not state["offline"] and not state["events"] and state["current_model"]=="a"
    assert state["engine_settings"]["effort"]=="high"
    assert "wrong-model" not in (root/"calls").read_text()
    failed=await b.call("create","--harness","antigravity",*selection,"--id","drift-create")
    assert (failed["state"],failed["detail"])==("rejected","NATIVE_REJECTED")
    await remote("send",key,"retry-model",*selection,"--id","drift-retry")
    await b.until(key,lambda s:not s["active_turn"] and "retry-model b high default" in str(s))
    await b.call("close",key)

    # A missing or ambiguous setting receipt cannot confirm a permission change.
    # On send we still know the message itself never reached the agent.
    for case in ("duplicate-model","duplicate-thought_level","conflicting-legacy","duplicate-mode","lost-mode"):
        gate.write_text(case)
        key=(await b.call("new"))["session"]
        if case.endswith("-mode"):
            op=("control",key,"mode","--argument","auto")
            expected=("unknown","UNKNOWN_RESULT")
        else:
            op=("send",key,case,"--model","b")
            if case=="duplicate-thought_level":op+=("--effort","high")
            expected=("rejected","AGY_MODEL_UNCONFIRMED")
        receipt=await b.call(*op,"--id",case)
        assert (receipt["state"],receipt["detail"])==expected,receipt
        assert receipt==await b.call("status",case)==await b.call(*op,"--id",case)
        state=await b.until(key,lambda s:s["offline"])
        assert not state["events"] and not any(state["engine_settings"].values())
        assert case not in (root/"calls").read_text()
        await b.call("close",key)
    assert (root/"modes").read_text().splitlines()==["auto"]

    # Both the mode receipt and a later update omit the separate legacy catalog.
    gate.write_text("legacy-mode")
    key=(await b.call("new"))["session"]
    before=await remote("models",key)
    assert before["current"]=="a" and before["models"]==["a","b"]
    assert all(not m["efforts"] for m in before["options"])
    assert (await remote("history",key))["engine_settings"]["effort"]=="low"
    await b.call("control",key,"mode","--argument","plan","--id","legacy-plan")
    assert await remote("models",key)==before
    await remote("send",key,"mixed","--model","b","--id","legacy-send")
    await b.until(key,lambda s:not s["active_turn"] and "mixed b low plan" in str(s))
    assert await remote("models",key)==dict(before,current="b")
    await b.call("close",key)
    await acp_negotiation(b,remote,root)
    gate.unlink()

async def acp_negotiation(b,remote,root):
    gate=root/"acp-startup"
    # A read-only mode notification survives model-only catalogs. Once a
    # mode option replaces it, its withdrawal cannot revive the notification.
    gate.write_text("notified-mode")
    key=(await b.call("new"))["session"]
    for model in ("b","a"):
        state=await remote("history",key)
        assert state["engine_settings"]["permission_mode"]=="default" and "modes" not in state
        result=await remote("send",key,"switch","--model",model,"--id","notified-"+model)
        assert result["state"]=="submitted"
        await b.until(key,lambda s:not s["active_turn"])
    assert "default" in (await remote("history",key))["modes"]
    lost=await remote("send",key,"withdrawn","--model","b","--id","notified-withdrawn")
    assert (lost["state"],lost["detail"])==("rejected","AGY_MODE_CHANGED")
    assert (await remote("history",key))["engine_settings"]["permission_mode"] is None
    await b.call("close",key)

    # Model selection does not authorize switching out of plan mode. Keep the
    # new observation, block all prompts and require an explicit confirmation.
    for field in ("model","thought_level","refused","late","control"):
        case="mode-drift-"+field
        gate.write_text(case)
        key=(await b.call("new"))["session"]
        await b.call("control",key,"mode","--argument","plan","--id",case+"-plan")
        selection=("--model","b","--effort","high")
        if field=="control":
            # Asking for default did not authorize the auto mode announced
            # alongside the refusal. Preserve the original refusal receipt.
            op=("control",key,"mode","--argument","default","--id",case)
            call,reason=b.call,"NATIVE_REJECTED"
        else:
            op=("send",key,"unsent",*selection,"--id",case)
            call,reason=remote,"NATIVE_REJECTED" if field=="late" else "AGY_MODE_CHANGED"
        receipt=await call(*op)
        assert (receipt["state"],receipt["detail"])==("rejected",reason)
        assert receipt==await call("status",case)==await call(*op)
        state=await b.until(key,lambda s:s.get("mode_confirmation_required"))
        assert state["mode_confirmation_required"] and state["engine_settings"]["permission_mode"]=="auto"
        if field=="model":assert state["engine_settings"]["effort"]=="low"
        row=next(r for r in await remote("list") if r["session"]==key)
        assert row["readonly_reason"]=="AGY_MODE_CHANGED" and not {"mode","send","send_with_model","compact"}.intersection(row["actions"])
        confirm=("control",key,"mode","--argument","auto","--id",case+"-confirm")
        await remote(*confirm,error="DENIED")
        assert (await remote("send",key,"plain","--id",case+"-plain"))["detail"]=="AGY_MODE_CHANGED"
        assert (await b.call("control",key,"compact","--id",case+"-compact"))["detail"]=="AGY_MODE_CHANGED"
        assert not (await remote("history",key))["events"]
        assert (await b.call(*confirm))["state"]=="accepted"
        assert (await remote("send",key,"reviewed","--id",case+"-done"))["state"]=="submitted"
        await b.until(key,lambda s:not s["active_turn"] and not s.get("mode_confirmation_required"))
        await b.call("close",key)
        if field=="model":
            failed=await b.call("create","--harness","antigravity",*selection,"--id",case+"-create")
            assert (failed["state"],failed["detail"])==("rejected","AGY_MODE_CHANGED")

    # A mode update during a turn revokes steering, never the ability to stop.
    gate.write_text("mode-drift-live")
    key=(await b.call("new"))["session"]
    await remote("send",key,"wait","--id","live-mode-send")
    state=await b.until(key,lambda s:s.get("mode_confirmation_required"))
    turn=state["active_turn"]
    row=next(r for r in await b.call("list") if r["session"]==key)
    assert "interrupt" in row["actions"] and "steer" not in row["actions"]
    assert (await b.call("steer",key,turn,"blocked","--id","live-mode-add"))["detail"]=="AGY_MODE_CHANGED"
    assert (await b.call("interrupt",key,turn,"--id","live-mode-stop"))["state"]=="submitted"
    await b.until(key,lambda s:not s["active_turn"] and s["stop_reason"]=="cancelled")
    await b.call("close",key)

    # Method-not-found retires only the failed setter for this ACP process.
    cases=["missing-config","legacy-missing-model","legacy-missing-config"]
    for case in cases:
        gate.write_text(case)
        key=(await b.call("new"))["session"]
        model=("send",key,"select","--model","b","--id")
        mode=("control",key,"mode","--argument","plan","--id")
        op=mode if case=="legacy-missing-config" else model
        for attempt in ("1","2"):
            assert (await b.call(*op,case+attempt))["detail"]=="UNSUPPORTED"
        actions=next(r for r in await b.call("list") if r["session"]==key)["actions"]
        assert {"send","models","history"}.issubset(actions)
        assert ("mode" in actions)==(case=="legacy-missing-model")
        assert ("send_with_model" in actions)==(case=="legacy-missing-config")
        assert (await remote("models",key))["models"]==["a","b"]
        if "mode" in actions:assert (await b.call(*mode,case+"-plan"))["state"]=="accepted"
        send=model if "send_with_model" in actions else ("send",key,"plain","--id")
        assert (await b.call(*send,case+"-ok"))["state"]=="submitted"
        await b.until(key,lambda s:not s["active_turn"] and s["stop_reason"]=="end_turn")
        await b.call("close",key)
    assert (root/"missing-methods").read_text().splitlines()==cases

    gate.write_text("aliases")
    key=(await b.call("new"))["session"]
    options=await remote("models",key)
    assert options["models"]==["a","provider:opus[1m]"] and options["options"][0]["efforts"]==["low","high"]
    assert (await remote("history",key))["modes"]==["default","plan","auto"]
    await remote("send",key,"alias","--model","provider:opus[1m]","--id","acp-alias")
    await b.until(key,lambda s:not s["active_turn"] and "used provider:opus[1m]" in str(s))
    await b.call("close",key)

async def acp_question(b,remote,key):
    # An acknowledgement of the second prompt cannot complete the first.
    await remote("send",key,"form","--id","form")
    view=await b.until(key,lambda s:s.get("pending"))
    turn=view["active_turn"]
    question,=view["pending"]
    color,count,weight=question["questions"]
    assert question["kind"]=="question" and color["id"]=="color" and color["answerType"]=="string"
    assert count["answerType"]=="integer" and (count["minimum"],count["maximum"])==(1,3)
    assert weight["answerType"]=="number" and weight["minimum"]==-1.5 and weight["optional"]
    assert "steer" in next(r for r in await remote("list") if r["session"]==key)["actions"]
    assert (await remote("steer",key,"old","steering","--id","stale"))["detail"]=="STALE_TURN"
    op=("steer",key,turn,"steering","--id","steer-form")
    receipt=await remote(*op)
    assert receipt["state"]=="submitted" and await remote(*op)==receipt
    update=await b.until(key,lambda s:"steered" in str(s))
    assert update["active_turn"]==turn and update["pending"]==view["pending"]
    part,=(await remote("stream",key))["parts"]
    assert part["text"]=="steered" and part["turn"]==turn and update["events"][-1]["streaming"]
    async def answer(color,count,id):
        return await remote("resolve",key,question["request"],"answer","--answer",color,
                            "--answer",count,"--answer=-1.5","--id",id)
    assert (await answer("invalid","2","invalid"))["detail"]=="BAD_DECISION"
    assert (await answer("blue","4","out-of-range"))["detail"]=="BAD_DECISION"
    assert (await answer("blue","2","blue"))["state"]=="submitted"
    done=await b.until(key,lambda s:not s["active_turn"] and "form closed" in str(s))
    assert done["events"][-1]["message_ref"]==part["message_ref"]
    assert not (await remote("stream",key))["parts"]
    await remote("send",key,"private-form","--id","sensitive")
    private=await b.until(key,lambda s:not s["active_turn"] and not s["offline"])
    assert "password" not in str(private) and not private.get("pending")
    await remote("send",key,"cancel-form","--id","cancel-form")
    turn=await b.until(key,lambda s:s.get("pending"))
    await b.call("interrupt",key,turn["active_turn"],"--id","form-stop")
    await b.until(key,lambda s:not s["active_turn"] and not s["offline"] and not s.get("pending"))

async def acp_branch(b, root, session):
    parent = next(r for r in await b.call("list") if r["session"] == session)
    assert "fork" in parent["actions"]
    fork = ("create","--harness","antigravity","--fork",session,"--id")
    child = await b.call(*fork,"branch")
    assert child["thread_ref"] != parent["thread_ref"]
    assert (await b.call(*fork,"branch"))["session"] == child["session"]
    assert len((root/"forks").read_text().splitlines()) == 1
    await b.call("send",child["session"],"child","--id","child-prompt")
    await b.until(child["session"],lambda s:s["stop_reason"]=="end_turn")
    await b.call("close",child["session"])
    # A replacement binary may lack fork support or return the parent ID.
    for flag, reason in [("no-fork","UNSUPPORTED"),("bad-child","VERIFY_BRANCH")]:
        (root/flag).touch()
        try:
            result = await b.call(*fork,flag)
            assert result["detail"] == reason, result
            assert result == await b.call(*fork,flag)
        finally:
            (root/flag).unlink()
    assert len((root/"forks").read_text().splitlines()) == 2
    assert len(await b.call("list")) == 2
    print("PASS FORK01/antigravity")


async def acp_tool_pages(b):
    key=(await b.call("new"))["session"]
    await b.call("send",key,"long-tools","--id","long-tools")
    hot=await b.until(key,lambda h:h["events"][-1].get("text")=="ready to stop")
    cursor=str(hot["before"])
    previous=await b.call("transcript",key,"--before",cursor)
    entry,=(await b.call("outline",key,"--before",cursor))["items"]
    context=await b.call("around",key,entry["target"],"--before",cursor)
    assert context["events"][context["index"]]["text"]==entry["text"]=="long-tools"
    first,second=previous["events"][1:3]
    assert first["status"]=="running" and first["output"]=="progress"
    await b.call("cancel",key)
    stopped=await b.until(key,lambda h:h["stop_reason"]=="cancelled")
    # The only change in this page is the live final row settling in place.
    assert hot["events"][-1].pop("streaming") and hot["events"][-1]["message_ref"]
    assert stopped["before"]==hot["before"] and stopped["events"]==hot["events"]
    refreshed=await b.call("transcript",key,"--before",cursor)
    assert [e["position"] for e in refreshed["events"]]==[e["position"] for e in previous["events"]]
    late,reverse=refreshed["events"][1:3]
    assert late["id"]==first["id"] and late["status"]=="failed" and late["output"]=="stopped"
    assert late["truncated"] and late["name"]=="Write" and late["attachments"]==[{"path":"plan.md"}]
    assert reverse["id"]==second["id"] and reverse["name"]=="Reverse" and reverse["status"]=="done"
    detail=await b.call("tool-detail",key,late["id"],"--before",cursor,"--raw")
    assert [e.get("status") for e in json.loads(detail["text"])]==["in_progress",None,"failed"]
    await b.call("close",key)


def seed_busy(root):
    import sqlite3
    sid="a0000000-0000-4000-8000-000000000001"
    home=root/".gemini"/"antigravity-cli"
    log=home/"brain"/sid/".system_generated"/"logs"/"transcript_full.jsonl"
    log.parent.mkdir(parents=True)
    (home/"conversations").mkdir()
    index=home/"conversation_summaries.db"
    with sqlite3.connect(index) as db:
        db.execute("CREATE TABLE conversation_summaries(conversation_id TEXT, workspace_uris TEXT, step_count INTEGER)")
        db.execute("INSERT INTO conversation_summaries VALUES(?,?,?)",(sid,json.dumps([root.as_uri()]),5))
    db.close()
    with sqlite3.connect(home/"conversations"/(sid+".db")) as steps:
        steps.execute("CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_payload BLOB)")
        steps.executemany("INSERT INTO steps VALUES(?,?)",[(i,b"private binary") for i in range(6)])
    steps.close()
    return index,log


async def busy_history(b,root,key,prior):
    import sqlite3
    index,log=seed_busy(root)
    def step(index,kind,**extra):
        return json.dumps(dict(step_index=index,type=kind,created_at="2026-10-09T12:23:01Z",**extra))+"\n"
    data=step(0,"USER_INPUT",source="USER_EXPLICIT",content="<USER_REQUEST>my question</USER_REQUEST>")
    data+=step(1,"PLANNER_RESPONSE",content="checking",input_tokens=15,output_tokens=4,
        tool_calls=[dict(name="run_command",id="call",args=json.dumps(dict(command="echo ok",password="secret")))])
    data+=step(2,"GENERIC",tool_call_id="call",content="ok",exit_code=0,status="DONE")
    data+=step(4,"ERROR_MESSAGE",content="engine failed")
    log.write_text(data+'{"step_index":5')
    first=await b.call("watch",key,"--since",prior)
    page=first["snapshot"]
    assert page["writer_busy"] and page["history_source"]=="local" and page["partial"],page
    assert page["history_state"]=="failed",page
    user,answer,call,error=page["events"]
    assert user["text"]=="my question" and user["timestamp"]=="2026-10-09T12:23:01Z"
    assert answer["text"]=="checking" and answer["usage"]["input_tokens"]==15
    assert call["status"]=="done" and call["output"]=="ok" and call["exit_code"]==0
    assert error["role"]=="system" and "错误" in error["text"] and "engine failed" not in str(page)
    assert "secret" not in str(page) and "private binary" not in str(page)
    details=(await b.call("tool-detail",key,call["id"]))["text"]
    assert "echo ok" in details and "secret" not in details
    assert (await b.call("watch",key,"--since",first["cursor"]))=={"cursor":first["cursor"]}
    log.write_text(data+step(5,"PLANNER_RESPONSE",content="updated"))
    later=await b.call("watch",key,"--since",first["cursor"])
    assert later["snapshot"]["events"][-1]["text"]=="updated"
    pending_data=step(0,"USER_INPUT",source="USER_EXPLICIT",content="<USER_REQUEST>my question</USER_REQUEST>")
    pending_data+=step(1,"PLANNER_RESPONSE",content="checking",
        tool_calls=[dict(name="run_command",id="pending",args=json.dumps(dict(command="echo wait")))])
    pending_data+=step(2,"GENERIC",tool_call_id="pending",content="",status="PENDING")
    log.write_text(pending_data)
    pending=(await b.call("watch",key,"--since",later["cursor"]))["snapshot"]
    assert pending["history_state"]=="waiting_confirmation",pending
    # A later command can reuse the same offset, length and native ID.
    assert later["snapshot"]["events"][2]["id"]==call["id"]
    log.write_text(data.replace("echo ok","echo no"))
    await b.call("tool-detail",key,call["id"],error="NO_HISTORY")
    # Cut a page between a planner call and its result.
    log.write_text(data+"".join(step(i,"PLANNER_RESPONSE",content=str(i)) for i in range(5,67)))
    tail=await b.call("transcript",key)
    head=await b.call("transcript",key,"--before",str(tail["before"]))
    tool,=[e for e in head["events"]+tail["events"] if e["kind"]=="tool"]
    assert tool["status"]=="done" and tool["name"]=="run_command" and tool["output"]=="ok"
    # Untyped mirror links stay in place, but can never expose local paths.
    link=dict(uri="file:///INTERNAL_TEST/photo",mime_type="image/png")
    media=[link,dict(data="iVBORw0KGgo=",mime_type="image/png"),dict(uri=" "),link]
    log.write_text(step(0,"USER_INPUT",content="C:/visible",media=media)+
        step(1,"PLANNER_RESPONSE",media=media,tool_calls=[dict(name="chart",id="img")])+
        step(2,"GENERIC",tool_call_id="img",media=media,status="DONE")+
        step(3,"SYSTEM_MESSAGE",content="INTERNAL_TEST")+
        step(4,"ERROR_MESSAGE",error={"message":"INTERNAL_TEST"})+
        step(5,"CONTEXT_CHECKPOINT")+step(6,"PLANNER_RESPONSE",media=[link]*13))
    page=await b.call("transcript",key)
    assert page["mirror_format"]==2 and "INTERNAL_TEST" not in str(page)
    user,model,tool,error,checkpoint,many=page["events"]
    assert user["text"]=="C:/visible" and model["text"]==""
    assert "错误" in error["text"] and "压缩" in checkpoint["text"]
    for row in (user,model,tool):
        left,image,right=row["attachments"]
        assert left==right=={"unavailable":True} and image["mime"]=="image/png"
    assert len(many["attachments"])==12 and many["truncated"]
    assert "INTERNAL_TEST" not in str(await b.call("tool-detail",key,tool["id"]))
    phone=root/"mirror-reader"
    peer=await b.call("identity",state=phone)
    addr=await b.call("address")
    await b.call("grant",peer,"--machine")
    remote=await b.call("transcript",key,to=addr,state=phone)
    assert "INTERNAL_TEST" not in str(remote) and remote["events"][1]["attachments"][0]=={"unavailable":True}
    await b.call("revoke",peer)
    await b.call("transcript",key,to=addr,state=phone,error="DENIED")

    async def pages(data):
        log.write_bytes(data.encode())
        result=[]
        before=None
        for _ in range(10):
            args=["--before",str(before)] if before is not None else []
            page=await b.call("transcript",key,*args)
            result.append(page)
            if page.get("before") is None:return result
            assert before is None or page["before"]<before
            before=page["before"]
        raise AssertionError("mirror pagination did not finish")

    def lines(numbers):
        return "".join(step(i,"USER_INPUT",content=str(i)) for i in numbers)
    def texts(result):
        return [e["text"] for p in reversed(result) for e in p["events"]]
    with sqlite3.connect(index) as db:
        db.execute("UPDATE conversation_summaries SET step_count=67")
    db.close()
    for gap in [None,1,2,3,66]:
        nums=[n for n in range(67) if n!=gap]
        result=await pages(lines(nums))
        assert texts(result)==list(map(str,nums))
        assert any(p["history_incomplete"] for p in result)==(gap is not None)
    dup=await pages(lines([0,1,2,3,3,*range(4,67)]))
    assert texts(dup)==list(map(str,range(67))) and dup[0]["history_incomplete"]
    for ids in ([0,1,3,2,*range(4,67)], [0,1,2,2,*range(3,67)]):
        data="".join(step(i,"USER_INPUT",content=str(j)) for j,i in enumerate(ids))
        got=await pages(data)
        assert len(texts(got))==len(ids) and any(p["history_incomplete"] for p in got)
    unknown=await pages(lines(range(66))+step(66,"FUTURE",content="INTERNAL_TEST"))
    assert unknown[0]["history_unrecognized"] and "INTERNAL_TEST" not in str(unknown)
    # The 128-event budget can cut before the row budget.
    weighted=await pages(lines([0,1])+"".join(step(i,"PLANNER_RESPONSE",content=str(i),
        tool_calls=[dict(name="check",args={})]) for i in range(3,67)))
    assert weighted[0]["history_incomplete"] and len(weighted[0]["events"])==128
    huge=step(5,"USER_INPUT",content="x"*(16<<20))
    for suffix in (huge.rstrip(), huge+huge+lines([6])):
        got=await pages(lines(range(5))+suffix)
        assert texts(got)==["0","1","2","3","4"]+(["6"] if suffix.endswith("\n") else [])
        assert any(p["history_incomplete"] for p in got)
    exact=step(66,"USER_INPUT",content="66").rstrip("\n").ljust((16<<20)-1)+"\n"
    aligned=await pages(lines(range(66))+exact)
    assert texts(aligned)==list(map(str,range(67))) and not any(p["history_incomplete"] for p in aligned)
    assert any(p["history_incomplete"] for p in await pages(lines(range(65))+exact))
    assert (await pages(""))[0]["history_incomplete"]
    cursor=(await pages(lines(range(67))))[0]["before"]
    await b.call("grant",peer,"--machine")
    await b.call("transcript",key,"--before",str(cursor),to=addr,state=phone,error="BAD_CURSOR")
    remote=await b.call("transcript",key,to=addr,state=phone)
    await b.call("transcript",key,"--before",str(remote["before"]),to=addr,state=phone)
    await b.call("revoke",peer)
    replacement=log.with_suffix(".new")
    replacement.write_text(lines(range(67)))
    replacement.replace(log)
    await b.call("transcript",key,"--before",str(cursor),error="BAD_CURSOR")
    # The local mirror can outgrow the managed in-memory timeline.
    log.write_text("".join(step(i,"USER_INPUT",source="USER_EXPLICIT",content=str(i)) for i in range(1140)))
    found=[]
    args=[]
    while True:
        page=await b.call("transcript",key,*args)
        found[:0]=[int(e["text"]) for e in page["events"]]
        if page.get("before") is None:break
        args=["--before",str(page["before"])]
    assert found==list(range(1140))
    with sqlite3.connect(index) as db:
        db.execute("UPDATE conversation_summaries SET workspace_uris=?",(json.dumps([root.parent.as_uri()]),))
    db.close()
    assert not (await b.call("transcript",key))["events"]
    assert not (await b.call("list"))
    assert not (root/"calls").exists()


def check_content(view):
    first,second,pdf,link,tool=view["events"][-5:]
    assert first["text"]=="first answer" and first["timestamp"]=="2026-10-01T13:00:00Z"
    assert second["text"]=="second answer" and first["message_ref"]!=second["message_ref"]
    assert [row["attachments"][0]["mime"] for row in [first,second,pdf,tool]]==[
        "image/png","audio/wav","application/pdf","image/png"]
    assert link["attachments"]==[dict(unavailable=True)] and "file:///private" not in str(view)
    assert view["usage"]["last_cost"]==dict(amount=0.25,currency="USD")
    assert "iVBORw0KGgo=" not in str(view)
    return second["attachments"][0]["id"]


async def acp_history(root):
    root.mkdir()
    env={"HOME":str(root),"PATH":str(fixture_path(root)),"TMPDIR":str(root),"LANG":"C.UTF-8","USER":"tester"}
    (root/"acp-startup").write_text("archive")
    async with Bridge(env,root,root/"state",("--network","direct")) as b:
        slow=root/"acp-handshake-delay"
        slow.write_text("2.4")
        partial=await b.call("library","--defer-acp")
        assert not partial["items"] and partial["antigravity_history"]=="pending",partial
        row,=(await b.call("library","--project",str(root),"--query","Archived"))["items"]
        slow.unlink()
        key=row["session"]
        assert row["can_resume"] and row["can_fork"] and row["engine"]=="antigravity"
        assert row["title"]=="Archived CLI "+"档"*110+"🌷上海末尾"
        hit,=(await b.call("library","--query","上海末尾"))["items"]
        assert hit["session"]==key
        # A failed verification cannot authorize a pin or retire the old listing.
        broken=root/"broken-directory"
        broken.touch()
        await b.call("pin",key,"--pinned","true",error="BAD_ACP")
        stale=await b.call("library")
        assert stale["antigravity_history"]=="stale" and stale["items"]==[hit],stale
        broken.unlink()
        empty=root/"empty-directory"
        empty.touch()
        await b.call("transcript",key,error="NO_HISTORY")
        cleared=await b.call("library")
        assert not cleared["items"] and "antigravity_history" not in cleared,cleared
        empty.unlink()
        assert (await b.call("pin",key,"--pinned","true"))["pinned"]
        page=await b.call("transcript",key)
        assert "timestamp" not in page["events"][0]
        assert page["can_upload"] and page["model_options"][0]["id"]=="a"
        assert [e.get("role",e["kind"]) for e in page["events"]]==["user","tool","assistant"],page
        assert page["events"][-1]["text"]=="replayed" and not await b.call("list")
        (root/"rich-replay").touch()
        rich=await b.call("transcript",key)
        assert rich["events"][-6]["text"]=="more text"
        sound=check_content(rich)
        assert (await b.call("attachment",key,sound))["data"].startswith("UklGR")
        (root/"rich-replay").unlink()
        # Native ownership may change without an ACP updatedAt change.
        (root/"held").touch()
        taken=await b.call("watch",key,"--since",page["observation"])
        assert taken["snapshot"]["writer_busy"] and taken["snapshot"]["can_fork"]
        assert not taken["snapshot"]["events"]
        assert (await b.call("watch",key,"--since",taken["cursor"]))=={"cursor":taken["cursor"]}
        await busy_history(b,root,key,taken["cursor"])
        assert (await b.call("create","--resume",key,"--id","busy"))["detail"]=="WRITER_BUSY"
        native_id="a0000000-0000-4000-8000-000000000001"
        await b.call("new","--resume",native_id,error="WRITER_BUSY")
        assert not (root/"resume-called").exists()
        (root/"held").unlink()
        (root/"resume-race").touch()
        await b.call("new","--resume",native_id,error="WRITER_BUSY")
        assert (root/"resume-called").exists()
        (root/"resume-race").unlink()
        (root/"held").touch()
        fork=await b.call("create","--fork",key,"--harness","antigravity","--id","child")
        assert fork["state"]=="idle",fork
        (root/"held").unlink()
        (root/"ambiguous").touch()
        await b.call("watch",key,"--since",taken["cursor"],error="NO_HISTORY")
        (root/"ambiguous").unlink()
        (root/"no-fork").touch()
        restored=await b.call("transcript",key)
        assert restored["can_resume"] and not restored["can_fork"]
        assert restored["events"][-1]["text"]=="replayed"
        (root/"no-fork").unlink()
        assert (await b.call("transcript",key))["can_fork"]
        phone=root/"reader"
        peer=await b.call("identity",state=phone)
        addr=await b.call("address")
        await b.call("grant",peer,fork["session"],"--write")
        await b.call("transcript",key,to=addr,state=phone,error="DENIED")
        await b.call("scope",peer,"--workspace")
        (root/"load-updates").touch()
        replay=await b.call("transcript",key,to=addr,state=phone)
        assert replay["events"][-1]["text"]=="replayed" and replay["model_options"]==page["model_options"]
        (root/"moved").mkdir()
        await b.call("transcript",key,to=addr,state=phone,error="NO_HISTORY")
        (root/"moved").rmdir()
        (root/"ambiguous").touch()
        assert (await b.call("create","--resume",key,"--id","collision"))["detail"]=="NO_HISTORY"
        (root/"ambiguous").unlink()
        # Two ACP cold starts (directory + load) must fit the outer deadline.
        slow.write_text("8.3")
        resumed=await b.call("create","--resume",key,"--id","continue")
        slow.unlink()
        assert resumed["state"]=="idle",resumed
        live=resumed["session"]
        assert live!=fork["session"] and (await b.call("history",live))["events"][-1]["text"]=="replayed"
        assert (await b.call("models",live))["models"]==["a","b"]
        assert (await b.call("create","--resume",key,"--id","reuse"))["session"]==live
        await b.call("send",live,"rich-reply","--id","rich")
        reply=await b.until(live,lambda s:not s["active_turn"])
        check_content(reply)
        assert reply["usage"]["last_turn"]["totalTokens"]==12
        turn=reply["usage"]["turn_ref"]
        for text in ("no-usage","failed-turn","zero-usage","wait"):
            await b.call("send",live,text,"--id",text)
            if text=="wait":
                pending=(await b.call("history",live))["usage"]
                assert pending["turn_status"]=="pending" and "last_turn" not in pending
                await b.call("cancel",live)
            usage=(await b.until(live,lambda s:not s["active_turn"]))["usage"]
            assert usage["turn_ref"]!=turn and usage["used"]==12 and "cost" not in usage
            assert usage["last_tokens"]==dict(totalTokens=17)
            turn=usage["turn_ref"]
            if text=="zero-usage":
                assert usage["last_turn"]==dict(inputTokens=0) and usage["turn_status"]=="reported"
            else:
                assert "last_turn" not in usage and usage["turn_status"]=="unreported"
        await b.call("configure","antigravity","--model","b")
        closed=await b.call("close",live)
        assert closed["history"]["session"]==key and closed["history"]["pinned"]
    async with Bridge(env,root,root/"state") as b:
        catalog=await b.call("catalog")
        saved,=catalog["harnesses"]["antigravity"]
        assert saved["saved"] and saved["id"]==catalog["defaults"]["model"]=="b"
        task=await b.call("create","--id","cold")
        assert (await b.call("history",task["session"]))["current_model"]=="b"
        assert not any(m.get("saved") for m in (await b.call("catalog"))["harnesses"]["antigravity"])
        await b.call("close",task["session"])
        # Model-dependent options can change on a different client. Scope reads
        # detect the change without sending the catalog or probing another CLI.
        (root/"acp-startup").write_text("options")
        active=await b.call("create","--harness","antigravity","--model","b","--effort","high","--id","known")
        await b.call("configure","antigravity","--model","b","--effort","high")
        before=await b.call("catalog","--scope-only")
        assert "harnesses" not in before
        await b.call("send",active["session"],"switch","--model","a","--id","temporary")
        await b.until(active["session"],lambda page:not page["active_turn"])
        after=await b.call("catalog")
        assert after["acp_revision"]!=before["acp_revision"]
        assert after["acp_revision"]==(await b.call("catalog","--scope-only"))["acp_revision"]
        pending,=[m for m in after["harnesses"]["antigravity"] if m["id"]=="b"]
        assert pending["efforts"]==["high"] and pending["saved_effort"]
        assert not (await b.call("models",active["session"]))["options"][1]["efforts"]
        created=await b.call("create","--id","saved-effort")
        assert (await b.call("history",created["session"]))["engine_settings"]["effort"]=="high"


async def quota_sources(root):
    from datetime import datetime, timezone
    root.mkdir()
    env={"HOME":str(root),"PATH":fixture_path(root),"TMPDIR":str(root),"LANG":"C.UTF-8","USER":"tester"}
    now=int(datetime.now(timezone.utc).timestamp())
    folder=root/".codex"/"sessions"
    folder.mkdir(parents=True)
    def sample(offset,**limits):
        return dict(type="event_msg",timestamp=datetime.fromtimestamp(now+offset,timezone.utc).isoformat(),
                    payload=dict(type="token_count",rate_limits=limits))
    def log(i,*events):
        head=dict(type="session_meta",payload=dict(id=f"00000000-0000-4000-8000-{i:012}",cwd=str(root)))
        (folder/f"{i}.jsonl").write_text("".join(json.dumps(row)+"\n" for row in (head,*events)))
    async def read(**reply):
        (root/"quota-live").write_text(json.dumps(reply))
        async with Bridge(env,root,root/"svc",("--network","direct")) as b:
            return await b.call("quota","codex")

    # Native startup is included in the deadline. Never serve stale windows
    # for an unverified account after timeout, even during the retry interval.
    async with Bridge(env,root,root/"svc",("--network","direct")) as b:
        delay=root/"agy-quota-delay"
        reads=delay.with_suffix(".reads")
        delay.write_text("9")
        fresh,again=await asyncio.gather(*(b.call("quota","antigravity","--refresh") for _ in range(2)))
        assert fresh==again and fresh["status"]=="ok" and len(fresh["windows"])==2
        assert len(reads.read_text().splitlines())==1
        delay.write_text("30")
        failed=await b.call("quota","antigravity","--refresh")
        assert failed["live_error"]=="timeout" and failed["retry_after"]==5 and not failed.get("windows")
        delay.write_text("0")
        assert await b.call("quota","antigravity")==failed
        await asyncio.sleep(5.1)
        assert (await b.call("quota","antigravity"))["status"]=="ok"
        pids=reads.read_text().splitlines()
        assert len(pids)==3
        try:os.kill(int(pids[1]),0)
        except ProcessLookupError:pass
        else:raise AssertionError("timed-out usage process survived")
        delay.write_text("login")
        signed_out=await b.call("quota","antigravity","--refresh")
        assert signed_out["status"]=="sign_in" and not signed_out.get("windows")

    # The legacy single bucket can lack an ID. An explicit ID still wins
    # over the compatibility field name or even a contradictory map key.
    live=root/"quota-live"
    live.write_text(json.dumps(dict(result=dict(rateLimits=dict(primary=dict(usedPercent=24))))))
    async with Bridge(env,root,root/"svc",("--network","direct")) as b:
        old=await b.call("quota","codex")
        assert old["source"]=="standalone" and old["windows"][0]["remaining"]==76,old
        live.write_text(json.dumps(dict(result=dict(rateLimits=dict(secondary=dict(usedPercent=28,windowDurationMins=10080))))))
        assert await b.call("quota","codex")==old
        slow=root/"slow-quota"
        slow.touch()
        fresh,again=await asyncio.gather(b.call("quota","codex","--refresh"),
            b.call("action",stdin=b'{"op":"quota","harness":"codex","refresh":true}'))
        slow.unlink()
        assert fresh==again and fresh["source"]=="standalone",fresh
        assert [w["remaining"] for w in fresh["windows"]]==[72],fresh
        assert len((root/"quota-reads").read_text().splitlines())==2
        assert await b.call("quota","codex")==fresh
    other=dict(limitId="other",primary=dict(usedPercent=91))
    log(1,sample(-10,limit_id="other",primary=dict(used_percent=91)))
    log(2,sample(-90000,primary=dict(used_percent=12)))
    none=await read(result=dict(rateLimitsByLimitId=dict(codex=other),rateLimits=other))
    assert none["status"]=="unavailable" and none["live_error"]=="empty",none

    # Validate each event before choosing the latest, both in one tail and
    # across files. An explicit sign-in request rules out a history fallback.
    log(1,sample(-60,limit_id="codex",primary=dict(used_percent=11),private="not-public"),
        sample(-600,primary=dict(used_percent=22)),
        sample(-30,limit_id="other",primary=dict(used_percent=91)),sample(-15))
    log(2,sample(3600,primary=dict(used_percent=88)))
    log(3,sample(-5,primary=dict(used_percent=77,resets_at=now-1)),
        sample(-2,primary=dict(used_percent=21,resets_at="unknown")))
    history=await read(result=dict(rateLimitsByLimitId=dict(codex={}),rateLimits=other))
    assert history["source"]=="history" and history["observed"]==now-60,history
    assert history["windows"][0]["remaining"]==89 and "not-public" not in str(history),history
    auth=await read(error=dict(code=401,message="private credentials"))
    assert auth["status"]=="sign_in" and "windows" not in auth and "private" not in str(auth),auth
    denied=await read(error=dict(code=403,message="quota denied"))
    assert denied["live_error"]=="forbidden" and "windows" not in denied,denied
    assert (await read(error=dict(code=-32000,message="Not signed in")))["status"]=="sign_in"
    # A proxy challenge must not suppress the still-valid local reading.
    proxy=await read(error=dict(code=407,message="Proxy Authentication Required"))
    assert proxy.get("source")=="history" and proxy["live_error"]=="unavailable",proxy
    assert proxy["retry_after"]==5
    # A transport error mentioning the login server is not a login prompt.
    for name in ("claude","agy"):
        cli=root/name
        cli.write_text("""#!/usr/bin/env python3
import json, sys
from pathlib import Path
if Path("network").exists():
    sys.exit(Path("network").read_text())
if sys.argv[1:]==["usage","--json"]:
    print(json.dumps({"error":"请先登录"}))
    sys.exit(1)
frame=json.loads(sys.stdin.readline())
if Path("sdk-result").exists():
    print(Path("sdk-result").read_text())
    sys.exit(1)
print(json.dumps({"type":"control_response","response":{"request_id":frame["request_id"],
    "subtype":"error","error":"Login required"}}))
""")
        cli.chmod(0o700)
        env[f"BRIDGE_{name.upper()}_EXE"]=str(cli)
    async with Bridge(env,root,root/"svc") as b:
        async def recheck():
            await b.call("action",stdin=b'{"op":"engine_check"}')
        for diagnostic,expected in [
                ("","sign_in"),("Connection timeout to login server","unavailable"),
                ("407 Proxy Authentication Required","unavailable"),
                ("No authentication required. Connection failed","unavailable"),
                ("Please run /login","sign_in")]:
            if diagnostic:
                (root/"network").write_text(diagnostic)
            await recheck()
            for name in ("claude","antigravity"):
                assert (await b.call("quota",name))["status"]==expected,(name,diagnostic)
        (root/"network").unlink()
        # Claude can end before acknowledging get_usage, just as during initialize.
        for details,expected in [
                (dict(subtype="error_during_execution",startup_failure_reason="org_signin_ended"),"sign_in"),
                (dict(subtype="error_during_execution",startup_failure_reason="gateway_signin_required"),"sign_in"),
                (dict(subtype="success",is_error=True,api_error_status=401),"sign_in"),
                (dict(subtype="success",is_error=True,api_error_status=503),"unavailable"),
                (dict(subtype="success",is_error=False,result="Please run /login"),"unavailable")]:
            (root/"sdk-result").write_text(json.dumps(dict(type="result",private="not-public",**details)))
            await recheck()
            report=await b.call("quota","claude")
            assert report["status"]==expected and "not-public" not in str(report),report
    assert not (root/"opened").exists() and not (root/"unexpected-turn").exists()


async def installation_paths(root):
    # No login shell. A custom Codex installer directory is engine-specific,
    # while npm and pnpm publish commands for multiple engines.
    root.mkdir()
    tools=Path(fixture_path(root))
    custom,prefix,pnpm=root/"OpenAI tools",root/"npm",root/"pnpm"
    expected={"codex":custom/"codex","claude":prefix/"bin/claude","antigravity":pnpm/"bin/agy"}
    for path in expected.values():
        path.parent.mkdir(parents=True)
    (tools/"codex").rename(expected["codex"])
    (tools/"agy").rename(expected["antigravity"])
    for file in [custom/"claude",expected["claude"],root/"agy"]:
        file.write_text("#!/bin/sh\nexit 75\n")
        file.chmod(0o700)
    volta,bun=root/"active volta",root/"active bun"
    env=dict(HOME=str(root),PATH=".::"+str(tools),TMPDIR=str(root),
             CODEX_INSTALL_DIR=str(custom),npm_config_prefix=str(prefix),PNPM_HOME=str(pnpm),
             VOLTA_HOME=str(volta),BUN_INSTALL=str(bun))
    async def scan(b):
        return await b.call("action",stdin=b'{"op":"engine_check"}')
    async with Bridge(env,root,root/"state") as b:
        # A desktop restart can inherit the active prefixes while the default
        # directories still contain working executables from an old install.
        stale=[root/".npm-global/bin/claude",root/".local/share/pnpm/agy",
               root/".volta/bin/codex",root/".bun/bin/codex"]
        for path in stale:
            path.parent.mkdir(parents=True)
            path.symlink_to(custom/"claude")
        active=[volta/"bin/codex",bun/"bin/codex"]
        for path in active:
            path.parent.mkdir(parents=True)
            path.symlink_to(expected["codex"])
        (tools/"codex").symlink_to(expected["codex"])
        for path in [tools/"codex",*active]:
            rows=await scan(b)
            assert rows["codex"]["path"]==str(path),rows
            path.unlink()
        assert (await scan(b))["codex"]["path"]==str(stale[2])
        for path in stale[2:]:
            path.unlink()
        rows=await scan(b)
        assert {k:v.get("path") for k,v in rows.items()}=={k:str(v) for k,v in expected.items()},rows
        assert (await b.call("quota","antigravity"))["status"]=="ok"
        assert (await b.call("probe"))["managed"]
        for path in stale[:2]:
            path.unlink()
        # ENOENT while launching an installed script need not mean the CLI
        # itself disappeared. Distinguish the missing interpreter on both paths.
        cli=expected["claude"]
        assert (await b.call("catalog"))["installations"]["claude"]["selected"]
        cli.unlink()
        assert (await b.call("quota","claude"))["status"]=="missing"
        # Reinstalled at the same location before the next catalog check.
        cli.write_text("#!/missing/bridge-test-interpreter\n")
        cli.chmod(0o700)
        assert (await b.call("catalog"))["installations"]["claude"]["selected"]
        usage=await b.call("quota","claude")
        assert usage["status"]=="unavailable" and usage["live_error"]=="launch",usage
        task=await b.call("create","--harness","claude","--id","broken-launcher")
        failed=await b.call("send",task["session"],"synthetic","--id","broken-send")
        assert failed["detail"]=="HARNESS_START_FAILED",failed
        # npm publishes a text placeholder here until Claude's postinstall succeeds.
        launcher=prefix/"lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe"
        launcher.parent.mkdir(parents=True)
        launcher.write_text('echo "not installed"')
        launcher.chmod(0o755)
        expected["claude"].unlink()
        proxy=prefix/"claude-link"
        proxy.symlink_to(launcher)
        expected["claude"].symlink_to(proxy)
        assert (await scan(b))["claude"]["status"]=="incomplete"
        launcher.write_bytes(b"\x7fELF fixture")
        assert (await scan(b))["claude"]["path"]==str(expected["claude"])
        # An nvm launcher needs its own interpreter even before a login shell.
        node=root/".nvm/versions/node/v22.0.0/bin"
        node.mkdir(parents=True)
        (node/"node").symlink_to(sys.executable)
        agy=node/"agy"
        agy.write_text("#!/usr/bin/env node\n"+expected["antigravity"].read_text())
        agy.chmod(0o755)
        expected["antigravity"].unlink()
        assert (await scan(b))["antigravity"]["path"]==str(agy)
        assert (await b.call("probe"))["managed"]
        other=node.parents[1]/"v24.0.0/bin"
        other.mkdir(parents=True)
        # A partial install without an executable interpreter is not a choice.
        (other/"node").write_text("#!/bin/sh\nexit 75\n")
        (other/"node").chmod(0o600)
        assert (await scan(b))["antigravity"]["path"]==str(agy)
        (other/"node").chmod(0o700)
        assert (await scan(b))["antigravity"]["status"]=="not_found"
        # The selected version's interpreter must beat an older system Node.
        (tools/"node").symlink_to(custom/"claude")
        # A stable alias may follow npm's own symlink past bin into the
        # package. It selects one installed version without a current link.
        payload=node.parent/"lib/node_modules/@openai/codex/bin/codex.js"
        payload.parent.mkdir(parents=True)
        payload.write_text(expected["codex"].read_text().replace("env python3","env node"))
        payload.chmod(0o755)
        (node/"codex").symlink_to(payload)
        alias=root/".local/bin/codex"
        alias.parent.mkdir(parents=True,exist_ok=True)
        alias.symlink_to(node/"codex")
        (root/"quota-live").touch()
        assert (await scan(b))["codex"]["path"]==str(alias)
        assert (await b.call("quota","codex"))["status"]=="ok"
        alias.unlink()
        (node/"codex").unlink()
        # The whole bin directory can be linked while agy itself is a file.
        alias.parent.rmdir()
        alias.parent.symlink_to(node,target_is_directory=True)
        assert (await scan(b))["antigravity"]["path"]==str(alias.parent/"agy")
        assert (await b.call("probe"))["managed"]
        alias.parent.unlink()
        (root/".nvm/current").symlink_to(node.parent)
        assert (await b.call("probe"))["managed"]
        if sys.platform=="darwin":
            bundled=root/"Applications/Codex.app/Contents/Resources/codex"
            bundled.parent.mkdir(parents=True)
            expected["codex"].rename(bundled)
            assert (await scan(b))["codex"]["path"]==str(bundled)
    # A project change should not rebase the owner's chosen executable.
    async with Bridge(env,root,root/"state",serve_flags=("--agy",".nvm/current/bin/agy")) as b:
        result=await b.call("create","--harness","antigravity","--project",str(custom),"--id","other-project")
        assert result["project"]==str(custom),result
    # An active nvm installation takes precedence over an old current link.
    (other/"agy").symlink_to(custom/"claude")
    (root/".nvm/current").unlink()
    (root/".nvm/current").symlink_to(other.parent)
    async with Bridge(dict(env,NVM_BIN=str(node)),root,root/"state") as b:
        assert (await scan(b))["antigravity"]["path"]==str(agy)
        assert (await b.call("probe"))["managed"]
    env.update(BRIDGE_CODEX_EXE=str(custom/"claude"),
               BRIDGE_CLAUDE_EXE="relative/claude",BRIDGE_AGY_EXE=str(root/"missing"))
    async with Bridge(env,root,root/"state") as b:
        rows=await scan(b)
        assert rows["codex"]["selected"]=="configured" and rows["codex"]["path"]==env["BRIDGE_CODEX_EXE"]
        for key,path in [("claude",env["BRIDGE_CLAUDE_EXE"]),("antigravity",env["BRIDGE_AGY_EXE"])]:
            assert rows[key]["status"]=="incomplete" and rows[key]["sources"]==["configured"],rows
            usage=await b.call("quota",key)
            assert usage["live_error"]=="bad_path" and path not in str(usage),usage


async def main(root):
    env={"HOME":str(root),"PATH":os.environ["PATH"],"TMPDIR":str(root),
         "XDG_CONFIG_HOME":str(root/".config"),"XDG_DATA_HOME":str(root/".local"),
         "XDG_CACHE_HOME":str(root/".cache"), "TERM":"dumb","LANG":"C.UTF-8","USER":"tester"}
    state=root/"svc"
    if "--real" in sys.argv:
        async with Bridge(env, root, state) as b:
            p=await b.call("probe")
            assert p["protocol"]==1 and p["managed"] and p["resume"] and not p["attach_existing_tui"],p
            assert p["version"] and p["fork"] and p.get("images") and p["history"] and p["steer"],p
            assert (await b.call("library"))["total"]==0
            print("AGY",p)
            await b.call("new",error="AUTH_REQUIRED")
            await b.call("new","--resume","00000000-0000-4000-8000-000000000009",error="AUTH_REQUIRED")
            assert await b.call("list")==[]
            print("PASS AG01 AG08")
            return
    await installation_paths(root/"installs")
    await quota_sources(root/"quota")
    await acp_history(root/'archive')
    tools = Path(fixture_path(root))
    # Keep the catalog CLI on PATH. Only the ACP engine needs the user fallback.
    local = root / ".local" / "bin"
    local.mkdir(parents=True, exist_ok=True)
    (tools / "agy").rename(local / "agy")
    # A project-local command must not win via "." or an empty PATH entry.
    # A working explicit CLI must still win over a stale user installation.
    for trap in (root / "agy", local / "codex"):
        trap.write_text("#!/bin/sh\nexit 87\n")
        trap.chmod(0o700)
    env["PATH"] = ".::" + str(tools)
    moved=root/"temporary-project"
    moved.mkdir()
    async with Bridge(env,moved,root/"quota-state") as b:
        moved.rmdir()
        # No shared daemon and no history. The installed engine alone can
        # answer both concurrent readers. Never open a thread to read a quota.
        (root/"quota-live").touch()
        a,c=await asyncio.gather(b.call("quota","codex"),b.call("action",stdin=b'{"op":"quota","harness":"codex"}'))
        assert a==c and a["status"]=="ok" and a["windows"][0]["remaining"]==83,a
        assert a["source"]=="standalone" and not a.get("observed") and "not-public" not in str(a) and not (root/"opened").exists()
        assert (root/"quota-reads").read_text().splitlines()==["account/rateLimits/read"]
        assert (await b.call("quota","claude"))["status"]=="missing"
        # A Windows launcher can prefix usage JSON with a blank line and BOM.
        usage=await b.call("quota","antigravity")
        assert usage["status"]=="ok" and usage["windows"][0]["remaining"]==61,usage
    auth=root/"quota-auth"
    for mode,status in [("login","sign_in"),("api","no_plan")]:
        auth.write_text(mode)
        async with Bridge(env,root,root/"quota-state") as b:
            report=await b.call("quota","codex")
            assert report["status"]==status and "not-public" not in str(report),report
            auth.unlink()
            # Logging in or switching to a subscription and explicitly
            # checking again must not keep the old account prompt.
            await b.call("action",stdin=b'{"op":"engine_check"}')
            recovered=await b.call("quota","codex")
            assert recovered["status"]=="ok" and recovered["source"]=="standalone",recovered
    print("PASS QUOTA01")
    async with Bridge(env,root,state,("--network","direct")) as b:
        # Quota and the write path use independent commands. A successful
        # usage read cannot establish ACP protocol compatibility.
        start=root/"acp-startup"
        for version in ("1.6.2","1.6.3","1.6.4","1.99.0"):
            start.write_text(version)
            probe=await b.call("probe")
            assert probe["managed"] and probe["version"]==version
            task=await b.call("create","--harness","antigravity","--id","create-"+version)
            assert task["state"]=="idle",task
            await b.call("close",task["session"])
        start.write_text("thin")
        thin=await b.call("probe")
        assert thin["managed"] and not any(thin[k] for k in ("history","images","steer","resume","fork"))
        await b.call("new","--resume","session-b",error="UNSUPPORTED")
        only=(await b.call("new"))["session"]
        row,=await b.call("list")
        assert "send" in row["actions"] and not {"fork","upload","steer"}.intersection(row["actions"])
        await b.call("close",only)
        # Only the handshake can prove that session/new has not run.
        for case,state_name,reason in [
            ("bad-initialize","rejected","AGY_INVALID_RESPONSE"),
            ("bad-protocol","rejected","AGY_UNSUPPORTED_PROTOCOL"),
            ("missing-caps","rejected","AGY_INVALID_RESPONSE"),
            ("lost-receipt","unknown","BAD_ACP_FRAME"),
        ]:
            start.write_text(case)
            result=await b.call("create","--harness","antigravity","--id","init-"+case)
            assert (result["state"],result["detail"])==(state_name,reason),result
            assert result==await b.call("status","init-"+case)
        assert not await b.call("list") and not (root/"calls").exists()
        for case,reason in [("lost-model","AGY_MODEL_UNCONFIRMED"),
                            ("invalid-model-reply","AGY_MODEL_UNCONFIRMED"),
                            ("refused-model","NATIVE_REJECTED")]:
            start.write_text(case)
            unconfirmed=(await b.call("new"))["session"]
            op=("send",unconfirmed,"no","--id",case,"--model","b")
            result=await b.call(*op)
            assert (result["state"],result["detail"])==("rejected",reason),result
            assert result==await b.call("status",case)==await b.call(*op) and not (root/"calls").exists()
            v=await b.until(unconfirmed,lambda s:s["offline"]==(reason=="AGY_MODEL_UNCONFIRMED"))
            assert v["current_model"]==(None if v["offline"] else "a") and not v["events"]
            await b.call("close",unconfirmed)
        for case in ("images-absent","images-off"):
            start.write_text(case)
            text_only=(await b.call("new"))["session"]
            row,=await b.call("list")
            assert "send" in row["actions"] and "upload" not in row["actions"]
            await b.call("upload",text_only,"image.png","iVBORw0KGgo=",error="UNSUPPORTED")
            assert not (await b.call("history",text_only))["events"]
            await b.call("close",text_only)
        start.write_text("1.5.30")
        p=await b.call("probe")
        assert p["protocol"]==1 and p["resume"]
        session=(await b.call("new"))["session"]
        start.unlink()
        other=(await b.call("new","--resume","session-b"))["session"]
        await b.call("new","--resume","session-b",error="BUSY")
        assert session!=other and len(await b.call("list"))==2
        assert (await b.call("models",session))["models"]==["a","b"]
        assert (await b.call("send",session,"no","--model","c","--id","bad"))["detail"]=="BAD_MODEL"
        assert not (root/"calls").exists()
        assert (await b.call("send",session,"wait","--id","1"))["state"]=="submitted"
        assert (await b.call("send",session,"no","--id","2"))["detail"]=="BUSY"
        rows={r["session"]:r for r in await b.call("list")}
        assert rows[session]["message_preview"]=="wait" and "title" not in rows[session]
        started=rows[session]["turn_started_at"]
        assert started>0 and "upload" in rows[other]["actions"]
        photo=await b.call("upload",other,"sample.png","iVBORw0KGgo=","--finish")
        op=("send",other,"check","--id","3","--model","b","--attachment",photo["token"])
        await asyncio.gather(*[b.call(*op) for _ in range(8)])
        s=await b.until(other,lambda s:s["stop_reason"]=="end_turn")
        reply=s["reply_at"]
        rows={r["session"]:r for r in await b.call("list")}
        assert rows[session]["turn_started_at"]==started and "turn_started_at" not in rows[other]
        assert rows[other]["reply_at"]==reply
        assert rows[other]["message_preview"]=="check" and "sample.png" not in str(rows[other])
        file=next(e["attachments"][0] for e in s["events"] if e.get("attachments"))
        assert file["name"]=="sample.png" and (await b.call("attachment",other,file["id"]))["data"]=="iVBORw0KGgo="
        assert "used b" in str(s) and "FOREIGN" not in str(s) and "PRIVATE" not in str(s)
        assert [e["status"] for e in s["events"] if e["kind"]=="tool"]==["done"]
        assert (root/"calls").read_text().splitlines()==["wait a","check b"]
        await b.call("send",other,"failed-turn","--id","fail-turn")
        await b.until(other,lambda s:s["stop_reason"]=="error" and not s["offline"])
        row=next(r for r in await b.call("list") if r["session"]==other)
        assert row["state"]=="idle" and "send" in row["actions"] and row["reply_at"]==reply
        await b.call("send",other,"recover","--id","next-turn")
        recovered=await b.until(other,lambda s:s["stop_reason"]=="end_turn")
        assert recovered["reply_at"]>reply
        # The ACP peer restarts its call numbering each turn.
        calls=[e for e in recovered["events"] if e["kind"]=="tool"]
        assert [e["status"] for e in calls]==["done","failed"],calls
        assert calls[0]["id"]!=calls[1]["id"]
        assert calls[0]["attachments"]==[{"path":str(b.project/"example.txt"),"line":3}]
        assert not calls[1].get("attachments")
        for call,status in zip(calls,("completed","failed")):
            detail=await b.call("tool-detail",other,call["id"],"--raw")
            first,last=json.loads(detail["text"])
            assert first["toolCallId"]==last["toolCallId"]=="x" and last["status"]==status
        photo=await b.call("upload",other,"仅图片.png","iVBORw0KGgo=","--finish")
        assert (await b.call("send",other,"","--id","image-only","--attachment",photo["token"]))["state"]=="submitted"
        page=await b.until(other,lambda s:not s["active_turn"] and "image received" in str(s))
        message=next(e for e in reversed(page["events"]) if e.get("role")=="user")
        assert not message["text"] and message["attachments"][0]["name"]=="仅图片.png"
        print("PASS REC01/antigravity")
        turn = (await b.call("history",session))["active_turn"]
        assert turn
        await acp_branch(b, root, session)
        assert (await b.call("history",session))["active_turn"] == turn
        await b.call("cancel",session)
        await b.until(session,lambda s:s["stop_reason"]=="cancelled")
        await b.call("send",session,"permission","--id","4")
        await b.until(session,lambda s:not s["active_turn"] and "approval denied" in str(s))
        assert (await b.call("send",session,"ambiguous-permission","--id","ambiguous-permission"))["state"]=="submitted"
        v=await b.until(session,lambda s:s.get("pending") or not s["active_turn"])
        assert not v.get("pending") and sum(e.get("text")=="approval denied" for e in v["events"])==2,v
        await b.call("send",session,"changed-request","--id","changed-request")
        v=await b.until(session,lambda s:"both sent" in str(s))
        assert not v.get("pending"),v["pending"]
        await b.until(session,lambda s:not s["active_turn"] and s["events"][-1].get("text")=="both sent approval denied")
        await acp_tool_pages(b)
        print("PASS AG02 AG03 AG04 AG05 AG06 SEND11 SEND12 TOOL01/antigravity")
        addr=await b.call("address")
        phone=root/"peer"
        peer=await b.call("identity",state=phone)
        async def remote(*args,**kw):
            return await b.call(*args,to=addr,state=phone,**kw)
        await remote("list",error="DENIED")
        await b.call("grant",peer,session)
        rows=await remote("list")
        assert len(rows)==1 and rows[0]["session"]==session and "send" not in rows[0]["actions"]
        await b.call("scope",peer,"--files","--file-mode","project")
        (root/"task-note.txt").write_text("one task")
        assert (await remote("read-file","task-note.txt","--session",session))["text"]=="one task"
        await remote("files","--session",other,error="DENIED")
        await remote("files","--project",str(root),error="DENIED")
        await remote("file-roots",error="DENIED")
        child=root/"shared"
        child.mkdir()
        await b.call("scope",peer,"--files","--file-mode","custom","--file-root",str(child))
        task,=await remote("list")
        scope=await remote("catalog","--scope-only")
        assert task["task_files"] is False and not task.get("project")
        assert scope["file_policy"]["task_files"] is False and not scope.get("project")
        await remote("files","--session",session,error="DENIED")
        assert (await remote("file-roots"))["roots"][0]["path"]==str(child)
        await b.call("send",session,"many-chunks","--id","many-chunks")
        full=(await b.until(session,lambda s:not s["active_turn"]))["events"][-1]
        preview=(await remote("history",session))["events"][-1]
        assert full["text"]=="界"*4095+"🌱\n"+"计\t数"*1024+"终"*4097 and not full["truncated"]
        assert preview["text"]==full["text"][:4096] and preview["truncated"] and "_text" not in preview
        assert preview["timestamp"]==full["timestamp"]
        await remote("history",other,error="DENIED")
        await remote("shutdown",error="DENIED")
        await remote("send",session,"no","--id","5",error="DENIED")
        await b.call("grant",peer,session,"--write","--interrupt")
        assert (await remote("send",session,"once","--id","5"))["state"]=="submitted"
        await remote("send",session,"once","--id","5")
        assert (root/"calls").read_text().count("once a")==1
        await b.until(session,lambda s:not s["active_turn"])
        await remote("send",session,"wait","--id","6")
        active = (await remote("list"))[0]["actions"]
        assert "models" in active and "send_with_model" not in active and "fork" not in active
        assert (await remote("models",session))["models"] == ["a","b"]
        turn=(await remote("history",session))["active_turn"]
        assert turn
        await remote("cancel",session,error="DENIED")
        assert (await remote("interrupt",session,"expired","--id","7"))["detail"]=="STALE_TURN"
        op_stop=("interrupt",session,turn,"--id","8")
        first=await remote(*op_stop)
        assert first["state"]=="submitted" and first["detail"]==turn
        await b.until(session,lambda s:s["stop_reason"]=="cancelled")
        assert await remote(*op_stop)==first
        print("PASS INT01/antigravity INT02/antigravity")
        await workspace(b,root,session,other,peer,remote)
        await b.call("revoke",peer)
        await remote("history",session,error="DENIED")
        print("PASS NET01 PAIR03 PAIR04 POL02 POL05")
        await b.call("close",other)
        assert len(await b.call("list"))==1
    async with Bridge(env,root,state) as b:
        assert (await b.call("catalog"))["defaults"]["model"]=="sonnet"
        assert (await b.call("status","3"))["state"]=="submitted"
        assert (await b.call(*op))["state"]=="submitted"
        assert (root/"calls").read_text().count("check b")==1
        assert not await b.call("list")
        assert (await b.call("send",other,"stale","--id","6"))["detail"]=="STALE_BINDING"
        reader,writer=await asyncio.open_unix_connection(state/"owner.sock")
        writer.write(b'{"op":"shutdown","role":"owner"}\n')
        assert not json.loads(await reader.readline())["ok"]
        writer.close()
        print("PASS AG07 POL03")


    await moved_claude(env,root)

if __name__=="__main__":
    with tempfile.TemporaryDirectory(dir=os.getenv("LAB_TMPDIR","/tmp"),prefix="br-") as d:
        asyncio.run(main(Path(d)))
