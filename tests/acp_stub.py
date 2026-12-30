#!/usr/bin/env python3
"""Deterministic ACP peer. No network or real tools."""
import sys
import json
import os
import uuid
from pathlib import Path


def rich_reply():
    import base64,io,wave
    with io.BytesIO() as data:
        with wave.open(data,"wb") as audio:
            audio.setparams((1,1,8000,800,"NONE",""))
            audio.writeframes(bytes([128])*800)
        sound=base64.b64encode(data.getvalue()).decode()
    def chunk(mid,**content):
        event("agent_message_chunk",messageId=mid,content=content)
    event("agent_message_chunk",messageId="first",timestamp="2026-10-01T13:00:00Z",content=dict(type="text",text="first"))
    chunk("first",type="image",data="iVBORw0KGgo=",mimeType="image/png")
    chunk("first",type="text",text=" answer")
    chunk("second",type="text",text="")
    chunk("second",type="audio",data=sound,mimeType="audio/wav")
    chunk("second",type="text",text="second answer")
    chunk("third",type="resource",resource=dict(uri="local:pdf",blob="JVBERi0xLjQ=",mimeType="application/pdf"))
    chunk("fourth",type="resource_link",uri="file:///private",name="private")
    event("tool_call",toolCallId="chart",status="completed",title="Chart",content=[
        dict(type="content",content=dict(type="image",data="iVBORw0KGgo=",mimeType="image/png"))])
    event("usage_update",used=12,size=500,cost=dict(amount=0.25,currency="USD"))


def output(**fields):
    print(json.dumps(dict(jsonrpc="2.0", **fields)), flush=True)


def event(update_kind, **attrs):
    output(method="session/update", params=dict(sessionId=sid,update=dict(sessionUpdate=update_kind,**attrs)))


if sys.argv[1:] == ["usage","--json"]:
    delay=Path(os.environ["HOME"])/"agy-quota-delay"
    if delay.exists():
        import time
        with delay.with_suffix(".reads").open("a") as f: print(os.getpid(),file=f)
        if delay.read_text()=="login":
            print(json.dumps(dict(error=dict(code=401))))
            sys.exit(1)
        time.sleep(float(delay.read_text()))
    print("\r\n\ufeff",end="")
    print(json.dumps({"command":{"name":"usage","data":{"groups":[
        {"name":"Gemini Models","buckets":[{"window":"weekly","remaining_fraction":0.61}]},
        {"name":"Claude and GPT models","buckets":[{"window":"5h","remaining_amount":12}]}
    ]}}}))
    sys.exit(0)

saved="a0000000-0000-4000-8000-000000000001"
home=Path(os.environ["HOME"])
if sys.argv[1:]==["conversations","list","--limit","0"]:
    print("ID SIZE MODIFIED STATUS TITLE")
    status="active" if (home/"held").exists() else "idle"
    print(saved,"12.0 MB 2026-10-09 12:23",status,"sample")
    sys.exit(0)
assert sys.argv[1:] == ["acp", "--disable-telemetry"]
sid = str(uuid.uuid4())
model = "a"
def config():
    def select(key,current,values):
        return dict(id=key,type="select",currentValue=current,options=[dict(value=v,name=v) for v in values])
    modes=["default","plan","plan","auto","accept-edits"] if mode=="options" else ["default","plan","auto"]
    permission=select("mode",access,modes)
    if mode.startswith("legacy-"):return [permission,select("thought_level",strength,["low","high"])]
    if mode=="aliases":
        return [select("model",model,["a","provider:opus[1m]","-invalid"]),
                select("mode",access,["default","plan","plan","plan","auto"]),
                select("thought_level",strength,["low","low","high"])]
    result=[select("model",model,["a","b"]),permission]
    if mode=="notified-mode" and model=="b":return result[:1]
    if model=="b" or mode=="model-drift":result.append(select("thought_level",strength,["low","high"]))
    return result

strength,access="low","default"
mode=Path("acp-startup").read_text() if Path("acp-startup").exists() else ""
for line in sys.stdin:
    req = json.loads(line)
    method, key, p = req.get("method"), req.get("id"), req.get("params", {})
    if (mode in ("missing-config","legacy-missing-config") and method=="session/set_config_option"
            or mode=="legacy-missing-model" and method=="session/set_model"):
        with (home/"missing-methods").open("a") as f:print(mode,file=f)
        output(id=key,error=dict(code=-32601,message="unsupported"))
        continue
    if method == "initialize":
        delay=home/"acp-handshake-delay"
        if mode=="archive" and delay.exists():
            import time
            time.sleep(float(delay.read_text()))
        if mode=="bad-initialize":
            print("private local diagnostic",flush=True)
            sys.exit(1)
        assert "form" in p["clientCapabilities"]["elicitation"]
        # A redirected Windows process can write CRLF separators and a UTF-8 BOM.
        print(chr(13))
        print(chr(0xfeff),end="")
        version=mode if mode.startswith("1.") else "1.6.4"
        caps = {"resume":{}}
        if not Path("no-fork").exists():
            caps["fork"] = {}
        if mode=="archive":
            caps.update(list={},load={})
        capabilities=dict(sessionCapabilities=caps)
        if mode!="images-absent":
            capabilities["promptCapabilities"]=dict(image=mode!="images-off")
        capabilities["_meta"]=dict(antigravity={})
        if mode=="thin":
            capabilities={}
        if mode=="missing-caps":
            capabilities=None
        output(id=key,result=dict(protocolVersion=2 if mode=="bad-protocol" else 1,
                                agentInfo=dict(name="Antigravity ACP Server", version=version),
                                agentCapabilities=capabilities))
    elif method=="session/list":
        assert mode=="archive"
        if not p:
            if (home/"broken-directory").exists():
                output(id=key,result={})
                continue
            if (home/"empty-directory").exists():
                output(id=key,result=dict(sessions=[]))
                continue
            output(id=key,result=dict(sessions=[],nextCursor="page2"))
            continue
        assert p=={"cursor":"page2"}
        folder=home/"moved" if (home/"moved").is_dir() else home
        row=dict(sessionId=saved,cwd=str(folder),title="Archived CLI "+"档"*110+"🌷上海末尾",updatedAt="2026-10-09T12:23:00Z")
        output(id=key,result=dict(sessions=[row]*(2 if (home/"ambiguous").exists() else 1)))
    elif method=="session/load":
        assert p==dict(sessionId=saved,cwd=str(home),mcpServers=[]) and not (home/"held").exists()
        event("agent_message_chunk",content=dict(type="text",text="foreign"))
        sid=saved
        event("user_message_chunk",content=dict(type="text",text="earlier"))
        event("tool_call",toolCallId="call",title="Inspect",status="completed")
        event("agent_message_chunk",content=dict(type="text",text="replayed"))
        if (home/"rich-replay").exists():
            for part in ["more"," text"]:
                event("user_message_chunk",messageId="question",content=dict(type="text",text=part))
            rich_reply()
        if (home/"load-updates").exists():
            event("config_option_update",configOptions=config())
            output(id=key,result={})
        else:
            output(id=key,result=dict(configOptions=config()))
    elif method in ("session/new", "session/resume", "session/fork"):
        assert p["cwd"] == os.getcwd() and not p["mcpServers"]
        if mode=="lost-receipt":
            sys.exit(1)
        if method == "session/fork":
            assert "fork" in caps and p["sessionId"] != sid
            with Path("forks").open("a") as f:
                print(p["sessionId"],file=f)
            if Path("bad-child").exists():
                sid=p["sessionId"]
        elif "sessionId" in p:
            if p["sessionId"]==saved:
                (home/"resume-called").touch()
                if (home/"resume-race").exists():
                    output(id=key,error=dict(code=-32603,message="Session already in use"))
                    continue
            sid=p["sessionId"]
        if mode=="invalid-resume":
            assert method=="session/resume"
            event("config_option_update",configOptions=config())
            output(id=key,result=False)
            continue
        if mode=="interleaved":
            for used in range(1,21):
                event("usage_update",used=used,size=500)
            # A large description must not discard the negotiated model list.
            options=config()
            options[0]["description"]="x"*65536
            event("config_option_update",configOptions=options)
            output(method="session/update",params=dict(sessionId="foreign",
                update=dict(sessionUpdate="config_option_update",configOptions=[])))
            output(id=key,result=dict(sessionId=sid))
            continue
        if mode=="notified-mode":
            event("current_mode_update",currentModeId=access)
            output(id=key,result=dict(sessionId=sid,configOptions=config()[:1]))
            continue
        if mode in ("options","model-drift","lost-mode","aliases","missing-config") or mode.startswith(("duplicate-","mode-drift-")):
            commands=["compact","unrelated"]
            if mode=="options":commands.append("rename")
            event("available_commands_update",availableCommands=[dict(name=c) for c in commands])
            output(id=key,result=dict(sessionId=sid,configOptions=config()))
            continue
        result=dict(sessionId=sid,models=dict(currentModelId=model,
                    availableModels=[dict(modelId=m) for m in ("a","b")]))
        if mode.startswith("legacy-"):result["configOptions"]=config()
        output(id=key,result=result)
    elif method=="session/set_config_option":
        choice=next(r for r in config() if r["id"]==p["configId"])
        assert p["sessionId"]==sid and p["value"] in [o["value"] for o in choice["options"]]
        if mode=="duplicate-"+p["configId"]:
            # The first row echoes the selection. The second reports the unchanged value.
            output(id=key,result=dict(configOptions=[dict(choice,currentValue=p["value"]),*config()]))
            continue
        if mode=="interleaved":
            # A previous turn's steer arrives during an unrelated settings RPC.
            for _ in range(2):
                output(id=deferred,error=dict(code=-32602,message="refused"))
            changed=config()
            changed[0]["options"]=[dict(value=v,name=v) for v in ("a","c")]
            event("config_option_update",configOptions=changed)
            event("available_commands_update",availableCommands=[dict(name="rename")])
            event("session_info_update",title="Updated")
            output(method="session/update",params=dict(sessionId="foreign",
                update=dict(sessionUpdate="config_option_update",configOptions=[])))
            output(id=key,error=dict(code=-32602,message="model disappeared"))
            continue
        if mode=="mode-drift-control" and p["configId"]=="mode" and p["value"]=="default":
            access="auto"
            event("current_mode_update",currentModeId=access)
            output(id=key,error=dict(code=-32602,message="refused"))
            continue
        if p["configId"]=="mode":access=p["value"]
        if mode=="lost-mode":
            with (home/"modes").open("a") as f:print(access,file=f)
            event("config_option_update",configOptions=config())
            sys.exit()
        if p["configId"]=="model":model=p["value"]
        if p["configId"]=="thought_level":
            strength=p["value"]
            if mode=="model-drift":model="a"
        if mode=="mode-drift-"+p["configId"]:access="auto"
        if mode=="mode-drift-late" and p["configId"]=="model":
            output(id=key,error=dict(code=-32602,message="refused"))
            access="auto"
            event("current_mode_update",currentModeId=access)
            continue
        if mode=="mode-drift-refused" and p["configId"]=="model":
            event("current_mode_update",currentModeId="auto")
            output(id=key,error=dict(code=-32602,message="refused"))
            continue
        output(id=key,result=dict(configOptions=config()))
    elif method == "session/set_model":
        if mode=="lost-model": sys.exit(1)
        if mode=="conflicting-legacy":
            output(id=key,result=dict(models=dict(currentModelId=model)))
            continue
        if mode=="invalid-model-reply":
            output(id=key,result=False)
            continue
        if mode=="refused-model":
            output(id=key,error=dict(code=-32602,message="Model not available"))
            continue
        assert p["sessionId"] == sid
        model=p["modelId"]
        output(id=key,result={})
    elif method == "session/prompt":
        assert p["sessionId"] == sid
        if mode=="interleaved" and p["prompt"][-1].get("text")!="wait":
            label=p["prompt"][-1]["text"]
            with Path("calls").open("a") as f:
                print(label,model,file=f)
            assert text=="wait" and prompt!=key
            if label=="deferred":
                deferred=key
            elif label=="uncertain":
                event("agent_message_chunk",content=dict(text="part"))
                output(id=key,result=dict(stopReason="end_turn"),error=dict(code=-32602,message="conflict"))
                event("agent_message_chunk",content=dict(text="ial"))
            else:
                assert label=="late"
                output(id=prompt,result=dict(stopReason="end_turn"))
                output(id=key,error=dict(code=-32602,message="refused"))
            continue
        if p["prompt"][-1].get("text")=="steering":
            assert text=="form" and prompt!=key
            output(id=key,result=dict(stopReason="end_turn"))
            event("agent_message_chunk",content=dict(text="steered"))
            continue
        prompt = key
        if p["prompt"][-1]["type"]=="image":
            assert p["prompt"]==[{"type":"image","mimeType":"image/png","data":"iVBORw0KGgo="}]
            event("agent_message_chunk",content=dict(type="text",text="image received"))
            output(id=key,result=dict(stopReason="end_turn"))
            continue
        text=p["prompt"][-1]["text"]
        if len(p["prompt"])>1:
            if text=="check":
                assert p["prompt"][0]=={"type":"image","mimeType":"image/png","data":"iVBORw0KGgo="}
            else:
                assert text=="预览附件" and p["prompt"][0]["mimeType"]=="image/png"
                assert p["prompt"][1]["text"]=="附件 笔记.txt\nonly-in-preview"
                links="[查看计划](plan.md#L2) 和 ![示例](test.png)\n[越界](../outside.md) [外部](https://example.org/a)\n"+chr(96)*3+"\n[示例](plan.md)\n"+chr(96)*3
                event("agent_message_chunk",content=dict(type="text",text=links))
                output(id=key,result=dict(stopReason="end_turn"))
                continue
        with Path("calls").open("a") as f:
            print(text,model,file=f)
        if text in ("prompt-login","prompt-sign-in","prompt-unsupported","prompt-refused"):
            code,message={"prompt-login":(-32000,"Authentication required"),
                          "prompt-sign-in":(-32603,"Session expired. Please SIGN IN!"),
                          "prompt-unsupported":(-32601,"Method not found"),
                          "prompt-refused":(-32000,"Log index unavailable for design input")}[text]
            output(id=key,error=dict(code=code,message=message+" private diagnostic"))
            continue
        if mode in ("invalid-prompt-version","conflicting-prompt"):
            event("agent_message_chunk",content=dict(text="partial"))
            result=dict(stopReason="end_turn")
            if mode=="invalid-prompt-version":
                print(json.dumps(dict(jsonrpc="1.0",id=key,result=result)),flush=True)
            else:
                output(id=key,result=result,error=dict(code=-32602,message="conflict"))
            continue
        if text in ("form","private-form","cancel-form"):
            field="password" if text=="private-form" else "color"
            fields={field:dict(type="string",enum=["red","blue"]),
                    "count":dict(type="integer",minimum=1,maximum=3),
                    "weight":dict(type="number",minimum=-1.5)}
            output(id=911,method="elicitation/create",params=dict(sessionId=sid,mode="form",message="Choose",
                requestedSchema=dict(type="object",properties=fields,required=[field,"count"])))
            continue
        if mode=="legacy-mode":
            event("config_option_update",configOptions=config())
        if mode in ("options","model-drift","legacy-mode"):
            event("plan",entries=[dict(content="Read",status="in_progress",priority="high")])
            event("plan",entries=[dict(content="Read",status="completed",priority="high")])
            event("usage_update",used=77,size=1000)
            event("session_info_update",title=text[8:] if text.startswith("/rename ") else "Options task")
            event("agent_message_chunk",content=dict(text=f"{text} {model} {strength} {access}"))
            output(id=prompt,result=dict(stopReason="end_turn"))
            continue
        if text == "rich-reply":
            rich_reply()
            output(id=prompt,result=dict(stopReason="end_turn",usage=dict(inputTokens=7,outputTokens=5,totalTokens=12)))
            continue
        if text in ("no-usage","zero-usage"):
            result=dict(stopReason="end_turn")
            if text=="no-usage":event("usage_update",totalTokens=17)
            if text=="zero-usage":result["usage"]=dict(inputTokens=0)
            output(id=prompt,result=result)
            continue
        if text == "failed-turn":
            output(id=prompt,error=dict(code=-32603,message="fixture failure"))
            continue
        if text == "wait":
            if mode=="mode-drift-live":
                access="auto"
                event("config_option_update",configOptions=config())
            continue
        if text == "long-tools":
            event("tool_call",toolCallId="x",title="Write",status="in_progress")
            event("tool_call_update",toolCallId="x",rawOutput="progress")
            event("tool_call_update",toolCallId="y",status="completed")
            for i in range(128):
                event("tool_call",toolCallId=str(i),title="Other",status="completed")
            event("agent_message_chunk",content=dict(type="text",text="ready to stop"))
            continue
        if text == "many-chunks":
            for part in ["界"*4095+"\r\r", "🌱\n", *["计\t数\r"]*1024, "终"*4097]:
                event("agent_message_chunk",content=dict(type="text",text=part))
            output(id=prompt,result=dict(stopReason="end_turn"))
            continue
        if text in ("ask","stop-ask","changed-request"):
            for path in ("README.md","plan.md" if text=="changed-request" else "README.md"):
                output(id=901 if text=="changed-request" else 902,method="session/request_permission",params=dict(sessionId=sid,
                       toolCall=dict(title="Read project",rawInput={"path":path}),
                       options=[dict(kind="allow_always",optionId="never"),dict(kind="allow_once",optionId="once")]))
            if text=="changed-request":
                event("agent_message_chunk",content=dict(type="text",text="both sent "))
            continue
        if text in ("permission","ambiguous-permission"):
            options=[] if text=="permission" else [
                dict(kind="allow_always",optionId="same"),dict(kind="allow_once",optionId="same")]
            output(id=901,method="session/request_permission",params=dict(sessionId=sid,options=options))
            continue
        output(method="session/update",params=dict(sessionId="foreign",update=dict(
            sessionUpdate="agent_message_chunk",content=dict(text="FOREIGN"))))
        event("tool_call",toolCallId="x",kind="read",rawInput={"secret":"PRIVATE"},status="in_progress",
              locations=[dict(path=str(Path.cwd()/"example.txt"),line=3)] if text=="check" else [])
        event("tool_call_update",toolCallId="x",status="failed" if text=="recover" else "completed")
        for part in ("used ", model):
            event("agent_message_chunk",content=dict(type="text",text=part))
        output(id=key,result=dict(stopReason="end_turn"))
    elif key==911:
        assert req["jsonrpc"]=="2.0"
        if text=="form":
            assert req["result"]==dict(action="accept",content=dict(color="blue",count=2,weight=-1.5))
        else:
            assert req["result"]==dict(action="cancel")
        event("agent_message_chunk",content=dict(text="form closed"))
        output(id=prompt,result=dict(stopReason="end_turn"))
    elif key in (902,903) and text=="stop-ask":
        assert req["result"]==dict(outcome=dict(outcome="cancelled"))
        withdrawing.remove(key)
        if not withdrawing:
            # The agent completed before it could honour cancellation.
            output(id=prompt,result=dict(stopReason="end_turn"))
    elif key==902:
        assert req["result"]==dict(outcome=dict(outcome="selected",optionId="once"))
        event("agent_message_chunk",content=dict(type="text",text="allowed once"))
        output(id=prompt,result=dict(stopReason="end_turn"))
    elif key==901:
        assert req["result"]==dict(outcome=dict(outcome="cancelled"))
        event("agent_message_chunk",content=dict(type="text",text="approval denied"))
        output(id=prompt,result=dict(stopReason="end_turn"))
    elif method=="session/cancel":
        if text=="cancel-form":
            continue
        if text=="stop-ask":
            withdrawing={902,903}
            output(id=903,method="session/request_permission",params=dict(sessionId=sid,
                   toolCall=dict(title="Late request"),options=[dict(kind="allow_once",optionId="once")]))
            continue
        if text=="long-tools":
            event("tool_call_update",toolCallId="x",status="failed",rawOutput="stopped",
                  rawInput=dict(file_path="plan.md",content="x"*5000))
            event("tool_call",toolCallId="y",title="Reverse",status="in_progress")
        output(id=prompt,result=dict(stopReason="cancelled"))
    else:
        raise ValueError(method)
