"""Isolated desktop and phone journeys. OS services are substituted."""
import asyncio
import base64
import fcntl
import io
import zipfile
import json
import os
from contextlib import asynccontextmanager
from pathlib import Path
import shutil
import signal
import sys
import re
import tempfile

from PIL import Image
from playwright.async_api import async_playwright, expect
import zxingcpp
from clients import Phone, main
from phone_ui import Device, FileStore, agent_contract, choose_field, touch_targets
from file_preview import download_once,preview_contract,reply_cards,reply_file_limits,reply_references,stream_archive


async def hold_key(page,key):
    await page.keyboard.down(key)
    try:
        await page.keyboard.down(key)
    finally:
        await page.keyboard.up(key)


@asynccontextmanager
async def hold_disabled(page,button):
    # Chromium can emit a click when a disabled button becomes enabled
    # between mouse down and up. Keep both events on the same control.
    await expect(button).to_be_disabled()
    await button.scroll_into_view_if_needed()
    rect=await button.bounding_box()
    point=(rect["x"]+rect["width"]/2,rect["y"]+rect["height"]/2)
    await page.mouse.move(*point)
    await page.mouse.down()
    try:
        yield
        await expect(button).to_be_enabled()
        assert await button.evaluate("(b,xy)=>b.contains(document.elementFromPoint(...xy))",point)
    finally:
        await page.mouse.up()


async def visibility(page,hidden):
    await page.evaluate("""hidden=>{
        if(hidden)Object.defineProperty(document,"hidden",{configurable:true,value:true});
        else delete document.hidden;
        document.dispatchEvent(new Event("visibilitychange"));
    }""",hidden)


async def check_copy_during_composition(pc):
    # A delayed clipboard denial must not commit the IME's preedit by
    # focusing a temporary textarea. Exercise Chromium's real composition.
    cdp=await pc.context.new_cdp_session(pc)
    draft=pc.locator("#text")
    await pc.evaluate("""()=>{
      Object.defineProperty(navigator,"clipboard",{configurable:true,value:{
        writeText:()=>new Promise((ok,no)=>window.rejectCopy=no)
      }});
      window.fallbackCopies=[];
      document.execCommand=()=>{fallbackCopies.push(document.activeElement.value);return true;};
    }""")
    try:
        await draft.fill("继续处理")
        menu=pc.locator("#choicePanel")
        for composing in (True,False):
            await pc.locator("#commands").press("Enter")
            await menu.locator(".actionRow[aria-haspopup]").press("ArrowRight")
            await menu.get_by_role("button",name="项目路径",exact=True).press("Enter")
            await expect(pc.locator("#commands")).to_be_focused()
            if composing:
                await draft.press("End")
                await cdp.send("Input.imeSetComposition",dict(text="fangan",selectionStart=6,selectionEnd=6))
            await pc.evaluate("()=>{window.rejectCopy();delete window.rejectCopy;}")
            if composing:
                await pc.keyboard.insert_text("方案")
                await expect(draft).to_have_value("继续处理方案")
                assert await pc.evaluate("fallbackCopies")==[]
        assert await pc.evaluate("fallbackCopies.length===1&&fallbackCopies[0]===current.project")
    finally:
        await pc.evaluate("""()=>{
          delete navigator.clipboard;delete document.execCommand;
          delete window.rejectCopy;delete window.fallbackCopies;
        }""")
        await cdp.detach()


async def check_file_drop(pc):
    # File drops use the current draft's picker checks. A folder cannot
    # silently reduce a batch, and the transcript is never a drop target.
    cdp=await pc.context.new_cdp_session(pc)
    tray=pc.locator("#attachments .chip")
    draft=pc.locator("#text")
    original=await draft.input_value()
    async def drop(target,*files):
        rect=await target.bounding_box()
        data=dict(files=list(map(str,files)),items=[],dragOperationsMask=1)
        for kind in ("dragEnter","dragOver","drop"):
            await cdp.send("Input.dispatchDragEvent",dict(type=kind,data=data,
                x=rect["x"]+rect["width"]/2,y=rect["y"]+rect["height"]/2))
    try:
        with tempfile.TemporaryDirectory() as folder:
            note=Path(folder)/"拖入.txt"
            note.write_text("test")
            await drop(pc.locator("#commands"),note)
            await expect(tray).to_have_count(0)
            await drop(draft,note)
            await expect(tray).to_contain_text("拖入.txt")
            await drop(draft,note,folder)
            await expect(pc.locator("#dialogBody")).to_contain_text("文件夹")
            await pc.locator("#close").press("Enter")
            await expect(tray).to_have_count(1)
            await expect(draft).to_have_value(original)
            await pc.get_by_role("button",name="移除 拖入.txt").press("Enter")
            await expect(tray).to_have_count(0)
    finally:
        await cdp.detach()


async def check_draft_focus(pc):
    # Each logical line takes the same number of rows. Reflow must keep
    # the active end visible even when Tab has moved on to Attach.
    size=pc.viewport_size
    draft=pc.locator("#text")
    try:
        await draft.fill("\n".join(["段"*36]*36))
        await draft.press("Control+End")
        for _ in range(7):await pc.keyboard.press("ArrowUp")
        await pc.keyboard.press("Shift+Home")
        await pc.keyboard.press("Tab")
        await expect(pc.locator("#attach")).to_be_focused()
        await pc.set_viewport_size({"width":425,"height":715})
        await pc.keyboard.press("Shift+Tab")
        await expect(draft).to_be_focused()
        await pc.wait_for_function("""()=>{
          const field=$("text"),y=field.scrollHeight*28/36;
          return field.selectionDirection==="backward"&&field.selectionStart===28*37&&
            field.scrollTop<=y+2&&field.scrollTop+field.clientHeight>=y+10;
        }""")
        await draft.press("Control+End")
        await draft.hover()
        await pc.mouse.wheel(0,-720)
        await pc.wait_for_function("()=>$('text').scrollTop<$('text').scrollHeight-600")
        await pc.keyboard.press("Tab")
        await pc.set_viewport_size(size)
        await pc.keyboard.press("Shift+Tab")
        await expect(draft).to_be_focused()
        await pc.wait_for_function("()=>$('text').scrollTop<$('text').scrollHeight-200")
    finally:
        await pc.set_viewport_size(size)


async def check_web_settings(pc, capture):
    # Real owner console. Substitute only GitHub's result so CI never needs
    # a public release, a particular installed tag or a network connection.
    checks=[]
    entered,finish=asyncio.Event(),asyncio.Event()
    releases="https://github.com/verdenmax/agent-bridge/releases"
    latest="v99.0.0-beta.10"
    package="AgentBridge-Linux-x86_64.tar.gz"
    root=f"{releases}/download/{latest}/"
    async def lookup(route):
        body=route.request.post_data_json
        if body.get("op")!="check_update":
            return await route.fallback()
        checks.append(body)
        n=len(checks)
        if n==1:
            entered.set()
            await finish.wait()
            return await route.fulfill(json={"ok":False,"error":"UPDATE_LIMIT"})
        update=dict(latest=latest,version="v99.0.0-beta.9",available=True,package=package,
                    release=f"{releases}/tag/{latest}")
        if n==2:
            update.update(issue="UPDATE_MANIFEST")
        elif n==3:
            update.update(size=1048576,download=root+package,checksums=root+"SHA256SUMS.txt")
        elif n==4:
            update.update(version=latest,available=False)
        await route.fulfill(json={"ok":True,"data":update})
    await pc.route("**/rpc",lookup)
    entry=pc.locator("#desktopUpdate")
    back=pc.locator("#dialogBack")
    retry=pc.locator("#recheckUpdate")
    status=pc.locator(".desktopRelease")
    draft=pc.locator("#text")
    try:
        await check_copy_during_composition(pc)
        await check_draft_focus(pc)
        await draft.fill("保留草稿")
        await pc.locator("#settings").click()
        await expect(pc.locator(".desktopVersion")).to_contain_text(re.compile(r"v\d+\.\d+\.\d+"))
        await pc.locator("#engineCheck").click()
        await expect(pc.locator(".detectedEngine")).to_have_count(3)
        await pc.locator("#close").press("Tab")
        await expect(pc.get_by_role("region",name="引擎检测")).to_be_focused()
        await expect(pc.get_by_text("检查 WSL",exact=True)).to_have_count(0)
        await back.click()
        await expect(pc.locator("#engineCheck")).to_be_focused()
        await capture(pc,"web-settings")
        assert not checks
        await entry.click()
        await asyncio.wait_for(entered.wait(),5)
        await expect(retry).to_be_disabled()
        await back.click()
        await expect(entry).to_be_focused()
        await entry.click()
        await expect(retry).to_be_disabled()
        # A short status and a full result share one set of navigation targets.
        async def targets():
            return await pc.evaluate("""()=>["close","recheckUpdate"].map(id=>{
              const r=$(id).getBoundingClientRect();return [r.x,r.y];
            })""")
        checking=await targets()
        releases_link=pc.locator(".releaseFoot a")
        await releases_link.focus()
        finish.set()
        await expect(status).to_contain_text("限制")
        await expect(releases_link).to_be_focused()
        await retry.click()
        await expect(status).to_contain_text("校验清单")
        await expect(status.locator("a")).to_have_attribute("href",f"{releases}/tag/{latest}")
        await expect(releases_link).to_have_attribute("href",releases)
        await retry.click()
        link=status.locator("a.primary")
        await expect(link).to_have_attribute("href",root+package)
        await expect(link).to_have_attribute("rel","noopener noreferrer")
        await expect(status.locator("a").last).to_have_attribute("href",root+"SHA256SUMS.txt")
        assert await targets()==checking
        await capture(pc,"web-update")
        await retry.click()
        await expect(status).to_contain_text("已是最新版本")
        await expect(status.locator("a")).to_have_count(0)
        assert checks==[{"op":"check_update"}]*4
        await back.click()
        await pc.locator("#sendKey").select_option("modifier")
        await pc.locator("#close").click()
        await expect(draft).to_have_value("保留草稿")
        await draft.press("End")
        await draft.press("Enter")
        await expect(draft).to_have_value("保留草稿\n")
        # Exercise the selected shortcut without dispatching an engine turn.
        await draft.fill("/history")
        # Some IMEs release Enter after compositionend. Nor may a cancelled
        # key reach the send path. The next intentional chord still works.
        await draft.evaluate("""field=>{
            for(const flags of [{isComposing:true},{keyCode:229},{cancel:true}]){
                const key=new KeyboardEvent("keydown",{key:"Enter",ctrlKey:true,bubbles:true,cancelable:true,...flags});
                if(flags.cancel)key.preventDefault();
                field.dispatchEvent(key);
            }
        }""")
        await expect(draft).to_have_value("/history")
        await expect(pc.locator("#modal")).to_be_hidden()
        await draft.press("Control+Enter")
        await expect(pc.locator("#modal .historyPanel")).to_be_visible()
        await pc.locator("#close").click()
        await pc.locator("#settings").click()
        await expect(pc.locator("#sendKey")).to_have_value("modifier")
        await pc.locator("#sendKey").select_option("enter")
        await pc.locator("#close").click()
        print("PASS UI29")
    finally:
        finish.set()
        await pc.unroute("**/rpc",lookup)


async def check_history_reply(b,pc):
    # The original CLI can finish a turn without ever registering a live task.
    import datetime
    sid="31000000-0000-4000-8000-000000000001"
    log=b.project/".claude"/"projects"/"passive"/(sid+".jsonl")
    log.parent.mkdir(parents=True,exist_ok=True)
    def append(role,**message):
        with log.open("a") as f:
            f.write(json.dumps(dict(sessionId=sid,cwd=str(b.project),type=role,message=message,
                        timestamp=datetime.datetime.now(datetime.timezone.utc).isoformat()))+"\n")
    append("user",content="Passive task")
    await b.call("create","--resume","log-missing","--id","index-passive")
    await pc.evaluate("sidebar.load(0,120)")
    second_page=pc.locator("#recent .log").nth(60)
    await expect(second_page).to_be_attached()
    await pc.locator("#recent").get_by_text("Passive task",exact=True).click()
    await expect(pc.locator("#messages")).to_contain_text("Passive task")
    await pc.locator("#text").fill("保留草稿")
    # Clearing a failed search should restore the previous directory even
    # if the next query also fails. Neither attempt may touch the draft.
    async def unavailable(route):
        if route.request.post_data_json["op"] not in ("library","transcript"):return await route.fallback()
        if route.request.post_data_json["op"]=="transcript":
            return await route.fulfill(content_type="application/json",body='{"ok":true,"data":')
        await route.fulfill(json={"ok":False,"error":"OFFLINE"})
    await pc.route("**/rpc",unavailable)
    try:
        for term in ("no-such-task-in-this-workspace",""):
            await pc.locator("#filter").fill(term)
            await expect(pc.locator("#recent")).to_contain_text("暂时连不上电脑")
            await expect(pc.locator("#recent").get_by_text("Passive task",exact=True)).to_have_count(0 if term else 1)
        await expect(pc.locator("#text")).to_have_value("保留草稿")
        await pc.evaluate("readHistory()")
        await expect(pc.locator("#messages")).to_contain_text("Passive task")
        await expect(pc.locator("#text")).to_have_value("保留草稿")
        await expect(pc.locator("#send")).to_be_disabled()
    finally:
        await pc.unroute("**/rpc",unavailable)
    # A successful first-page heartbeat must not replace the deeper
    # unfiltered range that was just restored by clearing the search.
    await pc.evaluate("async()=>{nextActivity=0;await refreshDesktop()}")
    await expect(pc.locator("#recent")).not_to_contain_text("暂时连不上电脑")
    await expect(second_page).to_be_attached()
    # /history is independent of the rail. Keep this reader open through
    # a pin and reply from another client without consuming the draft.
    session=await pc.evaluate("current.session")
    await pc.evaluate("library()")
    search=pc.locator("#modal input[type=search]")
    # The index itself is unchanged. A healthy heartbeat still has to
    # restore the interrupted query without clearing its text or focus.
    await pc.route("**/rpc",unavailable)
    try:
        await search.fill("Passive task")
        await expect(pc.locator("#modal .results")).to_contain_text("暂时连不上电脑")
    finally:
        await pc.unroute("**/rpc",unavailable)
    await pc.evaluate("async()=>{nextActivity=0;await refreshDesktop()}")
    await expect(search).to_be_focused()
    await expect(pc.locator("#modal .results")).not_to_contain_text("暂时连不上电脑")
    match=pc.locator("#modal .entry")
    await expect(pc.locator("#modal .caption span")).to_have_text("1")
    await expect(match).to_have_count(1)
    await b.call("pin",session,"--pinned","true")
    append("assistant",content="外部终端已回复",stop_reason="end_turn")
    await b.call("create","--resume","log-missing","--id","index-result")
    await pc.evaluate("async()=>{nextActivity=0;await refreshDesktop()}")
    await expect(match.locator(".pinMark")).to_be_visible()
    await expect(match.locator(".taskUnread")).to_be_visible()
    await expect(search).to_be_focused()
    await b.call("pin",session,"--pinned","false")
    await pc.evaluate("async()=>{nextActivity=0;await refreshDesktop()}")
    await expect(match.locator(".pinMark")).to_have_count(0)
    await expect(search).to_have_value("Passive task")
    await pc.locator("#close").click()
    await expect(pc.locator("#messages")).to_contain_text("外部终端已回复")
    await expect(pc.locator("#text")).to_have_value("保留草稿")
    await expect(pc.locator("#sessionPane .selected .taskUnread")).to_have_count(0)
    # A duplicate affects continuation even without a new Claude reply.
    duplicate=log.parent.with_name("duplicate")/log.name
    duplicate.parent.mkdir(exist_ok=True)
    shutil.copyfile(log,duplicate)
    await b.call("create","--resume","log-missing","--id","index-duplicate-claude")
    await pc.evaluate("async()=>{nextActivity=0;await refreshDesktop()}")
    await expect(pc.locator("#draftError")).to_contain_text("存在多份相同标识")
    await expect(pc.locator("#send")).to_be_disabled()
    duplicate.unlink()
    await b.call("create","--resume","log-missing","--id","index-unique-claude")
    await pc.evaluate("async()=>{nextActivity=0;await refreshDesktop()}")
    await expect(pc.locator("#send")).to_be_enabled()
    await expect(pc.locator("#text")).to_have_value("保留草稿")
    assert await pc.evaluate("current.session")==session
    # A task first seen in the live group must return to this search when it ends.
    query=pc.locator("#filter")
    await query.fill("新建后完成")
    await expect(pc.locator("#recent")).to_contain_text("没有匹配的会话")
    log=b.project/".codex"/"sessions"/"late-search.jsonl"
    log.parent.mkdir(parents=True,exist_ok=True)
    def record(kind,**payload):
        with log.open("a") as f:
            print(json.dumps(dict(type=kind,payload=payload,timestamp=datetime.datetime.now(datetime.timezone.utc).isoformat())),file=f)
    record("session_meta",id="32000000-0000-4000-8000-000000000052",cwd=str(b.project),source="vscode")
    record("event_msg",type="user_message",message="新建后完成")
    record("event_msg",type="task_started",turn_id="search")
    await b.call("create","--resume","log-missing","--id","index-search-start")
    await pc.evaluate("async()=>{nextActivity=0;await refreshDesktop()}")
    await expect(pc.locator("#roster .taskSpinner")).to_be_visible()
    record("response_item",type="message",role="assistant",content=[{"text":"完成答复"}])
    record("event_msg",type="task_complete",turn_id="search")
    await b.call("create","--resume","log-missing","--id","index-search-end")
    await pc.evaluate("async()=>{nextActivity=0;await refreshDesktop()}")
    await expect(pc.locator("#recent .taskUnread")).to_be_visible()
    await expect(query).to_be_focused()
    await expect(pc.locator("#text")).to_have_value("保留草稿")
    # Stopping a later turn should not strand the earlier unread answer.
    record("event_msg",type="task_started",turn_id="cancelled")
    record("event_msg",type="turn_aborted",turn_id="cancelled")
    await b.call("create","--resume","log-missing","--id","index-search-stopped")
    await pc.evaluate("async()=>{nextActivity=0;await refreshDesktop()}")
    await expect(pc.locator("#recent .taskUnread")).to_be_visible()
    draft=pc.locator("#text")
    await draft.evaluate("box=>box.setSelectionRange(1,3,'backward')")
    await pc.locator("#recent .entry").click()
    await expect(pc.locator("#messages")).to_contain_text("完成答复")
    await expect(pc.locator("#messages")).to_contain_text("本轮已中断")
    await expect(pc.locator("#sessionPane .taskUnread")).to_have_count(0)
    # A second client resumes the log after this reader has left it.
    source=await pc.evaluate("current.session")
    # Equal draft values can retain the preceding task's native undo stack.
    await draft.fill("只属于新任务")
    await draft.press("Control+a")
    await pc.keyboard.insert_text("保留草稿")
    await query.fill("Passive task")
    await pc.locator("#recent .entry").click()
    await expect(draft).to_be_editable()
    assert await draft.evaluate("e=>[e.selectionStart,e.selectionEnd,e.selectionDirection]")==[1,3,"backward"]
    await draft.press("Control+z")
    await expect(draft).to_have_value("保留草稿")
    await query.fill("新建后完成")
    await pc.locator("#recent .entry").click()
    await expect(draft).to_have_value("保留草稿")
    await draft.fill("接续前的草稿")
    await query.fill("Passive task")
    # Losing the list while leaving the editor must not discard the last
    # verified source. Its identity is checked again after reconnect.
    await expect(pc.locator("#recent .entry")).to_be_visible()
    await pc.evaluate("""async()=>{
      const original=rpc;
      rpc=(op,...args)=>op==="list"?Promise.reject(Error("OFFLINE")):original(op,...args);
      try{await refresh({writerCheck:true});}finally{rpc=original;}
    }""")
    await pc.locator("#recent .entry").click()
    binding=await b.call("create","--resume",source,"--id","resume-elsewhere")
    await pc.evaluate("refresh()")
    await query.fill("新建后完成")
    live=pc.locator(f'#roster [data-session="{binding["session"]}"]')
    await expect(live).to_be_visible()
    # The original key must still identify a unique source when opened.
    assert await live.evaluate("""async (button,source)=>{
      const call=rpc;
      let checked=false;
      rpc=(op,args)=>{
        if(op!=="watch"||args.session!==source)return call(op,args);
        checked=true;
        return {cursor:"copy",snapshot:{observation:"copy",resume_error:"AMBIGUOUS_HISTORY"}};
      };
      try{await openTask(button.task);return checked&&!$("text").value;}
      finally{rpc=call;}
    }""",source)
    # A second explicit visit can recover even before the old index page loads.
    await pc.evaluate("namesByThread.delete(threadKey(current))")
    await live.click()
    await expect(pc.locator("#text")).to_have_value("接续前的草稿")
    assert await pc.evaluate("key=>!drafts.has(key)",source)


async def check_surface(page, selector, *, dark=False):
    # Check what the user sees, including native dialog defaults and top-layer menus.
    node=page.locator(selector)
    await expect(node).to_be_visible()
    assert await node.evaluate("""(node,dark)=>{
        const style=getComputedStyle(node);
        const light=color=>color.match(/\\d+/g).slice(0,3).every(x=>+x>175);
        return style.backgroundColor!=="rgba(0, 0, 0, 0)" &&
            light(style.backgroundColor)!==dark && light(style.color)===dark;
    }""",dark), (selector,dark)


async def check_child_foreground(page,row):
    # A suspended WebView may reply after the new foreground read.
    await row.evaluate("""row=>{
      const original=rpc,session=row.dataset.session;
      const check=window.childRead={reads:0,restore(){rpc=original;check.release?.();check.earlier?.();}};
      rpc=async(op,args,signal)=>{
        if(op!=="transcript"||args.session!==session)return original(op,args,signal);
        if(args.before!=null){
          await new Promise(resolve=>check.earlier=resolve);
          return {events:[{kind:"text",role:"assistant",text:"旧页迟到"}]};
        }
        const read=++check.reads;
        if(read===1)await new Promise(resolve=>check.release=resolve);
        const text=read===1?"旧记录":read===2?"已重新读取\\n\\n".repeat(64):"最新记录已到达";
        return {before:read===2?1:null,events:[{kind:"text",role:"assistant",position:read,text}]};
      };
    }""")
    try:
        await row.press("Enter")
        await page.wait_for_function("()=>!!childRead.release")
        await visibility(page,True)
        await visibility(page,False)
        await expect(page.locator("#agentMessages")).to_contain_text("已重新读取")
        await page.evaluate("async()=>{childRead.release();await new Promise(requestAnimationFrame)}")
        await expect(page.locator("#agentMessages")).to_contain_text("已重新读取")
        reader=page.locator("#agentMessages")
        await reader.evaluate("v=>v.scrollTop=200")
        latest=reader.get_by_role("button",name="回到最新")
        await expect(latest).to_be_in_viewport(ratio=1)
        await latest.press("Enter")
        assert await reader.evaluate("v=>childRead.reads===2&&atTail(v)")
        # A disjoint tail must remain reachable without moving the old page.
        await reader.evaluate("v=>v.scrollTop=200")
        await expect(latest).to_be_visible()
        await page.evaluate("""async()=>{
          const prior=childPage;
          childPage={...prior,items:prior.items.map(r=>({...r,updated:r.updated+1}))};
          try{await childReading.refresh();}finally{childPage=prior;}
        }""")
        jump=reader.get_by_role("button",name="查看最新记录")
        await expect(jump).to_be_in_viewport(ratio=1)
        assert await reader.evaluate("v=>v.scrollTop===200")
        await reader.evaluate("v=>v.scrollTop=0")
        await page.wait_for_function("()=>!!childRead.earlier")
        await jump.press("Enter")
        await expect(reader).to_contain_text("最新记录已到达")
        await page.evaluate("async()=>{childRead.earlier();await new Promise(requestAnimationFrame)}")
        await expect(reader).not_to_contain_text("旧页迟到")
        await page.locator("#agentClose").press("Enter")
        await expect(row).to_be_focused()
    finally:
        await page.evaluate("()=>{childRead.restore();delete window.childRead}")


async def check_nested_return(page,mobile):
    # Only the visible leaf is queried while its parent is covered. Its
    # filtered running count cannot replace that of the whole sibling list.
    await page.wait_for_function("()=>!!childReading?.page")
    await page.evaluate("""async()=>{
      const reader=childReading,previous=reader.page,original=rpc,poll=childPoll;
      childPoll=Infinity;
      const leaf={...reader.row,session:"log-abcdef011",thread_ref:"leaf",updated:1,
        title:"子 Agent · 核对索引",agent_status:"running"};
      const other={...leaf,session:"log-abcdef012",thread_ref:"other",updated:2};
      const nested={...leaf,session:"log-nested",thread_ref:"nested",title:"子 Agent · 对比表格"};
      let stopped=false,reads=0,lists=0,branches=0,offline=false;
      window.leafCheck={
        reconnect(){offline=false;},
        async interrupt(){offline=true;await childReading.refresh();offline=false;},
        async finish(){
          stopped=true;
          await childReading.refresh();await childReading.refresh();
          if(reads!==2||lists!==1||branches!==2)throw Error("wrong branch or transcript reads");
        },
        async settle(){
          nested.agent_status="completed";childPoll=0;
          await subagents();
          if(reads!==2||lists!==1||branches!==3)throw Error("only the running branch should refresh");
        },
        async complete(){
          other.agent_status="completed";other.updated=4;other.title="子 Agent · 整理数据";
          await childReading.refresh();
          if(reads!==2||lists!==2||branches!==3)throw Error("only the visible list should refresh");
        },
        restore(){rpc=original;childPoll=poll;reader.page=previous;agentSummary($("agentBranch"),previous);syncChildLinks();}
      };
      rpc=async(op,args)=>{
        if(op==="library"&&args?.parent===reader.row.thread_ref){
          if(offline)throw Error("OFFLINE");
          const row=stopped?{...leaf,agent_status:"stopped",updated:3}:leaf;
          if(args.query===leaf.session)return {items:[row],agent_running:stopped?0:1,total:1};
          lists++;
          const items=other.updated>row.updated?[{...other},row]:[row,{...other}];
          return {items,total:2,agent_running:items.filter(r=>r.agent_status==="running").length};
        }
        if(op==="transcript"&&args.session===leaf.session){
          reads++;
          const events=[{kind:"tool",name:"read",id:"leaf-tool",position:1,status:"running"}];
          if(stopped)events.push({kind:"tool",id:"spawn",name:"spawn_agent",agent_ref:nested.thread_ref,
            position:2,status:"done"},{kind:"text",role:"system",text:"本轮已中断",position:3});
          return {events};
        }
        if(op==="library"&&args?.parent===leaf.thread_ref){
          branches++;
          return stopped?{items:[{...nested}],total:1,agent_running:Number(nested.agent_status==="running")}:{items:[],total:0};
        }
        return original(op,args);
      };
      await readBranch(reader);
      offline=true;await readBranch(reader);
    }""")
    try:
        await page.locator("#agentBranch").press("Enter")
        leaf=page.locator('#dialogBody .agentRow[data-session="log-abcdef011"]')
        await expect(leaf).to_contain_text("运行中")
        await expect(leaf).to_contain_text("核对索引 #abcdef011")
        await expect(page.locator('#dialogBody .agentRow[data-session="log-abcdef012"]')).to_contain_text("核对索引 #abcdef012")
        # The public hint can share all but its final digit.
        assert await leaf.evaluate("""b=>{
          const saved=b.style.cssText;
          b.style.maxWidth="240px";b.style.fontSize="20px";
          const hint=b.querySelector(".splitTitle>span:last-child");
          const fits=hint&&hint.clientWidth>=hint.scrollWidth-1;
          b.style.cssText=saved;return fits;
        }""")
        await expect(page.locator("#dialogError")).to_contain_text("暂时连不上电脑")
        await page.evaluate("leafCheck.reconnect()")
        await leaf.press("Enter")
        await expect(page.locator("#agentTitle")).to_have_text("核对索引 #abcdef011")
        await page.wait_for_function("()=>!!childReading?.page")
        await page.evaluate("leafCheck.interrupt()")
        await expect(page.locator("#agentError")).to_contain_text("暂时连不上电脑")
        await page.evaluate("childReading.refresh()")
        await expect(page.locator("#agentError")).to_be_empty()
        await page.evaluate("leafCheck.finish()")
        await expect(page.locator("#agentMessages .interrupted").last).to_be_visible()
        await expect(page.locator("#agentBranch")).to_have_attribute("title","1 个子 Agent，1 个正在执行")
        await page.evaluate("leafCheck.settle()")
        await expect(page.locator("#agentBranch")).to_have_attribute("title","1 个子 Agent")
        if mobile:assert await page.evaluate("bridgeBack()")
        else:await page.keyboard.press("Escape")
        await expect(leaf).to_be_focused()
        await expect(leaf).to_contain_text("已停止")
        await expect(leaf).to_contain_text("核对索引 #abcdef011")
        await expect(page.locator("#dialogBody .agentRow").first).to_have_attribute("data-session","log-abcdef011")
        await expect(page.locator("#agentBranch")).to_have_attribute("title","2 个子 Agent，1 个正在执行")
        await page.evaluate("leafCheck.complete()")
        await expect(page.locator("#dialogBody .agentRow").first).to_contain_text("已完成")
        await expect(leaf).not_to_contain_text("#abcdef011")
        await expect(leaf).to_be_focused()
        await expect(page.locator("#agentBranch")).to_have_attribute("title","2 个子 Agent")
        if mobile:assert await page.evaluate("bridgeBack()")
        else:await page.keyboard.press("Escape")
    finally:
        await page.evaluate("()=>{leafCheck.restore();delete window.leafCheck}")


async def check_tool_expand(page):
    """A pointer opening a long group must see its first step."""
    await page.evaluate("""()=>{
      const steps=Array.from({length:48},(_,i)=>({kind:"tool",id:"read"+i,name:"read",status:"done"}));
      draw({events:[...steps,{role:"assistant",text:"done"}]});end();
    }""")
    try:
        header=page.locator("#messages .steps>summary")
        await header.click()
        assert await header.evaluate("""summary=>{
          const view=$("scroll");
          // A scrollbar can trigger resize before the toggle event retires
          // the previous follow state. Exercise that ordering on overlays too.
          reflowReader(view,{...pages,following:true});
          if(!summary.parentElement.open||!visibleWithin(summary,view)||atTail(view))return false;
          if(!mobile)return true;
          // Back from a sheet in a shorter viewport must leave the original
          // step tappable above the floating return-to-latest button.
          const row=summary.parentElement.querySelectorAll(".activity")[24];
          row.focus({preventScroll:true});
          view.scrollTop+=row.getBoundingClientRect().bottom-view.getBoundingClientRect().bottom;
          trackTranscript();
          row.click();dismiss();
          const rect=row.getBoundingClientRect();
          return document.activeElement===row&&row.contains(document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2));
        }""")
    finally:
        await page.evaluate("draw(snapshot)")


async def check_spawn_return(page):
    # The parent completes while the child owns focus. Back must still reveal
    # the original tool even though its group has just been folded.
    mobile=await page.evaluate("""()=>{
      const sample={kind:"tool",name:"spawn_agent",status:"done",id:"spawn",agent_ref:"unknown"};
      const unknown=mobile?childLink(sample,current):toolCard(sample,true).querySelector("[data-agent-ref]");
      if(!unknown.hidden)throw Error("unrelated child linked");
      sample.agent_ref=childPage.items[0].thread_ref;
      window.sampleSteps=[sample,{kind:"tool",name:"read",id:"next",status:"running"}];
      draw({events:sampleSteps,active_turn:"turn"});
      return mobile;
    }""")
    source=page.locator("#messages .activity" if mobile else "#messages .record>summary").first
    # New output can arrive between pressing the call and releasing it.
    await source.evaluate("""node=>node.addEventListener("pointerdown",()=>{
      sampleSteps[0].output="pending worker";draw({events:sampleSteps,active_turn:"turn"});
    },{once:true})""")
    await source.click()
    link=page.locator("#dialogBody [data-agent-ref]" if mobile else "#messages [data-agent-ref]")
    await link.press("Enter")
    await expect(page.locator("#agentDialog")).to_contain_text("Verified by worker")
    await check_nested_return(page,mobile)
    # A sibling pushes the opened child beyond the first page while the
    # reader is open. The spawning tool did not open the header list.
    await page.evaluate("""async()=>{
      const original=rpc,worker=childPage.items[0],parent=current.thread_ref;
      const sibling={...worker,session:"other-child",thread_ref:"other-thread"};
      const stopped={...worker,agent_status:"stopped",updated:worker.updated+1};
      const group=$("agentMessages").querySelector(".steps");
      group.open=true;
      const summary=group.querySelector("summary");
      summary.focus();
      let reads=0;
      rpc=async(op,args)=>{
        if(op==="library"&&args?.parent===parent)
          return {items:[args.offset?stopped:sibling],next:args.offset?null:1,total:2};
        const page=await original(op,args);
        if(op==="transcript"&&args.session===worker.session){
          reads++;
          page.events.push({kind:"tool",id:"later",name:"read",status:"running",position:"later"},
            {role:"system",text:"本轮已中断",position:"end"});
        }
        return page;
      };
      try{
        for(let i=0;i<2;i++){childPoll=0;await subagents();}
        if(reads!==1||!$("agentMessages").querySelector(".steps .turnEnd"))
          throw Error("missing or repeated child update");
        if(!group.open||document.activeElement!==summary)throw Error("child refresh reset reading");
      }finally{rpc=original;}
    }""")
    await page.evaluate("""()=>{
      sampleSteps[0].output="worker";sampleSteps[1].status="done";
      draw({events:[...sampleSteps,{role:"assistant",text:"Done"}]});
      delete window.sampleSteps;
    }""")
    if mobile:assert await page.evaluate("bridgeBack()")
    else:await page.locator("#agentClose").click()
    await expect(source if mobile else link).to_be_focused()
    await expect(source if mobile else link).to_be_in_viewport(ratio=1)
    if not mobile:
        await link.press("Enter")
        await expect(page.locator("#agentDialog")).to_contain_text("Verified by worker")
        # The reader can outlast its listing. Keep the missing link hidden.
        await page.evaluate("""()=>{
          childPage={...childPage,items:childPage.items.slice(0,1),total:1};
          syncChildLinks();
        }""")
        await page.keyboard.press("Escape")
        await expect(link).to_be_hidden()
        await expect(source).to_be_focused()
    await page.evaluate("async()=>{childPoll=0;await subagents();draw(snapshot)}")


def history_line(index):
    # Some rows must rewrap when the reader narrows.
    suffix=" 重新排版后仍能找到上一段文字。" * 8 if index<160 and index%4==1 else ""
    if index==215:suffix=" 核对每个段落的换行和阅读位置。"*160
    if index==38:suffix=" sample"*36+" invoice-912"
    return f"History line {index}"+suffix


async def check_tool_interrupt(page):
    """An interruption closes its preceding tools, even in a log without turn IDs."""
    await page.evaluate("""()=>{
      const thread={session:"sample",engine:"codex"};
      const tool={kind:"tool",id:"first",name:"read",status:"done"};
      const stop={role:"system",text:"本轮已中断"},compact={role:"system",text:"已压缩上下文"};
      const render=(...events)=>messageNodes(events,{active_turn:"next"},{thread});
      const pending={...tool,id:"waiting",status:"running"};
      const [group,next,...extra]=render(pending,{...tool,id:"second",status:"failed"},compact,stop,tool);
      if(extra.length||!group.matches(".steps:not([open])")||!next?.matches(".activityLog,.liveSteps"))
        throw Error("interruption must end the previous group");
      const title=group.querySelector("summary").textContent;
      if(!["2 个工具步骤","1 步未成功","已中断"].every(text=>title.includes(text)))
        throw Error("incorrect interrupted summary: "+title);
      group.open=true;
      const labels=[...group.querySelectorAll(".record>.tool,.activity")].map(n=>n.textContent);
      if(!labels[0].includes("未返回结果")||labels[0].includes("正在")||pending.status!=="running"||
         labels[1].split("失败").length!==2)throw Error("contradictory tool status: "+labels);
      if(group.querySelector(".compaction")?.textContent!==compact.text||
         group.querySelector(".activityLog").lastElementChild.textContent!==stop.text)
        throw Error("lost progress or interruption");
      for(const rows of [render(stop,tool),render(tool,{...stop,turn_boundary:true}),
                         render({...tool,turn:"a"},{...stop,turn:"b"}),
                         render(tool,{...stop,text:"需要确认"}),render(compact,stop)]){
        if(rows.length!==2||!rows.some(node=>node.matches(".note[open]")))throw Error("hidden system note");
      }
      const typed={...stop,notice:"turn_aborted"};
      const [end,detail]=render(typed,{...typed,text:"本轮已中断，保留草稿"});
      if(!end.matches(".turnEnd")||end.textContent!==stop.text||!detail.matches(".note[open]")||
         detail.lastElementChild.textContent!=="本轮已中断，保留草稿")throw Error("lost interruption details");
      // A long interrupted run keeps its per-page cursors and one stop notice.
      const older=document.createElement("div"),body=document.createElement("div");
      const prepend=events=>prependRows(messageNodes(events,{},{thread}),older,body);
      body.append(...render({...tool,turn:"a"},stop));
      prepend([compact,{...pending,pageEnd:72}]);
      prepend([{...pending,pageEnd:31}]);
      const calls=[...older.querySelectorAll(".record,.activity")].map(node=>node.toolEvent);
      if(calls.map(e=>e.pageEnd).join()!=="31,72"||calls.some(e=>e.status!=="unreported")||
         !older.querySelector(".interrupted")||older.querySelector(".turnEnd"))throw Error("lost interruption across pages");
      // A stop can arrive after the missing middle page has been filled.
      const frozen=el("div",null,"frozenPage"),gap=el("button",null,"earlier");
      frozen.append(...render(pending));
      const retained=frozen.querySelector(".record,.activity");
      older.replaceChildren(frozen,gap);
      appendRows(render(tool,stop),older);
      if(retained.toolEvent.status!=="running")throw Error("crossed a missing page");
      older.replaceChildren(frozen,...render(compact));
      appendRows(render(tool,stop),older);
      if(retained.toolEvent.status!=="unreported"||pending.status!=="running")throw Error("missed a late interruption");
      // The same seam is reached in reverse order when loading older history.
      const prior={...pending,position:1,turn:"a",pageEnd:2};
      body.replaceChildren(...render({...tool,position:2,turn:"a"},stop));
      older.replaceChildren();prepend([prior]);
      const steps=body.querySelector(".steps");
      if(!steps?.querySelector(".interrupted")||steps.querySelectorAll(".turnEnd").length!==1||
         steps.querySelector(".record,.activity").toolEvent.status!=="unreported")
        throw Error("lost interruption while joining older calls");
      // Compactions at either side of a seam are one run, even if neither
      // page has any calls. A turn boundary still separates them.
      for(const calls of [false,true]){
        older.replaceChildren();
        body.replaceChildren(...messageNodes([{...compact,position:3},...(calls?[{...tool,position:4}]:[])],{},{thread}));
        prepend([...(calls?[{...tool,position:0}]:[]),{...compact,position:1},{...compact,position:2}]);
        const lines=body.querySelectorAll(".compaction:not([hidden])");
        if(older.childElementCount||lines.length!==1||lines[0].textContent!==compact.text+" × 3"||
           !!body.querySelector(".steps")!==calls)throw Error("split compaction count at page cut");
      }
      older.replaceChildren();
      body.replaceChildren(...messageNodes([{...compact,position:2,turn_boundary:true}],{},{thread}));
      prepend([{...compact,position:1}]);
      if(!older.childElementCount||body.textContent!==compact.text)throw Error("counted across a turn boundary");
      const notice={...stop,turn:"a",position:2};
      older.replaceChildren();body.replaceChildren(...render(notice));prepend([prior]);
      const lastCall=older.querySelector(".record,.activity").toolEvent;
      if(lastCall.status!=="unreported"||lastCall.pageEnd!==2||body.querySelectorAll(".note").length!==1)
        throw Error("page-leading interruption left its preceding call running");
      for(const first of [{...notice,turn_boundary:true},{...notice,turn:"b"},
                         {...tool,turn_boundary:true},{...tool,turn:"b"},{role:"system",text:"需要确认"}]){
        older.replaceChildren();
        body.replaceChildren(...render({...first,position:2},tool,stop));
        prepend([prior]);
        if(older.querySelector(".record,.activity")?.toolEvent.status!=="running")throw Error("crossed turn boundary");
      }
    }""")

async def check_running_order(page):
    """Running rows keep their start time. Finished rows follow the latest message."""
    # A rebuilt offline list must be able to paint all three bundled marks.
    await page.evaluate("""async()=>{
      const sources=new Set();
      for(const engine of ["codex","claude","antigravity"]){
        const mark=badge(engine);
        document.body.append(mark);
        const style=getComputedStyle(mark);
        const url=style.backgroundImage==="none"?style.maskImage||style.webkitMaskImage:style.backgroundImage;
        mark.remove();
        if(!url.startsWith('url("data:image/'))throw Error("missing local icon "+engine);
        const image=new Image();
        image.src=url.slice(5,-2);
        await image.decode();
        sources.add(image.src);
      }
      if(sources.size!==3)throw Error("indistinguishable harness icons");
    }""")
    order=await page.evaluate("""async()=>{
      const previous=roster,panel=mobile?drawer.panel:sidebar,list=mobile?drawer.list:$("roster");
      const {pins,observed,matches}=panel;
      const row=(session,at,updated)=>({session,title:session,engine:"codex",actions:[],
        state:"active",turn_started_at:at,updated,project:"/sample"});
      const old=row("old",10,90),cli={...row("cli",null,80),thread_ref:"cli"};
      const legacy={...row("legacy",null,30),state:"busy",engine:"claude"};
      const draw=(...batch)=>{
        roster=trackRunning(batch,roster);renderList();
        return [...list.children].map(n=>n.dataset.session).join(" ");
      };
      try{
        panel.matches=()=>true;
        if(mobile){
          // Read layout before a screenshot or a resize can flush a stale empty state.
          panel.pins=panel.observed=()=>[];
          draw();
          if(drawer.count.offsetHeight)throw Error("empty activity summary took a row");
          draw({...old,actions:["interrupt"]},cli,{...legacy,state:"idle",actions:["send"]});
          if(!drawer.count.offsetHeight||drawer.count.textContent!=="正在执行 2 · 可操作 2 · 仅查看 1")
            throw Error("missing activity summary after first live tasks");
        }
        panel.pins=()=>[{...row("pin",null,1),pinned:true,state:"history"}];
        panel.observed=()=>[{...row("log",20,100),state:"history",desktop_running:true,thread_ref:"cli"}];
        const first=draw(old,cli,legacy);
        const filter=$(mobile?"projectFilterButton":"sideProject");
        if(filter.getBoundingClientRect().bottom>list.firstElementChild.getBoundingClientRect().top+1)
          throw Error("project filter below tasks it controls");
        panel.observed=()=>[];
        const stream=draw({...legacy,updated:200},{...old,updated:300},{...cli,updated:400});
        const restart=draw(cli,{...old,turn_started_at:40},legacy);
        // The managed task can finish between two native activity reads.
        // An idle transition should recheck the log once, not on every poll.
        const active={...cli,session:"task-sample"},sampleIdle={...active,state:"idle"};
        const previousRead=nextActivity;
        try{
          nextActivity=123;
          trackRunning([sampleIdle],[active]);
          if(nextActivity!==0)throw Error("completion did not request an ownership check");
          nextActivity=123;
          trackRunning([sampleIdle],[sampleIdle]);
          if(nextActivity!==123)throw Error("idle task polled continuously");
        }finally{nextActivity=previousRead;}
        const done={...old,state:"idle",reply_at:500},idle={...legacy,state:"idle",updated:300};
        const twin={...idle,session:"another"},undated={...idle,session:"unknown",updated:null};
        const pin=panel.pins()[0],star={...pin,session:"star",updated:2};
        panel.pins=()=>[pin,star];
        const finished=draw(undated,idle,cli,twin,done);
        panel.pins=()=>[star,pin];
        const shuffled=draw(done,twin,cli,idle,undated);
        panel.pins=()=>[pin];
        const key=threadKey(cli),prior=namesByThread.get(key);
        let external,moved;
        try{
          namesByThread.set(key,{...cli,session:"log",state:"history",reply_at:600});
          const released={...cli,state:"idle"};
          external=draw(done,released);
          moved=draw({...released,project:"/other"},done);
        }finally{
          if(prior)namesByThread.set(key,prior);else namesByThread.delete(key);
        }
        // The short code belongs to this list, never the native title or task order.
        const left={...old,session:"task-12345678a",title:"相同标题"};
        const right={...left,session:"task-12345678b"};
        const other={...left,session:"task-12345678c",project:"/other"};
        draw(left,right,other);
        const subtitle=r=>list.querySelector('[data-session="'+r.session+'"] small');
        const folderFirst=(r,folder)=>{
          const meta=subtitle(r),path=meta.querySelector(".taskPlace");
          if(!meta.textContent.startsWith(folder)||path?.textContent!==folder||
             path.clientWidth<16||path.getBoundingClientRect().top!==meta.getBoundingClientRect().top)
            throw Error("task directory missing or displaced: "+meta.textContent);
        };
        const tags=()=>[...list.querySelectorAll(".taskCode")].map(n=>n.textContent).join(" ");
        if(tags()!=="#12345678a #12345678b"||list.querySelector('[data-session="task-12345678a"] b').textContent!==left.title)
          throw Error("ambiguous task labels");
        folderFirst(left,"sample");folderFirst(right,"sample");folderFirst(other,"other");
        const unnamed={...left,title:null};
        const preview={...unnamed,message_preview:"窗口二可搜索"};
        draw(preview,{...right,message_preview:"已有标题"});
        if(subtitle(unnamed).previousElementSibling.textContent!==preview.message_preview||
           subtitle(right).previousElementSibling.textContent!==right.title)
          throw Error("missing managed prompt preview or native title lost");
        const pending={...preview,thread_ref:"header-only"},pendingKey=threadKey(pending);
        try{
          namesByThread.set(pendingKey,{title:"未命名任务",untitled:true});
          if(taskTitle(pending)!==preview.message_preview)throw Error("metadata hid prompt");
          namesByThread.set(pendingKey,{title:"未命名任务"});
          if(taskTitle(pending)!=="未命名任务")throw Error("literal title hidden");
        }finally{namesByThread.delete(pendingKey);}
        draw(unnamed);
        if(tags()||subtitle(unnamed).previousElementSibling.textContent!=="未命名任务")
          throw Error("unexpected ID in the untitled task");
        draw(unnamed,{...right,title:null});
        if(tags()!=="#12345678a #12345678b")throw Error("indistinguishable untitled tasks");
        // A first message can name a live task without changing the host list.
        // Both rows must lose their shared collision tags in that same paint.
        const selected=current,focused=document.activeElement;
        try{
          current=unnamed;redrawTaskLists();
          const neighbor=subtitle(right).closest("button");
          neighbor.focus({preventScroll:true});
          // A watch may beat the first list preview. A file-only send has
          // no caption and must not prevent the next prompt naming the task.
          messageNodes([{role:"user",kind:"text",text:""}],{});
          const prompt="  首条\\n\\t 指令"+"🌷".repeat(48);
          messageNodes([{role:"user",text:prompt}],{});
          if(tags()||subtitle(unnamed).previousElementSibling.textContent!=="首条 指令"+"🌷".repeat(39)||
             document.activeElement!==neighbor)throw Error("stale task markers after first message");
          previews.delete(unnamed.session);
          messageNodes([{role:"user",kind:"text",text:"  附件 记录.txt\\n正文"}],{});
          if(taskTitle(unnamed)!=="附件 记录.txt")throw Error("attachment content in task preview");
        }finally{
          current=selected;roster=previous;previews.delete(unnamed.session);redrawTaskLists();
          focused.focus({preventScroll:true});
        }
        const long="调研任务列表中的重复标题和长项目名".repeat(3);
        const ordinary={...old,session:"ordinary",title:"独立任务"};
        draw({...left,title:long},{...right,title:long},{...other,title:long,project:"/"+long},ordinary);
        const height=id=>list.querySelector('[data-session="'+id+'"]').getBoundingClientRect().height;
        const expected=height(ordinary.session);
        if(!expected||[left,right,other].some(r=>Math.abs(height(r.session)-expected)>1))
          throw Error("duplicate rows changed task height");
        // Long folders and disambiguation codes can hide a pending subtitle.
        const question={...left,title:long,project:"/"+long,pinned:true};
        const working={...question,session:right.session};
        for(const count of [2,12,0]){
          draw({...question,pending_count:count},working);
          const row=subtitle(left).closest("button"),mark=row.querySelector(".taskSpinner");
          if(!mark?.offsetWidth||mark.offsetWidth>20||
             mark.textContent!==(count>9?"9+":String(count||""))||
             mark.getAttribute("aria-label")!==(count?"正在执行 · "+count+" 项待处理":"正在执行")||
             subtitle(right).closest("button").querySelector(".taskPending")||
             Math.abs(height(left.session)-expected)>1)throw Error("ambiguous pending task");
        }
        // The binding source can use spare room but must not squeeze the
        // directory just to show its own ellipsis before the code.
        const duplicate={...left,managed:true,project:"/上海大区华东渠道订单中心工作区"};
        draw(duplicate,{...duplicate,session:right.session});
        const details=subtitle(duplicate),folder=details.querySelector(".taskPlace"),source=details.querySelector(".taskInfo");
        if(folder.scrollWidth>folder.clientWidth+1&&source.clientWidth&&source.scrollWidth>source.clientWidth+1)
          throw Error("two truncated labels before the task code");
        if(!source.textContent.includes("Bridge"))throw Error("missing task source");
        draw({...left,title:long},ordinary);
        if(tags()||height(left.session)!==expected)throw Error("list jumped when collision cleared");
        // Identical native titles can survive a fork. Use the creation day,
        // never a changing activity time, to distinguish these threads.
        const created=(day,minute=0)=>new Date(new Date().getFullYear(),11,day,14,minute).valueOf();
        const original={...left,managed:true,actions:["send"],thread_origin:{forked:false,created_at:created(22)}};
        const branch={...right,managed:true,actions:["send"],thread_origin:{forked:true,created_at:created(26,15)}};
        const hint=r=>subtitle(r).querySelector(".taskOrigin")?.textContent||"";
        // A clock and a running indicator cannot distinguish a writable
        // binding from a view-only log created in the same minute.
        const connectedRow={...original,project:"/库存",title:"生成日报",pinned:true,updated:Date.now()};
        const logRow={...connectedRow,session:"log-87654321",state:"history",managed:undefined,
          desktop_running:true,actions:["transcript"]};
        panel.observed=()=>[logRow];draw(connectedRow);
        for(const [row,access] of [[connectedRow,"可操作"],[logRow,"仅查看"]]){
          const line=subtitle(row),button=line.closest("button"),label=button.querySelector(".taskAccess");
          const code=line.querySelector(".taskCode"),clock=line.querySelector(".taskWhen");
          if(label?.innerText!==access||!label.offsetWidth||label.scrollWidth>label.clientWidth||
             !button.querySelector(".taskSpinner")||!code||code.scrollWidth>code.clientWidth||
             clock.getBoundingClientRect().top>=line.getBoundingClientRect().bottom-1||
             Math.abs(height(row.session)-expected)>1)throw Error("ambiguous running task: "+access);
          // Reproduce compact fallback glyphs even with a full CJK font.
          // A shorter origin must leave at least as much room for the code.
          const origin=line.querySelector(".taskOrigin");
          origin.style.fontSize=".5em";
          if(code.scrollWidth>code.clientWidth||code.getBoundingClientRect().right>line.getBoundingClientRect().right+1)
            throw Error("running code clipped with compact origin: "+code.scrollWidth+"/"+code.clientWidth);
          origin.style.removeProperty("font-size");
        }
        panel.observed=()=>[];
        draw(original,branch);
        folderFirst(original,"sample");folderFirst(branch,"sample");
        if(tags()||hint(original)!=="原会话 · 12月22日创建"||hint(branch)!=="分支 · 12月26日创建")
          throw Error("missing thread origin "+JSON.stringify([tags(),hint(original),hint(branch)]));
        draw(original,{...branch,updated:Date.now()});
        if(tags()||hint(branch)!=="分支 · 12月26日创建"||height(branch.session)!==expected)
          throw Error("activity displaced origin");
        const sibling={...branch,session:"task-12345678d",thread_origin:{forked:true,created_at:created(26,20)}};
        draw(original,branch,sibling);
        folderFirst(branch,"sample");
        const visibleHint=r=>subtitle(r).querySelector(".taskInfo").innerText;
        if(tags()||!visibleHint(branch).includes("14:15")||!visibleHint(sibling).includes("14:20"))
          throw Error("same-day forks lost their time");
        // A pinned, running task in the narrowest rail can have less than
        // one full date of space. Check what actually fits on that line.
        const meta=list.querySelector('[data-session="'+branch.session+'"] small');
        meta.style.maxWidth="84px";
        const minute=meta.querySelector(".taskInfo .splitTitle>span:last-child");
        if(minute?.textContent!=="14:15"||minute.scrollWidth>minute.clientWidth||
           minute.getBoundingClientRect().right>meta.getBoundingClientRect().right+1)
          throw Error("creation minute clipped in a narrow task");
        draw(original,branch,{...sibling,thread_origin:branch.thread_origin});
        folderFirst(branch,"sample");
        if(tags()!=="#12345678b #12345678d"||height(branch.session)!==expected)
          throw Error("same-minute forks need a stable fallback");
        const code=meta.querySelector(".taskCode");
        if(code.scrollWidth>code.clientWidth)throw Error("ambiguous short code in a narrow task");
        meta.style.maxWidth="122px";
        if(code.getBoundingClientRect().right>meta.getBoundingClientRect().right+1)
          throw Error("task kind pushed the end of the short code out of view");
        meta.style.removeProperty("max-width");
        const year=new Date().getFullYear()-1;
        draw(branch,{...sibling,thread_origin:{forked:true,created_at:new Date(year,11,26).valueOf()}});
        if(tags()||!hint(sibling).includes(year+"年12月26日")||hint(branch).includes("14:15"))
          throw Error("local date lost the year or retained a redundant clock");
        // innerText includes clipped glyphs. Check the actual distinguishing
        // text against both its line and every overflow boundary.
        function visiblePart(row,selector,part){
          const line=subtitle(row),field=line.querySelector(selector);
          const walker=document.createTreeWalker(field,NodeFilter.SHOW_TEXT),range=document.createRange();
          for(let n=walker.nextNode();n;n=walker.nextNode()){
            const i=n.data.indexOf(part);
            if(i<0)continue;
            range.setStart(n,i);range.setEnd(n,i+part.length);
            const box=range.getBoundingClientRect();
            if(!box.width||box.top>=line.getBoundingClientRect().bottom)continue;
            let parent=n.parentElement;
            for(;parent!==line;parent=parent.parentElement)
              if(box.right>parent.getBoundingClientRect().right+1)break;
            if(parent===line&&box.right<=line.getBoundingClientRect().right+1)return;
          }
          throw Error("hidden distinguishing text "+part+" in "+line.innerText);
        }
        const dated=(row,minute)=>({...row,project:"/a",thread_origin:{forked:true,
          created_at:new Date(year,11,26,14,minute).valueOf()}});
        draw(dated(branch,15),dated(sibling,16));
        for(const width of [184,218,320]){
          meta.style.maxWidth=width+"px";
          visiblePart(branch,".taskInfo","14:15");
        }
        meta.style.removeProperty("max-width");
        const site=region=>"/生产环境应用服务"+region+"/backend";
        draw({...left,project:site("甲")},{...right,project:site("乙")});
        for(const [row,region] of [[left,"甲"],[right,"乙"]]){
          const line=subtitle(row);
          line.style.maxWidth="114px";
          visiblePart(row,".taskPlace",region);
          if(!line.closest("button").title.includes(site(region)))throw Error("missing full project path");
          line.style.removeProperty("max-width");
        }
        draw(original);
        folderFirst(original,"sample");
        if(tags()||hint(original).includes("创建"))throw Error("stale creation hint");
        const deep={...branch,project:"/"+long};
        draw(deep,{...original,project:deep.project});
        folderFirst(deep,long);
        if(height(deep.session)!==expected||!hint(deep).includes("分支"))throw Error("long directory moved the origin");
        draw({...original,project:undefined});
        if(subtitle(original).textContent.includes("sample")||subtitle(original).textContent.includes(long))
          throw Error("retained a redacted directory");
        draw(left,{...right,title:"已改名"},other);
        if(tags())throw Error("obsolete task label");
        for(const common of ["同一个项目中多个相似任务的长标题","客户订单导"]){
          draw({...left,title:common+"东区"},{...right,title:common+"西区"});
          const ends=[...list.querySelectorAll(".splitTitle span:last-child")].map(el=>el.textContent);
          if(ends.sort().join(" ")!=="东区 西区")throw Error("indistinguishable truncated task names");
        }
        const weekly="每周工作成果记录与汇报整理 ";
        draw(...[4,14,114].map(n=>({...left,session:"week-"+n,title:weekly+n})));
        const suffixes=[...list.querySelectorAll("b.splitTitle span:last-child")].map(n=>n.textContent);
        if(suffixes.sort().join(" ")!=="114 14 4")throw Error("identical truncated report numbers");
        // The last pin can return to an unloaded history page on either device.
        const more=pageButton("加载更多",()=>{}),focus=document.activeElement;
        more.pageOffset=60;
        panel.root.querySelector(".results").append(more);
        try{
          for(const move of [false,true]){
            panel.pins=()=>[pin];draw(left);
            list.firstElementChild.focus();
            panel.pins=()=>[];draw(left);
            if(move)panel.search.focus();
            await Promise.resolve();
            if(document.activeElement!==(move?panel.search:more))throw Error("lost focus on unpin");
          }
        }finally{more.remove();focus.focus({preventScroll:true});}
        return [first,stream,restart,finished,shuffled,external,moved];
      }finally{
        Object.assign(panel,{pins,observed,matches});roster=previous;renderList();
      }
    }""")
    recent="star pin cli old another legacy unknown"
    assert order==["pin legacy cli old","pin legacy cli old","pin old legacy cli",
                   recent,recent,"pin cli old","pin old cli"],order

async def check_approval_outline(pc):
    # Searching beside a long draft and an approval must leave a full result.
    await pc.set_viewport_size({"width":1190,"height":704})
    await pc.locator("#text").fill("未完成\n"*10)
    await pc.locator("#outlineButton").click()
    search=pc.locator("#outlinePanel input")
    await search.fill("ask")
    row=pc.locator("#outlinePanel .outlineEntry").first
    await expect(row).to_be_in_viewport(ratio=.95)
    await search.press("Escape")
    await pc.locator("#text").fill("")
    # In split view the result can sit directly on top of Approve. The
    # second click must neither approve nor leave Enter aimed at the button.
    await pc.set_viewport_size({"width":1200,"height":340})
    approve=pc.get_by_text("允许本次",exact=True)
    await approve.scroll_into_view_if_needed()
    await pc.locator("#outlineButton").press("Enter")
    await search.fill("ask")
    # Use the actual overlap even when platform fonts move either row.
    point=await approve.evaluate("""b=>{
      const a=b.getBoundingClientRect(),r=document.querySelector("#outlinePanel .outlineEntry").getBoundingClientRect();
      return [(Math.max(a.left,r.left)+Math.min(a.right,r.right))/2,
              (Math.max(a.top,r.top)+Math.min(a.bottom,r.bottom))/2];
    }""")
    assert await row.evaluate("(b,xy)=>b.contains(document.elementFromPoint(...xy))",point)
    await pc.mouse.click(*point)
    await expect(pc.locator("#jumpBar")).to_be_visible()
    assert await approve.evaluate("(b,xy)=>b.contains(document.elementFromPoint(...xy))",point)
    await pc.mouse.click(*point)
    await expect(pc.locator(".jumpTarget")).to_be_focused()
    await expect(approve).to_be_enabled()
    await pc.locator("#jumpBack").press("Enter")

async def check_live_pages(pc,append):
    """Keep reading in place both before and after crossing a page boundary."""
    reading=pc.get_by_text("History line 206",exact=True)
    await expect(pc.locator("#messages .bubble")).to_have_count(16)
    # Old input beyond two windows. A jump must not hydrate the gap,
    # replace the live reader, or discard the current draft.
    draft=await pc.locator("#text").input_value()
    await pc.locator("#outlineButton").hover()
    menu=pc.locator("#outlinePanel")
    search=menu.get_by_role("searchbox")
    # Editing the query cancels a slow jump. Choosing a different row in
    # the same results must also work before the old location comes back.
    release=asyncio.Event()
    held=[]
    async def delay_jump(route):
        if route.request.post_data_json["op"]!="around" or len(held)>=2:
            return await route.fallback()
        done=asyncio.Event()
        held.append(done)
        await release.wait()
        await route.continue_()
        done.set()
    await pc.route("**/rpc",delay_jump)
    try:
        status=menu.get_by_role("status")
        for query in ("line 136","History line"):
            await search.fill(query)
            await expect(status).to_contain_text("匹配")
            await menu.locator(".outlineEntry").filter(has_text="line 136").click()
            await expect(status).to_contain_text("正在定位")
        await menu.locator(".outlineEntry").filter(has_text="line 38").click()
        await expect(pc.locator("#jumpWindow .jumpTarget")).to_contain_text(history_line(38))
    finally:
        release.set()
        # Chromium resumes outstanding interceptions when the last handler
        # is removed. Finish both controlled requests before detaching it.
        for done in held:await asyncio.wait_for(done.wait(),6)
        await pc.unroute("**/rpc",delay_jump)
    assert len(held)==2
    await expect(pc.locator("#jumpWindow .jumpTarget")).to_be_in_viewport()
    window=pc.locator("#jumpWindow")
    advance=window.get_by_role("button",name="继续向下阅读")
    async def read_back(route):
        request=route.request.post_data_json
        if request["op"]=="transcript" and request.get("before") is not None:
            await window.evaluate("v=>v.scrollTop=0")
        await route.fallback()
    await pc.route("**/rpc",read_back)
    try:
        await advance.click()
        await expect(window).to_contain_text(history_line(136))
        assert await window.evaluate("v=>v.scrollTop===0")
    finally:
        await pc.unroute("**/rpc",read_back)
    await pc.locator("#jumpNext").click()
    await expect(window.locator(".jumpTarget")).to_contain_text(history_line(136))
    await pc.locator("#jumpPrev").click()
    await expect(window.locator(".jumpTarget")).to_contain_text(history_line(38))
    await advance.focus()
    await advance.press("Enter")
    await expect(window.locator("article > :focus")).to_be_in_viewport()
    await pc.locator("#jumpNext").click()
    older_target=pc.locator("#jumpWindow .jumpTarget")
    await expect(older_target).to_contain_text(history_line(136))
    # Explicit positioning has priority even in the tail-following band.
    assert await older_target.evaluate("""row=>{
      const state={};
      rememberReading($("jumpWindow"),state,true);
      return !state.following&&state.anchor?.row===row;
    }""")
    size=pc.viewport_size
    for viewport in (size,{"width":650,"height":342}):
        await pc.set_viewport_size(viewport)
        await expect(older_target.locator(".bubble")).to_be_in_viewport(ratio=.95)
        # Scrolling the menu to the reader midpoint must leave its hit area
        # outside the outline rail even in a narrow desktop window.
        assert await older_target.locator(".messageMore").evaluate(
            "b=>b.getBoundingClientRect().right<=$('outlineButton').getBoundingClientRect().left")
    await pc.locator("#jumpBack").click()
    await expect(pc.locator("#jumpWindow")).to_be_hidden()
    await expect(pc.locator("#text")).to_have_value(draft)
    await expect(pc.locator("#messages .bubble").last).to_be_in_viewport()
    # Returning to a rewrapped reply must show the part we were reading.
    await expect(pc.locator("#latest")).to_be_hidden()
    await pc.set_viewport_size(size)
    await pc.wait_for_function("()=>!reflowing($('scroll'),pages)")
    long_reply=pc.locator("#messages .bubble").last
    await long_reply.evaluate("row=>row.scrollIntoView({block:'center'})")
    await pc.wait_for_function("()=>pages.top===$('scroll').scrollTop")
    await pc.locator("#outlineButton").click()
    # Both a clipped-text search and a location can fail on the last page.
    failed=set()
    async def fail_once(route):
        body=route.request.post_data_json
        op=body["op"]
        if op not in failed and (op=="around" or op=="outline" and body.get("query")=="invoice-912"):
            failed.add(op)
            return await route.fulfill(json={"ok":False,"error":"BUSY"})
        await route.fallback()
    await pc.route("**/rpc",fail_once)
    try:
        await search.fill("invoice-912")
        retry=menu.get_by_role("button",name="重试")
        await retry.click()
        await menu.locator(".outlineEntry").filter(has_text="invoice-912").click()
        await retry.click()
        await expect(older_target).to_contain_text(history_line(38))
        assert failed=={"outline","around"}
    finally:
        await pc.unroute("**/rpc",fail_once)
    await pc.locator("#jumpNext").click()
    await expect(older_target).to_contain_text(history_line(136))
    await pc.set_viewport_size({"width":540,"height":640})
    await pc.locator("#jumpBack").click()
    assert await long_reply.evaluate("""row=>{
      const r=row.getBoundingClientRect(),v=$("scroll").getBoundingClientRect();
      return Math.abs(r.top+r.height/2-v.top-v.height/2)<60;
    }""")
    await pc.set_viewport_size(size)
    await pc.wait_for_function("()=>!reflowing($('scroll'),pages)")
    # Resize before the browser delivers the scroll event. The splitter
    # must retain the newly visible paragraph, not the previous tail.
    await reading.evaluate("""line=>{
      line.scrollIntoView({block:"center"});
      $("splitter").dispatchEvent(new KeyboardEvent("keydown",{key:"End",cancelable:true}));
    }""")
    await pc.wait_for_function("()=>!reflowing($('scroll'),pages)")
    await expect(reading).to_be_in_viewport()
    await pc.locator("#splitter").press("Enter")
    await pc.wait_for_function("()=>!reflowing($('scroll'),pages)")
    await pc.evaluate("end()")
    async def read_during_append(text):
        await reading.evaluate("line=>line.scrollIntoView({block:'center'})")
        y=(await reading.bounding_box())["y"]
        await append(text)
        await expect(reading).to_be_in_viewport()
        assert abs((await reading.bounding_box())["y"]-y)<2

    scroll,earlier=pc.locator("#scroll"),pc.locator("#earlier")
    await expect(pc.locator("#previous .msg")).to_have_count(0)
    # Reading above the tail protects the whole visible page, even before
    # the first lazy load has moved a message into the older region.
    first=await pc.locator("#messages .bubble").first.text_content()
    await pc.locator("#outlineButton").click()
    await search.fill("History line")
    chosen=menu.locator(".outlineEntry").filter(has_text="line 136")
    await expect(chosen).to_be_visible()
    pinned=await chosen.element_handle()
    y=(await chosen.bounding_box())["y"]
    await read_during_append("History line 216")
    await expect(search).to_have_value("History line")
    assert await pinned.evaluate("e=>e.isConnected")
    assert abs((await chosen.bounding_box())["y"]-y)<2
    await search.press("Escape")
    await expect(menu).to_be_hidden()
    await expect(scroll.locator(".bubble").first).to_have_text(first)

    # The live window advances both during the failed request and before retry.
    requested,release=asyncio.Event(),asyncio.Event()
    async def drop_page(route):
        body=route.request.post_data_json
        if body["op"]=="transcript" and body.get("before") is not None and not requested.is_set():
            requested.set()
            await release.wait()
            return await route.abort()
        await route.continue_()
    await pc.route("**/rpc",drop_page)
    try:
        await scroll.evaluate("s=>s.scrollTop=40")
        await asyncio.wait_for(requested.wait(),5)
        await append("History line 217")
    finally:
        release.set()
    await expect(earlier).to_contain_text("重试")
    await pc.unroute("**/rpc",drop_page)
    await append("History line 218")
    await earlier.focus()
    await earlier.press("Enter")
    await pc.wait_for_function("()=>document.getElementById('scroll').scrollTop>1000")
    await expect(pc.locator("#previous :focus")).to_be_in_viewport()
    # Follow the server cursor until the short page at the beginning.
    bubbles=scroll.locator(".bubble")
    while await earlier.is_visible():
        before=await bubbles.count()
        assert before<219
        await scroll.evaluate("s=>s.scrollTop=0")
        await expect(bubbles).not_to_have_count(before)
    await expect(earlier).to_be_hidden()
    assert await scroll.locator(".bubble").all_text_contents()==[history_line(i) for i in range(219)]

    # The same target is now in the main reader. Resizing must keep the
    # chosen prompt visible until the person scrolls elsewhere.
    await pc.locator("#outlineButton").click()
    await search.fill("line 136")
    size=pc.viewport_size
    await pc.set_viewport_size({"width":650,"height":350})
    await expect(chosen).to_be_in_viewport(ratio=.95)
    await pc.set_viewport_size(size)
    await chosen.click()
    target=scroll.locator(".jumpTarget .bubble")
    await expect(target).to_be_in_viewport()
    await pc.set_viewport_size({"width":650,"height":360})
    await expect(target).to_be_in_viewport(ratio=.95)
    await scroll.evaluate("s=>s.scrollTop+=500")
    await expect(target).not_to_be_in_viewport()
    await pc.set_viewport_size({"width":360,"height":610})
    await pc.wait_for_function("()=>!reflowing($('scroll'),pages)")
    await scroll.evaluate("s=>s.scrollTop=s.scrollHeight")
    assert await scroll.locator(".messageMore").last.evaluate(
        "b=>b.getBoundingClientRect().bottom<=$('jumpBar').getBoundingClientRect().top")
    await pc.set_viewport_size(size)
    await expect(target).not_to_be_in_viewport()
    await pc.locator("#jumpBack").click()

    await pc.evaluate("""()=>{
      const row=document.querySelector("#messages .msg"),bubble=row.querySelector(".bubble");
      row.querySelector(".messageMore").focus({preventScroll:true});
      getSelection().selectAllChildren(bubble);
    }""")
    picked=await pc.evaluate("getSelection().toString()")
    await read_during_append("Desktop live update")
    assert picked and await pc.evaluate("getSelection().toString()")==picked
    await expect(pc.locator("#previous .messageMore").last).to_be_focused()
    await pc.evaluate("getSelection().removeAllRanges()")
    # A repair page may contain all or just part of the old live window.
    # Neither shape may duplicate rows or displace the reader.
    for start,stop in [(0,20),(20,120)]:
        await read_during_append([f"Burst {i}" for i in range(start,stop)])
        await expect(bubbles).to_have_count(220+stop)
        assert (await bubbles.all_text_contents())[-stop:]==[f"Burst {i}" for i in range(stop)]
    size=pc.viewport_size
    for viewport in ({"width":510,"height":480},size):
        await pc.set_viewport_size(viewport)
        await expect(reading).to_be_in_viewport()
    await pc.locator("#latest").press("Enter")
    await expect(scroll).to_be_focused()
    for width,height in [(568,320),(1250,820)]:
        await pc.set_viewport_size({"width":width,"height":height})
        await expect(pc.locator("#messages .bubble").last).to_be_in_viewport()
    # Shrinking the viewport while picking text near the top takes priority
    # over following the tail. An explicit jump must restore normal following.
    selected=await scroll.evaluate("""s=>{
      const top=s.getBoundingClientRect().top;
      const row=[...s.querySelectorAll(".bubble")].find(b=>b.getBoundingClientRect().top>=top);
      getSelection().selectAllChildren(row);
      return row.textContent;
    }""")
    await pc.wait_for_function("()=>pages.picked")
    await pc.set_viewport_size({"width":1250,"height":430})
    await expect(pc.locator("#latest")).to_be_visible()
    await expect(scroll.get_by_text(selected,exact=True)).to_be_in_viewport()
    assert await pc.evaluate("getSelection().toString()")==selected
    await pc.locator("#latest").press("Enter")
    await pc.evaluate("getSelection().removeAllRanges()")
    await pc.set_viewport_size({"width":1250,"height":820})
    await expect(pc.locator("#messages .bubble").last).to_be_in_viewport()
    # Reused byte positions alone cannot justify retaining an older transcript.
    await pc.evaluate("""()=>{
      const changed=snapshot.events.map(e=>({...e,text:"replacement"}));
      draw({...snapshot,events:changed});
      if($("previous").childElementCount||$("earlier").hidden)throw Error("mixed histories");
      draw(snapshot);
    }""")


async def check_project_browser(page,home,change_scope,store):
    """Browse without replacing the editor, then narrow the grant mid-visit."""
    browse=page.get_by_role("button",name="浏览电脑文件夹")
    project=page.locator("#taskProject")
    original=await project.input_value()
    draft=await page.locator("#prompt").input_value()
    folder=home/"Documents"/"新  项目"
    folder.mkdir(parents=True)
    (folder/"说明.txt").write_text("not a directory")
    await expect(browse).to_be_hidden()
    await change_scope(True,file_mode="machine")
    await page.evaluate("readScope()")
    await expect(browse).to_be_visible()
    await touch_targets(page,"#browseProject,#taskProjectButton")
    await browse.click()
    await page.locator('.fileEntry[title="文档"]').click()
    await page.locator("#close").click()
    await expect(project).to_have_value(original)
    await expect(browse).to_be_focused()
    # The keyboard can resize the sheet after returning from the picker.
    portrait=page.viewport_size
    try:
        await page.set_viewport_size({"width":680,"height":172})
        await expect(browse).to_be_in_viewport(ratio=.95)
        await change_scope(True)
        await page.evaluate("readScope()")
        await expect(page.locator("#taskProjectButton")).to_be_focused()
    finally:
        await page.set_viewport_size(portrait)
    await change_scope(True,file_mode="machine")
    await page.evaluate("readScope()")
    await browse.click()
    store["offline_directory"]=True
    await page.locator('.fileEntry[title="文档"]').click()
    await expect(page.locator(".filePane .readRetry")).to_be_visible()
    await page.evaluate("refresh({verifyScope:true,writerCheck:true})")
    # With the keyboard up, the folder row must still be tappable between
    # the search field and the confirmation action.
    try:
        await page.set_viewport_size({"width":680,"height":172})
        folder_row=page.locator('.fileEntry[title="新  项目"]')
        await expect(folder_row).to_be_in_viewport(ratio=.5)
        await folder_row.tap()
        confirm=page.get_by_role("button",name="选择此文件夹")
        await expect(confirm).to_be_enabled()
        await expect(page.locator(".fileEntry")).to_have_count(0)
        await confirm.click()
        await expect(browse).to_be_in_viewport(ratio=.95)
    finally:
        await page.set_viewport_size(portrait)
    await expect(project).to_have_value(str(folder))
    await expect(page.locator("#selectedProject")).to_have_text(str(folder))
    # Only this form knows the browsed directory, even with no first message.
    await page.locator("#prompt").fill("")
    assert await page.evaluate("bridgeBack()")
    await page.get_by_role("button",name="继续编辑").click()
    await expect(project).to_have_value(str(folder))
    await page.locator("#prompt").fill(draft)
    await browse.click()
    await page.locator('.fileEntry[title="文档"]').click()
    await change_scope(True)
    await page.evaluate("readScope()")
    await expect(page.locator(".filePane")).to_have_count(0)
    await expect(browse).to_be_hidden()
    await expect(page.locator("#taskProjectButton")).to_be_focused()
    await expect(page.locator("#prompt")).to_have_value(draft)
    await expect(project).to_have_value(str(folder))
    # A project option can sit directly on top of Create in a short viewport.
    # The change event must not turn a repeated tap into focus or submission.
    await page.locator("#taskProjectButton").press("Enter")
    await page.evaluate("""original=>{
      const index=Array.from($("taskProject").options).findIndex(o=>o.value===original);
      const option=$("choicePanel").querySelectorAll('[role="radio"]')[index];
      const press=(node,type)=>node.dispatchEvent(new MouseEvent(type,
        {detail:1,clientX:170,clientY:390,bubbles:true,cancelable:true}));
      press(option,"click");
      const create=$("startTask");
      if(press(create,"mousedown")||press(create,"click"))throw Error("project tap reached Create");
    }""",original)
    await expect(project).to_have_value(original)
    await expect(page.locator("#prompt")).to_have_value(draft)


async def check_editor_reconnect(page):
    # Drop the roster after discovery. The editable form must not allocate an
    # uncertain receipt for a request known to be offline, or submit on recovery.
    await page.wait_for_function("()=>online&&!refreshing")
    await page.evaluate("""async()=>{
      const original=rpc,go=$("startTask"),harness=$("harness"),writes=[];
      const {disabled,textContent}=go,engine=harness.value;
      let offline=true;
      rpc=async(op,args)=>{
        if(op==="list"&&offline)throw Error("OFFLINE");
        if(["create","configure"].includes(op)){writes.push(op);throw Error("OFFLINE");}
        return original(op,args);
      };
      try{
        if(!disabled)go.dispatchEvent(new KeyboardEvent("keydown",{key:" ",bubbles:true}));
        await refresh({writerCheck:true});
        if(online||!go.disabled||!go.textContent.includes("等待连接")||harness.matches(":disabled")||
           $("prompt")?.matches(":disabled"))throw Error("offline editor");
        harness.value=engine==="codex"?"claude":"codex";
        harness.dispatchEvent(new Event("change"));
        if(!go.disabled)throw Error("offline engine selection");
        go.click();
        harness.value=engine;
        harness.dispatchEvent(new Event("change"));
        offline=false;
        await refresh({writerCheck:true});
        if(!online||go.disabled!==disabled||go.textContent!==textContent||writes.length)
          throw Error("editor reconnect");
        if(!disabled&&go.dispatchEvent(new KeyboardEvent("keyup",{key:" ",bubbles:true,cancelable:true})))
          throw Error("held task submission survived a roster outage");
      }finally{rpc=original;}
    }""")


@asynccontextmanager
async def hold_background_catalog(page,*,hold_reply=False):
    started,release,handled=asyncio.Event(),asyncio.Event(),asyncio.Event()
    async def hold_catalog(route):
        if route.request.post_data_json not in ({"op":"catalog"},{"op":"catalog","defer_models":True}) or started.is_set():
            return await route.fallback()
        reply=await route.fetch() if hold_reply else None
        started.set()
        await release.wait()
        try:
            if reply:return await route.fulfill(response=reply)
            await route.fallback()
        finally:
            handled.set()
    await page.route("**/rpc",hold_catalog)
    try:
        await page.evaluate("catalogAt=performance.now()-31000")
        yield started
    finally:
        release.set()
        # Removing the last route resumes requests still held by Chromium.
        # Finish delivery first so it cannot race the delayed response.
        if started.is_set():await asyncio.wait_for(handled.wait(),6)
        # A delayed reply that disagrees with the project triggers an
        # immediate second catalog read. Removing the route mid-request can
        # strand that request in Chromium, even after fulfill() returned.
        if hold_reply:await page.wait_for_function("()=>!catalogRequest")
        await page.unroute("**/rpc",hold_catalog)


async def check_late_roster(b,link,browser):
    # A short turn completes entirely between two idle snapshots. Release
    # the older running roster last, without relying on a polling timeout.
    (b.project/"startup").write_text("early-completion")
    session=(await b.call("create","--harness","codex","--id","late-task"))["session"]
    page=await browser.new_page()
    try:
        await page.goto(link)
        await page.wait_for_function("id=>current?.session===id&&sessionReady()&&!refreshing",arg=session)
        await page.locator("#text").fill("下一条草稿")
        await page.evaluate("""()=>{
          const call=rpc;
          rpc=async(op,...args)=>{
            if(op!=="list")return call(op,...args);
            rpc=call;
            const active={...current,state:"active",actions:["history","steer","interrupt"]};
            return new Promise(resolve=>window.releaseRoster=()=>resolve([active]));
          };
          window.heldRoster=refresh({writerCheck:true});
        }""")
        await b.call("send",session,"快速完成","--id","late-list")
        await expect(page.locator("#messages")).to_contain_text("current")
        assert await page.evaluate("""async()=>{
          releaseRoster();
          await heldRoster;
          return !!refreshing||current.state==="idle";
        }""")
        await expect(page.locator("#send")).to_be_enabled()
        await expect(page.locator("#text")).to_have_value("下一条草稿")
        # The old task disappears and the chosen one changes before its
        # first watch arrives. Keep the explicit selection and new actions.
        other=(await b.call("create","--harness","codex","--id","late-choice"))["session"]
        await page.evaluate("refresh({afterMutation:true})")
        await page.locator(f'#roster [data-session="{other}"]').evaluate("""async button=>{
          const call=rpc,updated={...button.task,title:"另一端已改名",actions:["history"]};
          rpc=(op,...args)=>op==="list"?[updated]:call(op,...args);
          try{
            button.click();
            await refresh({afterMutation:true});
            if(current?.session!==updated.session||$("sessionTitle").textContent!==updated.title||
                has("send")||$("text").value)throw Error("roster displaced the selected task or kept stale actions");
          }finally{rpc=call;}
        }""")
    finally:
        await page.close()


async def check_lost_close(b,link,browser,*,revisit=None):
    # A poll can remove the original row before the response is lost. A new
    # roster must recover the draft once, without guessing a history binding.
    if revisit:
        folder=b.project/".codex"/"sessions"/"2026"/"01"/"01"
        folder.mkdir(parents=True)
        (folder/"rollout-0.jsonl").write_text("\n".join(map(json.dumps,[
            {"type":"session_meta","payload":{"cwd":str(b.project),"id":"00000000-0000-4000-8000-000000000002"}},
            {"type":"event_msg","payload":{"type":"user_message","message":"原始任务"}}
        ]))+"\n")
        await b.call("create","--resume","log-missing","--id","index-close")
        history,=(await b.call("library"))["items"]
        session=(await b.call("create","--resume",history["session"],"--id","start-close"))["session"]
    else:
        session=(await b.call("new"))["session"]
    page=await browser.new_page()
    closed,release=asyncio.Event(),asyncio.Event()
    resume_list=asyncio.Event()
    async def delay(route):
        op=route.request.post_data_json["op"]
        if op=="list" and release.is_set():await resume_list.wait()
        if op!="close":return await route.continue_()
        result=await (await route.fetch()).json()
        assert result["data"]["closed"]
        closed.set()
        await release.wait()
        await route.abort()
    try:
        await page.goto(link)
        await page.wait_for_function("id=>current?.session===id&&sessionReady()",arg=session)
        await page.locator("#text").fill("断开期间的草稿")
        await page.locator("#commands").click()
        menu=page.locator("#choicePanel")
        copy=menu.locator(".actionRow[aria-haspopup]")
        await copy.press("ArrowRight")
        await expect(menu.get_by_text("项目路径",exact=True)).to_be_visible()
        await page.keyboard.press("Escape")
        await expect(copy).to_be_focused()
        await menu.get_by_text("断开 Bridge 连接",exact=True).click()
        await page.route("**/rpc",delay)
        await page.get_by_role("button",name="确认断开").click()
        await asyncio.wait_for(closed.wait(),8)
        await page.evaluate("refresh()")
        await page.wait_for_function("()=>closing&&!roster.length")
        if revisit:
            # The matching title and thread now belong to the log row.
            # Opening it on either side of the lost response cannot claim
            # the draft, even if the follow-up roster has not yet arrived.
            await page.keyboard.press("Escape")
            if revisit=="after":
                release.set()
                await page.wait_for_function("()=>!closing&&pendingBindings.has(current.session)")
                await expect(page.locator("#send")).to_be_disabled()
            await page.locator("#recent .log").press("Enter")
            await page.wait_for_function("id=>current?.session===id&&sessionReady()",arg=history["session"])
            await expect(page.locator("#text")).to_be_focused()
            await expect(page.locator("#text")).to_have_value("")
            await page.keyboard.insert_text("历史页的新草稿")
        release.set()
        resume_list.set()
        await page.wait_for_function("()=>!closing&&!current?.managed&&!pendingBindings.size")
        if revisit:await expect(page.locator("#text")).to_have_value("历史页的新草稿")
        if await page.locator("#modal").is_visible():await page.keyboard.press("Escape")
        await page.get_by_role("button",name="查看已断开任务的草稿").click()
        await expect(page.locator("#dialogBody .bubble")).to_have_text(["断开期间的草稿"])
        assert not await b.call("list")
        # Exercise the same late refusal on an existing task and on the
        # first message sent to a new binding from the reopened log.
        if revisit:
            await page.locator("#close").click()
            await expect(page.locator("#text")).to_have_value("历史页的新草稿")
        else:
            session=(await b.call("create","--harness","codex","--id","empty-binding"))["session"]
            await page.reload()
            await page.wait_for_function("id=>current?.session===id&&sessionReady()",arg=session)
        other=(await b.call("create","--harness","codex","--id","other-binding"))["session"]
        await page.evaluate("refresh({writerCheck:true})")
        await page.locator("#modelPicker").click()
        await page.locator('[data-model="gpt-5.5"]').click()
        await page.locator("#effortRange").press("End")
        await page.keyboard.press("Escape")
        if revisit=="before":
            # Reading the upload while checking its receipt is not a new draft.
            # Stay in the preview until Back, then review the refused live model.
            await page.locator("#attach").click()
            async with page.expect_file_chooser() as pick:
                await page.get_by_text("添加图片或文件",exact=True).click()
            await (await pick.value).set_files(dict(name="note.txt",mimeType="text/plain",buffer=b"note body"))
            await expect(page.locator("#attachments .chip")).to_contain_text("note.txt")
            writes,checked,release_status=[],asyncio.Event(),asyncio.Event()
            async def late_refusal(route):
                body=route.request.post_data_json
                if body["op"]=="send":
                    writes.append(body)
                    return await route.abort()
                if body["op"]!="status" or body["id"]!=writes[0]["id"]:return await route.fallback()
                checked.set()
                await release_status.wait()
                await route.fulfill(json=dict(ok=True,data=dict(state="rejected",detail="BAD_EFFORT")))
            await page.route("**/rpc",late_refusal)
            try:
                await page.locator("#send").click()
                await page.locator("#receipt").get_by_text("查询状态").click()
                await asyncio.wait_for(checked.wait(),6)
                await page.locator("#outgoing .fileOpen").click()
                await expect(page.locator("#fileBody")).to_contain_text("note body")
            finally:
                release_status.set()
            await expect(page.locator("#outgoing")).to_be_hidden()
            await expect(page.locator("#fileViewer")).to_be_visible()
            await page.keyboard.press("Escape")
            await expect(page.locator("#text")).to_have_value("历史页的新草稿")
            await page.wait_for_function("id=>current?.session===id&&sessionReady()",arg=writes[0]["session"])
            await expect(page.locator("#model")).to_have_value("gpt-5.5")
            await expect(page.locator("#effort")).to_have_value("xhigh")
            await expect(page.locator("#send")).to_be_disabled()
            await expect(page.locator("#receipt")).to_contain_text("上次消息未发送")
            await expect(page.locator("#receipt")).to_contain_text("原消息的 1 个附件未保留")
            assert len(writes)==1 and writes[0]["attachments"] and writes[0]["effort"]=="xhigh"
            return
        sent,reply=asyncio.get_running_loop().create_future(),asyncio.Event()
        async def refuse(route):
            body=route.request.post_data_json
            if body["op"]!="send":return await route.fallback()
            sent.set_result(body)
            await reply.wait()
            await route.fulfill(json=dict(ok=True,data=dict(state="rejected",detail="BAD_MODEL")))
        await page.route("**/rpc",refuse)
        try:
            await page.locator("#text").fill("按指定模型发送")
            await page.locator("#send").click()
            request=await asyncio.wait_for(sent,6)
            assert request["model"]=="gpt-5.5" and request["effort"]=="xhigh"
            if revisit:
                assert request["session"] not in (session,history["session"],other)
                session=request["session"]
            else:assert request["session"]==session
            await page.locator(f'#roster [data-session="{other}"]').click()
            await page.locator("#text").fill("另一个任务")
        finally:
            reply.set()
        await page.wait_for_function("id=>!busy.has(id)",arg=session)
        await expect(page.locator("#text")).to_have_value("另一个任务")
        await page.locator(f'#roster [data-session="{session}"]').click()
        await expect(page.locator("#text")).to_have_value("按指定模型发送")
        # Ensure the refusal, not the initial watch or model read, blocks Send.
        await page.wait_for_function("""id=>current?.session===id&&sessionReady()&&!busy.has(id)&&
            modelOptions.some(row=>row.id==="gpt-5.5")""",arg=session)
        await expect(page.locator("#model")).to_have_value("gpt-5.5")
        await expect(page.locator("#effort")).to_have_value("xhigh")
        await expect(page.locator("#send")).to_be_disabled()
        await page.unroute("**/rpc",refuse)
        await b.call("close",other)
        if revisit:return
        # Lose the send receipt, then close an empty task elsewhere.
        # Only a confirmed refusal may restore that text.
        await page.reload()
        await page.wait_for_function("id=>current?.session===id&&sessionReady()",arg=session)
        (b.project/"bad-handshake").touch()
        async def lose_send(route):
            if route.request.post_data_json["op"]!="send":return await route.fallback()
            await route.fetch()
            await route.abort()
        await page.route("**/rpc",lose_send)
        await page.locator("#text").fill("待核对的首条")
        await page.locator("#send").click()
        await expect(page.locator("#receipt")).to_contain_text("查询状态")
        await b.call("close",session)
        await page.evaluate("refresh({writerCheck:true})")
        await page.get_by_role("button",name="核对已断开任务").click()
        await expect(page.locator("#dialogBody .bubble")).to_have_count(0)
        await page.locator("#dialogBody").get_by_role("button",name="查询状态").click()
        await expect(page.locator("#dialogBody .bubble")).to_have_text(["待核对的首条"])
        assert not (b.project/"unexpected-turn").exists()
    finally:
        release.set()
        resume_list.set()
        await page.close()


async def check_project_models(b,link,browser):
    # Two valid project directories expose disjoint Codex model lists.
    other=b.project/"other  project "
    other.mkdir()
    marker=other/"alternate-model"
    marker.touch()
    folder=b.project/".codex"/"sessions"
    folder.mkdir(parents=True,exist_ok=True)
    (folder/"other.jsonl").write_text("".join(json.dumps(dict(type=kind,payload=data))+"\n" for kind,data in [
        ("session_meta",dict(id="10000000-0000-4000-8000-000000000111",cwd=str(other))),
        ("event_msg",dict(type="user_message",message="跨项目续聊")),
        ("turn_context",dict(model="gpt-5.7",effort="high"))]))
    await b.call("create","--id","register-other","--project",str(other))
    agy=b.project/"bin"/"agy"
    page=await browser.new_page()
    requests,quota_reads=[],[]
    def capture(request):
        if request.url.endswith("/rpc"):
            body=request.post_data_json
            if body["op"]=="quota":quota_reads.append(body["harness"])
            if body["op"] in ("catalog","create","send") and not body.get("scope_only"):
                requests.append(body)
    page.on("request",capture)
    try:
        # The first catalog can fail independently of the task list.
        # Retry from history without borrowing the base project's options.
        async def miss_catalog(route):
            body=route.request.post_data_json
            if body["op"]=="catalog" and not body.get("scope_only"):return await route.abort()
            await route.continue_()
        await page.route("**/rpc",miss_catalog)
        await page.goto(link)
        await page.wait_for_function("()=>online&&!catalogRequest")
        await page.unroute("**/rpc",miss_catalog)
        await page.locator("#recent").get_by_text("跨项目续聊",exact=True).click()
        await page.locator("#text").fill("保留模型草稿")
        assert [r["op"] for r in requests]==["catalog"]
        await page.locator("#modelPicker").click()
        await page.locator("#choicePanel .pickerModel").click()
        await expect(page.locator("#choicePanel [data-model]")).to_have_attribute("data-model","gpt-5.7")
        await expect(page.locator("#text")).to_have_value("保留模型草稿")
        assert [r["op"] for r in requests]==["catalog"]*3 and requests[-1]["project"]==str(other)
        await page.goto("about:blank")
        requests.clear()
        await page.goto(link)
        await page.wait_for_function("()=>online&&catalog?.workspace&&current")
        # Settings can observe an uninstall between two otherwise identical
        # catalogs. The next normal discovery should clear only that failed quota.
        assert await page.evaluate("!!catalog.installations.antigravity.selected")
        uninstalled=agy.rename(b.project/"pending-agy")
        await page.locator("#settings").click()
        await page.locator("#engineCheck").click()
        await expect(page.locator(".detectedEngine").filter(has_text="Antigravity")).to_contain_text("未找到 agy")
        assert await page.evaluate('Object.values(catalog.installations).every(item=>!("path" in item))')
        await page.locator("#close").click()
        card=page.locator('.quotaList [data-harness="antigravity"]')
        await page.locator("aside .quotaRing").click()
        await expect(card).to_contain_text("未安装")
        await expect(page.locator(".quotaList")).not_to_contain_text("正在读取")
        await page.locator("#close").click()
        before=len(quota_reads)
        uninstalled.rename(agy)
        await page.evaluate("loadCatalog()")
        await page.locator("aside .quotaRing").click()
        await expect(card).to_contain_text("剩余 61%")
        assert quota_reads[before:]==["antigravity"],quota_reads
        await page.locator("#close").click()
        # A collapsed picker defers project discovery, not installation changes.
        codex=b.project/"bin"/"codex"
        removed=codex.rename(b.project/"pending-codex")
        try:
            async with hold_background_catalog(page):
                await page.locator("#new").click()
                await expect(page.locator("#taskProject")).to_have_value(str(other))
                await expect(page.locator("#startTask")).to_be_enabled()
                await expect(page.locator("#harness")).to_be_hidden()
            await expect(page.locator(".installHint")).to_contain_text("未找到 codex")
            await expect(page.locator("#startTask")).to_be_disabled()
            await page.locator("#close").click()
        finally:
            removed.rename(codex)
        async with hold_background_catalog(page):
            await page.locator("#new").click()
            await expect(page.locator(".installHint")).to_contain_text("未找到 codex")
            await expect(page.locator(".installHint")).to_contain_text("Antigravity")
            await expect(page.locator("#harness")).to_be_visible()
        # The newly found CLI must supply this project's models, not the host's.
        await expect(page.locator("#taskModel option").nth(1)).to_have_attribute("value","gpt-5.7")
        await expect(page.locator("#startTask")).to_be_enabled()
        await page.locator("#close").click()
        # The user can finish a project check while an earlier installation
        # report is in transit. It must not undo the recovered picker.
        requests.clear()
        codex.rename(removed)
        async with hold_background_catalog(page,hold_reply=True) as started:
            await page.locator("#new").click()
            await asyncio.wait_for(started.wait(),6)
            removed.rename(codex)
            await page.locator(".taskOptions summary").click()
            await expect(page.locator("#taskPicker")).to_be_enabled()
        await expect(page.locator("#startTask")).to_be_enabled()
        await expect(page.locator("#taskPicker")).to_be_visible()
        assert [r.get("project") for r in requests]==[None,str(other),None],requests
        await page.locator("#close").click()
        # Reverse the order. The global check sees an uninstall while the
        # project's old list is still in flight. Retire it before enabling Create.
        requests.clear()
        captured,deliver=asyncio.Event(),asyncio.Event()
        async def hold_project(route):
            if captured.is_set() or route.request.post_data_json.get("project")!=str(other):
                return await route.fallback()
            reply=await route.fetch()
            captured.set()
            await deliver.wait()
            await route.fulfill(response=reply)
        await page.route("**/rpc",hold_project)
        try:
            async with hold_background_catalog(page):
                await page.locator("#new").click()
                await page.locator(".taskOptions summary").click()
                await asyncio.wait_for(captured.wait(),6)
                codex.rename(removed)
            await page.wait_for_function("()=>!catalogRequest")
            assert await page.locator("#startTask").is_disabled()
            deliver.set()
            await expect(page.locator(".installHint")).to_contain_text("未找到 codex")
            await expect(page.locator("#taskPicker")).to_be_hidden()
            await expect(page.locator("#startTask")).to_be_disabled()
            assert [r.get("project") for r in requests]==[None,str(other),str(other)],requests
        finally:
            deliver.set()
            await page.unroute("**/rpc",hold_project)
            if removed.exists():removed.rename(codex)
        await page.locator("#close").click()
        await page.evaluate("loadCatalog()")
        # A project scan can invalidate the original project's picker. The
        # same CLI path can supply a different menu after reinstallation.
        await page.locator("#new").click()
        project,model,go=map(page.locator,("#taskProject","#taskModel","#startTask"))
        await project.select_option(str(b.project))
        await page.locator(".taskOptions summary").click()
        await page.locator("#prompt").fill("跨项目保留")
        await page.locator("#taskPicker").click()
        await page.locator('[data-model="gpt-5.5"]').click()
        await page.keyboard.press("Escape")
        await expect(model).to_have_value("gpt-5.5")
        requests.clear()
        changed=b.project/"alternate-model"
        try:
            codex.rename(removed)
            await project.select_option(str(other))
            await expect(page.locator(".installHint")).to_contain_text("未找到 codex")
            await project.select_option(str(b.project))
            await expect(page.locator("#taskPicker")).to_be_hidden()
            await expect(go).to_be_disabled()
            await project.select_option(str(other))
            changed.touch()
            marker.unlink()
            removed.rename(codex)
            await page.locator(".installHint button").click()
            await expect(model).to_have_value("gpt-5.5")
            await expect(go).to_be_enabled()
            for _ in range(2):
                await project.select_option(str(b.project))
                await expect(model.locator("option").nth(1)).to_have_attribute("value","gpt-5.7")
                await expect(page.locator(".defaultWarning")).to_contain_text("gpt-5.5")
                await expect(go).to_be_disabled()
                await project.select_option(str(other))
                await expect(model).to_have_value("gpt-5.5")
                await expect(go).to_be_enabled()
            assert [r.get("project") for r in requests]==[str(other),str(other),str(b.project)],requests
            await expect(page.locator("#prompt")).to_have_value("跨项目保留")
            await page.locator("#prompt").fill("")
            await page.locator("#close").click()
        finally:
            changed.unlink(missing_ok=True)
            marker.touch()
            if removed.exists():removed.rename(codex)
        await page.evaluate("loadCatalog()")
        # Opening a log must not probe its CLI or borrow the startup project's models.
        requests.clear()
        await page.locator("#recent").get_by_text("跨项目续聊",exact=True).click()
        await page.locator("#text").fill("保留草稿")
        picker=page.locator("#modelPicker")
        await expect(picker).to_have_attribute("title","GPT-5.7 · High")
        assert not requests
        # Escape dismisses the first invitation. Reopening in the same view
        # before the result arrives must share the one project lookup.
        await picker.focus()
        await picker.evaluate("""button=>{
          button.click();
          button.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}));
          button.click();
        }""")
        await page.locator("#choicePanel .pickerModel").click()
        await expect(page.locator("#choicePanel [data-model]")).to_have_attribute("data-model","gpt-5.7")
        await page.locator("#choicePanel [data-model]").click()
        await page.locator("#effortRange").press("End")
        await page.keyboard.press("Escape")
        await page.evaluate("refresh()")
        assert await page.evaluate("modelOptions.map(m=>m.id)")==["gpt-5.7"]
        assert requests==[{"op":"catalog","project":str(other)}]
        # Neither a pending fork nor a refused resume consumes the original
        # draft. Hold just that command until a different task is visible.
        for action in ("fork","resume"):
            requests.clear()
            await page.evaluate("""action=>{
              if(action==="fork")addFiles([new File(["note"],"draft.txt")]);
              const call=rpc;
              try{
                rpc=(op,args)=>new Promise(resolve=>{
                  if(op!=="create"||args[action]!==current.session)throw Error("unexpected write");
                  window.refuseCreate=()=>resolve({state:"rejected",detail:"WRITER_BUSY"});
                });
                window.pendingCreate=action==="fork"?branchChat():submit("send");
                if(action==="fork"&&!historyDraftProof(current.session))throw Error("fork blocked draft recovery");
              }finally{rpc=call;}
            }""",action)
            if action=="fork":await expect(page.get_by_label("移除 draft.txt")).to_be_disabled()
            await page.locator("#roster .entry,#recent .entry").filter(has_not_text="跨项目续聊").first.click()
            if action=="fork":await expect(page.locator("#shell>.toast")).to_have_text("返回时请重选附件")
            await page.evaluate("()=>{refuseCreate();return pendingCreate;}")
            await expect(page.locator("#banner")).not_to_contain_text("未创建分支")
            await page.locator("#recent").get_by_text("跨项目续聊",exact=True).click()
            if action=="resume":
                await expect(page.locator("#receipt")).to_contain_text("消息未发送")
                await expect(page.locator("#banner")).not_to_contain_text("未创建分支")
            else:
                await expect(page.locator("#banner")).to_contain_text("未创建分支")
            await expect(page.locator("#attachments")).to_be_hidden()
            await expect(page.locator("#draftError")).to_have_attribute("role","status")
            await expect(page.locator("#send")).to_be_disabled()
            assert not requests
            await picker.click()
            await expect(page.locator("#effortRange")).to_be_visible()
            await page.keyboard.press("Escape")
            await expect(page.locator("#effort")).to_have_value("xhigh")
            await expect(page.locator("#send")).to_be_enabled()
            await expect(page.locator("#text")).to_have_value("保留草稿")
        await page.evaluate('catalog.installations.antigravity={status:"not_found",sources:[],platform:"unix"}')
        await page.locator("#new").click()
        project,model,go=map(page.locator,("#taskProject","#taskModel","#startTask"))
        await expect(project).to_have_value(str(other))
        requests.clear()
        await project.select_option("")
        path=page.locator("#projectPath")
        await path.fill(str(other.parent))
        await path.fill(str(other))
        await page.locator("#prompt").fill("first turn")
        assert not requests
        # Expanding the picker while disconnected defers the project probe.
        # The recovered roster should release exactly the one read below.
        async def offline(route):
            if route.request.post_data_json["op"] in ("list","catalog"):return await route.abort()
            await route.fallback()
        await page.route("**/rpc",offline)
        await page.evaluate("refresh({writerCheck:true})")
        await page.locator(".taskOptions summary").click()
        await expect(page.locator(".installHint")).to_contain_text("连接恢复")
        assert not requests
        await page.unroute("**/rpc",offline)
        # Reopening the same project while its options are pending shares
        # that read. A different harness must never install the Codex list.
        started,release=asyncio.Event(),asyncio.Event()
        async def hold_models(route):
            body=route.request.post_data_json
            if body["op"]=="catalog" and body.get("project")==str(other):
                started.set()
                await release.wait()
            await route.continue_()
        await page.route("**/rpc",hold_models)
        try:
            await page.evaluate("refresh({writerCheck:true})")
            await asyncio.wait_for(started.wait(),6)
            # The existing row stays put without offering another project's options.
            await expect(page.locator("#taskPicker")).to_be_visible()
            await expect(page.locator("#taskPicker")).to_be_disabled()
            await expect(model).to_have_value("")
            for harness in ("claude","codex"):
                await page.locator("#harness").select_option(harness)
        finally:
            release.set()
            await page.unroute_all(behavior="wait")
        # Project-specific models arrive with a computer-wide installation report.
        await expect(page.locator("#taskPicker")).to_be_enabled()
        assert await page.evaluate("!!catalog.installations.antigravity.selected")
        await page.locator("#harness").select_option("antigravity")
        await expect(go).to_be_enabled()
        await page.locator("#harness").select_option("codex")
        await page.locator("#taskPicker").click()
        await page.locator('[data-model="gpt-5.7"]').click()
        await page.locator("#effortRange").press("End")
        await page.keyboard.press("Escape")
        await project.select_option(str(b.project))
        await expect(page.locator(".defaultWarning")).to_contain_text("gpt-5.7")
        await expect(go).to_be_disabled()
        await project.select_option(str(other))
        await expect(model).to_have_value("gpt-5.7")
        await expect(page.locator("#taskEffort")).to_have_value("xhigh")
        assert requests==[{"op":"catalog","project":str(other)}]
        # Losing the directory after model selection must allow an in-place
        # recheck. No second create or implicit fallback to defaults.
        hidden=other.rename(b.project/"temporarily-moved")
        try:
            await go.click()
            await expect(project).to_have_attribute("aria-invalid","true")
            await expect(go).to_be_disabled()
        finally:
            hidden.rename(other)
        assert [r["op"] for r in requests]==["catalog","create"]
        requests.clear()
        await page.get_by_role("button",name="重新检测").click()
        await expect(go).to_be_enabled()
        await expect(model).to_have_value("gpt-5.7")
        await expect(page.locator("#taskEffort")).to_have_value("xhigh")
        # A rejection must refresh the selected directory and preserve the
        # explicit choice until that model is advertised again.
        marker.unlink()
        await go.click()
        retry=page.get_by_role("button",name="重新检测")
        await retry.click()
        await expect(page.locator(".defaultWarning")).to_be_visible()
        await expect(go).to_be_disabled()
        marker.touch()
        await retry.click()
        await expect(model).to_have_value("gpt-5.7")
        assert [r["project"] for r in requests]==[str(other)]*4
        assert await page.evaluate("catalog.harnesses.codex.map(m=>m.id)")==["gpt-5.5"]
        (other/"startup").write_text("exit")
        # Before the first observation the form's selection is a display
        # hint only. Confirmation must come from the new task itself.
        release=asyncio.Event()
        async def first_watch(route):
            if route.request.post_data_json["op"]=="watch":await release.wait()
            await route.fallback()
        await page.route("**/rpc",first_watch)
        async with page.expect_request(lambda r:r.url.endswith("/rpc") and r.post_data_json["op"]=="send"):
            try:
                await go.click()
                await expect(page.locator("#outgoing .bubble")).to_be_visible()
                await expect(page.locator("#modelPicker")).to_have_attribute("title","待确认 · GPT-5.7 · Extra High")
                await expect(page.locator("#modelPicker")).to_be_visible()
                await expect(page.locator("#modelPicker")).to_be_disabled()
                await expect(page.locator("#model")).to_have_value("")
            finally:
                release.set()
        await expect(page.locator("#modelPicker")).not_to_have_class(re.compile("awaitingSettings"))
        assert await page.evaluate("modelOptions.map(m=>m.id)")==["gpt-5.7"]
        assert [r["op"] for r in requests]==["catalog","create","catalog","catalog","create","send"]
    finally:
        await page.close()


async def check_default_save(pc):
    # The host commits, the owner closes the editor, then delivery fails.
    saved,release=asyncio.Event(),asyncio.Event()
    async def lose_ack(route):
        if route.request.post_data_json["op"]!="configure":return await route.continue_()
        response=await route.fetch()
        assert (await response.json())["ok"]
        saved.set()
        await release.wait()
        await route.abort()
    await pc.route("**/rpc",lose_ack)
    try:
        await pc.locator("#settings").click()
        await pc.locator("#defaults").click()
        await expect(pc.locator("#startTask")).to_be_disabled()
        await pc.locator("#harness").select_option("claude")
        await check_editor_reconnect(pc)
        await pc.locator("#startTask").click()
        await asyncio.wait_for(saved.wait(),5)
        await pc.locator("#close").click()
        await pc.locator("#new").click()
        await pc.locator("#prompt").fill("保留草稿")
        await expect(pc.locator("#startTask")).to_have_count(0)
    finally:
        release.set()
    await expect(pc.locator("#harness")).to_have_value("claude")
    await expect(pc.locator("#prompt")).to_have_value("保留草稿")
    await pc.unroute("**/rpc",lose_ack)
    await pc.locator("#close").click()
    await pc.get_by_role("button",name="放弃修改并退出").click()
    await pc.locator("#settings").click()
    await pc.locator("#defaults").click()
    await pc.locator("#harness").select_option("codex")
    # A different writer saves after the snapshot. Keep this client's edit
    # visible until the user explicitly asks for that writer's version.
    await pc.evaluate('()=>rpc("configure",{harness:"claude",model:"haiku"})')
    await pc.locator("#startTask").click()
    await expect(pc.locator("#startTask")).to_be_disabled()
    await expect(pc.locator("#harness")).to_have_value("codex")
    await expect(pc.locator(".taskReceipt button")).to_be_visible()
    # Other surfaces, including the quota ring, follow the confirmed default.
    assert await pc.evaluate("catalog.defaults?.harness==='claude'&&catalog.defaults.model==='haiku'")
    await pc.locator(".taskReceipt button").click()
    await expect(pc.locator("#taskModel")).to_have_value("haiku")
    await pc.locator("#harness").select_option("codex")
    await pc.locator("#startTask").click()
    await expect(pc.locator("#modal")).to_be_hidden()


async def check_picker_refresh(page):
    # Open the warm Codex picker before the background catalog removes a model.
    for changed in ("claude","codex"):
        async with hold_background_catalog(page):
            await page.evaluate("key=>catalog.harnesses[key].push({id:'retired'})",changed)
            await page.locator("#new").click()
            await page.locator(".taskOptions summary").click()
            await page.locator("#taskPicker").click()
            item=page.locator('#choicePanel [data-model="gpt-5.5"]')
            await item.focus()
        await page.wait_for_function("key=>!catalog.harnesses[key].some(m=>m.id==='retired')",arg=changed)
        if changed=="codex":
            await expect(page.locator("#choicePanel")).to_be_hidden()
            await expect(page.locator("#taskPicker")).to_be_focused()
        else:
            await expect(item).to_be_focused()
            await item.click()
            await expect(page.locator("#taskModel")).to_have_value("gpt-5.5")
            await page.keyboard.press("Escape")
        await page.locator("#close").click()


async def check_creation_recovery(page):
    # A rejection learned after closing the editor must still require detection.
    created,checked=[],[]
    initial=dict(state="unknown",detail="TIMEOUT")
    result=dict(state="rejected",detail="HARNESS_UNAVAILABLE")
    async def interrupted(route):
        req=route.request.post_data_json
        if req["op"]=="create":
            created.append(req["id"])
            data=initial
        elif req["op"]=="status" and req["id"] in created:
            checked.append(req["id"])
            data=result
        else:return await route.fallback()
        await route.fulfill(json=dict(ok=True,data=data))
    await page.route("**/rpc",interrupted)
    try:
        await page.locator("#new").click()
        await page.locator(".taskOptions summary").click()
        await page.locator("#taskPicker").click()
        await page.locator('[data-model="gpt-5.5"]').click()
        await page.locator("#effortRange").press("End")
        await page.keyboard.press("Escape")
        label=await page.locator("#taskPicker").get_attribute("title")
        go=page.locator("#startTask")
        async def reopen():
            await go.press("Enter")
            query=page.locator(".taskReceipt button")
            await expect(query).to_have_text("查询状态")
            await expect(query).to_be_focused()
            await expect(query).to_be_in_viewport(ratio=.95)
            await page.locator("#close").click()
            await page.locator("#taskCheck").click()
            summary=page.locator("#dialogBody .creationSummary")
            await expect(summary).to_contain_text("Codex · "+label)
            await expect(summary.locator(".creationText")).to_have_text("空任务")
            await expect(summary.locator("button")).to_have_text("查询状态")
            await summary.locator("button").press("Enter")
            await page.get_by_role("button",name="重新编辑").click()
            await expect(go).to_be_disabled()
        await reopen()
        await expect(page.locator(".installHint")).to_contain_text("电脑未找到")
        await page.locator("#harness").select_option("claude")
        await expect(go).to_be_enabled()
        await page.locator("#harness").select_option("codex")
        await expect(go).to_be_disabled()
        await page.get_by_role("button",name="重新检测").click()
        await expect(go).to_be_enabled()
        await expect(page.locator("#taskPicker")).to_have_attribute("title",label)
        # Changing the effort cannot make a rejected model valid.
        result=dict(state="rejected",detail="BAD_MODEL")
        await reopen()
        await expect(page.locator("#dialogError")).to_contain_text("没有这个模型")
        await page.locator("#taskPicker").click()
        await page.locator("#effortRange").press("Home")
        await page.keyboard.press("Escape")
        await expect(go).to_be_disabled()
        await page.locator("#harness").select_option("claude")
        await expect(go).to_be_enabled()
        await page.locator("#harness").select_option("codex")
        await expect(go).to_be_disabled()
        await page.get_by_role("button",name="重新检测").click()
        await expect(go).to_be_enabled()
        assert len(created)==2 and checked==created
        await page.locator("#close").click()
        await page.locator("#taskCheck").click()
        async def discard():
            await page.get_by_role("button",name="丢弃草稿").click()
            await page.get_by_role("button",name="确认丢弃").click()
            await expect(page.locator("#taskCheck")).to_be_hidden()
        await discard()
        # The other client closed this new task before the first roster saw it.
        await page.locator("#new").click()
        await page.locator("#prompt").fill("断开前的首稿")
        # A longer status can push the replacement query out of the sheet.
        size=page.viewport_size
        initial=dict(state="dispatching")
        result=dict(state="unknown",detail="DISPATCH_RESTARTED")
        await page.set_viewport_size({"width":320,"height":391})
        await go.press("Enter")
        query=page.locator(".taskReceipt button")
        await query.press("Enter")
        await expect(page.locator(".taskReceipt")).to_contain_text("尚无新回执")
        await expect(query).to_be_in_viewport(ratio=.95)
        await page.set_viewport_size(size)
        result=dict(state="accepted",detail="closed-before-check")
        await query.click()
        await expect(page.locator(".taskReceipt")).to_contain_text("消息尚未发送")
        await page.locator("#close").click()
        await page.evaluate("refresh({writerCheck:true})")
        await page.locator("#taskCheck").click()
        await expect(page.locator("#dialogBody .bubble")).to_have_text("断开前的首稿")
        assert len(created)==3 and checked==created+[created[-1]]
        await discard()
    finally:
        await page.unroute("**/rpc",interrupted)


async def check_model_labels(page):
    labels=page.locator("#modelPicker :is(span,small)")
    await expect(labels).to_have_text(["GPT-5.5","High"])
    assert await labels.evaluate_all("nodes=>nodes.every(n=>n.clientWidth>0&&n.scrollWidth<=n.clientWidth+1)")


async def check_composer(page):
    """Run the shared menu, question cards and composer in both browser contexts."""
    assert await page.evaluate(Path(__file__).with_name("menu_contract.js").read_text(encoding="utf-8"))
    assert await page.evaluate(Path(__file__).with_name("math_contract.js").read_text(encoding="utf-8"))
    await page.evaluate("""async()=>{
      const saved=[current,snapshot,$("text").value,catalog,rpc,refresh,selected,online,historyModels];
      const models=modelOptions;
      try{
        current={...current,session:"card",engine:"codex",state:"active",actions:["steer","interrupt"]};
        online=true;current.thread_ref="card-thread";
        for(const delivery of ["rejected","unknown"]){
          const node=messageRow({role:"user",text:"keep",delivery},current);
          if(node.querySelector(".bubble").textContent!=="keep"||!node.querySelector('[role="status"]'))
            throw Error("delivery must be visible outside message text");
        }
        const calls=[];
        let response;
        // The real roster may already be in flight. Retire it before
        // yielding a frame with the synthetic "card" binding selected.
        refreshing=false;refresh=()=>{};
        rpc=async(op,args)=>{calls.push({op,...args});if(response instanceof Error)throw response;return response;};
        catalog={...catalog,write:true};
        // Watch and stream can finish in either order. Exercise one response
        // per loop in this browser task without yielding to unrelated live polls.
        const originalReady=streamReady,savedCard=current;
        const tick=async(loop,data,initial="")=>{
          response=data;
          let active=true;
          loop(current.session,()=>active,initial);
          await Promise.resolve();
          active=false;
        };
        try{
          current={...current,actions:["history","stream","steer"]};
          const older={kind:"text",role:"assistant",position:1,text:"same reply"};
          const prior={active_turn:"turn",events:[older,{role:"user",position:2,text:"repeat"}]};
          const final={...prior,events:[...prior.events,{...older,position:3}]};
          const part={role:"assistant",id:"native",text:older.text};
          const first={...part,turn:"turn",message_ref:"one"};
          const published={...prior,events:[...prior.events,{...older,position:3,message_ref:"one"}]};
          const check=(live,extra=0)=>{
            if($("messages").querySelectorAll(".msg").length!==(live?2:3)+extra||
              $("flow").hidden===live||$("flow").querySelectorAll("pre").length!==Number(live))
              throw Error("missing or duplicated assistant reply");
          };
          // On initial open the first delta belongs below the still-pending history.
          snapshot=null;watchError="";
          await tick(stream,{parts:[first]});
          if(!$("flow").hidden)throw Error("stream appeared alone above pending history");
          await tick(watch,{snapshot:prior});check(true);
          renderFlow([]);snapshot=null;
          await tick(stream,{parts:[first]});
          await tick(watch,Error("OFFLINE"));
          if($("flow").hidden)throw Error("history outage hid available stream");
          await tick(watch,{snapshot:published});check(false);
          renderFlow([]);
          for(const streamFirst of [false,true]){
            snapshot=prior;draw(snapshot);
            await tick(stream,{parts:[part]});
            await tick(watch,{snapshot:{...prior,events:[{...older,position:0},...prior.events]}});check(true,1);
            await tick(watch,{snapshot:prior});check(true);
            if(streamFirst){await tick(stream,{parts:[]});check(true);}
            await tick(watch,{snapshot:final});check(false);
            if(!streamFirst){await tick(stream,{parts:[part]});check(false);}
            await tick(stream,{parts:[]});check(false);
          }
          const second={...part,turn:"next",message_ref:"two"};
          await tick(watch,{snapshot:published});
          await tick(stream,{parts:[first]});check(false);
          // A second turn can reuse the native ID and the exact same text.
          await tick(stream,{parts:[second]});check(true,1);
          await tick(watch,{snapshot:{...published,active_turn:"next"}});check(true,1);
          await tick(watch,{snapshot:{active_turn:"next",events:[...published.events,
            {...older,position:4,message_ref:"two"}]}});check(false,1);
          await tick(stream,{parts:[]});
          snapshot=final;draw(snapshot);
          await tick(stream,{parts:[part]});await tick(stream,Error("DENIED"));check(false);
          // On interruption the managed timeline can save partial text
          // without a message_ref. A delayed reconnect still knows its turn.
          snapshot=prior;draw(snapshot);
          await tick(stream,{parts:[first]});await tick(stream,Error("OFFLINE"));
          await tick(watch,{snapshot:{events:final.events,stop_reason:"interrupted"}});
          await tick(stream,{parts:[first]});check(false);
          await tick(stream,{parts:[second]});check(true,1);
          renderFlow([]);snapshot=final;draw(snapshot);
          // The stream can drop before any assistant delta. Watch must keep
          // the only command output until the tool actually settles.
          const tool={kind:"tool",id:"cmd",name:"commandExecution",position:3,status:"running"};
          const output={role:"command",id:"cmd",turn:"turn",text:"first"};
          const plan={role:"plan",id:"plan",turn:"turn",text:"next step"};
          const frame={parts:[output,plan]};
          // A delayed reconnect can cross another whole turn. A short
          // shared turn may also end before watch ever reports it active.
          const delayed={parts:[plan,first]};
          for(const short of [false,true]){
            snapshot=short?{events:prior.events}:prior;draw(snapshot);
            await tick(stream,delayed);
            if(!short)await tick(stream,Error("OFFLINE"));
            await tick(watch,{snapshot:{events:final.events,last_turn:short?{id:"turn",status:"interrupted"}:null}});
            check(false);
            await tick(watch,{snapshot:{...final,active_turn:"other"}});
            await tick(watch,{snapshot:{events:final.events}});
            await tick(stream,delayed);check(false);
            await tick(stream,{parts:[second]});check(true,1);
            renderFlow([]);
          }
          // A poll can skip the empty frame between turns. A reply from
          // the last turn must not erase the next command's only output.
          snapshot=prior;draw(snapshot);
          await tick(stream,{parts:[first]});
          await tick(watch,{snapshot:{events:published.events}});
          const nextOutput={...output,turn:"next"};
          await tick(stream,{parts:[nextOutput]});await tick(stream,Error("OFFLINE"));
          await tick(watch,{snapshot:{active_turn:"next",events:[...published.events,
            {...tool,turn:"next",position:4,status:"done"}]}});
          if(!$("flow").textContent.includes(nextOutput.text))throw Error("lost next turn's only command output");
          renderFlow([]);snapshot=final;draw(snapshot);
          const running={...prior,events:[...prior.events,tool]};
          await tick(stream,frame);await tick(stream,Error("OFFLINE"));
          await tick(watch,{snapshot:running});
          if($("flow").childElementCount!==2)throw Error("a tool start erased its sole live output");
          const complete={...tool,status:"done",output:"first and last"};
          const recorded={...prior,events:[...prior.events,complete,{...older,position:4}]};
          await tick(watch,{snapshot:recorded});
          if($("flow").childElementCount!==1||!$("flow").textContent.includes(plan.text))
            throw Error("a completed command remained or its live plan vanished");
          await tick(watch,{snapshot:{events:recorded.events}});
          if(!$("flow").hidden)throw Error("finished plan remained during a stream outage");
          await tick(stream,frame);
          if(!$("flow").hidden)throw Error("a late frame revived the finished turn");
          renderFlow([]);
          // A short turn may fit between two polls. Shared sessions report
          // its ID, while managed sessions can confirm idle after the drop.
          const beforeShort=current;
          for(const managed of [true,false]){
            current={...beforeShort,managed};
            await tick(stream,{parts:[plan]});await tick(stream,Error("OFFLINE"));
            const last_turn=managed?null:{id:"turn",status:"completed"};
            await tick(watch,{snapshot:{events:recorded.events,last_turn}});
            if(!$("flow").hidden)throw Error("a short turn left its plan on screen");
            renderFlow([]);
          }
          current=beforeShort;
          // A new turn can reuse plan IDs and arrive before the previous
          // watch finishes. A legacy frame with no turn must not be guessed.
          snapshot=prior;draw(snapshot);
          const nextPlan={...plan,turn:"next"},unknown={role:"summary",id:"note",text:"other"};
          await tick(stream,{parts:[plan]});
          const previousPlan=$("flow").firstElementChild;
          await tick(stream,{parts:[nextPlan,unknown]});await tick(stream,Error("OFFLINE"));
          if(previousPlan.isConnected)throw Error("reused the previous turn's plan");
          await tick(watch,{snapshot:{events:recorded.events}});
          if($("flow").childElementCount!==2)throw Error("old watch cleared unrelated deltas");
          renderFlow([]);
          // Reading mid-reply must survive the change from plain stream
          // to Markdown, even with the same text in an earlier turn.
          const lines=Array.from({length:96},(_,i)=>"reading-"+i),plain=lines.join("\\n");
          const reader=$("scroll"),needle="reading-33",selection=getSelection();
          // A short page has no scrollbar until the next reply. A selected
          // reply, plan or command must stay in view even without a scroll event.
          // Phones select a message in a separate editor.
          for(const item of mobile?[plan,output]:[older,plan,output]){
            const live=item===output;
            snapshot={events:live?[]:[{...item,position:1}],active_turn:"turn"};draw(snapshot);end();
            if(live)await tick(stream,{parts:[output]});
            const block=(live?$("flow"):$("messages")).querySelector(item===older?".bubble":"pre");
            selection.selectAllChildren(block);
            const longer={...output,text:output.text+plain};
            if(live)await tick(stream,{parts:[longer]});
            else await tick(watch,{snapshot:{events:[...snapshot.events,{...older,position:2,text:plain}]}});
            if(!visibleWithin(selection.getRangeAt(0),reader)||$("latest").hidden||selection.toString()!==item.text)
              throw Error("the first long reply pushed selected output out of view");
            if(live){
              $("latest").click();
              await tick(stream,{parts:[longer,{...first,text:plain}]});
              if(!atTail(reader))throw Error("offscreen selection prevented following the tail");
            }
            selection.removeAllRanges();renderFlow([]);
          }
          const mark=node=>{
            const walker=document.createTreeWalker(node,NodeFilter.SHOW_TEXT);
            while(walker.nextNode()){
              const item=walker.currentNode,at=item.data.indexOf(needle);
              if(at<0)continue;
              const range=document.createRange();
              range.setStart(item,at);range.setEnd(item,at+needle.length);
              return range;
            }
            throw Error("missing reading marker");
          };
          const distance=range=>range.getBoundingClientRect().top-reader.getBoundingClientRect().top-reader.clientHeight/2;
          // Read a rolling command, then let either channel finish it first.
          for(const feedFirst of [true,false]){
            snapshot=running;draw(snapshot);
            const batch=part=>({parts:[{...output,id:"earlier"},{...output,...part},plan]});
            await tick(stream,batch({text:plain}));
            const line=mark($("flow"));
            reader.scrollTop+=distance(line);selection.addRange(line);
            const text=plain.slice(plain.indexOf("reading-12"))+"!";
            await tick(stream,batch({text,clipped:true}));
            if(Math.abs(distance(mark($("flow"))))>2||selection.toString()!==needle)
              throw Error("clipping a long command displaced its selected line");
            if(feedFirst)await tick(stream,{parts:[plan]});
            await tick(watch,{snapshot:recorded});
            if(!feedFirst)await tick(stream,{parts:[plan]});
            if(selection.toString()!==needle||!$("flow").firstElementChild.contains(selection.anchorNode))
              throw Error("completed command moved or lost selected output");
            if(feedFirst){selection.removeAllRanges();document.dispatchEvent(new Event("selectionchange"));}
            else await tick(stream,Error("DENIED"));
            if($("flow").querySelector("[data-tool]"))throw Error("retained command after deselection or lost access");
            renderFlow([]);
          }
          // Identical wording, missing IDs and late frames cannot identify a
          // plan. A final item can also replace a differently worded draft.
          const otherPlan={...plan,id:"other"},note={...plan,kind:"text",position:3};
          snapshot=prior;draw(snapshot);
          await tick(stream,{parts:[plan,otherPlan]});await tick(stream,Error("OFFLINE"));
          await tick(watch,{snapshot:{...prior,events:[...prior.events,{...note,id:undefined}]}});
          if($("flow").childElementCount!==2)throw Error("guessed a legacy plan by text");
          await tick(watch,{snapshot:{...prior,events:[...prior.events,{...note,text:"revised",turn:undefined}]}});
          if($("flow").childElementCount!==1||$("flow").firstChild.flowPart.id!==otherPlan.id)
            throw Error("retired the wrong plan after the stream dropped");
          renderFlow([]);
          // A short outer transcript can hide a long plan's own scroll.
          for(const pick of [false,true]){
            snapshot=prior;draw(snapshot);end();
            const draft={...plan,text:plain},saved={...note,text:plain+" done"};
            await tick(stream,{parts:[draft]});
            const line=mark($("flow"));
            reader.scrollTop+=distance(line);rememberReading(reader,pages,false);
            if(pick)selection.addRange(line);
            await tick(stream,Error("OFFLINE"));
            await tick(watch,{snapshot:{...prior,events:[...prior.events,saved]}});
            await tick(stream,{parts:[draft]});
            await tick(watch,{snapshot:{...prior,events:[...prior.events,saved,{...older,position:4,text:plain}]}});
            const block=$("messages").querySelector(".note pre"),position=mark(block);
            if(!$("flow").hidden||!visibleWithin(position,block)||!visibleWithin(position,reader)||
               $("latest").hidden||pick&&selection.toString()!==needle)throw Error("lost the plan being read");
            const top=block.scrollTop;
            draw({before:4,events:[snapshot.events.at(-1)]});
            if(!top||!$("previous").contains(block)||block.scrollTop!==top)
              throw Error("moving the plan to an earlier page reset its scroll position");
            selection.removeAllRanges();$("latest").click();
            await tick(stream,{parts:[{...output,text:plain}]});
            if(!atTail(reader))throw Error("a plan prevented returning to the latest output");
            renderFlow([]);resetPages();
          }
          const formula="$$"+"x+".repeat(60)+"1$$";
          const equation=lines.map((s,i)=>i%5?s:"### "+s).join("\\n")+"\\n"+formula;
          const quoted=["> ~~~js",...lines.map(s=>"> "+s),"> ~~~","$x$"].join("\\r\\n");
          for(const text of [plain,"$k^2$\\n"+plain,"- "+lines.join("\\n- "),"~~~js\\n"+plain+"\\n~~~",equation,quoted]){
            snapshot={...prior,events:[{...older,text},prior.events[1]]};draw(snapshot);end();
            const command={role:"command",id:"earlier",text:"step\\n".repeat(16)};
            const closing=text===equation||text===quoted;
            const initial={...first,text:closing?text.slice(0,-1):text};
            await tick(stream,{parts:[command,initial]});
            if(text===plain){
              const output=$("flow").firstElementChild;
              await tick(stream,Error("OFFLINE"));
              if(!output.isConnected||!output.textContent.includes("step")||$("flow").childElementCount!==2)
                throw Error("a stream timeout erased the last command or reply");
            }
            const range=mark($("flow"));
            reader.scrollTop+=distance(range);rememberReading(reader,pages,false);
            if(!mobile){selection.removeAllRanges();selection.addRange(range);}
            // The previous command can leave the feed while the reply is still growing.
            await tick(stream,{parts:[{...first,text}]});
            if(closing){
              // Closing the first formula turns the whole plain stream into Markdown.
              if(Math.abs(distance(mark($("flow"))))>36||!mobile&&selection.toString()!==needle)
                throw Error("first equation displaced the reader or cleared a selection");
            }else if(Math.abs(distance(range))>2)throw Error("command removal displaced the streamed reply");
            const reconnect=text===plain||text.startsWith("$k^2$");
            if(reconnect){
              current={...current,managed:true};
              const before=snapshot,partial={role:"assistant",streaming:true,text:text+"\\nmore"};
              const row=$("flow").firstElementChild;
              await tick(stream,Error("OFFLINE"));
              await tick(watch,{snapshot:{...before,events:[...before.events,partial]}});
              if($("flow").firstElementChild!==row||row.lastElementChild.replySource!==partial.text||
                 (text!==plain&&!row.querySelector("math")))
                throw Error("watch replaced a readable stream during reconnect");
              await tick(stream,{parts:[{...first,text:partial.text}]});
              if(!$("messages").lastElementChild.classList.contains("me")||Math.abs(distance(range))>2)
                throw Error("stream restart displaced or duplicated the partial reply");
              snapshot=before;
            }
            if(text===plain){
              // The rolling feed drops the prefix, then the final reply
              // restores it. The line being read belongs to both windows.
              const clipped=text.slice(text.indexOf("reading-12"))+"\\nmore";
              await tick(stream,{parts:[{...first,clipped:true,text:clipped}]});
              if(Math.abs(distance(mark($("flow"))))>36||!mobile&&selection.toString()!==needle)
                throw Error("feed clipping displaced a surviving line");
            }
            const record={...older,text:reconnect?text+"\\nmore":text,position:3,message_ref:first.message_ref};
            await tick(watch,{snapshot:{events:[...snapshot.events,record]}});check(false);
            const row=$("messages").lastElementChild;
            if(Math.abs(distance(mark(row)))>36||$("latest").hidden||
              !mobile&&(!row.contains(selection.anchorNode)||selection.toString()!==needle))
              throw Error("lost position or selection in streamed reply");
            selection.removeAllRanges();end();
            await tick(stream,{parts:[]});
          }
          // Removing a delta must not select the unpicked suffix of the
          // published reply, even when one end is in a preceding message.
          if(!mobile)for(const mode of ["forward","backward","heading","all","changed","truncated","clipped","inserted"]){
            snapshot=prior;draw(snapshot);end();
            const text="## "+needle+"\\n"+plain;
            await tick(stream,{parts:[{...first,text,clipped:mode==="clipped"}]});
            const block=$("flow").querySelector(".replyDelta pre"),stop=3+needle.length;
            const user=$("messages").querySelector(".me .bubble").firstChild;
            if(mode==="all")selection.selectAllChildren(block);
            else if(mode==="heading")selection.setBaseAndExtent(block.firstChild,0,block.firstChild,stop);
            else if(mode==="backward")selection.setBaseAndExtent(block.firstChild,stop,user,1);
            else selection.setBaseAndExtent(user,1,block.firstChild,stop);
            const shown=mode==="changed"?"replacement":mode==="truncated"?text.slice(0,7):
              mode==="clipped"?"unseen prefix "+text:text;
            const record={...older,position:4,text:shown,truncated:mode==="truncated",message_ref:first.message_ref};
            const extra=mode==="inserted"?[{...older,position:3,text:"another reply"}]:[];
            await tick(watch,{snapshot:{events:[...prior.events,...extra,record]}});
            if(["changed","truncated","clipped","inserted"].includes(mode)){
              if(!selection.isCollapsed)throw Error("selection expanded into unseen content");
            }else if(mode==="all"){
              if(!selection.toString().endsWith(lines.at(-1)))throw Error("lost a whole selected block");
            }else if(!selection.toString().endsWith(needle)||
              mode==="heading"&&selection.toString()!==needle||
              mode==="forward"&&selection.anchorNode!==user||mode==="backward"&&selection.focusNode!==user)
              throw Error("stream selection changed at publication: "+mode);
            selection.removeAllRanges();await tick(stream,{parts:[]});
          }
          // The first watch may precede the first stream on a slow connection.
          {
            current={...current,managed:true};
            const text=equation+"\\n[example](src/demo.md)";
            const preview={role:"assistant",streaming:true,text:equation.slice(0,-1)};
            await tick(watch,{snapshot:{...prior,events:[...prior.events,preview]}});
            const pending=$("messages").lastElementChild,range=mark(pending);
            if(pending.querySelector(".fileLink,.fileOpen"))throw Error("temporary watch exposed a project file");
            reader.scrollTop+=distance(range);rememberReading(reader,pages,false);
            if(!mobile)selection.addRange(range);
            await tick(watch,{snapshot:{...prior,events:[...prior.events,{...preview,text,truncated:mobile}]}});
            if(Math.abs(distance(mark(pending)))>36||pending.querySelector(".fileLink,.fileOpen")||
              pending.firstElementChild.textContent.includes("已截断")!==mobile)
              throw Error("temporary math changed reading position or exposed a file");
            const streamed=mobile?text+"\\n"+plain.repeat(3):text;
            await tick(stream,{parts:[{...first,text:streamed}]});
            if(Math.abs(distance(mark($("flow"))))>36||!mobile&&selection.toString()!==needle)
              throw Error("initial watch lost its reading position when stream connected");
            const record={...older,position:3,text,truncated:mobile,message_ref:first.message_ref};
            await tick(watch,{snapshot:{events:[...prior.events,record]}});
            if(Math.abs(distance(mark($("messages").lastElementChild)))>36)
              throw Error("a shorter final projection lost the visible paragraph");
            selection.removeAllRanges();end();
            await tick(stream,{parts:[]});
          }
          // When the reader is looking at math itself there may be no text caret.
          const centered=equation+"\\n"+plain;
          snapshot=prior;draw(snapshot);end();
          await tick(stream,{parts:[{...first,text:centered}]});
          const wide=$("flow").querySelector(".katex-display");
          reader.scrollTop+=distance(wide)+wide.clientHeight/2;
          rememberReading(reader,pages,false);
          wide.scrollLeft=60;
          const top=distance(wide),fraction=wide.scrollLeft/(wide.scrollWidth-wide.clientWidth);
          if(!wide.scrollLeft)throw Error("equation is too short to scroll");
          await tick(watch,{snapshot:{events:[...prior.events,{...older,text:centered,position:3,message_ref:first.message_ref}]}});
          const settled=$("messages").lastElementChild.querySelector(".katex-display");
          if(Math.abs(distance(settled)-top)>3||Math.abs(settled.scrollLeft-fraction*(settled.scrollWidth-settled.clientWidth))>1)
            throw Error("lost reading position in streamed formula");
          await tick(stream,{parts:[]});
          // The long opening paragraphs wrap much more than the short lines
          // being read. Their share of the message height changes on resize.
          const mixed=lines.map((s,i)=>i<24?"more words ".repeat(16):s).join("\\n");
          draw({events:[{...older,text:mixed}]});
          const marker=mark($("messages")),width=reader.style.width;
          reader.scrollTop+=distance(marker)+8;rememberReading(reader,pages,false);
          try{
            reader.style.width="60%";reflowReader(reader,pages);
            if(Math.abs(distance(marker))>36)throw Error("lost the long reply's reading position");
          }finally{reader.style.width=width;end();}
          // The first complete formula formats the preceding plain stream.
          // Two identical equations still have independent horizontal offsets.
          {
            const prefix="## "+lines.join("\\n## ")+"\\n",equation="$$"+"x".repeat(120)+"$$";
            snapshot=prior;draw(snapshot);end();
            await tick(stream,{parts:[{...first,text:prefix}]});
            const flow=$("flow"),range=mark(flow);
            reader.scrollTop+=distance(range);rememberReading(reader,pages,false);
            if(!mobile)selection.addRange(range);
            const text=prefix+equation+"\\n"+equation;
            await tick(stream,{parts:[{...first,text}]});
            if(Math.abs(distance(mark(flow)))>36||!mobile&&selection.toString()!==needle)
              throw Error("first streamed formula displaced the reader");
            flow.querySelectorAll(".katex-display")[1].scrollLeft=80;
            const record={...older,text,position:3,message_ref:first.message_ref};
            await tick(watch,{snapshot:{events:[...prior.events,record]}});
            const [a,b]=$("messages").lastElementChild.querySelectorAll(".katex-display");
            if(a.scrollLeft||!b.scrollLeft)throw Error("lost horizontal position of streamed equation");
            selection.removeAllRanges();end();
            await tick(stream,{parts:[]});
          }
          // A managed watch can show a positionless partial before stream
          // connects. Keep the earlier page through updates and publication.
          {
            const previous=$("previous"),partial={role:"assistant",streaming:true,text:"working"};
            const done={...older,position:3,text:"working copy"};
            const show=(...tail)=>draw({before:1,events:[...prior.events,...tail]});
            const table=["|A".repeat(20)+"|","|---".repeat(20)+"|","|X".repeat(20)+"|",formula].join("\\n");
            resetPages();draw({events:[{...older,position:0,text:table},...prior.events]});
            const anchor=$("messages").firstElementChild;
            const blocks=anchor.querySelectorAll(".markdownTable,.katex-display");
            for(const block of blocks)block.scrollLeft=40;
            pages.paging=true;
            show(partial);show({...partial,text:"working c"});show(done);
            if(blocks.length!==2||[...blocks].some(block=>block.scrollLeft!==40))
              throw Error("paging reset a wide table or equation");
            if(!previous.contains(anchor)||$("messages").childElementCount!==3||
               $("messages").lastElementChild.querySelector(".bubble").textContent!==done.text)
              throw Error("watch partial displaced older history or duplicated the reply");
            // A burst can straddle the next partial. Discard the temporary
            // row immediately, then join only a verified transcript overlap.
            show(done,partial);
            let publish;
            response=new Promise(resolve=>publish=resolve);
            const next={...older,position:5,text:"next"};
            draw({before:5,events:[next]});
            if(previous.querySelectorAll(".msg").length!==4)throw Error("froze a temporary reply");
            // The directory may already have indexed both sides of the gap.
            await new Promise(requestAnimationFrame);
            publish({before:1,events:[...prior.events,done,{...done,role:"user",position:4,text:"published"}]});
            await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
            if(!previous.contains(anchor)||previous.querySelector(".earlier")||
               previous.querySelectorAll(".msg").length!==5||!previous.textContent.includes("published"))
              throw Error("lost the earlier page across a gap");
            $("outlineButton").click();
            if(!$("outlinePanel")?.textContent.includes("published"))throw Error("missing prompt after gap fill");
            conversationNav.back();
            draw({before:5,events:[next,partial]});
            draw({before:5,events:[{...next,text:"rewritten"},partial]});
            if(previous.childElementCount)throw Error("partial hid a rewritten history");
            const short={...next,role:"assistant",text:"prefix",truncated:true,text_revision:"A"};
            const full={...short,text:"prefix rest",truncated:false};
            if(!continuesPage([short],0,[full])||!continuesPage([full],0,[short])||
               continuesPage([short],0,[{...short,text_revision:"B"}])||
               continuesPage([short],0,[{...full,text_revision:"B"}]))
              throw Error("mixed revisions sharing a clipped prefix");
            resetPages();
          }
          // Offscreen prompts may still have estimated heights on open.
          // The current prompt should be visible once they are measured.
          {
            draw({events:Array.from({length:72},(_,i)=>({role:"user",position:i+1,text:"question "+i}))});
            $("messages").children[45].scrollIntoView({block:"center"});
            await new Promise(requestAnimationFrame);
            $("outlineButton").click();
            await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
            const list=$("outlinePanel").querySelector(".outlineList");
            if(!visibleWithin(list.querySelector("[aria-current]"),list))throw Error("directory opened away from current prompt");
            conversationNav.back();
          }
          // A confirmed resume leaves a non-interactive view of the last
          // transcript until the new binding publishes its own first page.
          snapshot=prior;draw(snapshot);holdHistory();snapshot=null;
          const messages=$("messages");
          if(!messages.inert||!messages.textContent.includes("repeat"))throw Error("lost resume preview");
          await tick(watch,{snapshot:final});
          if(messages.inert||messages.querySelectorAll(".bubble").length!==3)
            throw Error("duplicated or locked resumed history");
        }finally{streamReady=originalReady;renderFlow([]);current=savedCard;calls.length=0;response=undefined;}
        // A fast acknowledgement can put Stop exactly where the user tapped Append.
        snapshot={events:[],active_turn:"turn"};draw(snapshot);
        const write=text=>{$("text").value=text;$("text").dispatchEvent(new Event("input"));};
        // A capped draft stays the same height as more characters arrive.
        // The reader must stay put even when no resize event follows.
        {
          const view=$("scroll"),draft="待办\\n".repeat(12);
          draw({events:Array.from({length:20},(_,position)=>({role:"user",position,text:"已有内容"}))});
          write(draft);end();
          const bottom=view.scrollTop;
          if(bottom<300)throw Error("short composer fixture");
          for(const top of [bottom,bottom-250]){
            view.scrollTop=top;
            write(draft+"字");
            if(Math.abs(view.scrollTop-top)>1)throw Error("typing displaced the conversation");
          }
          draw(snapshot);end();
        }
        write("append");
        const stop=$("stop");
        stop.dispatchEvent(new KeyboardEvent("keydown",{key:" ",bubbles:true}));
        snapshot.active_turn="another";
        if(stop.dispatchEvent(new KeyboardEvent("keyup",{key:" ",bubbles:true,cancelable:true})))
          throw Error("Space release crossed turns");
        snapshot.active_turn="turn";
        const {x,y,width,height}=$("send").getBoundingClientRect(),clientX=x+width/2,clientY=y+height/2;
        const tapAction=()=>document.elementFromPoint(clientX,clientY).closest("button")?.dispatchEvent(
          new MouseEvent("click",{detail:1,clientX,clientY}));
        response={state:"submitted"};
        // A second tap at the same coordinates can land on the composer
        // when the first tap closes the sheet above it.
        modal("选择文本");
        $("close").dispatchEvent(new MouseEvent("click",{detail:1,clientX,clientY}));
        tapAction();await Promise.resolve();
        if(calls.length||$("text").value!=="append")throw Error("tap through sheet");
        // A long reply can otherwise hide a just-submitted instruction
        // entirely above the viewport, both before and after acceptance.
        const activePart={role:"assistant",id:"inflight",text:"still working\\n".repeat(90)};
        renderFlow([activePart]);end();
        const checkAppend=()=>{
          const row=$("outgoing").querySelector(".bubble").getBoundingClientRect();
          const box=$("scroll").getBoundingClientRect();
          if(row.top<box.top||row.bottom>box.bottom)throw Error("submitted instruction out of view");
        };
        write("append");tapAction();checkAppend();
        await Promise.resolve();tapAction();await Promise.resolve();checkAppend();
        if(calls.length!==1||calls[0].op!=="steer"||$("stop").disabled)throw Error("append interrupted");
        response=mobile?Error("RECEIPT_WITHHELD"):{state:"unknown"};
        $("stop").click();await Promise.resolve();
        if(calls[1]?.op!=="interrupt"||calls[1].turn!=="turn")throw Error("explicit stop blocked");
        if($("outgoing").querySelector(".bubble")?.textContent!=="append")throw Error("stop erased submitted message");
        syncOutgoing([{role:"user",text:"append",turn:"turn",position:1}]);
        if(!$("outgoing").hidden)throw Error("append appeared twice");
        renderFlow([]);
        if(mobile&&!$("receipt").textContent.includes("可能已执行"))throw Error("lost withheld receipt");
        response=Error("NOT_FOUND");
        await stop.onclick();
        if(calls.length!==3||calls[2].op!=="status"||calls[2].id!==calls[1].id||
           !$("dialogBody").textContent.includes(errors.NOT_FOUND))
          throw Error("repeated stop did not check the original command");
        const retryStop=$("dialogBody").querySelector("button");
        if(!retryStop)throw Error("missing a deliberate retry after an inconclusive stop lookup");
        snapshot.active_turn="later";controls();
        await retryStop.onclick();
        if(calls.length!==3||!$("receipt").textContent.includes("先前轮次")||stop.disabled)
          throw Error("old stop carried over to the next turn");
        dismiss();
        response={state:"rejected",detail:"STALE_TURN"};
        $("receipt").querySelector("button").click();await Promise.resolve();
        if(calls[3]?.op!=="status"||calls[3].id!==calls[1].id||
           !$("receipt").textContent.includes("停止请求")||!$("receipt").textContent.includes("原轮次"))
          throw Error("stale stop reported on a new turn");
        const stopped={op:"interrupt",session:current.session,turn:snapshot.active_turn};
        const originalAttempt=attempts.get(current.session);
        attempts.set(current.session,stopped);
        record(stopped,{state:"submitted"});
        if(/等待|已中断/.test(stopped.message))throw Error("stop receipt claims an engine state");
        // A submitted stop must fence the old watch's actions without
        // making the draft read-only or blocking the next turn.
        const running=current;
        current={...running,managed:true};
        write("keep typing");controls();
        if(!stop.disabled||!$("send").disabled||$("text").disabled)throw Error("stale stop actions");
        snapshot.active_turn="next";controls();
        if(stop.disabled||$("send").disabled||$("text").value!=="keep typing")throw Error("stop crossed turns");
        attempts.set(current.session,originalAttempt);
        current=running;snapshot.active_turn="later";controls();
        write("revised");tapAction();await Promise.resolve();tapAction();await Promise.resolve();
        $("text").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",repeat:true}));
        if(calls.length!==5||calls[4].text!=="revised"||$("text").value!=="revised")
          throw Error("repeated or lost rejected message");
        // Compare only the host's display projection. Keep indentation, the
        // original request and an older, visually identical turn distinct.
        const raw="  A\\fB\\t\\n",old={role:"user",position:1,text:"  AB\\t\\n"};
        snapshot.events=[old];write(raw);response={state:"submitted"};
        await submit("steer");
        syncOutgoing([old,{...old,position:2,text:"AB"},{...old,position:3,role:"assistant"}]);
        if(calls[5].text!==raw||$("outgoing").hidden)throw Error("misidentified earlier message");
        syncOutgoing([old,{...old,position:4}]);
        if(!$("outgoing").hidden)throw Error("duplicate cleaned message");
        const blank={text:" \\n",files:1,caption:"[1 个附件]  \\n"};
        const empty={role:"user",text:""};
        if(echoKeys([empty,{...empty,attachments:[{},{}]}],blank).length||
           echoKeys([{...empty,attachments:[{}]}],blank).length!==1)
          throw Error("whitespace-only attachment echo");
        // Two intentional submissions can both beat the first watch. Each
        // echoed position may replace only one visible bubble.
        const same={role:"user",position:5,text:"好",timestamp:1700000000000};
        snapshot.events=[same];draw(snapshot);
        const sent=$("outgoing"),bubble=()=>sent.querySelector(".bubble");
        write("好");await submit("steer");
        const left=bubble().getBoundingClientRect().left;
        write("好");await submit("steer");
        if(sent.children.length!==2)throw Error("lost repeated message");
        snapshot.events.push({...same,position:6});draw(snapshot);draw(snapshot);
        if(sent.children.length!==1)throw Error("one echo replaced two messages");
        const copy=sent.querySelector(".copyAnswer");
        copy.focus({preventScroll:true});
        snapshot.events.push({...same,position:7});draw(snapshot);
        const latest=$("messages").lastElementChild;
        if(!sent.hidden||$("messages").children.length!==3||
           Math.abs(latest.querySelector(".bubble").getBoundingClientRect().left-left)>1||
           document.activeElement!==latest.querySelector(".copyAnswer"))throw Error("message echo displaced text or focus");
        // Clicking Send clears the draft and moves focus. A refusal can
        // restore it after the reader has already lost its connection.
        for(const history of [false,true]){
          const row=current,frame=snapshot;
          if(history){
            current={...row,state:"history",actions:["transcript"],can_resume:true,same_project:true};
            snapshot={events:[]};
          }
          write("保留在本机");response={state:"rejected",detail:"BUSY"};
          const refused=submit(history?"send":"steer");
          failedWatch(Error("OFFLINE"));controls();
          if(history&&!$("text").disabled)throw Error("pending resume lost its lock");
          await refused;
          if($("text").value!=="保留在本机"||$("text").disabled||!$("send").disabled||!stop.disabled)
            throw Error("late refusal lost offline editing or restored writes");
          current=row;snapshot=frame;watchError="";recovered("watch");controls();
        }
        // A valid envelope with no recognized receipt cannot establish
        // rejection. Only a later, conclusive lookup restores this text.
        {
          const start=calls.length;
          write("保留原编号");response={};await submit("steer");
          const outage=Error(mobile?"DIRECT_FAILED":"OFFLINE");
          for(const result of [{state:"active"},null,outage,{state:"rejected",detail:"STALE_TURN"}]){
            const query=$("receipt").querySelector("button");
            if(!query||$("text").value||!$("send").disabled)throw Error("malformed receipt allowed a replay");
            query.focus();response=result;await query.onclick();
            if(result===outage&&document.activeElement!==$("receipt").querySelector("button"))
              throw Error("status retry stranded keyboard focus");
            if(calls.at(-1).op!=="status"||calls.at(-1).id!==calls[start].id)throw Error("lost original receipt ID");
            if(result===outage){
              const hint=$("receipt").textContent;
              if(!hint.includes("可能已执行")||hint.includes("未转发消息"))throw Error("query failure implied non-delivery");
            }
          }
          if(calls.length!==start+5||$("text").value!=="保留原编号"||$("receipt").querySelector("button"))
            throw Error("definite refusal did not retire the lookup");
        }
        // Undoing an empty editor may emit input with no new text.
        write("保留原文");response={state:"rejected",detail:"BUSY"};
        const emptyEdit=submit("steer");
        write("");await emptyEdit;
        if($("text").value!=="保留原文")throw Error("empty input hid refused text");
        // A refusal can arrive between clearing a new edit and typing
        // its replacement. Restore the old text only in Unsent.
        for(const late of [false,true]){
          write("上一条");response=late?{}:{state:"rejected",detail:"BUSY"};
          const pendingSend=submit("steer");
          write("新稿");write("");
          await pendingSend;
          const prior=attempts.get(current.session);
          if(late){response={state:"rejected",detail:"BUSY"};await checkReceipt(prior);}
          if($("text").value||prior.unsent?.at(-1)?.text!=="上一条")
            throw Error("refused text returned over a cleared edit");
          prior.unsentViewed=true;
        }
        // The file menu and the preview can start a new draft directly
        // from a reply. Reject the preceding message before any file bytes arrive.
        const grant=catalog;
        catalog={...catalog,files:true,machine:true,file_policy:{mode:"project"}};
        snapshot.events=[{role:"assistant",text:"[链接](plan.md) ![文件](plan.md)"}];draw(snapshot);
        for(const menu of [false,true]){
          const text=menu?"before menu":"before preview";
          write(text);response={state:"rejected",detail:"BUSY"};
          const sending=submit("steer");
          const trigger=$("messages").querySelector(menu?".fileOpen":".fileLink");
          if(menu)trigger.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true}));
          else{
            response={version:"plan",offset:0,size:1,data:"eA==",next:null};
            trigger.click();
          }
          await sending;
          if(!$(menu?"choicePanel":"fileViewer").open||$("text").value||attempts.get("card").unsent?.at(-1)?.text!==text)
            throw Error("previous instruction mixed into a new file reference");
          pickers.close();messageFiles.close();attempts.delete("card");
        }
        catalog=grant;
        // A later successful write must not hide an attachment-only refusal.
        const older={session:"card",id:"file",generation:cycle,check:true,
          outgoing:{text:"",files:1,dispatched:true}};
        attempts.set("card",{id:"new",accepted:true});
        response={state:"rejected",detail:"BAD_ATTACHMENT"};
        await checkReceipt(older);
        const notice=unsentRow(attempts.get("card").unsent[0]).textContent;
        if(!notice?.includes("1 个附件未保留")||!notice.includes(errors.BAD_ATTACHMENT)||selected.length)
          throw Error("lost an earlier attachment-only refusal");
        // A previous lock may still be visible when the lost receipt arrives.
        // Keep the missing-file warning now and the past refusal after release.
        current={...current,readonly_reason:"WRITER_BUSY"};
        const held={session:"card",id:"held",op:"send",generation:cycle,check:true,
          outgoing:{text:"",files:1,dispatched:true}};
        attempts.set("card",held);controls();
        response={state:"rejected",detail:"WRITER_BUSY"};await checkReceipt(held);
        const result=$("receipt");
        if($("writerNotice").hidden||!result.textContent.includes("1 个附件未保留")||result.textContent.includes("占用"))
          throw Error("lock hid a missing attachment or duplicated the warning");
        delete current.readonly_reason;controls();
        if(!$("writerNotice").hidden||!result.textContent.includes("上次发送时"))
          throw Error("old lock reported as current");
        attempts.delete("card");
        calls.length=0;
        // A previous send can settle after the status sheet is closed.
        // Preserve the refusal with its message, even for files without text.
        {
          const session=current.session,history={session:"log-before-attachments"};
          const next=new File(["new"],"new.txt"),latest={session,id:"newer"};
          selected=[next];write("继续写草稿");setAttempt(session,latest);
          for(const [id,text,files,state] of [["ok","",3,"accepted"],["only","",2,"rejected"],["note","请对照",1,"rejected"]]){
            const prior={session,id,generation:cycle,op:"send",check:true,
              outgoing:{dispatched:true,text,files,caption:"["+files+" 个附件] "+text}};
            const before=latest.unsent?.length;
            unconfirmed.add(prior);receipt();
            response={state:"unknown"};await checkReceipt(prior);
            if(!unconfirmed.has(prior)||latest.unsent?.length!==before)throw Error("unresolved attachment declared unsent");
            response={state,detail:state==="rejected"?"BUSY":"accepted-turn"};
            $("receipt").querySelector("button:last-child").click();
            $("dialogBody").querySelector("button").click();
            dismiss();await prior.checking;
            if(unconfirmed.has(prior)||calls.length!==2||calls.some(c=>c.op!=="status"||c.id!==id)||
               $("text").value!=="继续写草稿"||selected.length!==1||selected[0]!==next)
              throw Error("attachment check replaced or replayed a draft");
            calls.length=0;
            if(state==="accepted"&&latest.unsent?.length)throw Error("accepted attachment restored");
          }
          setAttempt(session,{session,id:"later"});receipt();
          preserveClosedDrafts(current,history);
          preserveClosedDrafts(current,history);
          if(attempts.get(history.session)?.unsent?.length!==2)throw Error("lost or duplicated rejected files on disconnect");
          $("receipt").querySelector("button").click();
          const body=$("dialogBody");
          if(body.querySelectorAll(".bubble").length!==1||body.querySelector(".bubble").textContent!=="请对照"||
             body.querySelectorAll(".copyAnswer").length!==1||
             ![1,2].every(n=>body.textContent.includes(n+" 个附件未保留"))||
             body.textContent.includes("3 个附件")||!body.textContent.includes("正忙"))
            throw Error("lost attachment feedback or mixed it into the original text");
          dismiss();
          attempts.delete(history.session);attempts.delete(session);selected=[];write("");
        }
        // Keyboard and pointer releases share the same per-card press identity.
        const holdDecision=button=>{
          button.dispatchEvent(new KeyboardEvent("keydown",{key:" ",bubbles:true}));
          return ()=>button.dispatchEvent(new KeyboardEvent("keyup",{key:" ",bubbles:true,cancelable:true}));
        };
        // Reopen the task while a decision is travelling. The first watch
        // can carry a stale card alongside an unrelated new request.
        {
          const savedGrant=catalog,first={kind:"approval",title:"Read",request:"first"};
          catalog={...catalog,decide:true};
          const queued={kind:"question",title:"Color",request:"queue",questions:[{question:"Color"}]};
          snapshot={events:[],active_turn:"turn",pending:[queued]};draw(snapshot);controls();
          const field=$("decisions").querySelector("textarea"),submit=$("decisions").querySelector(".primary");
          const saveAnswer=request=>{
            keepAnswers();
            return editableSavedAnswers().find(d=>d.blocking&&d.request===request);
          };
          field.value="blue";calls.length=0;
          response=Error("BUSY");
          const edited=holdDecision(submit);
          for(const value of ["blues","blue"]){
            field.value=value;field.dispatchEvent(new Event("input"));
          }
          if(edited())throw Error("restoring an answer revived a held submission");
          submit.focus();
          const retry=holdDecision(submit),strip=submit.closest("fieldset").getBoundingClientRect();
          const sending=submit.onclick({detail:0});
          const report=$("decisions").querySelector(".replyStatus"),progress=report.getBoundingClientRect();
          if(!progress.height||getComputedStyle(submit).visibility!=="hidden"||
             progress.top<strip.top-1||progress.bottom>strip.bottom+1||
             report.matches(".problem,.receiptIssue"))
            throw Error("ordinary submission moved the actions or appeared as a failure");
          await sending;
          if(retry())throw Error("a fast refusal left a second submission armed");
          if(field.disabled||field.value!=="blue"||submit.disabled||calls.length!==1||
             getComputedStyle(submit).visibility!=="visible")
            throw Error("queue refusal lost or replayed a decision");
          response={state:"unknown"};
          await submit.onclick({detail:0});
          const pending=[...unconfirmed].find(r=>r.request===queued.request);
          response=Error("BUSY");await checkReceipt(pending);
          if(!pending.check||!field.disabled||!submit.disabled||calls.filter(c=>c.op==="resolve").length!==2)
            throw Error("busy status check unlocked an uncertain decision");
          if(saveAnswer(queued.request))throw Error("pending answer saved as an editable draft");
          response={state:"submitted"};await checkReceipt(pending);
          if(saveAnswer(queued.request))throw Error("confirmed answer saved before watch retired the card");
          decisions([first]);
          if(!$("decisions").contains(document.activeElement)||document.activeElement.matches("button,textarea"))
            throw Error("keyboard left the request queue or armed the next approval");
          // Switching tasks can save the form between its receipt and the next
          // watch. Only a still-editable answer should prompt the user to return.
          for(const [action,result] of [["answer","submitted"],["deny","submitted"],
                                        ["answer","STALE_REQUEST"],["answer","BAD_DECISION"]]){
            const q={...queued,request:action+result};
            snapshot={events:[],active_turn:"turn",pending:[q]};draw(snapshot);controls();
            const panel=$("decisions");
            panel.querySelector("textarea").value="蓝色";
            response=result==="submitted"?{state:result}:Error(result);
            await panel.querySelector(action==="answer"?".primary":".danger").onclick({detail:0});
            const draft=saveAnswer(q.request);
            if(result==="BAD_DECISION"?draft?.fields[0].text!=="蓝色":draft)
              throw Error("incorrect saved answer after "+action+" / "+result);
          }
          for(const state of ["submitted","unknown",null]){
            snapshot={events:[],active_turn:"turn",pending:[first]};draw(snapshot);
            response=state?{state}:{};
            let result=resolveDecision(current.session,first,"approve",[]);
            decisions([]);
            if(state!=="submitted"){
              await result;
              const pending=[...unconfirmed].find(r=>r.session===current.session&&r.request===first.request);
              if(!pending?.check||pending.id!==calls.at(-1).id)throw Error("lost pending approval receipt");
              response={state:"submitted"};
              result=checkReceipt(pending);
            }else await Promise.resolve(); // command received its result, resolveDecision resumes next
            await tick(watch,{snapshot:{...snapshot,pending:[first,{...first,request:"other"}]}});
            await result;
            const panel=$("decisions");
            if(panel.querySelector('[data-request="first"] .primary:enabled')||
               !panel.querySelector('[data-request="other"] .primary:enabled'))
              throw Error("stale watch reopened a submitted decision or hid another request");
          }
          response={state:"active"};
          let control;
          await command("control",{session:current.session,command:"observe"},r=>control=r);
          if(!control?.check||control.id!==calls.at(-1).id)throw Error("lost pending subscription receipt");
          if(mobile){
            const question={kind:"question",request:"denied",title:"Pick",questions:[{question:"Color"}]};
            const other={...first,request:"uncertain"};
            snapshot={events:[],active_turn:"turn",pending:[question,other]};draw(snapshot);controls();
            const field=$("decisions").querySelector("textarea"),call=rpc;
            field.value="blue";
            let grant;
            calls.length=0;
            try{
              rpc=(op,args)=>op==="catalog"?new Promise(resolve=>grant=resolve):call(op,args);
              response=Error("RECEIPT_WITHHELD");
              await resolveDecision(current.session,other,"approve",[]);
              response=Error("DENIED");
              await resolveDecision(current.session,question,"answer",[field.value]);
              await tick(watch,{snapshot});
              if(!field.disabled)throw Error("answer reopened before a fresh grant");
              grant(catalog);await Promise.resolve();
              if(!field.disabled)throw Error("grant alone reopened an old request");
              await tick(watch,{snapshot});
              if(field.disabled||!field.isConnected||field.value!=="blue"||
                 !$("decisions").querySelector('[data-request="uncertain"] .primary:disabled')||
                 calls.filter(c=>c.op==="resolve").length!==2)throw Error("grant recovery replayed or lost a decision");
              response={state:"submitted"};
              await checkReceipt([...unconfirmed].find(r=>r.request===other.request));
            }finally{rpc=call;}
          }
          catalog=savedGrant;calls.length=0;
        }
        // A managed task can receive its first question before the roster
        // reports a native thread. That update must not unlock a pending send.
        current={...current,managed:true,thread_ref:null};
        const event={kind:"text",role:"assistant",text:"Choose",followup:{id:"test-live",questions:[
          {question:"Choose",options:[{label:"First"},{label:"Second"},{label:"Third"}]}]}};
        snapshot={events:[event],active_turn:"turn"};draw(snapshot);controls();
        const box=$("decisions");
        const choose=box.querySelectorAll(".choice")[1];
        if(!choose?.getBoundingClientRect().width||$("messages").textContent.includes("Choose"))
          throw Error("invisible or duplicated choice");
        $("text").value="original";box.querySelector(".primary").click();
        const changedChoice=holdDecision(box.querySelector(".primary"));
        choose.click();
        if(changedChoice())throw Error("held press accepted a different option");
        if(box.textContent.includes("请先选择"))throw Error("stale answer warning");
        keepAnswers();
        if(mobile){
          // An unrelated file permission edit should not erase this answer
          // merely because the reader switched to another task.
          const grant=catalog;
          applyScope({...grant,files:!grant.files,grant_revision:"changed-files"});
          applyScope(grant,true);
        }
        const returned=followupCard(event.followup,current);
        if(returned.querySelector("textarea").value!=="Second"||
           returned.querySelector('[aria-pressed="true"]')?.textContent!=="Second")
          throw Error("reopening a question lost the selected answer");
        const editing=box.querySelector("textarea");
        editing.focus();editing.setSelectionRange(1,4);
        if(mobile){
          const saved=catalog;
          try{
            applyScope({...saved,decide:true});
            applyScope({...saved,decide:false});
            if(!box.contains(editing)||editing.value!=="Second")throw Error("decision grant removed ordinary answer");
          }finally{applyScope(saved,true);}
        }
        const request={kind:"approval",title:"Read file",reason:"Check a file. ".repeat(250)};
        const blocked={...snapshot,pending:[{...request,request:"check-1"}]};
        // Refocusing a detached editor restores its selection but loses
        // the unfinished IME candidate. Keep the same field in both directions.
        for(const next of [blocked,snapshot]){
          const parent=editing.closest("#decisions,#messages");
          editing.dispatchEvent(new CompositionEvent("compositionstart",{bubbles:true}));
          draw(next);
          if(!parent.contains(editing)||document.activeElement!==editing||
             !!box.querySelector("fieldset")!==!!next.pending?.length)
            throw Error("approval interrupted composition or was hidden");
          editing.dispatchEvent(new CompositionEvent("compositionend",{bubbles:true}));
          draw(next);
          if(parent.contains(editing))throw Error("answer stayed behind after composition");
        }
        draw(blocked);
        if(!$("messages").contains(editing)||document.activeElement!==editing||editing.value!=="Second"||
           editing.selectionStart!==1||editing.selectionEnd!==4)throw Error("answer interrupted by approval");
        // An adjacent decision can move into the first one's coordinates.
        const original=resolveDecision,acted=[];
        try{
          resolveDecision=(_,q)=>acted.push(q.request);
          const tap=(x=80)=>box.querySelector(".decision:not(.replyCard) .primary").dispatchEvent(
            new MouseEvent("click",{detail:1,clientX:x,clientY:140}));
          // A blank answer fails locally. A new approval under the second
          // tap must still wait for a distinct action.
          draw({...snapshot,pending:[{kind:"question",request:"empty",title:"Answer",questions:[{question:"What?"}]}]});
          tap(300);
          draw({...snapshot,pending:[{...request,request:"check-1"}]});
          tap(300);
          if(acted.length)throw Error("blank answer accepted a different request");
          tap();
          box.scrollTop=box.scrollHeight;
          draw({...snapshot,pending:[{...request,request:"check-2",title:"Write file"}]});
          if(box.scrollTop)throw Error("new request opened at old approval buttons");
          tap();
          if(acted.join()!=="check-1")throw Error("repeat activated a second approval");
          box.querySelector(".decision:not(.replyCard) .primary").click();
          if(acted.join()!=="check-1,check-2")throw Error("explicit activation blocked");
          draw({...snapshot,pending:[{kind:"question",request:"fix",title:"Color",questions:[
            {question:"Color"},{question:"Notes",optional:true}]}]});
          const field=box.querySelector(".decision:not(.replyCard) textarea");
          field.value="  ";tap(180);
          if(acted.length!==2||document.activeElement!==field||box.querySelectorAll(".answerError").length!==1||
             !$(field.getAttribute("aria-describedby"))?.textContent.includes("第 1 项"))
            throw Error("missing answer sent or optional answer required");
          field.value="red";field.dispatchEvent(new Event("input"));
          if(field.hasAttribute("aria-invalid")||box.querySelector(".answerError"))throw Error("stale answer error");
          tap(180);
          syncReply({session:current.session,request:"fix",rejection:"BAD_DECISION",message:"请检查答案"});
          field.value="blue";field.dispatchEvent(new Event("input"));
          tap(180);tap(180);
          if(acted.join()!=="check-1,check-2,fix,fix")throw Error("answer correction not isolated");
          const group={question:"Tags",array:true,multiSelect:true,minItems:1,maxItems:1,options:[{label:"A"},{label:"B"}]};
          draw({...snapshot,pending:[{kind:"question",request:"tags",title:"Tags",questions:[group,{...group,optional:true}]}]});
          const card=box.querySelector('[data-request="tags"]'),submit=card.querySelector(".primary");
          const [one,two]=card.querySelectorAll(".choice");
          one.click();one.click();submit.click();
          if(acted.length!==4||document.activeElement!==one||card.querySelectorAll(".answerError").length!==1)
            throw Error("missing required selection did not focus the right group");
          one.click();two.click();submit.click();
          if(acted.length!==4)throw Error("too many choices were submitted");
          two.click();submit.click();
          if(acted.at(-1)!=="tags"||card.querySelector(".answerError"))throw Error("optional group blocked valid correction");
          // Only forms have strict choices. The same chips in an open
          // question must still allow a custom answer.
          const city={question:"City",options:[{label:"上海",value:"sh"}]};
          const questions=[{...city,answerType:"string"},
            {question:"Add",answerType:"boolean",optional:true,options:[{label:"是",value:"true"},{label:"否",value:"false"}]},
            {question:"Count",answerType:"integer",minimum:1,maximum:3},
            {question:"Cost",answerType:"number",minimum:-1.5,optional:true},city];
          draw({...snapshot,pending:[{kind:"question",request:"form",title:"Order",questions}]});
          const order=box.querySelector('[data-request="form"]'),confirm=order.querySelector(".primary");
          const [place,yes,no]=order.querySelectorAll(".choice");
          const [count,cost,custom]=order.querySelectorAll("textarea");
          let sent;
          resolveDecision=(_,q,decision,values)=>sent=values;
          count.value="2";custom.value="其他";confirm.click();
          if(sent||document.activeElement!==place||!count.closest(".answerField").textContent.includes("整数"))
            throw Error("strict choice exposed internal value or did not require selection");
          place.click();yes.click();yes.click();
          for(const invalid of ["4","1.5",'"2"']){
            count.value=invalid;confirm.click();
            if(sent||document.activeElement!==count||!order.querySelector(".answerError")?.textContent.includes("1 至 3"))
              throw Error("invalid integer did not expose its allowed range");
          }
          count.value="2";confirm.click();
          if(json(sent)!==json(["sh","","2","","其他"]))throw Error("optional choice did not clear");
          no.click();cost.value="-1.5";confirm.click();
          if(json(sent)!==json(["sh","false","2","-1.5","其他"]))throw Error("typed form answers changed");
        }finally{resolveDecision=original;}
        editing.focus();
        draw({...snapshot,events:[event,{kind:"text",role:"assistant",text:"more"}]});
        if(document.activeElement!==editing||!box.contains(editing)||editing.value!=="Second")throw Error("lost draft");
        const file=new File(["private"],"draft.txt");
        selected=[file];renderFiles();
        // A transient transport error pauses commands without blurring
        // the active draft. Restoring watch must not replay Enter.
        {
          const draft=$("text");
          // The system picker can return before the first keystroke.
          write("");draft.blur();
          await tick(watch,Error("OFFLINE"));
          if(draft.disabled||!$("send").disabled||!$("stop").disabled||selected[0]!==file)
            throw Error("offline attachment draft locked typing or enabled a command");
          write("original");await tick(watch,{snapshot});
          draft.focus();draft.setSelectionRange(1,3);
          await tick(watch,Error("OFFLINE"));
          if(document.activeElement!==draft||draft.disabled||!$("send").disabled||!$("stop").disabled)
            throw Error("network interruption dropped focus or allowed actions");
          const warning=$("banner").firstChild;
          await tick(watch,Error("OFFLINE"));
          if(!warning||warning!==$("banner").firstChild)throw Error("poll repeated a connection alert");
          draft.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}));
          await tick(watch,{snapshot});
          if(document.activeElement!==draft||draft.selectionStart!==1||draft.selectionEnd!==3||
             $("send").disabled||draft.value!=="original"||selected[0]!==file||calls.some(c=>c.op!=="watch"))
            throw Error("reconnect altered or submitted the draft");
          calls.length=0;
        }
        response={state:"rejected",detail:"STALE_TURN"};
        const send=box.querySelector(".primary");
        // The same follow-up can survive a turn change while Space is held.
        const changedTurn=holdDecision(send);
        snapshot.active_turn="next";draw(snapshot);controls();
        if(changedTurn())throw Error("answer crossed turns");
        snapshot.active_turn="turn";
        // An independent answer does not own the main draft's attachments.
        selected.push(new File(["drop"],"drop.txt"));renderFiles();
        send.click();send.click();
        $("attachments").lastElementChild.querySelector("button.quiet").click();
        await Promise.resolve();
        if(calls.length!==1||calls[0].op!=="steer"||calls[0].turn!=="turn"||
           selected.length!==1||selected[0]!==file||
           calls[0].text!=="「Choose」Second"||calls[0].attachments||$("text").value!=="original"||
           box.querySelector("textarea")?.value!=="Second")throw Error("direct steer or draft isolation");
        box.querySelector(".deferReply").click();
        const card=$("messages").querySelector(".replyCard"),field=card.querySelector("textarea");
        if(!box.hidden||field.value!=="Second"||!hasAnswerDraft())throw Error("lost deferred answer");
        current.state="idle";current.actions=["send"];snapshot.active_turn=null;controls();
        const code="    return answer\\n";
        field.value=code;field.dispatchEvent(new Event("input"));
        busy.add(current.session);
        try{
          attempts.set(current.session,{op:"send"});controls();
          if(!field.disabled||!hasAnswerDraft())throw Error("unrelated send hid a pending answer");
        }finally{busy.delete(current.session);controls();}
        response={state:"unknown"};card.querySelector(".primary").click();await Promise.resolve();
        current={...current,thread_ref:"initial-thread"};
        draw(snapshot);controls();card.querySelector(".primary").click();
        const lockedReply=attempts.get("card").followup;
        keepAnswers();
        if(hasAnswerDraft()||editableSavedAnswers().some(d=>d.reply?.key===lockedReply))
          throw Error("a locked answer blocked notification navigation or switching computers");
        if(calls.length!==2||calls[1].op!=="send"||calls[1].text!=="「Choose」"+code||
           calls[1].turn||calls[1].attachments||selected[0]!==file||$("text").value!=="original")
          throw Error("unknown was retried or draft modified");
        response={state:"submitted"};
        await checkReceipt(attempts.get("card"));
        if(calls[2].op!=="status"||calls[2].id!==calls[1].id||document.querySelector(".replyCard")||
           [...questionDrafts.values()].some(d=>d.reply?.key===lockedReply))
          throw Error("reply receipt lost or saved answer retained");
        draw(snapshot);
        if(!box.hidden||!$("messages").querySelector(".questionRecord")||$("text").value!=="original")
          throw Error("confirmed reply reopened");
        const next={...event,followup:{id:"another",questions:[{question:"Next"},{question:"Notes"}]}};
        snapshot.events=[event,{role:"user",text:"Second"},next];draw(snapshot);controls();
        const note=box.querySelectorAll("textarea")[1];
        note.value="keep";note.dispatchEvent(new Event("input"));
        if(!box.textContent.includes("1/2"))throw Error("missing progress");
        box.querySelector(".primary").click();await Promise.resolve();
        if(calls.length!==4||calls[3].text!=="「Notes」keep"||!box.hidden||
           $("text").value!=="original"||selected[0]!==file)throw Error("answer did not submit directly");
        // A second request and a return to the same task can both arrive before the receipt.
        snapshot.events=[{...event,followup:{id:"late",questions:[{question:"Notes"}]}}];
        draw(snapshot);controls();
        box.querySelector("textarea").value="first";
        response={state:"unknown"};box.querySelector(".primary").click();await Promise.resolve();
        snapshot.waiting_on="approval";draw(snapshot);controls();
        if(!$("messages").querySelector(".replyCard textarea").disabled)throw Error("unlocked unconfirmed answer");
        snapshot.events.push({role:"user",text:"answered elsewhere"});draw(snapshot);
        if(attempts.get("card").unsent?.length)throw Error("pending answer duplicated as unsent");
        snapshot.events.pop();
        draw({events:[]});delete snapshot.waiting_on;draw(snapshot);controls();
        response={state:"rejected",detail:"BUSY"};await checkReceipt(attempts.get("card"));
        if(calls.length!==6||calls[5].op!=="status"||calls[5].id!==calls[4].id||
           attempts.get("card").unsent?.[0]?.text!=="「Notes」first"||box.querySelector("textarea").value||
           $("text").value!=="original")throw Error("lost rejected answer after reopening");
        // An immediate rejection can also precede a replacement question.
        snapshot.events.push({...event,followup:{id:"second",questions:[{question:"Notes"}]}});
        draw(snapshot);controls();
        box.querySelector("textarea").value="second";
        box.querySelector(".primary").click();await Promise.resolve();
        keepAnswers();
        if(!editableSavedAnswers().some(d=>d.reply?.key===attempts.get("card").followup))
          throw Error("a rejected answer did not get a switch warning");
        box.querySelector("textarea").value="revised";
        snapshot.events.push({role:"user",text:"answered elsewhere"});draw(snapshot);controls();
        const savedAnswers=()=>attempts.get("card").unsent?.map(item=>item.text).join("|");
        if(!box.hidden||savedAnswers()!=="「Notes」first|「Notes」revised"||!$("receipt").querySelector("button"))
          throw Error("watch discarded a rejected answer");
        // A peer may close the task while both rejected cards are gone.
        const detached=new Map(),savedRoster=roster;
        try{
          roster=[current];
          rememberManagedDrafts(detached,new Set(),()=>null);
          if([...detached.values()].flatMap(draft=>[...draft.items.values()].map(item=>item.text)).join("|")!==savedAnswers())
            throw Error("closed task stranded rejected replies in its old receipt");
        }finally{roster=savedRoster;}
        snapshot.events.pop();draw(snapshot);controls();
        box.querySelector("textarea").value="corrected";
        response={state:"submitted"};box.querySelector(".primary").click();await Promise.resolve();
        if(savedAnswers()!=="「Notes」first"||!box.hidden||$("text").value!=="original"||selected[0]!==file)
          throw Error("retry retained its rejected copy or cleared another message");
        // A new question can replace the current editor before submission.
        const ask=id=>({...event,followup:{id,questions:[{question:"Next"}]}});
        snapshot.events.push(ask("third"));draw(snapshot);controls();
        const beforeCalls=calls.length;
        box.querySelector("textarea").value="in progress";
        snapshot.events.push(ask("fourth"));draw(snapshot);draw(snapshot);controls();
        if(box.querySelector("textarea").value||savedAnswers()!=="「Notes」first|「Next」in progress"||
           calls.length!==beforeCalls||$("text").value!=="original")throw Error("changed a displaced reply");
        // The question may leave the live window before its successor arrives.
        box.querySelector("textarea").value="window";
        draw({before:1,events:[{role:"assistant",text:"still working"}]});
        if(!savedAnswers().endsWith("|「Next」window")||calls.length!==beforeCalls)
          throw Error("lost a question displaced by the transcript window");
        snapshot.events.push(ask("later"));draw(snapshot);
        // The replacement can also arrive with the first watch after returning.
        box.querySelector("textarea").value="while away";
        keepAnswers();draw({events:[]});
        snapshot.events.push(ask("fifth"));draw(snapshot);draw(snapshot);
        if(savedAnswers()!=="「Notes」first|「Next」in progress|「Next」window|「Next」while away"||
           box.querySelector("textarea").value||calls.length!==beforeCalls)throw Error("lost an offscreen answer");
        // A peer can retire the question without asking a replacement.
        box.querySelector("textarea").value="peer took over";
        keepAnswers();box.replaceChildren();
        snapshot.events.push({kind:"text",role:"peer",text:"answered elsewhere"});
        draw(snapshot);draw(snapshot);
        if(!savedAnswers().endsWith("|「Next」peer took over")||calls.length!==beforeCalls)
          throw Error("lost the answer to a retired offscreen question");
        // A message from another client closes the question without a replacement.
        // Preserve only the local, unsubmitted text, including a deferred editor
        // or a question answered while this task was in the background.
        for(const [role,visit] of [["user","editing"],["peer","deferred"],["user","away"]]){
          const before=savedAnswers();
          snapshot.events.push(ask(visit));draw(snapshot);controls();
          box.querySelector("textarea").value=visit;
          if(visit==="deferred")box.querySelector(".deferReply").click();
          if(visit==="away"){
            keepAnswers();draw({events:[]});
            if(savedAnswers()!==before)throw Error("empty transition retired the answer");
          }
          snapshot.events.push({role,text:"answered elsewhere"});draw(snapshot);draw(snapshot);controls();
          if(!box.hidden||$("messages").querySelector(".replyCard")||savedAnswers()!==before+"|「Next」"+visit||
             calls.length!==beforeCalls||$("text").value!=="original")
            throw Error("lost or replayed a draft after a remote reply: "+visit);
        }
        draw({events:[{kind:"text",role:"assistant",text:"Choose - First - Second"}]});
        if($("messages").querySelector(".replyCard")||!box.hidden)throw Error("forged controls");
        // The approval's tool can arrive after editing has already started
        // on the next request. Keep the visible answer at the same offset.
        {
          const pending=[{kind:"approval",title:"Edit",item:"late",request:"before"},
            {kind:"question",title:"Answer",request:"after",questions:Array(6).fill({question:"Notes"})}];
          snapshot={events:[],pending,active_turn:"turn"};draw(snapshot);
          const approve=box.querySelector(".primary");
          approve.dispatchEvent(new KeyboardEvent("keydown",{key:"Tab",bubbles:true}));
          approve.focus();approve.scrollIntoView({block:"center"});
          const y=()=>approve.getBoundingClientRect().top-box.getBoundingClientRect().top,priorY=y();
          const late={kind:"tool",id:"late",status:"running",name:"fileChange",output:"data ".repeat(200)};
          for(const requests of [pending,[...pending,{kind:"approval",title:"Read",request:"new"}]]){
            snapshot={...snapshot,pending:requests,events:[late]};draw(snapshot);
            if(Math.abs(y()-priorY)>1||document.activeElement!==approve)throw Error("late tool moved approval");
            snapshot={...snapshot,pending,events:[]};draw(snapshot);
          }
          const field=box.querySelector("textarea");
          field.value="blue";field.focus();field.setSelectionRange(1,3);
          field.scrollIntoView({block:"center"});
          const offset=()=>field.getBoundingClientRect().top-box.getBoundingClientRect().top,top=offset();
          snapshot.events=[late];draw(snapshot);
          if(Math.abs(offset()-top)>1||document.activeElement!==field||field.selectionStart!==1||field.selectionEnd!==3)
            throw Error("late tool moved the answer");
          // A rejected answer or a missing receipt appears below the buttons.
          // Keep it visible unless the reader has moved on to another request.
          const reply={session:current.session,request:"after",message:"请检查每个问题的答案"};
          const report=box.lastElementChild.querySelector(".replyStatus");
          box.lastElementChild.querySelector(".primary").focus();box.scrollTop=box.scrollHeight;
          syncReply({...reply,rejection:"BAD_DECISION"});
          if(report.getBoundingClientRect().bottom>box.getBoundingClientRect().bottom+1)
            throw Error("answer error clipped below the action");
          syncReply({...reply,check:true});
          const query=report.querySelector("button");
          if(query.getBoundingClientRect().bottom>box.getBoundingClientRect().bottom+1)
            throw Error("status button clipped below the action");
          query.focus();box.scrollTop=0;
          syncReply({...reply,check:true});
          if(box.scrollTop||document.activeElement!==report.querySelector("button"))
            throw Error("late status displaced the reader or lost query focus");
        }
        // Never offer an incomplete JSON fragment as a shell command. An
        // argument vector must preserve spaces and empty arguments on copy.
        for(const [input,truncated,expected,label] of [
          ['{"command":"echo',true,'{"command":"echo',"复制可见输入"],
          ['{"cmd":["echo","a b",""]}',false,'["echo","a b",""]',"复制参数列表"]]){
          const tool={name:"commandExecution",input,truncated};
          const box=toolPreview(tool,describeTool(tool)).find(node=>node.matches(".callBox"));
          if(box.querySelector(".part pre").textContent!==expected||box.querySelector("button").ariaLabel!==label)
            throw Error("lossy command preview");
        }
        // A native record can have a digest even when the engine omitted
        // the call ID. Its visible input is still readable and copyable.
        for(const [id,input] of [[null,"sample"],["",""]]){
          const event={kind:"tool",status:"unknown",id,record:"digest",input};
          const row=toolCard(event,true);
          if(mobile)row.click();
          const view=mobile?$("dialogBody"):row;
          if(view.querySelector(".toolRecord")||!(mobile?row:row.firstElementChild).textContent.includes("状态未知")||
             (input?view.querySelector("pre")?.textContent!==input||!view.querySelector(".copyPart"):
               !view.textContent.includes("缺少调用编号")))
            throw Error("unidentified tool offered a broken lookup or lost its preview");
          if(mobile)dismiss();
        }
        if(!describeTool({name:"exec_command",status:"unknown"}).label.includes("状态未知"))
          throw Error("a tool name does not establish its outcome");
        // Keep the same selection, scroll and keyboard target as output grows,
        // both in the transcript and in a request that references the tool.
        for(const approval of [false,true]){
          const tool={kind:"tool",id:"edit",position:4,turn:"t",status:"running",name:"fileChange",
            record:true,output:"line\\n".repeat(120),attachments:[{id:"sample",name:"notes.txt",size:1}]};
          const pending=approval?[{kind:"approval",title:"Edit",item:tool.id,request:"edit-request"}]:[];
          const update=event=>{snapshot={events:[event],pending,active_turn:"t"};draw(snapshot);};
          update(mobile?{...tool,output:""}:tool);
          const source=(approval?box:$("messages")).querySelector(mobile?".activity":".record");
          if(mobile){
            source.focus();source.click();
            const y=$("close").getBoundingClientRect().top;
            update(tool);
            if(Math.abs(y-$("close").getBoundingClientRect().top)>1)throw Error("live tool moved Close");
          }else if(!source.open)source.querySelector("summary").click();
          const view=mobile?$("dialogBody"):source,output=view.querySelector("pre");
          if(!mobile){
            await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
            if(!output.isConnected||!source.open||!output.clientHeight||output.scrollHeight<=output.clientHeight)
              throw Error("expected an expanded tool with scrollable output");
            if(output.tabIndex!==0)throw Error("tool output is outside keyboard navigation");
            // A focused block can shrink below the scroll threshold.
            output.focus({preventScroll:true});
            update({...tool,output:"done"});
            await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
            if(document.activeElement!==output||output.tabIndex!==-1||output.scrollHeight>output.clientHeight)
              throw Error("short tool output lost focus or stayed in the tab order");
            update(tool);
          }
          const action=view.querySelector(mobile?".copyPart":".toolRecord");
          action.focus({preventScroll:true});
          const scroller=mobile?view:output;
          scroller.scrollTop=200;
          const sel=getSelection();
          sel.setBaseAndExtent(output.firstChild,50,output.firstChild,54);
          const next={...tool,output:tool.output+"latest"};
          update(next);
          if(sel.toString()!=="line"||document.activeElement!==action||scroller.scrollTop!==200)
            throw Error("tool update interrupted reading");
          sel.removeAllRanges();
          {
            const original=copyText;
            let copied;
            try{copyText=async text=>{copied=text;};await view.querySelector(".copyPart").onclick();}
            finally{copyText=original;}
            if(copied!==next.output)throw Error("copied old tool output");
          }
          const file=view.querySelector(".fileOpen");
          file.focus();response={version:"sample",offset:0,size:1,data:"eA==",next:null};
          file.click();
          update({...next,output:next.output+" more"});
          messageFiles.close();
          if(document.activeElement!==file)throw Error("lost file while tool output grew");
          const record=view.querySelector(".toolRecord");
          record.focus({preventScroll:true});
          if(approval)update({...next,status:"done",pageEnd:52});
          if(document.activeElement!==record)throw Error("lost tool record focus");
          response={text:"details\\n".repeat(120),next:512,revision:"a"};record.click();
          const call=calls.at(-1);
          if(call.op!=="tool_detail"||call.before!==(approval?52:undefined)||call.call!==tool.id||call.session!==current.session)
            throw Error("stale tool cursor");
          const closeTop=()=>$("close").getBoundingClientRect().top,initial=closeTop();
          await Promise.resolve();await Promise.resolve();
          const more=$("modal").querySelector(".recordActions .border"),rect=more.getBoundingClientRect();
          if(!rect.width||Math.abs(initial-closeTop())>1)throw Error("loading tool moved Close");
          const content=$("modal").querySelector(".source");
          if(content.tabIndex!==0)throw Error("cannot tab through a long tool record");
          content.scrollTop=content.scrollHeight;
          if(!approval){
            // The completed tool leaves the live window while its record
            // remains open. The next detail read must use the older page.
            const tail={kind:"text",role:"assistant",text:"done",position:52};
            draw({events:[{...next,status:"done"},tail]});
            end();
            draw({events:[tail],before:52});
            if(!$("previous").contains(source))throw Error("tool did not move to older history");
          }
          // A shorter revision can invalidate the byte offset before the
          // host can return its new revision. Both cases need a fresh read.
          response=approval?Error("BAD_CURSOR"):{text:"changed",next:null,revision:"b"};await more.onclick();
          if(calls.at(-1).before!==52||calls.at(-1).offset!==512)throw Error("stale cursor after moving tool");
          if(!content.textContent.startsWith("details")||more.hidden||!$("dialogError").textContent.includes("从头"))
            throw Error("combined tool revisions or lost retry");
          response={text:"latest\\n".repeat(120),next:512,revision:"b"};await more.onclick();
          if(calls.at(-1).offset!==0||calls.at(-1).before!==52||content.scrollTop||!content.textContent.startsWith("latest"))
            throw Error("retry skipped the new beginning");
          response=Error("OFFLINE");await more.onclick();
          response={text:"tail",next:null,revision:"b"};await more.onclick();
          if(calls.at(-1).offset!==512||$("dialogError").textContent||content.textContent!=="latest\\n".repeat(120)+"tail")
            throw Error("transport retry lost the first part");
          const raw=$("modal").querySelector(".recordActions .quiet");
          if(!more.hidden||raw.contains(document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2))||
             Math.abs(initial-closeTop())>1)throw Error("last tool page displaced actions");
          dismiss();
          if(mobile&&document.activeElement!==source)throw Error("lost tool row on return");
          if(!approval)resetPages();
        }
        if(mobile){
          // Completion and the last projected fields may arrive separately.
          const done={kind:"tool",id:"late",turn:"a",position:1,name:"Read",status:"done",output:"first\\n".repeat(120)};
          const show=event=>draw({events:[event]});
          show(done);$("messages").querySelector(".activity").click();
          const copy=$("dialogBody").querySelector(".copyPart"),original=copyText;
          let copied;
          copy.focus();
          const output=$("dialogBody").querySelector(".output");
          $("dialogBody").scrollTop=200;
          const y=output.getBoundingClientRect().top;
          show({...done,input:"details",output:done.output+"complete"});
          if(Math.abs(y-output.getBoundingClientRect().top)>1)throw Error("late input displaced tool output");
          if(document.activeElement!==copy||!$("dialogBody").textContent.includes("details"))
            throw Error("late tool fields lost copy focus or input");
          show({...done,position:2,output:"different call"});
          try{copyText=async text=>{copied=text;};await copy.onclick();}
          finally{copyText=original;dismiss();}
          if(copied!==done.output+"complete")throw Error("stale or unrelated tool result copied");
        }
        // A local math font can change a reply's height after the first layout.
        {
          const view=$("scroll"),paint=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
          draw({events:[{role:"assistant",text:"line\\n".repeat(80)+"$$x$$"}]});end();
          const math=$("messages").querySelector(".katex-display");
          await paint();
          math.style.height="240px";await paint();
          if(view.scrollHeight-view.scrollTop>view.clientHeight+1)throw Error("math pushed the latest reply off screen");
          view.scrollTop-=300;
          const top=view.scrollTop;
          await paint();
          math.style.height="420px";await paint();
          if(Math.abs(view.scrollTop-top)>1)throw Error("math pulled the reader back to the end");
          end();
        }
        // The tool can fold and move offscreen behind its record.
        const run={kind:"tool",status:"running",turn:"run",name:"Read",record:true};
        // The live window can shed a batch, then single calls while the user
        // reads older messages. Page cuts must not become visible tool groups.
        {
          resetPages();
          const batch=Array.from({length:18},(_,i)=>({...run,id:"cmd"+i,position:i,
            status:i===14?"failed":"done",name:i===2?"Read":"exec_command"}));
          // A new command displaces one old call. Retained live rows must
          // never detach while a reader is using the keyboard on them.
          const sequence=Array.from({length:56},(_,i)=>({...run,id:"live"+i,position:i}));
          const move=start=>draw({before:start,active_turn:"run",events:sequence.slice(start,start+48)});
          move(0);
          const stack=$("messages").querySelector(".activityLog"),kept=stack.children[26];
          const focused=mobile?kept:kept.querySelector("summary");
          focused.focus();focused.scrollIntoView({block:"center"});
          const y=focused.getBoundingClientRect().top;
          move(1);move(2);
          const history=$("previous").querySelector(".steps");
          for(let start=3;start<=8;start++)move(start);
          if(document.activeElement!==focused||!stack.isConnected||stack.children[18]!==kept||
             Math.abs(focused.getBoundingClientRect().top-y)>2||
             !history?.isConnected||history.querySelector(".record,.activity")?.toolEvent.pageEnd!==1)
            throw Error("live tools displaced a retained call or lost its original cursor");
          resetPages();
          const reply={role:"assistant",position:18,text:"done"};
          const show=start=>draw({before:start,events:[...batch.slice(start),reply]});
          show(0);pages.paging=true;
          // A previously open record must not reopen its collapsed parent.
          if(!mobile){
            const before=$("messages").firstElementChild;
            before.open=true;before.querySelector(".record").open=true;before.open=false;
          }
          for(const start of [7,8,9,10])show(start);
          const group=$("messages").firstElementChild;
          if($("previous").childElementCount||!group.matches(".steps:not([open])")||
             !group.firstElementChild.textContent.includes("18 个工具步骤")||
             !group.querySelector("summary .failed")?.textContent.includes("1 步未成功"))
            throw Error("rolling history split a continuous tool run");
          group.open=true;
          const cards=()=>Array.from(group.querySelectorAll(".record,.activity"));
          const rows=cards();show(10);
          if(!group.open||rows.length!==batch.length||cards().length!==rows.length||cards().some((node,i)=>node!==rows[i]||
             node.toolEvent.id!==batch[i].id||node.toolEvent.pageEnd!==(i<7?7:i<10?i+1:undefined)))
            throw Error("tool order, expansion or cursor changed across pages");
          resetPages();
        }
        const tools=[{...run,id:"one",position:1},{...run,id:"two",position:2}];
        snapshot={active_turn:"run",events:tools};draw(snapshot);
        const call=$("messages").querySelector(mobile?".activity":".record");
        if(!mobile)call.querySelector("summary").click();
        const trigger=mobile?call:call.querySelector(".toolRecord");
        trigger.focus();response={text:"detail"};trigger.click();
        if(mobile)$("dialogBody").querySelector(".toolRecord").click();
        snapshot={events:[...tools.map(e=>({...e,status:"done"})),{role:"assistant",text:"reply\\n".repeat(100)}]};
        draw(snapshot);dismiss();
        const rect=trigger.getBoundingClientRect();
        if(document.activeElement!==trigger||!trigger.closest(".steps")?.open||
           !trigger.contains(document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2)))
          throw Error("returned to a hidden or offscreen tool");
        // The original terminal moved after the user selected the log.
        // Even a writable binding cannot inherit this text or attachment.
        current={...current,state:"history",project:"/before",same_project:true,can_resume:true,actions:["transcript","upload"]};
        const moved={...current,state:"idle",managed:false,session:"codex-moved",project:"/after",actions:["send","upload"]};
        snapshot={events:[]};draw(snapshot);calls.length=0;
        // Keep the simulated command exchange in a single browser task.
        // Real file I/O yields to unrelated live polls on the surrounding page.
        const prepare=messageFiles.prepareUpload;
        messageFiles.prepareUpload=async local=>local;
        try{
          write("old project only");response=moved;await submit("send");
          if(calls.length!==1||calls[0].op!=="create"||$("text").value!=="old project only"||
             selected[0]!==file||!$("draftError").textContent.includes("切换项目"))
            throw Error("sent a history draft to a different project");
          response={state:"unknown"};await submit("send");
        }finally{messageFiles.prepareUpload=prepare;}
        const pendingResume=attempts.get("card"),priorList=roster;
        try{
          roster=[moved];response={state:"accepted",detail:moved.session};
          await checkReceipt(pendingResume);controls();
          if(calls.length!==3||calls[2].op!=="status"||calls[2].id!==calls[1].id||
             attempts.has(moved.session)||!$("send").disabled||$("text").value!=="old project only")
            throw Error("moved project inherited a draft from a status lookup");
        }finally{roster=priorList;}
        if(mobile){
          // Same project and identical grants at completion. Observe the
          // temporary read-only interval before each pending read returns.
          const revoke=()=>{
            const granted=catalog;
            applyScope({...granted,write:false});applyScope(granted,true);
          };
          selected=[];renderFiles();calls.length=0;
          response={...moved,project:current.project};
          const resumed=submit("send");
          revoke();await resumed;
          if(calls.length!==1||calls[0].op!=="create"||$("text").value!=="old project only"||
             !$("receipt").textContent.includes("写入权限已变更"))throw Error("revived an earlier resume");
          attempts.delete(moved.session);
          current=response;calls.length=0;
          write("");firstDraft="new task";
          // Stop after the one synthetic read. Waiting for the loop's next
          // timer would expose this temporary session to real background polls.
          const reading=tick(watch,{snapshot:{events:[]}},firstDraft);
          // Neither a new task nor a single-task grant has can_pin. A
          // list-only refresh must still notice the disappearing actions.
          const row={session:current.session,workspace:catalog.workspace,files:catalog.files,
            file_revision:catalog.file_policy?.revision,actions:current.actions};
          if(needsScope([row]))throw Error("rechecked unchanged writable task");
          if(!needsScope([{...row,actions:["history","models"]}]))throw Error("missed possible write withdrawal");
          revoke();await reading;
          const taskCalls=calls.filter(call=>call.session===current.session);
          // A changed grant retires the read and can start a fresh watch.
          // Neither request may send the draft or assume the old cursor.
          if(firstDraft||!taskCalls.length||taskCalls.length>2||taskCalls.some(c=>c.op!=="watch"||c.since!=null)||
             $("text").value!=="new task")
            throw Error("revived an earlier first send");
        }
      }finally{
        unconfirmed.delete(attempts.get("card"));attempts.delete("card");
        // Revalidating /before above can also replace the scoped model list.
        [current,snapshot,$("text").value,catalog,rpc,refresh,selected,online,historyModels]=saved;
        installModels(models);
        deferredQuestions.clear();answeredFollowups.clear();renderFiles();resetPages();draw(snapshot);resize();
      }
    }""")
    # Exercise the same capability transition as an externally steered Codex turn.
    positions=await page.evaluate("""async()=>{
      const original=[current,snapshot,liveSettings,$("text").value,$("model").value,$("reviewer").value,catalog];
      // The approval menu scenario has a decision grant, independent of the
      // phone's actual grant after the previous revocation exercise.
      catalog={...catalog,decide:true};
      const pending=new Option("Next","next-model");
      const prior=attempts.get(current.session);
      const sample=()=>{
        controls();
        const b=$("modelPicker"),r=b.getBoundingClientRect();
        return [r.x,r.y,r.width,b.textContent,b.hidden,$("policy").title,$("stop").hidden,$("send").hidden];
      };
      const initial=current,originalSnapshot=snapshot,originalCatalog=catalog;
      catalog={...catalog,workspace:true,machine:true,write:true,decide:true,sandbox:true};
      current={...current,engine:"antigravity",state:"idle",actions:["history","send","mode","rename","fork"]};
      liveSettings=null;
      snapshot={...snapshot,active_turn:null,modes:["default","plan"],
        engine_settings:{model:"b",effort:"high",permission_mode:"plan"}};
      sample();$("policy").click();
      const modes=$("choicePanel").textContent;
      if(!modes.includes("计划模式")||!modes.includes("默认模式")||modes.includes("自动模式")||
         modes.includes("完全访问")||!$("policy").title.includes("计划模式"))throw Error("wrong ACP modes: "+modes+" / "+$("policy").title);
      // Watch and scope can both invalidate a stale idle control before list arrives.
      snapshot.active_turn="elsewhere";controls();
      if($("choicePanel").open||has("mode")||has("rename")||!has("fork"))
        throw Error("stale ACP controls during a turn");
      snapshot.active_turn=null;
      if(mobile)for(const key of ["sandbox","decide","machine","workspace","write"]){
        catalog[key]=false;
        if(has("mode"))throw Error("stale ACP mode without "+key);
        catalog[key]=true;
      }
      catalog=originalCatalog;snapshot=originalSnapshot;
      current={...initial,state:"idle",actions:["history","send","reviewer","upload","send_with_model"]};
      liveSettings={model:"gpt-5.5",effort:"high",reviewer:"user",approval_policy:"never"};
      snapshot={...snapshot,active_turn:null};
      $("text").value="";
      const idle=sample();
      // Changes to the visible engine setting invalidate only its own menu.
      const seen=liveSettings;
      $("modelPicker").click();
      liveOptions({reviewer:"auto_review"});
      if(!$("choicePanel").open)throw Error("approval update closed the model picker");
      liveOptions({effort:"low"});
      if($("choicePanel").open)throw Error("outdated effort picker");
      $("policy").click();
      liveOptions({model:"changed-by-another-device"});
      if(!$("choicePanel").open)throw Error("model update closed the approval picker");
      liveOptions({reviewer:"user"});
      if($("choicePanel").open)throw Error("outdated approval picker");
      // The active preset is read-only for this device. A short viewport
      // must scroll to the enabled action that actually has keyboard focus.
      const view=visualViewport;
      try{
        Object.defineProperty(view,"height",{value:185,configurable:true});
        liveOptions({sandbox:"dangerFullAccess",approval_policy:"never"});
        $("policy").click();
        const menu=$("choicePanel"),choice=menu.querySelector(".choiceRow");
        const bounds=menu.getBoundingClientRect(),r=choice.getBoundingClientRect();
        if(!menu.querySelector(".fullAccess:disabled[aria-checked=true]")||
           document.activeElement!==choice||r.top<bounds.top||r.bottom>bounds.bottom)
          throw Error("approval focus clipped");
      }finally{delete view.height;pickers.close();}
      liveSettings=seen;
      // A different device starts a turn before we send our overrides.
      $("model").add(pending);$("model").value=pending.value;$("reviewer").value="auto_review";
      snapshot.active_turn="append";
      const checkPausedDraft=()=>{
        controls();
        if($("send").hidden||!$("send").disabled||!$("stop").hidden||$("text").disabled)
          throw Error("missing or live action during turn handoff");
      };
      checkPausedDraft(); // Watch is active, the list still offers idle actions.
      current={...current,managed:true,state:"active",can_fork:false,
        actions:["history","models","steer","interrupt","reviewer","upload","rename","fork"]};
      const busy=sample();
      commandMenu("rename");
      const title=$("dialogBody").querySelector(".rename");
      // An untouched editor must not write an old title over a peer's rename.
      const heading=$("sessionTitle"),oldHeading=heading.textContent,real=rpc;
      let wrote=false;
      try{
        rpc=async(op,args)=>{if(op!=="control")return real(op,args);wrote=true;};
        heading.textContent="另一端已改名";
        await $("dialogBody").querySelector(".primary").onclick();
        if(wrote||title.value!==heading.textContent||!$("dialogError").textContent)
          throw Error("restored an old native name");
      }finally{rpc=real;heading.textContent=oldHeading;}
      // A held shortcut reaches the newly focused editor before release.
      title.value="原会话名称";title.select();
      for(const repeat of [true,false]){
        const key=new KeyboardEvent("keydown",{key:"r",repeat,cancelable:true});
        title.dispatchEvent(key);
        if(key.defaultPrevented!==repeat)throw Error("rename shortcut replaced the selection or blocked new input");
      }
      title.value="题".repeat(167);title.dispatchEvent(new Event("input"));
      if(title.maxLength===500||!$("dialogError").textContent.includes("500 字节"))throw Error("name truncated");
      title.value="题".repeat(166)+"AB";title.dispatchEvent(new Event("input"));
      if($("dialogError").textContent)throw Error("valid name rejected");
      const confirm=$("dialogBody").querySelector(".primary");
      const submitRename=confirm.onclick;
      let clicks=0;
      confirm.onclick=()=>{clicks++;};
      for(const repeat of [false,true,true])
        title.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",repeat}));
      if(clicks!==1)throw Error("held Enter repeated rename");
      // A pending write must stay locked until the same receipt is resolved.
      const call=rpc,entered=title.value;
      let request;
      try{
        rpc=async(op,args)=>{
          if(op==="control"){request=args.id;return {state:"dispatching"};}
          if(op==="status"&&request&&request===args.id)return {state:"rejected",detail:"BUSY"};
          return call(op,args);
        };
        confirm.onclick=submitRename;
        await submitRename();
        if(!title.readOnly||confirm.isConnected)throw Error("pending rename unlocked");
        const check=$("dialogBody").querySelector(".problem button");
        if(!check.getAttribute("aria-description")?.includes(entered))
          throw Error("cannot identify the pending rename");
        await check.onclick();
        if(title.readOnly||title.value!==entered||!confirm.isConnected||!$("dialogError").textContent)
          throw Error("cannot correct rejected rename");
      }finally{rpc=call;dismiss();}
      $("text").value="/rename one\\ntwo";resize();$("send").click();
      if($("modal").open||!$("banner").textContent.includes("换行")||$("text").value!=="/rename one\\ntwo")
        throw Error("multiline name silently changed");
      banner("");
      // A local command during an active turn must not steer or upload.
      $("text").value="/status";resize();$("send").click();
      if(!$("modal").open||$("dialogTitle").textContent!=="会话详情"||$("text").value)throw Error("local command escaped");
      dismiss();
      // Help shortcuts and mistyped separators must never upload a draft.
      const filesBefore=selected,localFile=new File(["sample"],"draft.txt"),sent=[];
      try{
        selected=[localFile];renderFiles();
        rpc=async op=>{sent.push(op);throw Error("OFFLINE");};
        for(const text of ["/","/?","/RenAme：新名","/new:Task","/resume：","/review:now","/HELP:query"]){
          $("text").value=text;resize();
          await submit("steer");
          if(sent.length||$("text").value!==text||selected[0]!==localFile)
            throw Error("local command sent the draft: "+text);
          if(text==="/"||text==="/?"){
            if(!$("modal").open||!$("dialogBody").textContent.includes("/status"))throw Error("missing command help");
            dismiss();
          }else{
            if($("modal").open||!$("banner").textContent.includes("空格"))throw Error("missing separator hint");
            banner("");
          }
        }
        for(const path of ["/tmp/a.txt:8","/review/notes","/rename.md:3","/notes:10","//server/share"])
          if(commandLine(path))throw Error("file path treated as command: "+path);
      }finally{rpc=call;selected=filesBefore;renderFiles();banner("");}
      $("text").value="继续";
      attempts.set(current.session,{message:"正在提交…"});
      liveOptions({parts:[]});
      const typing=sample();
      // The other client finished a managed turn. Its transcript can update
      // before the list, while the local user is typing the next message.
      const plus=$("attach");
      plus.dispatchEvent(new KeyboardEvent("keydown",{key:" ",bubbles:true}));
      current={...current,actions:["history","models"]};
      checkPausedDraft(); // Stop and steer retired before the turn did.
      if(plus.dispatchEvent(new KeyboardEvent("keyup",{key:" ",bubbles:true,cancelable:true})))
        throw Error("plus changed action during a press");
      reconcileReviewer({...current,actions:["history","models","fork","interrupt","stream"]});
      if($("reviewer").value!=="auto_review")throw Error("peer review discarded our next policy");
      reconcileReviewer(current);
      if($("reviewer").value!=="auto_review")throw Error("stopping a peer turn discarded our next policy");
      $("text").focus();
      snapshot.active_turn=null;checkPausedDraft();
      if(document.activeElement!==$("text"))throw Error("lost drafting focus before the list caught up");
      current={...current,state:"idle",actions:["history","send"]};
      reconcileReviewer(current);controls();
      if($("reviewer").value)throw Error("an unavailable reviewer remained selected");
      if(!$("draftError").textContent.includes("Approve for me"))throw Error("silent policy fallback");
      $("policy").click();
      const keep=[...$("choicePanel").querySelectorAll("button")].find(b=>b.textContent.includes("沿用当前权限"));
      if(!keep||$("choicePanel").querySelector("[role=radio]"))throw Error("permission recovery without approval access");
      keep.click();
      if($("choicePanel").open||$("reviewer").value||$("text").value!=="继续")
        throw Error("keeping permissions changed the draft");
      // A read-only list can be the only indication of a grant change.
      if(mobile&&!needsScope([{session:current.session,actions:["history","models"],
        workspace:catalog.workspace,files:catalog.files,file_revision:catalog.file_policy?.revision}]))
        throw Error("pending model did not recheck write access");
      pending.remove();
      if(prior)attempts.set(current.session,prior);else attempts.delete(current.session);
      [current,snapshot,liveSettings,$("text").value,$("model").value,$("reviewer").value,catalog]=original;
      controls();return [idle,busy,typing];
    }""")
    idle,busy,typing=positions
    assert idle[:6]==busy[:6]==typing[:6] and not idle[4] and idle[2]>0,positions
    assert busy[6:]==[False,True] and typing[6:]==[False,False],positions
    # The accepted setting is display-only until the native reading catches up.
    await page.evaluate("""async()=>{
      const saved=[current,snapshot,liveSettings,catalog,rpc,refresh,modelOptions,selected,online,streamReady,watchError,$("text").value];
      const model=$("model"),level=$("effort"),mode=$("reviewer"),picker=$("modelPicker"),policy=$("policy");
      const disabled=level.disabled,options=[...model.children],levels=[...level.children],values=[model.value,level.value,mode.value,mode.dataset.intent];
      const id="choice-probe",writes=[],reader=pages;
      let watching=true,release;
      try{
        // This simulated task owns its submitted bubbles and its paging cursor.
        pages={top:0};
        const previous={model:"gpt-5.5",effort:"medium",reviewer:"user",sandbox:"workspaceWrite",approval_policy:"on-request"};
        const observed={...previous,model:"gpt-5.4",effort:"high",reviewer:"auto_review"};
        current={session:id,engine:"codex",managed:true,state:"idle",
          actions:["history","send","upload","stream","send_with_model","reviewer","permission"]};
        const idle=current;
        catalog={...catalog,write:true,decide:true,sandbox:true,files:false};
        selected=[];online=true;watchError="";refreshing=false;refresh=()=>{};
        // A native rename can beat an earlier watch without retiring its messages.
        const real=agentClient;
        try{
          current={...idle,title:"初始名称"};
          // The delayed reply may already contain an intermediate rename.
          agentClient=createAgentClient(()=>({cursor:"intermediate",
            snapshot:{name:"旧名称",observation:"old",events:[{text:"新消息"}]}}));
          const pending=rpc("watch",{session:id});
          current={...current,title:"原生改名",readonly_reason:"ARCHIVED",actions:["history"]};
          const changed=await pending;
          if(changed.cursor)throw Error("intermediate name confirmed as current");
          snapshot=changed.snapshot;
          $("text").value="未发送的草稿";controls();
          if(snapshot.name!==current.title||snapshot.events[0].text!=="新消息"||
            !$("draftError").textContent.includes("已归档"))throw Error("stale name or hidden archive notice");
          // An open log is updated in place, even if the delayed read comes
          // from the same object as the newer entry in the library.
          // A rename back can match both the original name and its cursor.
          current={...idle,title:"旧名称",state:"history",thread_ref:"history-native"};
          const delayed=rpc("watch",{session:id});
          current.title="历史新名称";
          const late=(await delayed).snapshot;
          if(late.observation||late.name!==current.title||late.events[0].text!=="新消息")throw Error("old log title won");
          if((await rpc("watch",{session:id})).snapshot.name!=="旧名称")
            throw Error("a deliberate rename back was refused");
          current={...idle,title:undefined};
          agentClient=createAgentClient(()=>({cursor:"next"}));
          const unchanged=rpc("watch",{session:id});
          current={...current,title:"刚刚命名"};
          if((await unchanged).cursor!=="next")throw Error("title change lost idle cursor");
        }finally{agentClient=real;current=idle;}
        snapshot={events:[],engine_settings:previous};liveSettings=previous;
        // An interrupted watch is different from an engine reported offline.
        // A press spanning the outage must not revive the old confirmation.
        if(!mobile){
          const panel=$("choicePanel"),call=rpc,draft=$("text").value;
          const disconnect=()=>{
            $("commands").click();
            return [...panel.querySelectorAll(".actionRow")].find(b=>b.textContent.includes("断开 Bridge 连接"));
          };
          try{
            rpc=async op=>{writes.push(op);throw Error("STALE_BINDING");};
            current={...idle,actions:["history","send","close"]};controls();
            if(!disconnect())throw Error("missing idle disconnect");
            watchError="OFFLINE";controls();
            if(panel.open||disconnect())throw Error("disconnect available during a failed watch");
            watchError="";controls();
            disconnect().click();
            const confirm=$("dialogBody").querySelector("button");
            watchError="OFFLINE";controls();
            if($("modal").open)throw Error("disconnect confirmation survived watch failure");
            watchError="";controls();
            await confirm.onclick();
            if(writes.length||$("text").value!==draft||!disconnect())throw Error("stale disconnect after recovery");
            pickers.close();
            current={...current,engine:"antigravity",state:"offline",actions:["history","close"]};controls();
            if(!disconnect())throw Error("offline engine cannot be disconnected");
          }finally{
            pickers.close();rpc=call;current=idle;watchError="";controls();
          }
        }
        // A refused first send leaves the log open. A writer lock on the
        // resumed binding hides its approval actions until the next list.
        const priorRoster=roster,priorHistory=historyModels;
        try{
          const task={...idle,thread_ref:"choice-thread",project:"/choice"};
          current={...task,session:"log-choice",state:"history",can_resume:true,can_fork:true,same_project:true};
          historyModels=null;
          mode.dataset.intent="permission";mode.value="auto_review";
          roster=[{...task,readonly_reason:"WRITER_BUSY",actions:["history","models","fork"]}];
          historyOptions(current,snapshot);
          if(mode.value!=="auto_review"||has("permission")||!writerBusy(current,snapshot))
            throw Error("history lock discarded or enabled the draft preset");
          // A partial binding and a later status without its ID both leave
          // the original create unresolved. A held check must not create again.
          const fork=$("forkWriter"),branchCalls=[],call=rpc;
          try{
            // A late response from another task must leave this fork pending.
            const source=current,held=[],refused={state:"rejected",detail:"BUSY"};
            rpc=()=>new Promise(resolve=>held.push(resolve));
            current={...task,session:"also-occupied",readonly_reason:"WRITER_BUSY",actions:["history","fork"]};
            const other=branchChat();
            current=source;
            const pending=branchChat();
            held[0](refused);await other;
            if(!fork.disabled||fork.textContent!=="正在创建…")throw Error("unrelated fork cleared progress");
            held[1](refused);await pending;banner("");
            rpc=async(op,{id})=>{
              branchCalls.push({op,id});
              return op==="create"?{session:"partial"}:{state:"accepted",detail:branchCalls.length===3?"child":null};
            };
            await branchChat();
            if(fork.textContent!=="核对分支")throw Error("missing branch check");
            await $("receipt").querySelector("button").onclick();
            if(fork.textContent!=="核对分支")throw Error("missing binding treated as success");
            fork.dispatchEvent(new KeyboardEvent("keydown",{key:" ",bubbles:true}));
            await $("receipt").querySelector("button").onclick();
            if(fork.textContent!=="分支对话"||fork.dispatchEvent(new KeyboardEvent("keyup",{key:" ",bubbles:true,cancelable:true})))
              throw Error("held branch check became a create");
            const [created,...checks]=branchCalls;
            if(created?.op!=="create"||!created.id||checks.length!==2||checks.some(c=>c.op!=="status"||c.id!==created.id))
              throw Error("branch check lost the original command");
          }finally{rpc=call;attempts.delete(current.session);}
          roster=[{...task,actions:["history","send","reviewer","permission"]}];
          historyOptions(current,snapshot);
          if(mode.value!=="auto_review"||!has("permission")||withdrawnReview)
            throw Error("unlock did not preserve the draft preset");
          roster[0].actions=["history","send","reviewer"];
          historyOptions(current,snapshot);
          if(mode.value||withdrawnReview!=="Approve for me")throw Error("lost preset became a reviewer change");
        }finally{roster=priorRoster;historyModels=priorHistory;current=idle;withdrawnReview="";}
        installModels([{id:observed.model,efforts:["high"]}]);
        model.value=observed.model;model.onchange();level.value="high";
        mode.dataset.intent="permission";mode.value="auto_review";
        $("text").value="one";controls();
        rpc=(op,args)=>{
          if(op==="stream")return new Promise(resolve=>{release=resolve;});
          if(op==="watch")return Promise.resolve({snapshot:{events:[],active_turn:"turn",engine_settings:observed}});
          writes.push({op,...args});return Promise.resolve({state:"submitted",detail:"turn"});
        };
        // Losing a preset must never turn a request for approval into
        // an ordinary send under the still-active full-access policy.
        const grant=catalog,send=$("send"),file=new File(["draft"],"choice.txt");
        selected=[file];renderFiles();
        liveSettings={...previous,sandbox:"dangerFullAccess",approval_policy:"never"};
        // The outgoing upload can outlive its editor. On failure, only the
        // recovered draft should inherit the warning from its revoked preset.
        const delayed={session:id,op:"send",generation:cycle,outgoing:{text:"upload",files:1,reviewLabel:"由我审批"}};
        attempts.set(id,delayed);busy.add(id);mode.value="user";
        try{
          if(!mobile){
            withdrawReviewer();
            if(withdrawnReview)throw Error("upload permission leaked into the new draft");
          }
          current={...idle,session:"other-editor"};withdrawnReview="";mode.value="";
          if(mobile){
            applyScope({...grant,sandbox:false});
            applyScope(grant,true);
          }
          finishOutgoing(delayed,true);
          if(drafts.get(id)?.warning!=="由我审批"||withdrawnReview)
            throw Error("upload lost or misdirected a withdrawn permission warning");
          // A rejection can also arrive after dispatch and a change of task.
          drafts.delete(id);
          delayed.outgoing={text:"declined",dispatched:true,reviewLabel:"由我审批"};
          finishOutgoing(delayed,true);
          if(drafts.get(id)?.warning!=="由我审批"||withdrawnReview)
            throw Error("late refusal restored the draft without its approval warning");
          // An independent answer must not consume the main draft's model.
          current=idle;
          for(const action of [{op:"send",followup:"another"},{op:"interrupt"}]){
            attempts.set(id,action);dispatching.set(action,()=>{});
            try{
              keepDraftModel(current,"one");
              if(draftModels.get(id)?.model!==observed.model)throw Error("independent action replaced a draft model");
            }finally{dispatching.delete(action);}
            keepDraftModel(current,"one");
            if(draftModels.has(id))throw Error("stale receipt hid a new submission");
          }
        }finally{
          current=idle;busy.delete(id);attempts.delete(id);drafts.delete(id);draftModels.delete(id);withdrawnReview="";
        }
        mode.value="user";controls();
        send.dispatchEvent(new KeyboardEvent("keydown",{key:" ",bubbles:true}));
        if(mobile)applyScope({...grant,sandbox:false});
        current={...idle,actions:idle.actions.filter(key=>key!=="permission")};
        reconcileReviewer(current);controls();
        if(send.dispatchEvent(new KeyboardEvent("keyup",{key:" ",bubbles:true,cancelable:true})))
          throw Error("policy changed during a press");
        current=idle;
        if(mobile)applyScope(grant,true);
        controls();send.click();await submit("send");
        if(!send.disabled||writes.length||mode.value||$("text").value!=="one"||selected[0]!==file||
           !$("draftError").textContent.includes("由我审批"))throw Error("revived an invalid preset");
        // Emptying just the text does not discard a draft with an attachment.
        $("text").value="";$("text").dispatchEvent(new Event("input"));
        if(!send.disabled||!withdrawnReview)throw Error("attachment lost its permission warning");
        $("text").value="one";
        policy.click();
        const keep=[...$("choicePanel").querySelectorAll("button")].find(b=>b.textContent.includes("沿用当前权限"));
        if(!keep?.textContent.includes("完全访问"))throw Error("missing fallback policy");
        keep.click();
        if(send.disabled||mode.value||writes.length)throw Error("keeping permissions dispatched the draft");
        selected=[];withdrawnReview="由我审批";$("text").value="";
        $("text").dispatchEvent(new InputEvent("input",{isComposing:true}));
        if(!withdrawnReview)throw Error("composition lost a permission warning");
        $("text").dispatchEvent(new Event("input"));
        if(withdrawnReview)throw Error("discarded draft still blocked a new message");
        withdrawnReview="由我审批";$("text").value="/status";
        localCommand($("text").value);dismiss();
        if(withdrawnReview||$("text").value)throw Error("a consumed command still blocked a new draft");
        $("text").value="one";selected=[file];
        current={...idle,actions:idle.actions.filter(key=>key!=="permission")};
        mode.dataset.intent="reviewer";mode.value="user";controls();
        if(!policy.title.includes("仍为完全访问"))throw Error("reviewer selection masked full access");
        policy.click();$("choicePanel").querySelector("[role=radio]").click();
        if(!$("dialogBody").textContent.includes("完全访问")||!$("dialogBody").textContent.includes("不发起审批"))
          throw Error("reviewer confirmation hid the retained policy");
        dismiss();
        liveOptions({sandbox:null,approval_policy:"never"});
        if(!policy.title.includes("仍不发起审批")||policy.title.includes("完全访问"))throw Error("assumed unknown sandbox");
        mode.value="";controls();
        if(policy.title!=="不发起审批"||!policy.getAttribute("aria-label").includes("不发起审批"))
          throw Error("reviewer masked disabled approvals");
        liveOptions({sandbox:"readOnly",approval_policy:"never",reviewer:"auto_review"});
        if(policy.title!=="不发起审批 · 只读沙箱"||policy.classList.contains("auto"))
          throw Error("lost read-only policy");
        policy.click();
        if(!$("choicePanel").textContent.includes("Approve for me · 不发起审批 · 只读沙箱"))
          throw Error("missing reviewer in policy details");
        pickers.close();
        current=idle;selected=[];renderFiles();liveSettings=previous;controls();
        const shield=()=>policy.querySelector("path").getAttribute("d"),manual=shield();
        const badge=()=>getComputedStyle(policy,"::after").content;
        mode.dataset.intent="permission";mode.value="auto_review";controls();
        if(shield()===manual||!policy.querySelector("span").offsetWidth&&!badge().includes("下轮"))
          throw Error("icon-only control hid the next approval choice");
        stream(id,()=>watching);
        const name=picker.firstChild;
        await submit("send");
        if(model.value||level.value||mode.value||picker.firstChild!==name||!picker.title.includes("待确认")||
          !policy.title.includes("待确认")||sessionSettings().model!==previous.model||mode.dataset.active!=="user")
          throw Error("receipt replayed or confirmed an override");
        current={...idle,state:"active",actions:["history","stream","upload","steer","interrupt"]};
        watch(id,()=>watching);await Promise.resolve();
        release({...previous,parts:[]});await Promise.resolve();watching=false;
        if(picker.firstChild!==name||picker.title!=="GPT-5.4 · High"||policy.title!=="Approve for me"||
           shield()===manual||badge().includes("下轮"))
          throw Error("late stream overwrote the native reading");
        // Full access can start and end between two identical watch readings.
        liveOptions({...observed,sandbox:"dangerFullAccess",approval_policy:"never"});
        if(policy.title!=="完全访问")throw Error("missing confirmed sandbox");
        watching=true;watch(id,()=>watching);await Promise.resolve();watching=false;
        if(policy.title!=="Approve for me")throw Error("stale full access");
        liveOptions({...observed,sandbox:"dangerFullAccess",approval_policy:"never"});
        liveOptions({...observed,sandbox:null,approval_policy:null});
        if(policy.title==="完全访问")throw Error("missing permission became full access");
        const targets=()=>[policy,picker,$("mic")].map(b=>b.getBoundingClientRect().x);
        const running=targets();
        current={...idle,state:"active",actions:["history","models"]};controls();
        if(json(targets())!==json(running)||!$("attach").hidden||!$("send").disabled||!$("stop").hidden)
          throw Error("composer moved or enabled during interrupt");
        current=idle;snapshot.active_turn=null;$("text").value="two";controls();await submit("send");
        const [first,next]=writes;
        if(writes.length!==2||first.model!==observed.model||first.permission!==observed.reviewer||
          first.effort!=="high"||next.text!=="two"||["model","effort","reviewer","permission"].some(k=>k in next))
          throw Error("repeated a previous choice");
        // A capability update can arrive before the cold catalog request finishes.
        current={...idle,engine:"claude",actions:["history","models","send","send_with_model"]};
        let reads=0;
        snapshot={events:[]};
        installModels([{id:"old",efforts:["high"]}]);
        model.value="old";model.onchange();level.value="high";$("text").value="keep";
        rpc=op=>{
          if(op==="watch")return Promise.resolve({snapshot:{events:[],model_revision:"next"}});
          if(op!=="models")throw Error(op);
          if(++reads===2)return Promise.reject(Error("DISCONNECTED"));
          return new Promise(resolve=>{release=resolve;});
        };
        const cold=models(id,version);
        watching=true;watch(id,()=>watching);await Promise.resolve();watching=false;
        release({models:["stale"]});await cold;await Promise.resolve();
        if(reads!==2||modelOptions.length||!retryModelRead()||!$("send").disabled||picker.disabled)
          throw Error("stale negotiated models");
        const label=picker.textContent,width=picker.offsetWidth;
        const retry=picker.onclick();
        if(picker.textContent!==label||picker.offsetWidth!==width||picker.getAttribute("aria-busy")!=="true")
          throw Error("model lookup replaced the draft label");
        modal("新建任务",el("textarea"));release({models:["future"]});await retry;
        if($("choicePanel").open||picker.hasAttribute("aria-busy"))throw Error("late model picker covered a new editor");
        dismiss();
        if(reads!==3||modelOptions[0]?.id!=="future"||model.value!=="old"||level.value!=="high"||
          $("text").value!=="keep"||!$("send").disabled)throw Error("lost draft on model retry");
        // Codex may reject a retired model without publishing a model revision.
        current={...idle,actions:[...idle.actions,"models"]};
        liveSettings=null;snapshot={events:[]};
        for(const state of ["now","late","newDraft"]){
          const late=state!=="now",editing=state==="newDraft";
          installModels([{id:"future"}]);model.value="future";model.onchange();
          const before=reads,prior=writes.length;
          rpc=async op=>{
            if(op==="send"){writes.push(op);if(late)return {state:"unknown"};}
            if(op==="send"||op==="status")return {state:"rejected",detail:"BAD_MODEL"};
            if(op==="models"){++reads;return {models:["next"]};}
            throw Error(op);
          };
          await submit("send");
          if(editing){
            $("text").value="another";model.value="future";model.onchange();
          }
          if(late)await checkReceipt(attempts.get(id));
          if(reads!==before||!retryModelRead()||!$("send").disabled||$("text").value!==(editing?"another":"keep")||model.value!=="future")
            throw Error("rejected model was still sendable");
          await picker.onclick();
          if(reads!==before+1||writes.length!==prior+1||!$("choicePanel").querySelector('[data-model="next"]')||!$("send").disabled)
            throw Error("model retry did not refresh only the catalog");
          pickers.close();
        }
        // A slash command and the next draft share the same focused
        // editor. A late catalog may fill the picker but may not open it.
        installModels([]);
        rpc=()=>new Promise(resolve=>{release=resolve;});
        const loading=models(id,version);
        const opening=picker.onclick();
        $("text").value="editing";$("text").dispatchEvent(new Event("input"));
        release({models:["future"]});await loading;await opening;
        if($("choicePanel").open||modelOptions[0]?.id!=="future")throw Error("menu stole typing");
      }finally{
        rejectedSelection=false;
        watching=false;attempts.delete(id);pages=reader;
        [current,snapshot,liveSettings,catalog,rpc,refresh,modelOptions,selected,online,streamReady,watchError,$("text").value]=saved;
        model.replaceChildren(...options);level.replaceChildren(...levels);level.disabled=disabled;
        [model.value,level.value,mode.value]=values;
        if(values[3]===undefined)delete mode.dataset.intent;else mode.dataset.intent=values[3];
        draw(snapshot);resize();
      }
    }""")


async def check_quota_preferences(page,phone):
    # Count real calls, not cards. The ring, reconnect and detection paths
    # must all honor the preference, including while a task stays selected.
    ring=page.locator("#drawerQuota" if phone else "aside .quotaRing")
    async def settings():
        if phone:await page.locator("#switcher").click()
        await page.locator("#disconnect" if phone else "#settings").click()
        await page.locator("#quotaSettings").click()
    async def read():
        await page.locator("#close").click()
        if phone:await page.locator("#switcher").click()
        await ring.click()
    choices=page.locator("#quotaOrder")
    def toggle(name):return choices.get_by_role("switch",name=name,exact=True)
    await settings()
    if phone:await touch_targets(page,"#quotaOrder button")
    # The retry must be visible without scrolling away from the first switch.
    size=page.viewport_size
    retry=page.locator("#quotaRetry")
    await page.evaluate("""()=>{
      const write=window.quotaWrite=Storage.prototype.setItem;
      Storage.prototype.setItem=function(key,value){
        if(key.endsWith(".quotaDisplay"))throw new DOMException("Full","QuotaExceededError");
        return write.call(this,key,value);
      };
    }""")
    try:
        await page.set_viewport_size({"width":640,"height":192})
        await toggle("Codex").press("Enter")
        await expect(retry).to_be_in_viewport(ratio=.99)
        await expect(toggle("Codex")).to_be_in_viewport(ratio=.99)
        await retry.press("Enter")
        await expect(retry).to_be_focused()
    finally:
        await page.evaluate("()=>{Storage.prototype.setItem=quotaWrite;delete window.quotaWrite}")
        await page.set_viewport_size(size)
    await retry.press("Enter")
    await expect(retry).to_be_hidden()
    await expect(toggle("Codex")).to_be_focused()
    await toggle("Codex").press("Enter")
    await choices.get_by_role("button",name="上移 Antigravity").click()
    await toggle("Codex").click()
    await page.evaluate("""()=>{
      const original=rpc,reads=[];
      window.probeQuota={original,reads};
      rpc=(op,args,...rest)=>{
        if(op==="quota")reads.push(args.harness);
        return original(op,args,...rest);
      };
      quota.reset();quota.sync();quota.tick();
    }""")
    try:
        await read()
        cards=page.locator(".quotaList section")
        await expect(cards).to_have_count(2)
        two_cards=await page.locator("#modal").bounding_box()
        assert await cards.evaluate_all("rows=>rows.map(r=>r.dataset.harness)")==["antigravity","claude"]
        await expect(page.locator(".quotaList")).not_to_contain_text("正在读取")
        assert sorted(await page.evaluate("probeQuota.reads"))==["antigravity","claude"]
        await page.locator("#close").click()
        await settings()
        await expect(toggle("Codex")).not_to_be_checked()
        await toggle("Claude Code").click()
        await toggle("Antigravity").click()
        await expect(ring).to_be_hidden()
        await page.locator("#dialogBack").click()
        await expect(page.locator("#quotaSettings")).to_be_focused()
        await expect(page.locator("#quotaSettings")).to_contain_text("已全部关闭")
        await page.locator("#quotaSettings").click()
        await page.evaluate("""()=>{
          probeQuota.reads.length=0;
          quota.sync();quota.tick();quota.reconnect();quota.recheckInstallations();
        }""")
        assert not await page.evaluate("probeQuota.reads")
        await toggle("Antigravity").click()
        await read()
        await expect(cards).to_have_count(1)
        await expect(cards).to_have_attribute("data-harness","antigravity")
        assert (await page.locator("#modal").bounding_box())["height"]<two_cards["height"]
        await expect(ring).to_have_attribute("aria-label",re.compile("^Antigravity"))
        assert await page.evaluate("probeQuota.reads")==["antigravity"]
        await page.locator("#close").click()
        await settings()
        await choices.get_by_role("button",name="下移 Antigravity").click()
        await toggle("Codex").click()
        await toggle("Claude Code").click()
        await page.locator("#close").click()
    finally:
        await page.evaluate("rpc=probeQuota.original;delete window.probeQuota")
    if not phone:
        # Follow the engine through a storage event, never its row number.
        async def change(order,disabled):
            await page.evaluate("""prefs=>{
              const key="console.quotaDisplay";
              localStorage.setItem(key,JSON.stringify(prefs));
              window.dispatchEvent(new StorageEvent("storage",{key}));
            }""",dict(order=order,disabled=disabled))
        await ring.click()
        reload=page.get_by_role("button",name="刷新 Claude Code 额度")
        await reload.focus()
        try:
            await change(["claude"],[])
            await expect(reload).to_be_focused()
            await change([],["claude"])
            await expect(page.locator(".quotaList")).to_be_focused()
            await change([],["claude","codex","antigravity"])
            await expect(page.locator("#modal")).to_be_hidden()
            await expect(page.locator("#settings")).to_be_focused()
            await page.evaluate("""()=>{
              const read=Storage.prototype.getItem,key="console.quotaDisplay";
              try{
                Storage.prototype.getItem=function(k){
                  if(k===key)throw Error("Unavailable");
                  return read.call(this,k);
                };
                window.dispatchEvent(new StorageEvent("storage",{key}));
              }finally{Storage.prototype.getItem=read;}
            }""")
            await expect(ring).to_be_hidden()
        finally:
            await change([],[])


async def check_initial_quota(page,link,delayed):
    # Exercise both arrival orders and fail the later read. With no task the
    # ring waits for the saved default. A selected task outranks that default.
    started,release=asyncio.Event(),asyncio.Event()
    reads=[]
    hold_discovery=False
    discovery,resume=asyncio.Event(),asyncio.Event()
    async def delay(route):
        body=route.request.post_data_json
        if body["op"]=="quota":reads.append(body["harness"])
        if hold_discovery and body["op"]=="catalog":
            discovery.set()
            await resume.wait()
        # Keep the initial scope form open without issuing a real ticket.
        if body["op"]=="pair_start":
            return await route.fulfill(json=dict(ok=True,data=dict(token="sample",ticket=dict(v=1),
                ttl=120,size=21,bits="0"*441)))
        if body["op"]=="pair_check":
            return await route.fulfill(json=dict(ok=True,data=dict(peer="a"*64,code="123456")))
        if body["op"]=="pair_cancel":
            return await route.fulfill(json=dict(ok=True,data={}))
        if body["op"]==delayed and not started.is_set():
            started.set()
            await release.wait()
            return await route.abort()
        await route.fallback()
    await page.route("**/rpc",delay)
    ring=page.locator("aside .quotaRing")
    try:
        await page.goto(link)
        await asyncio.wait_for(started.wait(),6)
        try:
            if delayed=="catalog":
                await page.wait_for_function("()=>online&&!refreshing&&!current")
                await expect(ring).to_have_accessible_name("查看账户额度")
                await page.locator("#pair").click()
                await page.locator("#workspace").check()
                await expect(page.locator("#pairScope")).to_have_value("")
            else:
                await page.wait_for_function("()=>catalog?.defaults?.harness==='codex'")
                await ring.click()
                await expect(page.locator(".quotaList")).to_contain_text("同步")
                await page.locator("#close").click()
            assert not reads
        finally:
            release.set()
            await page.wait_for_function("()=>!catalogRequest&&!refreshing")
        await page.evaluate("refresh({writerCheck:true})")
        if delayed=="catalog":
            # A regular poll may already have restored the scope. Either way
            # we expect exactly one read for the correct default below.
            await page.evaluate("refresh()")
            await page.wait_for_function("()=>catalog?.project")
            await expect(page.locator("#pairScope")).to_have_value(await page.evaluate("catalog.project"))
            await expect(page.locator("#write")).not_to_be_checked()
            await page.locator("#close").click()
            await expect(page.locator("#computerFiles")).to_be_visible()
            await expect(ring).to_have_accessible_name(re.compile("^Antigravity .*61%"))
            assert not await page.evaluate("!!catalog.harnesses")
            await page.locator("#new").click()
        else:
            await page.wait_for_function("()=>current?.engine==='antigravity'")
        await expect(ring).to_have_accessible_name(re.compile("^Antigravity .*61%"))
        assert reads==["antigravity"],reads
        if delayed=="list":
            # This isolated browser restores the same active task after reload.
            # Its disabled engine must never be queried, even during startup.
            await page.locator("#settings").click()
            await page.locator("#quotaSettings").click()
            # The accessible name changes before the new default finishes
            # reading. Keep that first request on this side of the reload.
            async with page.expect_response(lambda r:r.url.endswith("/rpc") and
                                            r.request.post_data_json.get("op")=="quota"):
                await page.get_by_role("switch",name="Antigravity").click()
            await expect(ring).to_have_accessible_name(re.compile("^Codex"))
            assert reads==["antigravity","codex"],reads
            reads.clear()
            # Keep the restored task's cards open while refresh support arrives.
            hold_discovery=True
            await page.reload()
            await asyncio.wait_for(discovery.wait(),6)
            await page.wait_for_function("()=>online&&!refreshing&&current?.engine==='antigravity'")
            await expect(ring).to_have_accessible_name(re.compile("^Codex"))
            await ring.click()
            await expect(page.locator(".quotaList section")).to_have_count(2)
            await expect(page.locator(".quotaList")).not_to_contain_text("正在读取")
            await expect(page.locator(".quotaRefresh")).to_have_count(0)
            resume.set()
            await expect(page.locator(".quotaRefresh")).to_have_count(2)
            assert sorted(reads)==["claude","codex"],reads
    finally:
        release.set();resume.set()
        await page.unroute("**/rpc",delay)


async def check_acp_history(b, link, browser):
    # Cold options and an occupied conversation must coexist. Read without
    # attaching, then prove that the first send reaches the restored writer once.
    root=b.project
    (root/"acp-startup").write_text("archive")
    old=(await b.call("new"))["session"]
    initial=await browser.new_page()
    # The first unfiltered library request precedes the full catalog. A cold
    # ACP index must join the live rows without user input or a full poll cycle.
    slow=root/"acp-handshake-delay"
    slow.write_text("4.6")
    requests=[]
    initial.on("request",lambda request:requests.append(request.post_data_json)
               if request.url.endswith("/rpc") and request.method=="POST" else None)
    try:
        await check_initial_quota(initial,link,"list")
        first=next(r for r in requests if r["op"]=="library")
        assert first.get("defer_acp")
        await expect(initial.locator('aside [data-session^="log-agy-"]')).to_be_visible(timeout=12500)
    finally:
        slow.unlink()
        await initial.close()
    await b.call("configure","antigravity","--model","b")
    await b.call("close",old)
    key=(await b.call("library"))["items"][0]["session"]
    probes=root/"model-probes"
    probes.touch()
    (root/"held").touch()
    from desktop import seed_busy
    _,log=seed_busy(root)
    log.write_text(json.dumps(dict(step_index=0,type="USER_INPUT",content="local question"))+"\n")
    page=await browser.new_page()
    try:
        await check_initial_quota(page,link,"catalog")
        await expect(page.locator("#taskModel")).to_have_value("b")
        await expect(page.locator("#startTask")).to_be_enabled()
        # The saved ACP preference needs no Codex CLI. Its first explicit
        # selection uses the base project and the form retains both choices.
        assert not probes.read_text()
        assert await page.evaluate("catalog.deferred_models?.includes('codex')&&catalog.harnesses.codex.length===0")
        await page.locator(".taskOptions summary").click()
        for _ in range(2):
            await page.locator("#harness").select_option("codex")
            await expect(page.locator('#taskModel option[value="gpt-5.5"]')).to_have_count(1)
            await page.locator("#harness").select_option("antigravity")
            await expect(page.locator("#taskModel")).to_have_value("b")
        assert probes.read_text().splitlines()==["model/list"]
        await page.locator("#close").click()
        # A deferred refresh has no new Codex models. Keep the open picker
        # and do not probe again just to recover the same base list.
        async with hold_background_catalog(page):
            await page.locator("#new").click()
            await page.locator(".taskOptions summary").click()
            await page.locator("#harness").select_option("codex")
            await page.locator("#taskPicker").click()
            item=page.locator('#choicePanel [data-model="gpt-5.5"]')
            await item.focus()
        await page.wait_for_function("()=>!catalogRequest")
        await expect(item).to_be_focused()
        assert probes.read_text().splitlines()==["model/list"]
        await page.keyboard.press("Escape")
        await page.locator("#close").click()
        await page.locator(f'[data-session="{key}"]:visible').first.click()
        await expect(page.locator("#writerMessage")).to_contain_text("本地只读")
        await expect(page.locator("#messages")).to_contain_text("local question")
        with log.open("a") as f:
            f.write(json.dumps(dict(step_index=1,type="PLANNER_RESPONSE",content="local answer",
                                    media=[dict(uri="file:///private-test",mime_type="image/png")]))+"\n")
        await page.locator("#retryWriter").click()
        await expect(page.locator("#messages")).to_contain_text("local answer")
        await expect(page.locator("#messages")).to_contain_text("附件不可用")
        await expect(page.locator("#send")).to_be_disabled()
        # A replaced mirror must not switch an open record to another command.
        with log.open("a") as f:
            command=dict(name="run_command",id="call",args={"command":"echo first"})
            f.write(json.dumps(dict(step_index=2,type="PLANNER_RESPONSE",tool_calls=[command]))+"\n")
        await page.locator("#retryWriter").click()
        await page.locator("#messages .record > summary").click()
        await page.locator("#messages .toolRecord").click()
        await expect(page.locator("#dialogBody")).to_contain_text("echo first")
        log.write_text(log.read_text().replace("echo first","echo later"))
        await page.evaluate("readHistory()")
        await page.get_by_role("button",name="重新读取会话").click()
        await expect(page.locator("#messages")).to_contain_text("echo later")
        log.write_text("".join(json.dumps(dict(step_index=i,type="USER_INPUT",content=f"old {i}"))+"\n"
                               for i in range(70) if i!=1))
        await page.locator("#retryWriter").click()
        await expect(page.locator("#messages")).to_contain_text("old 69")
        await expect(page.locator("#writerMessage")).to_contain_text("正在显示本地只读记录")
        await page.evaluate("loadEarlier()")
        await expect(page.locator("#previous")).to_contain_text("old 0")
        await expect(page.locator("#writerMessage")).to_contain_text("可能不完整")
        log.unlink()
        await expect(page.locator("#forkWriter")).to_be_visible()
        # Only the outcome is simulated. A lookup may not create a second fork.
        await page.evaluate("""async()=>{
          const call=rpc,session=current.session;
          const prior={id:"fork-check",op:"create",session,fork:true,check:true,message:"等待确认"};
          unconfirmed.add(prior);
          let calls=0;
          try{
            rpc=async(op,args)=>{
              if(op==="status"&&args.id===prior.id){calls++;return {state:"accepted",detail:"agy-child"};}
              if(op==="create")throw Error("unexpected create");
              return call(op,args);
            };
            await branchChat();
            const body=$("dialogBody");
            await body.querySelector("button.quiet").onclick();
            if(calls!==1||body.querySelector("button")||!body.textContent.includes("分支已创建")||
              /请先查询|消息尚未发送/.test(body.textContent))throw Error("contradictory fork outcome");
          }finally{rpc=call;unconfirmed.delete(prior);dismiss();controls();}
        }""")
        (root/"held").unlink()
        (root/"rich-replay").touch()
        await page.locator("#retryWriter").click()
        await expect(page.locator("#messages")).to_contain_text("replayed")
        await page.locator("#messages .fileOpen").filter(has_text="音频.wav").first.click()
        player=page.locator("#fileViewer audio")
        await expect(player).to_be_visible()
        await page.wait_for_function("()=>document.querySelector('#fileViewer audio')?.duration>0")
        ref=await player.element_handle()
        await page.locator("#fileClose").click()
        assert await ref.evaluate("node=>node.paused&&!node.hasAttribute('src')")
        (root/"rich-replay").unlink()
        assert not await b.call("list")
        # A newly occupied writer may no longer permit replay. Preserve only
        # what this reader has already seen, and do not send the draft.
        (root/"held").touch()
        await page.locator("#text").fill("等待释放")
        await page.evaluate("async()=>{nextActivity=0;await refreshDesktop()}")
        await expect(page.locator("#writerNotice")).to_be_visible()
        await expect(page.locator("#send")).to_be_disabled()
        await page.locator("#retryWriter").press("Enter")
        await expect(page.locator("#writerMessage")).to_contain_text("仍被占用")
        await expect(page.locator("#retryWriter")).to_be_focused()
        await expect(page.locator("#messages")).to_contain_text("replayed")
        (root/"held").unlink()
        await page.locator("#retryWriter").press("Enter")
        await expect(page.locator("#send")).to_be_enabled()
        await expect(page.locator("#text")).to_have_value("等待释放")
        await page.locator("#text").fill("")
        # Observe real foreground polling through a resume and task switch.
        # The HTTP connection must be retired even if the host is still quiet.
        await page.evaluate("""()=>{
          const send=window.fetch;
          window.polls={};
          window.fetch=(url,options)=>{
            const op=options?.body&&JSON.parse(options.body).op;
            if(["watch","stream","models"].includes(op))polls[op]=options.signal;
            return send(url,options);
          };
        }""")
        await page.locator("#text").fill("from-history")
        await page.locator("#send").click()
        await expect(page.locator("#messages")).to_contain_text("used a",timeout=11000)
        assert (root/"calls").read_text().splitlines()==["from-history a"]
        # A setter can implicitly replace the current permission mode. The
        # checked option still needs an explicit confirmation in that case.
        (root/"acp-startup").write_text("mode-drift-model")
        changed=(await b.call("new"))["session"]
        await page.evaluate("window.priorPolls=[polls.watch,polls.stream,polls.models]")
        await page.locator(f'[data-session="{changed}"]:visible').first.click(timeout=10000)
        assert await page.evaluate("priorPolls.every(signal=>signal?.aborted)")
        await page.locator("#text").fill("check permissions")
        await page.locator("#modelPicker").click()
        await page.locator('#choicePanel [data-model="b"]').click()
        await page.locator("#send").click()
        await expect(page.locator("#draftError")).to_contain_text("重新确认")
        await expect(page.locator("#text")).to_have_value("check permissions")
        await expect(page.locator("#send")).to_be_disabled()
        await expect(page.locator("#policy")).to_have_attribute("title","自动模式")
        await page.locator("#policy").click()
        await page.locator('#choicePanel [aria-checked="true"]').click()
        await page.locator("#modal").get_by_text("确认",exact=True).click()
        await expect(page.locator("#send")).to_be_enabled()
        assert (root/"calls").read_text().splitlines()==["from-history a"]
        await page.locator("#send").click()
        await expect(page.locator("#messages")).to_contain_text("used b")
        assert (root/"calls").read_text().splitlines()==["from-history a","check permissions b"]
        # A passive change can prevent steering but must not disable Stop.
        (root/"acp-startup").write_text("mode-drift-live")
        active=(await b.call("new"))["session"]
        await page.locator(f'[data-session="{active}"]:visible').first.click(timeout=10000)
        await page.locator("#text").fill("wait")
        await page.locator("#send").click()
        await expect(page.locator("#draftError")).to_contain_text("停止后重新确认")
        await page.locator("#stop").press("Enter")
        await expect(page.locator("#draftError")).to_contain_text("权限按钮重新确认")
        assert (await b.call("history",active))["stop_reason"]=="cancelled"
        # A different client choosing Codex completes its catalog. The
        # Claude aliases in this editor have not changed.
        await page.evaluate("loadCatalog()")
        async with hold_background_catalog(page):
            await page.locator("#new").click()
            await page.locator(".taskOptions summary").click()
            await page.locator("#harness").select_option("claude")
            await page.locator("#taskPicker").click()
            item=page.locator('#choicePanel [data-model="haiku"]')
            await item.focus()
            await b.call("configure","codex")
        await page.wait_for_function("()=>!catalogRequest&&catalog.defaults.harness==='codex'")
        await expect(item).to_be_focused()
        await item.click()
        await expect(page.locator("#taskModel")).to_have_value("haiku")
        await page.locator("#close").click()
    finally:
        await page.close()


def nearly_full_cache(files,seed):
    """Seed the native store next to the boundary without launching 1023 engines."""
    book=json.loads(seed[-1])
    sample=next(r for r in book["rows"] if r["before"] is None)
    body=seed[sample["slot"]]
    root=dict(grant=book["grant"],until=book["until"])
    order=list(range(1023))
    parts=[]
    files.clear()
    for start in range(0,len(order),64):
        rows=[]
        for slot in order[start:start+64]:
            item=dict(sample,session=f"log-{slot:032x}",thread=f"sample-{slot}",slot=slot,next=None,
                      title=f"离线任务 {slot:04d} "+"历史"*64)
            if slot==0:item["engine"]="claude"
            item.pop("seq",None)
            files[slot]=body
            rows.append(item)
        parts.append(-2-len(parts))
        files[parts[-1]]=json.dumps(dict(root,rows=rows),ensure_ascii=False,separators=(",",":"))
    files[-1]=json.dumps(dict(root,parts=parts,order=order))
    return parts


async def open_phone(app,link,native):
    await app.expose_function("osTransport",native)
    await app.add_init_script("""window.BridgeNative={sheetVisible:v=>window.sheetOpen=v,post:async raw=>{
        const result=await window.osTransport(raw);
        window.bridgeResult(JSON.parse(raw).id,result);
    }}""")
    await app.goto(link.split("#")[0])


async def offline_history(b,link):
    """Real host and mobile transport. Only the OS page store is substituted."""
    folder=b.project/".codex"/"sessions"
    folder.mkdir(parents=True)
    log=folder/"recent.jsonl"
    def message(i):
        hint=" [查看材料](offline.txt#L1)" if i in (13,169) else ""
        return json.dumps({"type":"response_item","payload":{"type":"message",
            "role":"user" if i in (0,2) else "assistant","content":[{"text":f"Cached message {i}."+hint}]}})
    def trace():
        for i in range(170):
            if i==169:
                yield json.dumps(dict(type="response_item",payload=dict(type="reasoning",summary=[dict(text="Notes for review")])))
                for part in [dict(type="function_call",name="exec_command",arguments='{"cmd":"pwd"}'),
                             dict(type="function_call_output",output="local tool result")]:
                    yield json.dumps(dict(type="response_item",payload=dict(part,call_id="local")))
            yield message(i)
    log.write_text(json.dumps({"type":"session_meta","payload":{
        "timestamp":"2026-01-02T00:00:00Z",
        "cwd":str(b.project),"id":"00000000-0000-4000-8000-000000001111"}})+"\n"+
        "\n".join(trace())+"\n")
    extra=folder/"second.jsonl"
    extra.write_text(json.dumps({"type":"session_meta","payload":{
        "cwd":str(b.project),"id":"00000000-0000-4000-8000-000000002222"}})+"\n"+
        message(0).replace("Cached message 0.","Another task")+"\n")
    os.utime(extra,(1600000000,1600000000))
    phone=Phone()
    target=dict(v=1,to=await b.call("address"),relay=False)
    peer=phone.native(dict(action="identity"))["data"]
    writes=[]
    list_gate=scope_gate=watch_gate=None
    arrived=asyncio.Event()
    await b.call("grant",peer,"--machine","--persistent","--write","--files")
    copies,transfers,copy_reads=FileStore(),[],[]
    shared=bytearray()
    note=b.project/"offline.txt"
    note.write_text("first revision\n"+"离线阅读"*18000)
    files,requests,errors={},[],[]
    body_reads=[]
    saved=target
    offline=fail_clear=fail_index=fail_copies=False
    offline_quota_reads=0
    index_gate=denied_offset=startup_clear=read_error=None
    first_read=asyncio.Event()
    async def native(raw):
        nonlocal saved,offline_quota_reads,list_gate
        v=json.loads(raw)
        action=v["action"]
        if action=="load":return dict(ok=True,data=saved)
        if action=="fileCache":
            if fail_copies and v["op"]=="read":return dict(ok=False,error="DEVICE_STORAGE")
            if fail_clear and v["op"]=="clear":return dict(ok=False,error="DEVICE_STORAGE")
            if v["op"]=="read" and v.get("slot",-1)>=0:copy_reads.append(v["slot"])
            return copies.call(v)
        if action=="shareFilePart":
            assert v["offset"]==len(shared) and v["name"]==note.name
            shared.extend(base64.b64decode(v["data"],validate=True))
            return dict(ok=True,data=True)
        if action=="save":
            assert v["routeOnly"] and v["target"]["entries"][0]["target"]==target
            saved=v["target"]
            return dict(ok=True,data=True)
        if action=="historyCache":
            assert v["peer"]==target["to"]["id"]
            slot=v.get("slot",-1)
            if slot==-1 and v["op"]=="read":await first_read.wait()
            if fail_index and slot==-1 and v["op"]=="read":
                return dict(ok=False,error="DEVICE_STORAGE")
            if v["op"]=="clear":
                if startup_clear:await startup_clear.wait()
                if fail_clear:return dict(ok=False,error="DEVICE_STORAGE")
                files.clear()
            if v["op"]=="read" and slot>=0:body_reads.append(slot)
            if v["op"]=="write":
                assert -129<=slot<1024 and len(v["data"].encode())<=300*1024
                # A cold start may occur after any single native operation.
                # A still-published page must survive until its index changes.
                if files.get(-1):
                    root=json.loads(files[-1])
                    if slot in root.get("parts",[]):errors.append("overwrote a published index block")
                    used=root.get("order") or [row["slot"] for row in root.get("rows",[])]
                    if not v["data"] and slot in used:errors.append("removed a published page")
                files[slot]=v["data"]
            return dict(ok=True,data=files.get(slot) if v["op"]=="read" else True)
        if action=="takeTour":return dict(ok=True,data=False)
        if action=="rpc":
            if v["body"]["op"]=="file_chunk":transfers.append(v["body"].get("length"))
            if offline and v["body"]["op"]=="quota":offline_quota_reads+=1
            if offline:return dict(ok=False,error="OFFLINE")
            op=v["body"]["op"]
            if v["body"].get("scope_only") and scope_gate:await scope_gate.wait()
            if op=="list" and list_gate:
                start,finish=list_gate
                list_gate=None
                start.set()
                await finish.wait()
            if op=="transcript" and read_error:return dict(ok=False,error=read_error)
            if op=="library" and denied_offset is not None and v["body"].get("offset")==denied_offset:
                return dict(ok=False,error="DENIED")
            if op=="library" and index_gate:
                index_gate[0].set()
                await index_gate[1].wait()
                return dict(ok=False,error="OFFLINE")
            if op=="watch" and watch_gate:
                arrived.set()
                await watch_gate.wait()
            if op in ("create","send"):writes.append(op)
            result=await asyncio.to_thread(phone.native,v)
            if op=="transcript":requests.append((v["body"],result))
            return result
        return dict(ok=False,error="UNSUPPORTED")
    async with async_playwright() as pw:
        browser=await pw.chromium.launch(executable_path=shutil.which("chromium") or shutil.which("google-chrome"))
        try:
            app=await browser.new_page(viewport={"width":377,"height":730},has_touch=True)
            app.set_default_timeout(8000)
            app.on("pageerror",lambda e:errors.append(str(e)))
            # Neither the first roster nor a local page has arrived yet.
            started,release=list_gate=asyncio.Event(),asyncio.Event()
            try:
                await open_phone(app,link,native)
                await asyncio.wait_for(started.wait(),6)
                await expect(app.locator("#empty")).to_be_visible()
                await expect(app.locator("#emptyTitle")).to_contain_text(await app.evaluate("computers.title()"))
                await app.set_viewport_size({"width":730,"height":260})
                for selector in ("#emptyTitle", "#emptyBody"):
                    await expect(app.locator(selector)).to_be_in_viewport(ratio=.98)
                await app.set_viewport_size({"width":377,"height":730})
                await expect(app.locator("#create")).to_be_hidden()
            finally:
                release.set()
            async def open_log(expected="Cached message 169."):
                await app.wait_for_function("()=>online&&catalog?.grant_revision")
                await app.locator("#switcher").click()
                await app.locator("#dialogBody .entry").filter(has_not_text="Another task").first.click()
                await expect(app.locator("#messages")).to_contain_text(expected)
                await app.wait_for_function("()=>current?.state==='history'&&!!snapshot&&!pages.local")
            async def toggle(label,after):
                await app.locator("#switcher").click()
                await app.locator("#disconnect").click()
                await app.locator("#offlineReading").click()
                await app.get_by_text(label,exact=True).click()
                await expect(app.get_by_text(after,exact=True)).to_be_visible()
                await app.locator("#close").click()
            # The verified directory can beat the OS index. A new outage
            # must still leave unvisited titles available for this visit.
            other=app.locator("#dialogBody .entry").filter(has_text="Another task")
            try:
                await app.wait_for_function("()=>online")
                await app.locator("#switcher").click()
                await expect(other).to_be_visible()
                await app.locator("#close").click()
                offline=True
                await app.evaluate("refresh({writerCheck:true})")
                await app.locator("#switcher").click()
                await expect(other).to_be_visible()
                await app.locator("#close").click()
            finally:
                first_read.set()
                offline=False
            await app.evaluate("refresh()")
            await open_log()
            session=await app.evaluate("current.session")
            saved_task=app.locator(f'#dialogBody .entry[data-session="{session}"]')
            assert requests[-1][0]["event_base"]=="0"
            assert requests[-1][0].get("tail_messages")==96
            async def open_file(expected):
                await app.evaluate("""()=>messageFiles.open({name:'offline.txt',path:'offline.txt',
                    fileSession:current.session,project:current.project})""")
                await expect(app.locator("#fileBody pre")).to_contain_text(expected)
                await app.locator("#fileClose").click()
            excerpt=app.locator("#messages .fileExcerpt")
            await expect(excerpt).to_contain_text("first revision")
            # An excerpt alone cannot publish an incomplete copy.
            assert not copies.records[target["to"]["id"]]
            await open_file("first revision")
            stored=copies.records[target["to"]["id"]]
            async with asyncio.timeout(6):
                while (None,-1) not in stored:await asyncio.sleep(.05)
            assert len(stored)==3 and transfers
            # The mobile library can jump to an uncached page. Neither the
            # outline nor the historical window may replace the cached head.
            ticks=app.locator("#outlineTicks")
            await ticks.tap()
            await app.locator(".outlineSearch input").fill("Cached message 0.")
            # A landscape keyboard must leave a tappable match and keep
            # the navigation controls clear of the title and folder.
            portrait=app.viewport_size
            await app.set_viewport_size({"width":650,"height":155})
            match=app.locator(".outlineEntry").filter(has_text="Cached message 0.")
            await expect(match).to_be_in_viewport(ratio=.95)
            await match.tap()
            await expect(app.locator("#jumpWindow")).to_be_visible()
            await app.set_viewport_size({"width":650,"height":175})
            await app.locator("#text").focus()
            await app.locator("#commands").tap(trial=True)
            await app.locator("#taskFolder").tap(trial=True)
            await app.set_viewport_size(portrait)
            await expect(app.locator("#jumpWindow .jumpTarget")).to_be_in_viewport()
            await app.locator("#jumpBack").tap()
            await expect(app.locator("#previous .msg")).to_have_count(0)
            await app.evaluate("loadEarlier()")
            async with asyncio.timeout(8):
                while len(json.loads(files.get(-1,'{"rows":[]}'))["rows"])<2:await asyncio.sleep(.05)
            assert not any('"pending"' in data or '"actions"' in data for data in files.values())
            head=next(r for r in json.loads(files[-1])["rows"] if r["before"] is None)
            assert head["thread_origin"]==dict(created_at=1767312000000,forked=False)
            # Age just the older page without changing the host or phone clock.
            def age_older(days):
                book=json.loads(files[-1])
                older=next(r for r in book["rows"] if r["before"] is not None)
                older["time"]-=days*86400000
                files[-1]=json.dumps(book)
                return older["slot"]
            age_older(29)
            offline=True
            transfers.clear()
            # A computer can have received files without any readable chats.
            pages=files.copy()
            files.clear()
            # The same report came from a folder in one task and a reply in
            # another. Only the folder supplied a display label on receipt.
            originals=stored.copy()
            rows=json.loads(stored[None,-1])
            for i,(project,name,label) in enumerate([
                ("/north/app","report.txt","north/app"),("/north/app","report.txt",""),
                ("/south/app","report.txt",""),("/north/app","copy A.txt",""),("/north/app","copy  A.txt",""),
                (None,"data.csv","data"),(None,"data.csv","data")
            ],1):
                token=f"{i:032x}"
                root=None if project else f"root-{i}"
                display=None if project else f"/department-{i}/data"
                key=json.dumps(["file",f"task-{i}" if project else None,root,project,name],separators=(",",":"))
                rows.append(dict(rows[0],key=key,name=name,path=name,project=project,rootLabel=label,displayRoot=display,
                                 token=token,stamp=f"{i:064x}",size=1))
                stored[token,0]=base64.b64encode(str(i).encode()).decode()
            stored[None,-1]=json.dumps(rows)
            await app.reload()
            await app.locator("#savedFileList").click()
            received=app.locator("#dialogBody .settingsItem").filter(has_text="offline.txt")
            copy_reads.clear()
            await received.click()
            await expect(app.locator("#fileBody .fileInfo")).to_contain_text("本机副本")
            computer=await app.evaluate("computers.title()")
            await expect(app.locator("#fileBody .fileInfo")).to_contain_text(computer)
            await expect(app.locator("#fileBody pre")).to_contain_text("first revision")
            await app.locator("#fileClose").click()
            assert copy_reads==[0,1],copy_reads
            await received.click()
            await expect(app.locator("#fileBody pre")).to_contain_text("first revision")
            await app.locator("#fileClose").click()
            assert copy_reads==[0,1],copy_reads
            await app.get_by_role("button",name="清空离线文件",exact=True).click()
            await expect(app.get_by_role("button",name="确认清空")).to_have_accessible_description(
                re.compile(re.escape(computer)))
            await app.get_by_role("button",name="取消",exact=True).click()
            await expect(app.locator("#copyList")).to_contain_text("offline.txt")
            clear=app.get_by_role("button",name="清空离线文件",exact=True)
            await expect(clear).to_be_focused()
            await expect(clear).to_be_in_viewport(ratio=0.95)
            items=app.locator("#copyList .settingsItem")
            assert len(set(await items.all_inner_texts()))==8
            for i in (6,7):
                await expect(items.filter(has_text=f"department-{i}/data")).to_have_count(1)
            for i in (1,2):
                await items.filter(has_text=f"north/app · 任务 #{i}").click()
                await expect(app.locator("#fileBody .fileInfo")).to_contain_text(f"任务 #{i}")
                await expect(app.locator("#fileBody pre")).to_have_text(str(i))
                await app.locator("#fileClose").click()
            await app.locator("#close").click()
            stored.clear()
            stored.update(originals)
            assert not transfers
            files.update(pages)
            # A pre-filter Antigravity page must never return on an offline boot.
            legacy=json.loads(files[-1])
            legacy["rows"].append(dict(head,engine="antigravity",session="log-agy-"+"a"*32,slot=990))
            files[990]=files[head["slot"]]
            files[-1]=json.dumps(legacy)
            # Keep storage unavailable through automatic retries. A manual
            # read after recovery must not require clearing local copies.
            fail_index=True
            await app.reload()
            await app.locator("#switcher").click()
            await app.locator("#disconnect").click()
            await app.locator("#offlineReading").click()
            fail_index=False
            await app.get_by_role("button",name="重新读取本机记录").click()
            await expect(app.locator("#cacheUsage")).to_have_text(re.compile(r"已保存 1 个会话 · 已用 [1-9]\d*/1024 页"))
            async with asyncio.timeout(5):
                while files.get(990) or "log-agy-" in files[-1]:await asyncio.sleep(.05)
            await expect(app.get_by_role("button",name="离线历史",exact=True)).to_have_count(0)
            await app.locator("#close").click()
            await app.locator("#showSessions").click()
            await expect(app.get_by_role("button",name="离线历史",exact=True)).to_have_count(0)
            await expect(saved_task).to_contain_text(b.project.name)
            await expect(saved_task).to_contain_text("已保存")
            search=app.get_by_role("searchbox")
            await search.fill("没有这个会话")
            await expect(saved_task).to_have_count(0)
            await search.fill("Cached")
            await choose_field(app,"#projectFilter",str(b.project))
            await choose_field(app,"#historyOrder","title")
            await saved_task.press("Enter")
            await expect(app.locator("#modal")).to_be_hidden()
            await expect(app.locator("#scroll")).to_be_focused()
            await expect(app.locator("#live")).to_have_text("离线只读")
            await expect(app.locator("#messages")).to_contain_text("Cached message 169.")
            # No network or live binding. A prompt in the linked older page
            # can be read without disturbing the original cached transcript.
            await expect(ticks).to_be_visible()
            box=await ticks.bounding_box()
            x,y=box["x"]+box["width"]/2,box["y"]
            preview=app.locator("#outlinePreview")
            transcript=app.locator("#scroll")
            start=await transcript.evaluate("n=>n.scrollTop")
            await app.mouse.move(x,y+8)
            await app.mouse.down()
            try:
                await expect(preview).to_contain_text("Cached message 0.")
                # Keep tracking beyond the strip without scrolling the chat.
                await app.mouse.move(x-22,y+box["height"]-8)
                await expect(preview).to_contain_text("Cached message 2.")
                assert await transcript.evaluate("n=>n.scrollTop")==start
                await app.mouse.move(x-90,y)
            finally:
                await app.mouse.up()
            await expect(preview).to_be_hidden()
            await expect(app.locator("#jumpBar")).to_be_hidden()
            await expect(app.locator("#modal")).to_be_hidden()
            await app.locator("#outlineButton").tap()
            entry=app.locator(".outlineEntry")
            await expect(entry).to_have_count(2)
            await entry.filter(has_text="Cached message 2.").tap()
            await expect(app.locator("#jumpWindow .jumpTarget")).to_contain_text("Cached message 2.")
            await app.locator("#jumpBack").tap()
            await app.mouse.move(x,y+box["height"]-8)
            await app.mouse.down()
            try:
                await app.mouse.move(x,y+8)
                await expect(preview).to_contain_text("Cached message 0.")
            finally:
                await app.mouse.up()
            await expect(preview).to_be_hidden()
            await expect(app.locator("#jumpWindow .jumpTarget")).to_contain_text("Cached message 0.")
            await expect(app.locator("#jumpWindow .jumpTarget")).to_be_in_viewport()
            await expect(app.locator("#jumpWindow")).to_contain_text("Cached message 12.")
            await app.locator("#jumpBack").tap()
            await expect(app.locator("#jumpWindow")).to_be_hidden()
            await expect(app.locator("#messages .bubble").last).to_be_in_viewport()
            summary=app.locator("#messages .note")
            await summary.locator("summary").click()
            await expect(summary.locator("pre")).to_be_visible()
            tool=app.locator("#messages .savedTool")
            await tool.locator("summary").click()
            await expect(tool.locator(".callBox")).to_contain_text("local tool result")
            await expect(tool.locator(".callBox")).to_contain_text("pwd")
            await app.locator("#messages").get_by_role("button",name="查看材料").click()
            await app.locator("#fileViewer").get_by_role("button",name="分享文件").click()
            async with asyncio.timeout(6):
                while len(shared)<note.stat().st_size:await asyncio.sleep(.05)
            assert bytes(shared)==note.read_bytes() and not transfers
            await app.locator("#fileClose").click()
            # The directory already warmed this page. Let the scroll caused
            # by focus finish before activating the button with Enter.
            await app.locator("#earlier").focus()
            await expect(app.locator("#earlier")).to_be_in_viewport()
            await app.evaluate("()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))")
            await expect(app.locator("#earlier")).to_be_focused()
            await app.locator("#earlier").press("Enter")
            await expect(app.locator("#previous")).to_contain_text("Cached message 0.")
            await expect(app.locator("#previous :focus")).to_be_in_viewport()
            await expect(app.locator("#footer")).to_be_hidden()
            assert await app.evaluate("()=>!online&&!current&&!snapshot&&!document.querySelector('#scroll .decision')")
            # Reconnect at the older page, without visiting another screen.
            anchor=app.get_by_text("Cached message 12.",exact=True)
            await anchor.evaluate("e=>e.scrollIntoView({block:'center'})")
            await app.wait_for_function("()=>!pages.following&&!refreshing")
            # A saved link on an older page must keep the same reader through
            # reconnection. Only closing it should resume the selected log.
            await app.locator("#previous").get_by_role("button",name="查看材料").click()
            await expect(app.locator("#fileBody pre")).to_contain_text("first revision")
            document=await app.locator("#fileBody pre").element_handle()
            offline=False
            await app.evaluate("refresh()")
            await app.wait_for_function("()=>online&&!pages.local?.checking")
            assert await document.is_visible() and not transfers
            await app.locator("#fileClose").click()
            await app.wait_for_function("id=>online&&current?.session===id&&!!snapshot",arg=session)
            await expect(anchor).to_be_in_viewport()
            await expect(summary.locator("pre")).to_be_visible()
            await expect(tool).to_have_count(0)
            assert not writes
            page=requests[-1][1]["data"]
            assert page["reused_events"] and not page["events"]
            portrait=app.viewport_size
            try:
                await app.set_viewport_size({"width":844,"height":390})
                await expect(app.locator("#outlineButton")).to_be_visible()
                await app.locator("#latest").tap()
                await expect(app.locator("#latest")).to_be_hidden()
            finally:
                await app.set_viewport_size(portrait)
            # Both the cold preview and full reader must revalidate access,
            # without fetching any bytes of the same version a second time.
            await expect(excerpt).to_contain_text("first revision")
            # A large tool append cannot fit the phone page. The previous
            # verified prefix must remain usable, including its older pages.
            await app.evaluate("""async page=>{
              await historyCache.request("transcript",{session:current.session},async()=>({
                ...page,events:[{kind:"tool",output:"输出".repeat(52000)}],
                event_version:(page.reused_events+1)+":"+"1".repeat(64)
              }));
            }""",page)
            # An occupied engine can reply with no body. Its placeholder
            # must not replace the last complete page with an empty one.
            await app.evaluate("""()=>historyCache.request("transcript",{session:current.session},
              async()=>({events:[],writer_busy:true,event_version:"0:"+"0".repeat(64),
                grant_revision:catalog.grant_revision}))""")
            await app.evaluate("readHistory()")
            assert requests[-1][1]["data"]["reused_events"]>0
            # A list can recover before the selected log. Cached events can
            # match exactly even though the host archived it in the meantime.
            text,send=app.locator("#text"),app.locator("#send")
            await text.fill("离线前")
            await expect(send).to_be_enabled()
            await app.wait_for_function("()=>!refreshing&&!observing")
            offline=True
            await app.evaluate("refresh()")
            await expect(app.locator("#live")).to_have_text("离线")
            await text.fill("离线期间编辑")
            archived=folder.parent/"archived_sessions"/log.name
            archived.parent.mkdir()
            log.rename(archived)
            watch_gate=asyncio.Event()
            offline=False
            try:
                await app.evaluate("refresh()")
                await asyncio.wait_for(arrived.wait(),6)
                assert await app.evaluate("()=>online")
                await expect(send).to_be_disabled()
                await expect(text).to_be_focused()
                await text.fill("核对期间编辑")
            finally:
                watch_gate.set()
                watch_gate=None
            await expect(app.locator("#draftError")).to_contain_text("已归档")
            await expect(send).to_be_disabled()
            archived.rename(log)
            await app.evaluate("refreshDesktop()")
            await expect(send).to_be_enabled()
            await expect(text).to_have_value("核对期间编辑")
            assert not writes
            # Foreground/route changes also supersede the selected history,
            # even without a failed list request. Do not dismiss the keyboard.
            arrived.clear()
            watch_gate=asyncio.Event()
            try:
                await text.focus()
                await app.evaluate("restartObservations()")
                await asyncio.wait_for(arrived.wait(),6)
                await expect(send).to_be_disabled()
                await expect(text).to_be_focused()
            finally:
                watch_gate.set()
                watch_gate=None
            await expect(send).to_be_enabled()
            # An archive can also beat a deliberate resume between two reads.
            watch_gate=asyncio.Event()
            try:
                log.rename(archived)
                await send.click()
                await expect(app.locator("#draftError")).to_contain_text("已归档")
                assert writes==["create"]
            finally:
                watch_gate.set()
                watch_gate=None
            await app.evaluate("refreshDesktop()")
            await expect(send).to_be_disabled()
            archived.rename(log)
            await app.evaluate("refreshDesktop()")
            await expect(send).to_be_enabled()
            await expect(app.locator("#draftError")).to_be_hidden()
            await expect(text).to_have_value("核对期间编辑")
            assert writes==["create"]
            await open_file("first revision")
            assert len(transfers)>=2 and all(n==0 for n in transfers),transfers
            note.write_text(note.read_text().replace("first","final"))
            await open_file("final revision")
            assert any(n!=0 for n in transfers),transfers
            log.write_text(log.read_text().replace("Cached message 169.","Updated message 169."))
            await app.evaluate("readHistory()")
            await expect(app.locator("#messages")).to_contain_text("Updated message 169.")
            assert "reused_events" not in requests[-1][1]["data"]
            # Losing one cached page on disk must not cost a whole conversation.
            async with asyncio.timeout(5):
                while not any("Updated message" in data for data in files.values()):await asyncio.sleep(.05)
            head=next(r for r in json.loads(files[-1])["rows"] if r["before"] is None)
            files[head["slot"]]="corrupt"
            await app.reload()
            await open_log("Updated message 169.")
            assert requests[-1][0]["event_base"]=="0"
            await app.evaluate("loadEarlier()")
            assert requests[-1][1]["data"]["reused_events"]>0
            stale=age_older(2)
            await app.reload()
            await open_log("Updated message 169.")
            async with asyncio.timeout(5):
                while files[stale]:await asyncio.sleep(.05)
            assert requests[-1][1]["data"]["reused_events"]>0
            await app.evaluate("loadEarlier()")
            assert requests[-1][0]["event_base"]=="0"
            # While the task drawer is open the live window advances. A
            # subsequent offline visit must see the rename and newest head.
            await app.locator("#switcher").click()
            stamp=next(r["time"] for r in json.loads(files[-1])["rows"] if r["before"] is None)
            names=folder.parent/"session_index.jsonl"
            names.write_text(json.dumps({"id":"00000000-0000-4000-8000-000000001111",
                                         "thread_name":"外部改名"})+"\n")
            await app.evaluate("readHistory()")
            await expect(saved_task).to_contain_text("外部改名")
            assert stamp==next(r["time"] for r in json.loads(files[-1])["rows"] if r["before"] is None)
            with log.open("a") as out:
                for i in (170,171):print(message(i),file=out)
            await app.evaluate("readHistory()")
            await expect(app.locator("#messages")).to_contain_text("Cached message 171.")
            await saved_task.click()
            # Preserve the whole label, including an emoji across the old cut.
            renamed="外部改名"+"月"*115+"🚲重点"
            with names.open("a") as out:
                print(json.dumps({"id":"00000000-0000-4000-8000-000000001111","thread_name":renamed}),file=out)
            await app.evaluate("readHistory()")
            await expect(app.locator("#sessionTitle")).to_have_text(renamed)
            async def cold_reader(count):
                nonlocal offline
                offline=True
                await app.reload()
                await app.locator("#switcher").click()
                await saved_task.filter(has_text=renamed).click()
                await expect(app.locator("#sessionTitle")).to_have_text(renamed)
                more=app.locator("#earlier")
                latest=f"Cached message {count-1}."
                await expect(app.locator("#messages")).to_contain_text(latest)
                async with asyncio.timeout(6):
                    while await more.is_visible():
                        before=await app.locator("#previous .msg").count()
                        await app.locator("#scroll").evaluate("e=>e.scrollTop=0")
                        await app.wait_for_function("n=>document.querySelectorAll('#previous .msg').length>n",arg=before)
                await expect(more).to_be_hidden()
                reader=await app.locator("#scroll").inner_text()
                ids=list(map(int,re.findall(r"message (\d+)\.",reader)))
                assert ids==list(range(count)),(count,len(ids),ids[:2],ids[-2:])
                offline=False
                await app.reload()
                await open_log(latest)
            await cold_reader(172)
            await app.evaluate("loadEarlier()")
            assert requests[-1][0]["event_base"]=="0"
            async with asyncio.timeout(5):
                while len(json.loads(files[-1])["rows"])!=2:await asyncio.sleep(.05)
            # Cold starts leave several displaced slices. Reading just one
            # earlier page must still leave the oldest messages reachable.
            async def wait_for_page():
                version=requests[-1][1]["data"]["event_version"]
                async with asyncio.timeout(5):
                    while not any(r["version"]==version for r in json.loads(files[-1])["rows"]):
                        await asyncio.sleep(.05)
            for start in (172,202,232):
                await app.reload()
                with log.open("a") as out:
                    for i in range(start,start+30):print(message(i),file=out)
                await open_log(f"Cached message {start+29}.")
                await wait_for_page()
            await app.reload()
            await open_log("Cached message 261.")
            await app.evaluate("loadEarlier()")
            assert requests[-1][0]["event_base"]=="0"
            await wait_for_page()
            await cold_reader(262)
            assert requests[-1][1]["data"]["reused_events"]>0
            await app.evaluate("loadEarlier()")
            # A whole new window displaces the previous head. Reading across
            # the gap must bring back the original prefix after a cold start.
            count=262+await app.evaluate("snapshot.events.length")+1
            with log.open("a") as out:
                for i in range(262,count):print(message(i),file=out)
            await app.evaluate("readHistory()")
            await expect(app.locator("#messages")).to_contain_text(f"Cached message {count-1}.")
            async with asyncio.timeout(6):
                while True:
                    rows=json.loads(files[-1])["rows"]
                    if any(r.get("before") and "Cached message 262." in files[r["slot"]] for r in rows):
                        break
                    await asyncio.sleep(.05)
            await cold_reader(count)
            # The current task belongs in view even before the live index
            # arrives. Rotate while the read-only drawer is still visible.
            await app.wait_for_function("()=>!refreshing&&!scopeRequest")
            scope_gate=asyncio.Event()
            try:
                await app.locator("#switcher").tap()
                await expect(saved_task).to_have_attribute("aria-current","true")
                row_y=(await saved_task.bounding_box())["y"]
                await app.set_viewport_size({"width":640,"height":180})
                await expect(saved_task).to_be_in_viewport(ratio=.98)
                await app.locator("#close").tap()
                await app.locator("#switcher").tap()
                await expect(saved_task).to_be_in_viewport(ratio=.98)
                await app.set_viewport_size(portrait)
                scope_gate.set()
                await expect(app.locator("#dialogBody .caption > span")).to_have_text(re.compile(r"^\d+$"))
                assert abs((await saved_task.bounding_box())["y"]-row_y)<=1
                await app.locator("#close").tap()
            finally:
                scope_gate.set()
                scope_gate=None
                await app.set_viewport_size(portrait)
            # Tap a cached row while the drawer is still checking its grant.
            # The composer must not push the same visible reply up on arrival.
            await app.wait_for_function("()=>!refreshing")
            await app.evaluate("select(null)")
            # Stall one background poll. Its outdated reply cannot verify the new choice.
            started,release=list_gate=asyncio.Event(),asyncio.Event()
            await app.evaluate("()=>{refresh()}")
            await asyncio.wait_for(started.wait(),5)
            scope_gate=asyncio.Event()
            try:
                await app.locator("#switcher").click()
                await saved_task.click()
                await app.wait_for_function("()=>!current&&pages.local?.events?.length")
                await expect(app.locator("#footer")).to_be_hidden()
                tail=app.locator("#messages .bubble").last
                top=await tail.evaluate("n=>n.getBoundingClientRect().top")
                scope_gate.set()
                await app.wait_for_function("()=>!!snapshot&&!pages.local")
                assert abs(await tail.evaluate("n=>n.getBoundingClientRect().top")-top)<=1
            finally:
                release.set()
                scope_gate.set()
                scope_gate=None
            # Drop the network while the ordinary task list is already open.
            # Unvisited titles may survive this visit, but never a cold start.
            await text.fill("切换会话前的草稿")
            await app.evaluate("setPin(current,true)")
            await app.locator("#switcher").click()
            await expect(other).to_be_visible()
            # An index failure can precede a failed list poll. The previous
            # titles should survive both the pending request and its failure.
            await app.wait_for_function("()=>drawer?.panel&&!refreshing")
            await app.locator("#close").click()
            started,release=index_gate=asyncio.Event(),asyncio.Event()
            try:
                await app.locator("#switcher").click()
                await asyncio.wait_for(started.wait(),5)
                await expect(other).to_be_visible()
                await expect(saved_task).to_be_visible()
            finally:
                release.set()
            await expect(app.locator("#dialogBody")).to_contain_text("暂时连不上电脑")
            await expect(other).to_be_visible()
            await expect(saved_task).to_be_visible()
            index_gate=None
            await search.fill("task")
            await app.wait_for_function("()=>!refreshing")
            offline=True
            await app.evaluate("refresh()")
            await expect(search).to_have_value("task")
            await expect(other).not_to_contain_text("需联网")
            assert "Another task" not in files[-1]
            await search.fill("")
            await expect(app.locator("#dialogBody .entry").first).to_have_attribute("data-session",session)
            await expect(saved_task.locator(".pinMark")).to_be_visible()
            # A list can announce a reply before its body arrives. Jump to
            # the last available message without acknowledging that reply.
            await app.evaluate("""()=>{
                $("scroll").scrollTop-=400;
                taskReplies.observe([{...current,reply_at:Date.now(),reply_ref:"newer"}]);
            }""")
            await app.wait_for_function("()=>!pages.following")
            await expect(saved_task.locator(".taskUnread")).to_be_visible()
            await saved_task.click()
            await app.wait_for_function("()=>pages.following")
            assert await app.evaluate("taskReplies.unread(threadKey(current))")
            await expect(text).to_have_value("切换会话前的草稿")
            await expect(send).to_be_disabled()
            reads=len(requests)
            await app.locator("#scroll").evaluate("e=>e.scrollTop=0")
            await expect(app.locator("#previous .msg").first).to_be_visible()
            assert len(requests)==reads
            await app.locator("#switcher").click()
            await search.fill("Another")
            await other.click()
            await expect(app.locator("#modal")).to_be_hidden()
            await expect(app.locator("#sessionTitle")).to_have_text("Another task")
            await expect(app.locator("#messages")).to_have_text("联网后可查看消息")
            await expect(app.locator("#footer")).to_be_hidden()
            await expect(app.locator("#previous")).to_be_empty()
            assert len(requests)==reads and "Another task" not in files[-1]
            # Reconnect with the drawer open. Keep the filter and resolve
            # only the selected task, without a second tap or a draft send.
            await app.locator("#switcher").click()
            await search.fill("Another")
            offline=False
            await app.evaluate("refresh()")
            await expect(other).not_to_contain_text("需联网")
            await expect(search).to_have_value("Another")
            await expect(app.locator("#messages")).to_contain_text("Another task")
            await app.locator("#close").click()
            await expect(text).to_have_value("")
            # Only the selected reader lost its route. The authorized cached
            # page stays visible and read-only even on an immediate failure.
            await app.locator("#switcher").click()
            await app.wait_for_function("""id=>[...$("dialogBody").querySelectorAll(".entry")]
                .some(b=>b.dataset.session===id&&!b.task.local)""",arg=session)
            read_error="OFFLINE"
            try:
                await saved_task.click()
                await app.wait_for_function("()=>online&&pages.local&&!!watchError")
                await expect(app.locator("#messages")).to_contain_text(f"Cached message {count-1}.")
                await expect(send).to_be_disabled()
            finally:
                read_error=None
            await app.evaluate("refresh()")
            await app.wait_for_function("()=>!!snapshot&&!pages.local")
            await expect(text).to_have_value("切换会话前的草稿")
            await app.locator("#switcher").click()
            # Restart while the first read still awaits the phone cache.
            # Only the new route should send a transcript request.
            reads=len(requests)
            await other.evaluate("row=>{row.click();changeRoute({...target})}")
            await expect(app.locator("#messages")).to_contain_text("Another task")
            await app.wait_for_function("()=>!!snapshot&&!pages.local&&!refreshing")
            assert len(requests)==reads+1
            offline=True
            await app.evaluate("refresh()")
            await app.locator("#switcher").click()
            await saved_task.click()
            await expect(app.locator("#messages")).to_contain_text(f"Cached message {count-1}.")
            await expect(app.locator("#footer")).to_be_hidden()
            # A new reply displaces one message from the cached window.
            # Its old first row must remain visible exactly once.
            displaced=await app.locator("#messages .msg .bubble").first.inner_text()
            # A local selection is independent of the draft and stays put
            # while the roster reconnects. No write controls until a live read.
            message_menu=app.locator("#messages .messageMore").last
            # Tap the side nearest the floating outline, not a keyboard shortcut.
            await message_menu.tap(position={"x":39,"y":24})
            await app.locator("#choicePanel").get_by_text("选择文本",exact=True).click()
            message_edit=app.locator(".messageEdit")
            await expect(message_edit).to_have_value(f"Cached message {count-1}.")
            await message_edit.fill("仅编辑离线摘录")
            with log.open("a") as output:print(message(count),file=output)
            count+=1
            offline=False
            await app.evaluate("refresh()")
            await app.wait_for_function("()=>online&&!pages.local?.checking")
            await expect(message_edit).to_have_value("仅编辑离线摘录")
            await expect(message_edit).to_be_focused()
            await expect(app.locator("#footer")).to_be_hidden()
            await app.locator("#close").press("Enter")
            await app.evaluate("refresh()")
            await expect(app.locator("#messages")).to_contain_text(f"Cached message {count-1}.")
            await expect(app.locator("#scroll")).to_be_focused()
            await expect(app.locator("#scroll").get_by_text(displaced,exact=True)).to_have_count(1)
            await expect(app.locator("#previous").get_by_text(displaced,exact=True)).to_be_visible()
            await expect(text).to_have_value("切换会话前的草稿")
            await expect(send).to_be_enabled()
            assert writes==["create"]
            await app.evaluate("setPin(current,false)")
            # Fill the last slot, then fetch one more real page. Only the
            # affected index block may change. Reopen from disk without RPCs.
            offline=True
            await app.reload()
            await expect(app.locator("#showSessions")).to_be_visible()
            parts=nearly_full_cache(files,pages)
            offline=False
            await app.reload()
            await open_log(f"Cached message {count-1}.")
            async with asyncio.timeout(8):
                while len(json.loads(files[-1]).get("order",[]))!=1024:await asyncio.sleep(.05)
            root=json.loads(files[-1])
            assert root["order"][0]==1023 and len(set(parts)-set(root["parts"]))==1
            await app.evaluate("loadEarlier()")
            async with asyncio.timeout(8):
                while json.loads(files[-1])["order"][0]==1023:await asyncio.sleep(.05)
            assert len(json.loads(files[-1])["order"])==1024
            offline=True
            body_reads.clear()
            await app.reload()
            await expect(app.locator("#emptyTitle")).to_contain_text("1023 个会话")
            await app.locator("#showSessions").click()
            await expect(app.locator("#dialogBody .entry")).to_have_count(60)
            await app.locator("#dialogBody .more").click()
            await expect(app.locator("#dialogBody .entry")).to_have_count(120)
            await search.fill("离线任务 1022")
            await expect(app.locator("#dialogBody .entry")).to_have_count(0)
            assert not body_reads
            await search.fill("离线任务 0000")
            await app.locator("#dialogBody .entry").first.click()
            await expect(app.locator("#messages")).to_contain_text("Cached message 169.")
            await app.locator("#switcher").click()
            await expect(app.locator("#modal .quotaRing")).to_have_accessible_name(re.compile("^Claude Code"))
            assert body_reads==[0]
            offline=False
            await app.reload()
            await open_log(f"Cached message {count-1}.")
            # Turning storage off clears all pages and survives a cold start.
            fail_clear=True
            await toggle("关闭并清空","重试清空")
            assert files and json.loads(stored[None,-1])==[]
            # Simulate a process exit after the preference write, before
            # deletion succeeds. Old messages must not be mounted on restart.
            await app.reload()
            await open_log(f"Cached message {count-1}.")
            assert not json.loads(files[-1]).get("rows")
            fail_clear=False
            await toggle("重试清空","开启离线阅读")
            assert not files and not stored
            offline=True
            await app.reload()
            await expect(app.locator("#emptyTitle")).to_have_text("离线阅读已关闭")
            await app.evaluate("refresh()")
            await expect(app.locator("#emptyBody")).to_contain_text(await app.evaluate("computers.title()"))
            offline=False
            # Disabled storage can still be clearing when the first list arrives.
            startup_clear=asyncio.Event()
            try:
                await app.reload()
                await open_log(f"Cached message {count-1}.")
                assert await app.evaluate('historyCache.tasks().some(row=>row.title==="Another task")')
            finally:
                startup_clear.set()
                startup_clear=None
            await app.wait_for_function("()=>!pending.size&&!refreshing")
            assert not files and "event_base" not in requests[-1][0]
            await open_file("final revision")
            assert not stored
            await toggle("开启离线阅读","关闭并清空")
            await open_file("final revision")
            async with asyncio.timeout(6):
                while not json.loads(files.get(-1,'{"rows":[]}'))["rows"] or (None,-1) not in stored:
                    await asyncio.sleep(.05)
            # The handset deadline also covers a reader opened while online.
            # A fast phone clock alone must not invalidate a responding host.
            await b.call("grant",peer,"--machine","--seconds","600","--write","--files")
            await app.reload()
            await open_log(f"Cached message {count-1}.")
            await text.fill("期限届满前的草稿")
            for disconnected in (True,False):
                await app.evaluate("loadEarlier()")
                await expect(app.locator("#previous .msg").first).to_be_visible()
                if disconnected:
                    offline=True
                    await app.evaluate("refresh({writerCheck:true})")
                await visibility(app,True)
                await app.evaluate("()=>{window.realNow=Date.now;Date.now=()=>realNow()+3600000}")
                await visibility(app,False)
                if not disconnected:
                    await app.wait_for_function("()=>online&&!refreshing&&!observing")
                    await expect(text).to_have_value("期限届满前的草稿")
                    await expect(send).to_be_enabled()
                    offline=True
                    await app.evaluate("refresh({writerCheck:true})")
                await expect(app.locator("#welcomeError")).to_contain_text("离线阅读期限已到")
                for part in ("#sessionTitle","#messages","#previous"):
                    await expect(app.locator(part)).to_be_empty()
                await app.wait_for_function("()=>!pending.size")
                assert not files and json.loads(stored[None,-1])[0]["name"]=="offline.txt"
                await app.evaluate("()=>{Date.now=realNow;delete window.realNow}")
                offline=False
                await app.locator("#savedDevices").click()
                await app.locator(".deviceSelect").click()
                await open_log(f"Cached message {count-1}.")
                await expect(text).to_have_value("期限届满前的草稿")
                assert writes==["create"]
            # A new live task can arrive while the phone is reading a local
            # document. Automatic selection must not close or rebuild it.
            offline=True
            await app.reload()
            await app.locator("#savedFileList").click()
            await app.locator("#copyList .settingsItem").filter(has_text="offline.txt").click()
            await expect(app.locator("#fileBody pre")).to_contain_text("final revision")
            document=await app.locator("#fileBody pre").element_handle()
            # A drawer can be deeper than the bounded visit cache. These
            # are real unvisited logs, none should enter the saved pages.
            for i in range(121):
                meta=dict(cwd=str(b.project),id=f"93000000-0000-4000-8000-{i:012d}")
                (folder/f"batch-{i}.jsonl").write_text(json.dumps(dict(type="session_meta",payload=meta))+"\n"+
                    message(0).replace("Cached message 0.",f"Batch record {i:03d}")+"\n")
            await b.call("create","--resume","log-missing","--id","index-batch")
            live=(await b.call("new"))["session"]
            offline=False
            await app.evaluate("refresh({verifyScope:true})")
            await app.wait_for_function("id=>online&&roster.some(r=>r.session===id)",arg=live)
            assert await document.is_visible()
            await app.locator("#fileClose").click()
            await app.keyboard.press("Escape")
            await app.wait_for_function("id=>current?.session===id",arg=live)
            await app.locator("#switcher").click()
            # An old result outside page one is still the selected task
            # while the reopened drawer waits for its grant.
            await expect(app.locator("#dialogBody .results .log")).to_have_count(60)
            await search.fill("外部改名")
            await saved_task.click()
            await app.wait_for_function("id=>current?.session===id&&!!snapshot&&!pages.local&&!refreshing&&!scopeRequest",arg=session)
            scope_gate=asyncio.Event()
            try:
                await app.locator("#switcher").tap()
                await expect(saved_task).to_be_in_viewport(ratio=.98)
                await expect(app.locator("#dialogBody .entry").first).to_have_attribute("data-session",live)
            finally:
                scope_gate.set()
                scope_gate=None
            await app.wait_for_function("()=>drawer?.panel")
            await expect(saved_task).to_have_count(1)
            await search.fill("Batch record")
            batch=app.locator("#dialogBody .entry").filter(has_text="Batch record")
            # Rechecking a denied third page must also recover the cleared prefix.
            denied_offset=120
            more=app.locator("#dialogBody .more")
            for depth in (60,120):
                await expect(batch).to_have_count(depth)
                await more.click()
            await expect(more).to_have_text("重试")
            await expect(batch).to_have_count(0)
            denied_offset=None
            await more.press("Enter")
            await expect(batch).to_have_count(121)
            first_page=await batch.evaluate_all("rows=>rows.slice(0,60).map(b=>b.task)")
            await search.focus()
            marker=await batch.nth(79).evaluate("b=>{b.scrollIntoView({block:'center'});return b.dataset.session}")
            reading=app.locator(f'#dialogBody .entry[data-session="{marker}"]')
            await app.wait_for_function("()=>!refreshing")
            # The drawer's first quota reading may arrive after the list fails.
            ring=await app.evaluate_handle("""()=>{
              const call=rpc;
              let finish;
              rpc=(op,args)=>op==="quota"?new Promise(resolve=>{finish=resolve}):call(op,args);
              try{quota.reset();quota.sync();}finally{rpc=call;}
              return finish;
            }""")
            offline=True
            await app.evaluate("refresh()")
            await app.wait_for_function("()=>drawer?.local")
            await expect(search).to_be_focused()
            await expect(reading).to_be_in_viewport()
            await expect(batch).to_have_count(121)
            assert await batch.evaluate_all("rows=>rows.every(b=>b.task.local&&!b.task.actions)")
            await expect(batch.first).to_contain_text("仅标题")
            # Neither wait for the old ring nor start new reads while offline.
            before=offline_quota_reads
            await app.locator("#modal .quotaRing").click()
            await expect(app.locator(".quotaList")).to_have_text("暂时连不上电脑")
            await ring.evaluate('finish=>finish({status:"ok",windows:[{label:"周额度",remaining:38}]})')
            await ring.dispose()
            await expect(app.locator(".quotaList")).to_contain_text("剩余 38%")
            await expect(app.locator(".quotaList")).to_contain_text("上次读取")
            assert offline_quota_reads==before
            await app.locator("#dialogBack").click()
            await expect(batch).to_have_count(121)
            # Drop the list again before the returning index has any cursor.
            await app.wait_for_function("()=>!refreshing")
            started,release=index_gate=asyncio.Event(),asyncio.Event()
            try:
                offline=False
                await app.evaluate("refresh()")
                await asyncio.wait_for(started.wait(),5)
                await app.wait_for_function("()=>drawer?.panel&&!drawer.local&&!refreshing")
                await expect(reading).to_be_in_viewport()
                # The activity poll may refresh page one before the full
                # index returns, evicting a different set of stored titles.
                await app.evaluate("""rows=>{
                    const active={...rows[0],session:"log-active",thread_ref:"active",title:"另页执行",desktop_running:true};
                    trackDesktop({items:rows,next:60,desktop_tasks:[active]},++activityRead);
                }""",first_page)
                offline=True
                await app.evaluate("refresh()")
                await app.wait_for_function("()=>drawer?.local")
                await expect(batch).to_have_count(121)
                await expect(reading).to_be_in_viewport()
                # A running log can be shown even when it is outside page one.
                await search.fill("另页执行")
                await expect(app.locator('#dialogBody .entry[data-session="log-active"]')).to_be_visible()
                # A merged task follows its log's pin and search ID.
                # A different project's log supplies neither.
                log_row=first_page[0]
                await app.evaluate("""row=>{
                    historyCache.titles([{...row,session:"task-sample",managed:true,state:"idle",pinned:false}]);
                    historyCache.titles([{...row,pinned:true},{...row,session:"log-other",project:"/other",pinned:false}]);
                }""",log_row)
                await search.fill("log-other")
                await expect(batch).to_have_count(0)
                await search.fill(log_row["session"])
                await expect(batch).to_have_attribute("data-session","task-sample")
                await expect(batch.locator(".pinMark")).to_be_visible()
            finally:
                release.set()
                index_gate=None
            await app.locator("#close").click()
            # Closing the drawer to read a task must not truncate its previous pages.
            await app.locator("#switcher").click()
            await search.fill("Batch record")
            for depth in (60,120):
                await expect(batch).to_have_count(depth)
                await more.click()
            await expect(batch).to_have_count(121)
            await app.locator("#close").click()
            await b.call("close",live)
            # A live stream may still be waiting on the host. A reload
            # would strand its native callback in the old document.
            await app.wait_for_function("()=>!pending.size&&!refreshing",timeout=15000)
            # An older client could save the same managed task twice, before
            # and after its first native thread ID. Keep the separate log.
            book=json.loads(files[-1])
            logged=next(r for r in book["rows"] if r["session"]==session and r["before"] is None)
            task=dict(logged,session="task-first",slot=1022,origin="managed",next=None)
            blank=dict(task,slot=1023,version="0:"+"0"*64)
            del blank["thread"]
            files[1022]=files[logged["slot"]]
            files[1023]=json.dumps(dict(version=blank["version"],events=[]))
            # The two managed copies have identical names and times. Their
            # source label must not repeat the task list's short code.
            other_task=dict(task,session="task-second",slot=1021)
            files[1021]=files[1022]
            book["rows"].extend([blank,task,other_task])
            files[-1]=json.dumps(book)
            # Read the original log from local storage during revocation.
            # No stale transcript or controls survive the first verified denial.
            await app.reload()
            await app.locator("#switcher").click()
            managed=app.locator('#dialogBody .entry[data-session="task-first"]')
            await expect(managed).to_have_count(1)
            assert await managed.evaluate("b=>b.task.thread_ref")==task["thread"]
            assert await managed.evaluate("b=>b.task.source==='受管会话'&&b.title.split('#first').length===2")
            await saved_task.click()
            await expect(app.locator("#messages")).to_contain_text(f"Cached message {count-1}.")
            await message_menu.press("Enter")
            await app.locator("#choicePanel").get_by_text("分享",exact=True).click()
            await expect(app.locator(".sharePreview")).to_have_text(f"Cached message {count-1}.")
            await b.call("revoke",peer)
            offline=False
            await app.evaluate("refresh({verifyScope:true})")
            await expect(app.locator("#welcome")).to_be_visible()
            await expect(app.locator(".sharePreview")).to_have_count(0)
            await expect(app.locator("#messages")).to_be_empty()
            async with asyncio.timeout(6):
                while files:await asyncio.sleep(.05)
            # Opening a saved copy from the device manager is a real cache
            # access even when no computer is currently connected.
            retained=json.loads(stored[None,-1])
            for entry in retained:entry["used"]=0
            stored[None,-1]=json.dumps(retained)
            await app.locator("#savedDevices").click()
            await app.locator(".deviceEdit").first.click()
            await app.get_by_role("button",name="离线文件",exact=True).click()
            await expect(app.locator("#copyList")).to_contain_text(computer)
            await app.locator("#dialogBody .settingsItem").filter(has_text="offline.txt").click()
            await expect(app.locator("#fileBody pre")).to_contain_text("final revision")
            await expect(app.locator("#fileBody .fileInfo")).to_contain_text(computer)
            async with asyncio.timeout(6):
                while not json.loads(stored[None,-1])[0]["used"]:await asyncio.sleep(.05)
            assert json.loads(stored[None,-1])[0]["name"]=="offline.txt"
            # Authorization removed the chat pages, not received files.
            # A cold start with only files must still show the home panel.
            offline=fail_copies=True
            await app.reload()
            await expect(app.locator("#savedFileList")).to_be_visible()
            await expect(app.locator("#messages")).to_be_empty()
            await expect(app.locator("#emptyTitle")).to_have_text("暂时无法读取离线文件")
            await app.locator("#savedFileList").click()
            fail_copies=False
            await app.get_by_role("button",name="重新读取",exact=True).click()
            await expect(app.locator("#dialogBody")).to_contain_text("offline.txt")
            # In contrast to losing a chat grant, an interrupted explicit
            # forget must finish both local deletions after a process restart.
            files[-1]=json.dumps(dict(clear=True,includeFiles=True))
            await app.reload()
            async with asyncio.timeout(6):
                while files or stored:await asyncio.sleep(.05)
            await expect(app.locator("#savedFileList")).to_be_hidden()
            assert not errors,errors
            print("PASS UI28")
        finally:
            await browser.close()
            await asyncio.to_thread(phone.native,{"action":"disconnect"})


async def directory_return(page,project):
    """Both clients must recover a deep row without replaying unchanged pages."""
    # Cross the cache budget without making every CI run create 6000 files.
    await page.evaluate("""()=>{
      const cache=directoryCache(),options={sort:"name"},all=new Map();
      for(let i=0;i<6000;i++){
        const name="item "+i;
        all.set(name,{name});
        if(!(all.size%500))cache.put("root",options,{items:[...all.values()],next:name,listing_revision:"v1"});
      }
      cache.put("child",options,{items:[...all.values()].slice(0,500)});
      const saved=cache.get("root",options);
      if(!saved?.next||saved.next!==saved.items.at(-1).name||saved.items.length>4500)
        throw Error("lost bounded prefix or continuation");
      if(!cache.preview("root",{...options,query:"5999"},all).length)throw Error("lost loaded result");
      cache.put("root",options,{items:[...all.values()],listing_revision:"v2"});
      if(cache.get("root",options))throw Error("retained cursor across revisions");
    }""")
    with tempfile.TemporaryDirectory(prefix="000-",dir=project) as path:
        folder=Path(path)
        for i in range(1008):
            # Jumping to the end measures these wrapped rows for the first time.
            suffix="长目录名"*15 if 490<=i<=499 else ""
            (folder/f"item {i:04}{suffix}").mkdir()
        (folder/"item 0000"/"read.txt").write_text("first file")
        await page.evaluate("p=>fileBrowser({project:p})",str(project))
        await page.locator(f'.fileEntry[title="{folder.name}"]').click()
        scroll=page.locator(".fileScroll")
        target=page.locator('.fileEntry[title="item 1004"]')
        # Two explicit clicks may open the first file. Double-clicking its
        # parent must stop at the folder even when the child is cached.
        first_folder=page.locator('.fileEntry[title="item 0000"]')
        note=page.locator('.fileEntry[title="read.txt"]')
        await first_folder.click()
        await note.click()
        await expect(page.locator("#fileViewer")).to_contain_text("first file")
        await page.keyboard.press("Escape")
        await page.locator("#dialogBack").press("Enter")
        await expect(first_folder).to_be_focused()
        await first_folder.dblclick(delay=90)
        await expect(note).to_be_visible()
        await expect(page.locator("#fileViewer")).to_be_hidden()
        await expect(page.locator("#dialogTitle")).to_be_focused()
        await note.press("Enter")
        await expect(page.locator("#fileViewer")).to_contain_text("first file")
        await page.keyboard.press("Escape")
        await page.locator("#dialogBack").press("Enter")
        # Confirming the unchanged first page must not hide a search hit
        # on page three. A changed listing must retire that provisional hit.
        status=page.locator(".fileStatus")
        search=page.get_by_label("搜索当前目录")
        await expect(status).to_have_text("加载更多")
        await search.fill("1004")
        await expect(target).to_be_visible()
        restore=await page.evaluate_handle("""()=>{
          const send=rpc,announcements=[];
          rpc=(op,args)=>{
            if(op!=="files"||!args.query||args.sort!=="name")return send(op,args);
            // An immediate result should not flash a temporary status below the cached rows.
            announcements.push(document.querySelector(".fileStatus").innerText);
            return Promise.reject(Error("OFFLINE"));
          };
          return ()=>{rpc=send;return announcements;};
        }""")
        try:
            for changed in (False,True):
                if changed:(folder/"item 1004").rename(folder/"item moved")
                await search.press("Escape")
                await expect(status).to_have_text("加载更多")
                await search.fill("1004")
                await expect(status).to_contain_text("重试")
                await expect(target).to_have_count(0 if changed else 1)
            # An empty result in another sort also supersedes the old name.
            await choose_field(page,".fileSearch select","size")
            await expect(status).to_have_text("没有匹配的项目")
            await choose_field(page,".fileSearch select","name")
            await expect(status).to_contain_text("重试")
            await expect(target).to_have_count(0)
        finally:
            announcements=await restore.evaluate("finish=>finish()")
            await restore.dispose()
        assert not any(announcements),announcements
        (folder/"item moved").rename(folder/"item 1004")
        # Scroll to the end without focusing Load More. Removing that button
        # as the final page arrives must not shift the row under the pointer.
        await search.fill("item 0")
        await expect(status).to_have_text("加载更多")
        row,top,caption=await scroll.evaluate("""s=>{
            s.scrollTop=s.scrollHeight;
            s.dispatchEvent(new Event("scroll"));
            const end=[...s.querySelectorAll(".fileEntry")].at(-1);
            return [end.title,end.getBoundingClientRect().top,s.querySelector(".fileStatus").innerText.trim()];
        }""")
        await expect(page.locator('.fileEntry[title="item 0500"]')).to_be_visible()
        after=await page.locator(f'.fileEntry[title="{row}"]').evaluate("b=>b.getBoundingClientRect().top")
        assert abs(top-after)<2 and caption=="加载更多",(row,top,after,caption)
        await search.press("Escape")
        for first in ("0500","1000"):
            await page.locator(".fileStatus button").wait_for()
            await scroll.evaluate("""s=>{
                s.querySelector(".fileStatus button").focus({preventScroll:true});
                s.scrollTop=s.scrollHeight;
            }""")
            await expect(page.locator(f'.fileEntry[title="item {first}"]')).to_be_focused()
        await expect(target).to_be_in_viewport()
        assert await scroll.locator(".fileEntry").count()<60
        inset="row=>row.getBoundingClientRect().top-row.closest('.fileScroll').getBoundingClientRect().top"
        before=await target.evaluate(inset)
        await target.press("Enter")
        await expect(page.locator(".fileStatus")).to_have_text("此目录没有可显示的文件")
        trace=await page.evaluate_handle("""()=>{
          const send=rpc,reads=[];
          let interrupted=0;
          rpc=async(op,args)=>{
            if(op==="files"&&interrupted<2){
              // The second outage ends before its read reports failure.
              if(++interrupted===2)messageFiles.reconnect();
              throw Error("OFFLINE");
            }
            const response=await send(op,args);
            if(op==="files")reads.push([!!response.unchanged,!!response.items]);
            return response;
          };
          return ()=>{rpc=send;return reads;};
        }""")
        try:
            await page.locator("#dialogBack").click()
            retry=page.locator(".fileStatus .readRetry")
            await retry.wait_for(state="attached")
            assert abs(await target.evaluate(inset)-before)<2
            await retry.dispatch_event("reconnect")
            await expect(target).to_be_focused()
            assert abs(await target.evaluate(inset)-before)<2
        finally:
            calls=await trace.evaluate("finish=>finish()")
            await trace.dispose()
        assert calls==[[True,False]],calls
        # A change on page three must invalidate even an unchanged first page.
        await target.press("Enter")
        await expect(page.locator(".fileStatus")).to_have_text("此目录没有可显示的文件")
        (folder/"item 1007").rename(folder/"item 1007-new")
        size=page.viewport_size
        await page.set_viewport_size({"width":850,"height":390})
        await page.locator(".fileTrail button").nth(1).click()
        await expect(target).to_be_focused()
        await expect(target).to_be_in_viewport(ratio=.95)
        await expect(page.locator('.fileEntry[title="item 1007-new"]')).to_be_visible()
        # The keyboard selection cannot pull us back to the third page
        # after we manually scroll up and rotate.
        await target.press("Shift+Tab")
        await scroll.evaluate("s=>s.scrollTop=0")
        await expect(first_folder).to_be_in_viewport()
        await page.set_viewport_size(size)
        await page.evaluate("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))")
        await expect(first_folder).to_be_in_viewport()
        await page.locator("#close").click()


async def capture(page,name):
    if captures:=os.environ.get("CAPTURE_DIR"):
        await page.screenshot(path=Path(captures)/(name+".png"),animations="disabled")
    assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")


@asynccontextmanager
async def paired_views():
    errors = []
    phone = Phone()
    async with async_playwright() as pw:
        browser = await pw.chromium.launch(
            ignore_default_args=["--hide-scrollbars"],
            # The admission runner has no GPU device and a small shared
            # memory mount. Keep Chromium on the software path so the long
            # browser journey does not lose its renderer midway through the
            # file-preview checks.
            args=["--disable-dev-shm-usage", "--disable-gpu", "--renderer-process-limit=2"],
            executable_path=shutil.which("chromium") or shutil.which("google-chrome"))
        async def view(w,h,*,touch=False):
            page = await browser.new_page(viewport={"width":w,"height":h},has_touch=touch)
            page.on("pageerror",lambda e:errors.append(str(e)))
            page.set_default_timeout(14000)
            return page

        try:
            pc, app = await view(1250,820), await view(390,844,touch=True)
            yield pc,app,phone,view
            assert not errors,errors
        finally:
            await browser.close()
            assert (await asyncio.to_thread(phone.native,{"action":"disconnect"}))["ok"]


async def preview_screens(b,link):
    # The format samples only need one writable conversation. Keep both
    # readers on that task and run them in order so they never race a copy.
    async with paired_views() as (pc,app,phone,_):
        browser=pc.context.browser
        await main(lambda host,url:check_acp_history(host,url,browser))
        await main(lambda host,url:check_project_models(host,url,browser))
        await main(lambda host,url:check_late_roster(host,url,browser))
        for revisit in (None,"before","after"):
            await main(lambda host,url:check_lost_close(host,url,browser,revisit=revisit))

        key=(await b.call("new"))["session"]
        target=dict(v=1,to=await b.call("address"),relay=False)
        peer=phone.native(dict(action="identity"))["data"]
        await b.call("grant",peer,"--machine","--persistent","--write","--files")
        device=Device(app)
        async def native(raw):
            request=json.loads(raw)
            action=request["action"]
            if action=="load":return dict(ok=True,data=target)
            if action=="takeTour":return dict(ok=True,data=False)
            if action=="save":return dict(ok=True,data=True)
            local=await device.local(request)
            if local is not None:return local
            if action in ("rpc","identity","disconnect"):
                return await asyncio.to_thread(phone.native,request)
            return dict(ok=False,error="UNSUPPORTED")

        await pc.goto(link)
        await open_phone(app,link,native)
        for page in (pc,app):
            await page.wait_for_function("key=>online&&catalog&&current?.session===key&&!!snapshot",arg=key)
            await expect(page.locator("#text")).to_be_enabled()
        await preview_contract(pc,app,device,capture)
        # Retire outstanding watches before closing the native binding.
        await b.call("revoke",peer)
        await app.evaluate("refresh({verifyScope:true})")
        await expect(app.locator("#welcome")).to_be_visible()
        await app.wait_for_function("()=>!pending.size&&!refreshing")


async def screens(b, link):
    store={}
    async with paired_views() as (pc,app,phone,view):
        folder=b.project/".codex"/"sessions"/"2026"/"01"/"01"
        folder.mkdir(parents=True)
        other_label="second  app/"+b.project.name
        other_project="/example/"+other_label
        for index,cwd in enumerate([str(b.project),other_project]):
            (folder/f"rollout-{index}.jsonl").write_text("\n".join(map(json.dumps,[
                {"type":"session_meta","payload":{"cwd":cwd,"id":f"00000000-0000-4000-8000-00000000000{index}"}},
                {"type":"turn_context","payload":{"model":"obsolete","effort":"low","approvals_reviewer":"user"}},
                {"type":"turn_context","payload":{"model":"gpt-5.5","effort":"high","approvals_reviewer":"auto_review","approval_policy":"on-request"} if index==0 else {"model":"other"}},
                {"timestamp":"2026-01-02T03:04:05Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"text":"Start "+str(index)}]}}
            ]))+"\n")
        # A native Codex observation and two different CLI quota formats, all in the fixture home.
        import datetime
        sample={"timestamp":datetime.datetime.now(datetime.timezone.utc).isoformat(),"type":"event_msg",
                "payload":{"type":"token_count","rate_limits":{"plan_type":"pro",
                "secondary":{"used_percent":57,"window_minutes":10080},
                "credits":{"balance":"22118"},"private":"never return me"}}}
        with (folder/"rollout-0.jsonl").open("a") as log: log.write(json.dumps(sample)+"\n")
        usage=b.project/"bin"/"claude"
        usage.write_text("""#!/usr/bin/env python3
import sys,json,time
req=json.loads(sys.stdin.read())
assert req["type"]=="control_request" and req["request"]=={"subtype":"get_usage","skip_behaviors":True}
limits={key:{"utilization":13,"resets_at":int(time.time())+3600} for key in
        ("five_hour","seven_day","seven_day_opus","seven_day_sonnet","seven_day_oauth_apps","extra_usage")}
print(json.dumps({"type":"control_response","response":{"request_id":req["request_id"],"subtype":"success",
    "response":{"subscription_type":"max","rate_limits_available":True,"rate_limits":limits,
                "behaviors":"never return me"}}}))
""")
        usage.chmod(0o700)
        parent="00000000-0000-4000-8000-000000000000"
        (b.project/"worker.md").write_text("source line")
        # More visible images than simultaneous readers, all with distinct content.
        photos=[]
        for color in range(6):
            data=io.BytesIO()
            # The first photo spans two attachment reads.
            side=260 if color==0 else 2
            Image.new("RGB",(side,side),(color*40,110,180)).save(data,"PNG",compress_level=0)
            photos.append({"type":"input_image","image_url":"data:image/png;base64,"+base64.b64encode(data.getvalue()).decode()})
        worker_id="00000000-0000-4000-8000-000000000002"
        (folder/"worker.jsonl").write_text("\n".join(map(json.dumps,[
            {"type":"session_meta","payload":{"id":worker_id,"cwd":str(b.project),"thread_source":"subagent","agent_path":"/root/test_runner","parent_thread_id":parent,"forked_from_id":parent,"subagent_history_start_ordinal":2}},
            {"type":"session_meta","payload":{"id":parent,"cwd":str(b.project)}},
            {"type":"event_msg","payload":{"type":"task_started","turn_id":"running-child"}},
            {"type":"response_item","payload":{"type":"message","role":"user","content":photos}},
            {"type":"response_item","payload":{"type":"function_call","call_id":"one","name":"read","arguments":"child-only"}},
            {"type":"response_item","payload":{"type":"function_call_output","call_id":"one","output":"child first"}},
            {"type":"response_item","payload":{"type":"function_call","call_id":"two","name":"read","arguments":"second"}},
            {"type":"response_item","payload":{"type":"function_call_output","call_id":"two","output":"child second\n"*100}},
            {"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"text":"Verified by worker [结果](worker.md#L1)"}]}}
        ]))+"\n")
        for i in range(62):
            (folder/f"reporter-{i}.jsonl").write_text("\n".join(map(json.dumps,[
                {"type":"session_meta","payload":{"id":f"31000000-0000-4000-8000-{i:012d}","cwd":str(b.project),
                  "thread_source":"subagent","agent_path":f"/root/test_runner/reporter_inventory_check_{i or 114}","parent_thread_id":worker_id}},
                {"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"text":"Nested result"}]}}
            ]))+"\n")
        async def nested_row(page):
            await page.locator("#agentBranch").click()
            rows=page.locator("#dialogBody .agentRow")
            await page.locator("#dialogBody .more").click()
            await expect(rows).to_have_count(62)
            assert await rows.evaluate_all("""rows=>["4","14","114"].every(n=>{
              const row=rows.find(b=>b.task.title.endsWith("_"+n));
              const tail=row?.querySelector(".splitTitle>span:last-child");
              return tail?.textContent===n&&tail.clientWidth>=tail.scrollWidth-1;
            })""")
            row=rows.nth(12)
            await expect(row).to_contain_text("reporter")
            top=await row.evaluate("""n=>{
              n.scrollIntoView({block:"center"});
              return $("dialogBody").scrollTop;
            }""")
            assert top>0
            return row,top
        # Desktop stays light even if the OS requests dark surfaces.
        await pc.emulate_media(color_scheme="dark")
        # Pasting the complete link in the same tab is a fragment change.
        await pc.goto(link.split("#")[0])
        await expect(pc.locator("#welcomeText")).to_contain_text("重新打开")
        await expect(pc.locator("#shell")).to_be_hidden()
        # History can beat the first list. A live pin may still displace
        # every history row. Search stays available while both settle.
        first_list,opening=asyncio.Event(),asyncio.Event()
        initial=True
        async def late_roster(route):
            op=route.request.post_data_json["op"]
            if op=="about" and initial:
                await opening.wait()
                return await route.fulfill(status=503,body="")
            if op=="list":await first_list.wait()
            await route.continue_()
        await pc.route("**/rpc",late_roster)
        size=pc.viewport_size
        try:
            await pc.set_viewport_size(dict(width=490,height=282))
            await pc.goto(link)
            await expect(pc.locator("#welcomeText")).to_contain_text("正在连接")
            await expect(pc.locator("#welcomeText")).to_be_in_viewport()
            await expect(pc.locator("#shell")).to_be_hidden()
            assert not await pc.evaluate("!!location.hash")
            opening.set()
            retry=pc.get_by_role("button",name="重新连接")
            await expect(retry).to_be_in_viewport(ratio=1)
            await pc.set_viewport_size(size)
            initial=False
            await retry.click()
            await pc.wait_for_function("()=>namesByThread.size>=2")
            await expect(pc.locator("#filter")).to_be_editable()
            await expect(pc.locator("#sessionPane .entry")).to_have_count(0)
        finally:
            opening.set()
            first_list.set()
        await expect(pc.locator("#pair")).to_be_enabled()
        await pc.unroute("**/rpc",late_roster)
        assert await pc.evaluate("!location.hash")
        # Exercise the diff preview while the renderer is still fresh. The
        # remainder of this journey deliberately builds a large roster and
        # many attachment cards, so this pure rendering contract stays
        # independent of accumulated renderer memory.
        assert await pc.evaluate("""()=>{
          const e={kind:"tool",id:"edit",name:"fileChange",status:"done",
            input:JSON.stringify({changes:[{kind:{type:"add"},path:"docs/protocol.md",
              diff:"+## 新增\\n+内容\\n"}]})};
          const view=describeTool(e),box=document.createElement("div");
          box.append(...toolPreview(e,view));
          return [view.title,box.querySelectorAll(".patchPart").length,
            box.querySelector(".patchPart").textContent.includes("+## 新增")];
        }""")==["文件修改",1,True]
        await pc.evaluate("""() => {
            const root=document.createElement('div');
            renderResponse(root, '## Check\\n- **Done**\\n|A|B|\\n|---|---|\\n|one|two|\\n<img src=x>');
            if(!root.querySelector("h3")||!root.querySelector("li strong")||!root.querySelector("td")||root.querySelector("img"))
                throw new Error("unsafe message formatting");
        }""")
        # No live terminal, no implicit grant, no create on preview or typing.
        links=pc.locator("#recent .log")
        await expect(links).to_have_count(2)
        # Names can differ only in repeated spaces. Check the rendered row
        # and native option label without Playwright's whitespace normalization.
        assert other_label in await links.filter(has_text="Start 1").locator("small").inner_text()
        assert await pc.locator("#sideProject").evaluate(
            "(s,path)=>[...s.options].find(o=>o.value===path).label",other_project)==other_label.replace(" ","\u00a0")
        # An attached terminal can move to the selected project, while Codex
        # still indexes its thread under the original directory. Search the
        # real archive cold and keep the live binding as the sole result.
        assert await pc.evaluate("""async ([project,original])=>{
            const saved=roster,log=[...namesByThread.values()].find(r=>r.project===original);
            const moved={...log,updated:undefined,title:"工作终端",session:"terminal",state:"idle",managed:false,project,actions:[]};
            try{
                // A live same-project rename wins while the title index lags.
                roster=[{...moved,project:original,managed:true}];$("filter").value=log.title;
                await sidebar.load();
                if($("sessionPane").querySelector(".entry"))throw Error("stale name reopened a log");
                namesByThread.delete(threadKey(log));
                roster=[moved];$("sideProject").value=project;$("filter").value=log.title;
                await sidebar.load();
                const found=scope=>[...scope.querySelectorAll(".entry")].map(el=>el.dataset.session);
                const rail=found($("sessionPane"));
                namesByThread.delete(threadKey(log));
                const panel=historyPanel(null,null,{project,query:log.title,sort:"recent"});
                modal("会话",panel.root);
                await panel.start();
                const filtered=found(panel.root);
                $("projectFilter").value="";
                await panel.load();
                const period=panel.root.querySelector(".period");
                if(!period||period.textContent.includes("NaN"))throw Error("invalid task grouping date");
                return [rail,filtered,found(panel.root)];
            }finally{
                if($("modal").open)dismiss();
                roster=saved;$("sideProject").value=$("filter").value="";
                await sidebar.load();
            }
        }""",[str(b.project),other_project])==[["terminal"]]*3
        await capture(pc,"empty-session")
        bar=pc.locator("#splitter")
        x=int(await bar.get_attribute("aria-valuenow"))
        await bar.press("ArrowRight")
        await expect(bar).to_have_attribute("aria-valuenow",str(x+16))
        size=pc.viewport_size
        await pc.locator("#settings").click()
        reset=pc.get_by_role("button",name="恢复默认侧栏宽度")
        await expect(reset).to_be_visible()
        await reset.focus()
        await pc.set_viewport_size({"width":390,"height":640})
        await expect(reset).to_be_hidden()
        await expect(pc.locator("#sendKey")).to_be_focused()
        await pc.set_viewport_size(size)
        await expect(reset).to_be_visible()
        await pc.locator("#close").click()
        # The task list and QR can both be ready before the project catalog.
        projects_ready=asyncio.Event()
        async def slow_projects(route):
            if route.request.post_data_json["op"]!="catalog":return await route.continue_()
            response=await route.fetch()
            await asyncio.wait_for(projects_ready.wait(),15)
            await route.fulfill(response=response)
        await pc.route("**/rpc",slow_projects)
        await pc.reload()
        await expect(bar).to_have_attribute("aria-valuenow",str(x+16))
        await bar.dblclick()
        await expect(bar).to_have_attribute("aria-valuenow",str(x))
        await pc.locator("#pair").click()
        # Decode the whole visible code, including in a short desktop window.
        size=pc.viewport_size
        await pc.set_viewport_size({"width":704,"height":318})
        await expect(pc.locator("canvas")).to_be_in_viewport(ratio=1)
        qr=await pc.locator("canvas").screenshot()
        await pc.set_viewport_size(size)
        ticket=json.loads(zxingcpp.read_barcode(Image.open(io.BytesIO(qr))).text)
        token=ticket.pop("token")
        phone.target=ticket
        code=await phone.call("pair_claim",token=token)
        await expect(pc.locator(".digits")).to_have_text(code["code"])
        confirm=pc.get_by_text("确认连接",exact=True)
        await expect(confirm).to_be_disabled()
        await pc.locator("#workspace").check()
        try:
            await expect(pc.locator("#pairScope")).to_have_value("")
            await expect(confirm).to_be_disabled()
        finally:
            projects_ready.set()
        await expect(pc.locator("#pairScope")).to_have_value(str(b.project.resolve()))
        await pc.unroute("**/rpc",slow_projects)
        await pc.locator("#pairScope").select_option(other_project)
        assert other_project in await pc.locator(".digits + p").inner_text()
        await pc.locator("#pairScope").select_option("*")
        # Closing a pending confirmation and starting a second pairing must
        # isolate the tickets, even when the first grant already succeeded.
        granted,release=asyncio.Event(),asyncio.Event()
        async def late_confirmation(route):
            if route.request.post_data_json["op"]!="pair_confirm":return await route.continue_()
            reply=await route.fetch()
            granted.set()
            await release.wait()
            await route.fulfill(response=reply)
        await pc.route("**/rpc",late_confirmation)
        try:
            async with pc.expect_response(lambda r:r.request.method=="POST" and r.request.post_data_json["op"]=="pair_confirm") as response:
                await confirm.click()
                await asyncio.wait_for(granted.wait(),5)
                await expect(pc.locator("#workspace")).to_be_disabled()
                await pc.locator("#close").click()
                await pc.locator("#pair").click()
                await expect(pc.locator("canvas")).to_be_visible()
                release.set()
            assert (await (await response.value).json())["ok"]
            await expect(pc.locator("canvas")).to_be_visible()
        finally:
            release.set()
            await pc.unroute("**/rpc",late_confirmation)
        await pc.locator("#close").click()
        assert (await phone.call("pair_poll",token=token))["approved"]
        readonly = (await phone.call("library"))["items"]
        assert len(readonly)==2 and not any(row["can_fork"] for row in readonly)
        await phone.call("create",harness="codex",fork=readonly[0]["session"],id="deny-fork",error="DENIED")
        await phone.call("create",id="deny",error="DENIED")
        await pc.locator("#settings").click()
        await pc.locator("#devices").click()
        await pc.get_by_text("权限",exact=True).click()
        await expect(pc.locator("#scopeDecide")).to_be_disabled()
        save_scope=pc.get_by_text("保存权限",exact=True)
        await expect(save_scope).to_be_disabled()
        await pc.locator("#fileGrant").check()
        await expect(save_scope).to_be_enabled()
        await pc.locator("#dialogBack").click()
        await pc.locator("#choicePanel").get_by_text("继续编辑",exact=True).click()
        await expect(pc.locator("#fileGrant")).to_be_checked()
        await pc.locator("#fileGrant").uncheck()
        await expect(save_scope).to_be_disabled()
        # Another owner window replaced the grant while this editor was open.
        change_grant="""async()=>{
          const [r]=await rpc("devices");
          await rpc("scope",{peer:r.peer,workspace:r.workspace,if_revision:r.revision});
        }"""
        await pc.evaluate(change_grant)
        await pc.locator("#fileGrant").check()
        # The write conflicts. Losing the subsequent device read must not
        # lose the conflict notice or the affected device on a manual retry.
        async def interrupt_devices(route):
            if route.request.post_data_json["op"]=="devices":return await route.abort()
            await route.continue_()
        await pc.route("**/rpc",interrupt_devices)
        try:
            await save_scope.click()
            retry_devices=pc.locator("#dialogBody").get_by_text("重试",exact=True)
            await expect(retry_devices).to_be_visible()
        finally:
            await pc.unroute("**/rpc",interrupt_devices)
        await retry_devices.click()
        await expect(pc.get_by_text("权限",exact=True)).to_be_focused()
        await expect(pc.locator("#dialogError")).to_contain_text("设备权限已更改")
        await pc.get_by_text("权限",exact=True).click()
        await expect(pc.locator("#fileGrant")).not_to_be_checked()
        await pc.locator("#dialogBack").click()
        await expect(pc.locator("#dialogTitle")).to_have_text("已配对设备")
        await expect(pc.get_by_text("权限",exact=True)).to_be_focused()
        await pc.get_by_text("撤销",exact=True).click()
        await pc.get_by_text("取消",exact=True).click()
        await pc.get_by_text("撤销",exact=True).click()
        await pc.evaluate(change_grant)
        await pc.get_by_text("确认撤销",exact=True).click()
        await expect(pc.locator("#dialogError")).to_contain_text("设备权限已更改")
        await pc.get_by_text("撤销",exact=True).click()
        await pc.get_by_text("确认撤销",exact=True).click()
        await expect(pc.locator("#dialogBody")).to_contain_text("暂无已授权")
        await pc.locator("#pairComputer").click()
        await expect(pc.locator("canvas")).to_be_visible()
        async with pc.expect_response(lambda r:r.request.method=="POST" and r.request.post_data_json["op"]=="pair_cancel"):
            await pc.locator("#dialogBack").click()
        await expect(pc.locator("#dialogTitle")).to_have_text("已配对设备")
        await pc.locator("#close").click()
        await pc.locator("#sideOrder").select_option("title")
        await expect(links.first).to_contain_text("Start 0")
        # First-page failures should offer the same recovery as a later page.
        interrupted={"transcript","tool_detail"}
        held_log,release_log=asyncio.Event(),asyncio.Event()
        async def lose_first_read(route):
            op=route.request.post_data_json["op"]
            if op in interrupted:
                interrupted.remove(op)
                return await route.abort()
            if op=="transcript" and not held_log.is_set():
                held_log.set()
                await release_log.wait()
                return await route.abort()
            await route.continue_()
        await pc.route("**/rpc",lose_first_read)
        # The first selection keeps the welcome frame until the read settles.
        await links.first.evaluate("""link=>{
          link.click();
          if(!document.querySelector("main").inert||!$("footer").hidden)
            throw Error("published empty controls before the first page");
        }""")
        # Resuming while the initial log page is in flight should start a
        # fresh read, without waiting for the suspended request to fail.
        try:
            await pc.locator("#messages").get_by_role("button",name=re.compile("重试")).click()
            await asyncio.wait_for(held_log.wait(),6)
            await visibility(pc,True)
            await visibility(pc,False)
            await expect(pc.locator("#text")).to_be_enabled()
        finally:
            release_log.set()
        await check_web_settings(pc,capture)
        # The command opens a second list over the desktop sidebar.
        await pc.locator("#text").fill("/history")
        await pc.keyboard.press("Enter")
        await pc.keyboard.press("/")
        history_search=pc.locator("#modal input[type=search]")
        await expect(history_search).to_be_focused()
        await history_search.fill("Start 0")
        await expect(pc.locator("#modal .entry")).to_have_count(1)
        await pc.keyboard.press("ArrowDown")
        await expect(pc.locator("#modal .entry")).to_be_focused()
        await pc.keyboard.press("Enter")
        await expect(pc.locator("#text")).to_be_focused()
        await pc.locator("#text").fill("继续原会话")
        assert not await b.call("list")
        await expect(pc.locator("#reviewer option").first).to_have_text("Approve for me · 按需请求")
        await expect(pc.locator("#reviewer")).to_have_value("")
        await expect(pc.locator("#model option").first).to_have_text("gpt-5.5 · high")
        await expect(pc.locator("#model")).to_have_value("")
        # Late model catalogs must not replace the ID rendering with a different visible label.
        await pc.evaluate("""()=>{
          const b=document.createElement("button"), observed={model:"gpt-5.4-mini",effort:"xhigh"};
          const render=rows=>pickers.label(b,rows,{value:""},null,observed);
          render([]);
          const before=b.firstChild;
          for(const name of ["GPT-5.4-Mini","GPT-5.4 Mini"]){
            render([{id:observed.model,name}]);
            if(b.title!=="GPT-5.4 Mini · Extra High"||b.firstChild!==before)throw Error("label changed");
          }
          if(pickers.displayName("gpt-5.4-mini","Custom")!=="Custom")throw Error("lost alias");
          const rows=[{id:"gpt-5.5",is_default:true,default_effort:"medium"}];
          pickers.label(b,rows,{value:""},null,{});
          if(b.title!=="模型未确认")throw Error("catalog mistaken for session settings");
          pickers.label(b,rows,{value:""},null,{model:"gpt-5.5"});
          if(b.title!=="GPT-5.5")throw Error("catalog effort mistaken for an observation");
        }""")
        await pc.locator("#policy").click()
        await expect(pc.locator('#choicePanel [role="radio"]')).to_have_count(3)
        # Shrinking an open menu must keep its keyboard target in sight.
        await pc.keyboard.press("End")
        await pc.set_viewport_size({"width":704,"height":260})
        choice=pc.locator("#choicePanel .fullAccess")
        await expect(choice).to_be_focused()
        await expect(choice).to_be_in_viewport(ratio=1)
        await pc.set_viewport_size(size)
        await pc.keyboard.press("Enter")
        await expect(pc.locator("#dialogBody")).to_contain_text("不再请求批准")
        await pc.locator("#close").click()
        await expect(pc.locator("#reviewer")).to_have_value("")
        await expect(pc.locator("#sessionTitle")).to_have_text("Start 0")
        # Native renames change only the name index. No activity, user message
        # or manual refresh should be needed to replace the open history title.
        names_file=b.project/".codex"/"session_index.jsonl"
        # A different, unopened project enters and leaves an empty search.
        search=pc.locator("#filter")
        await search.fill("另一端改名")
        await expect(pc.locator("#recent")).to_contain_text("没有匹配的会话")
        # An unnamed task can enter and leave a search without a name change.
        # Touch the empty name index to expire the host discovery cache.
        incoming=folder/"new-search-result.jsonl"
        incoming.write_text("\n".join(map(json.dumps,[
            {"type":"session_meta","payload":{"cwd":other_project,"id":"10000000-0000-4000-8000-000000000001"}},
            {"type":"response_item","payload":{"type":"message","role":"user","content":[{"text":"另一端改名计划"}]}}
        ]))+"\n")
        names_file.touch()
        await pc.evaluate("async()=>{nextActivity=0;await refreshDesktop()}")
        await expect(links.filter(has_text="另一端改名计划")).to_have_count(1)
        incoming.unlink()
        names_file.unlink()
        await pc.evaluate("async()=>{nextActivity=0;await refreshDesktop()}")
        await expect(links).to_have_count(0)
        names_file.write_text(json.dumps({"id":"00000000-0000-4000-8000-000000000001",
                                         "thread_name":"另一端改名"})+"\n")
        await pc.evaluate("async()=>{nextActivity=0;await refreshDesktop()}")
        await expect(links.filter(has_text="另一端改名")).to_have_count(1)
        await expect(search).to_be_focused()
        names_file.unlink()
        await pc.evaluate("async()=>{nextActivity=0;await refreshDesktop()}")
        await expect(links).to_have_count(0)
        await search.fill("")
        await expect(links.filter(has_text="Start 1")).to_have_count(1)
        names_file.write_text(json.dumps({"id":"00000000-0000-4000-8000-000000000000",
                                         "thread_name":"CLI 改名","updated_at":"2026-01-02T04:00:00Z"})+"\n")
        await expect(pc.locator("#sessionTitle")).to_have_text("CLI 改名",timeout=12000)
        await expect(links.filter(has_text="CLI 改名")).to_have_count(1)
        await expect(pc.locator("#text")).to_have_value("继续原会话")
        names_file.unlink()
        await expect(pc.locator("#sessionTitle")).to_have_text("Start 0",timeout=12000)
        await expect(links.filter(has_text="Start 0")).to_have_count(1)
        # Two selections in the same input turn. No empty frame, no chance
        # to use the previous task's actions, no draft or cursor replacement.
        await links.filter(has_text="Start 1").evaluate("""other=>{
          const source=document.querySelector("#recent .log.selected");
          const last=$("messages").lastElementChild,editor=$("text");
          const main=editor.closest("main");
          editor.setSelectionRange(1,3);
          // A send awaiting its receipt in a third task must not blank this one.
          busy.add("unrelated");
          try{other.click();}finally{busy.delete("unrelated");}
          if(!main.inert||sessionReady()||!last?.isConnected||editor!==$("text")||$("sessionTitle").textContent!=="Start 0")
            throw Error("blank, mixed, or actionable frame during switch");
          source.click();
          if(main.inert||!last.isConnected||editor!==$("text")||editor.selectionStart!==1||editor.selectionEnd!==3)
            throw Error("cancelled switch replaced the original draft");
          // A route or foreground restart can arrive before the first read.
          other.click();
          restartObservations();
        }""")
        await expect(pc.locator("#sessionTitle")).to_have_text("Start 1")
        await expect(pc.locator("#messages")).to_contain_text("Start 1")
        await links.filter(has_text="Start 0").click()
        await expect(pc.locator("#text")).to_have_value("继续原会话")
        # The native app can archive and unarchive while this tab owns a draft.
        live_log=folder/"rollout-0.jsonl"
        frozen=b.project/".codex"/"archived_sessions"/live_log.name
        frozen.parent.mkdir(exist_ok=True)
        live_log.rename(frozen)
        await expect(pc.get_by_text("请在 Codex 中取消归档",exact=False).first).to_be_visible(timeout=12000)
        await expect(links.filter(has_text="Start 0")).to_contain_text("已归档")
        await expect(pc.locator("#send")).to_be_disabled()
        frozen.rename(live_log)
        await expect(pc.locator("#send")).to_be_enabled(timeout=12000)
        await expect(links.filter(has_text="Start 0")).not_to_contain_text("已归档")
        await expect(pc.locator("#text")).to_have_value("继续原会话")
        await expect(pc.locator("#sessionMeta")).to_contain_text(str(b.project))
        await expect(pc.locator("#live")).to_be_hidden()
        await expect(pc.locator("#messages time")).to_have_count(1)
        await expect(pc.locator("header #agentToggle .taskSpinner")).to_be_visible()
        await pc.locator("#agentToggle").click()
        await expect(pc.locator("#agents")).to_contain_text("运行中")
        await pc.wait_for_function("()=>$('agents').getBoundingClientRect().right===innerWidth && $('agents').clientHeight===innerHeight")
        await capture(pc,"child-sidebar")
        # A sibling update while pressing the child must not swallow the click.
        worker=pc.locator("#agentRows .agentRow").filter(has_text="test_runner")
        await check_child_foreground(pc,worker)
        await worker.evaluate("""row=>row.addEventListener("pointerdown",()=>{
          agentRows($("agentRows"),childPage,childView,()=>subagents(true));
        },{once:true})""")
        await worker.click()
        await expect(pc.locator(".agentWork")).to_contain_text("Verified by worker")
        reader=pc.locator("#agentDialog")
        await expect(reader.locator(".fileCard img")).to_have_count(len(photos))
        await expect(reader.locator(".msg .copyAnswer")).to_have_count(1)
        await expect(reader.locator(".steps")).to_have_count(1)
        # A reader opened before a resize must track the new conversation width.
        await pc.set_viewport_size(dict(size,width=size["width"]+240))
        await pc.wait_for_function("()=>$('agentDialog').clientWidth>=$('scroll').clientWidth-48")
        await pc.set_viewport_size(size)
        await reader.locator(".steps>summary").click()
        # Opening the summary must not build every hidden command body.
        await expect(reader.locator(".record .toolRecord")).to_have_count(0)
        await reader.locator(".record>summary").first.click()
        record=reader.get_by_text("查看工具记录",exact=True).first
        await record.press("Enter")
        await pc.locator("#modal").get_by_role("button",name="重试").click()
        await expect(pc.locator("#modal .source")).to_contain_text("child-only")
        await expect(pc.locator("#dialogError")).to_be_empty()
        await pc.set_viewport_size({"width":704,"height":260})
        await pc.keyboard.press("Escape")
        await expect(reader).to_be_visible()
        await expect(record).to_be_focused()
        await expect(record).to_be_in_viewport(ratio=0.95)
        await pc.set_viewport_size(size)
        await capture(pc,"child-agent")
        nested,top=await nested_row(pc)
        await nested.press("Enter")
        await expect(reader.get_by_text("Nested result",exact=True)).to_be_visible()
        await expect(reader.locator(".fileLink")).to_be_hidden()
        await pc.keyboard.press("Escape")
        await expect(nested).to_be_focused()
        assert await pc.evaluate("$('dialogBody').scrollTop")==top
        await pc.keyboard.press("Escape")
        await expect(reader.locator(".steps[open] .record[open]")).to_be_visible()
        # Fail the explicit open, after the optional card read has settled.
        await expect(reader.locator(".replyFile .fileExcerpt").first).to_be_visible()
        interrupted.add("file_chunk")
        await reader.locator(".fileLink").click()
        await pc.locator("#fileViewer").get_by_role("button",name="重试").click()
        await pc.unroute("**/rpc",lose_first_read)
        await pc.locator("#fileViewer").get_by_text("引用路径",exact=True).click()
        await expect(reader).to_be_hidden()
        await expect(pc.locator("#agents")).to_be_hidden()
        await expect(pc.locator("#text")).to_have_value("继续原会话 @worker.md ")
        await expect(pc.locator("#text")).to_be_focused()
        await pc.locator("#text").fill("继续原会话")
        await pc.locator("#agentToggle").click()
        await worker.press("Enter")
        await expect(pc.locator("#agentMessages")).to_be_focused()
        # A menu item is detached before copying. Its failure belongs to the
        # originating child, even when another reader has since opened.
        await pc.evaluate("""()=>{
          Object.defineProperty(navigator,"clipboard",{value:null,configurable:true});
          document.execCommand=()=>false;
        }""")
        await reader.locator(".messageMore").first.click()
        await pc.locator("#choicePanel").get_by_text("复制",exact=True).click()
        await expect(reader.locator("#agentError")).to_contain_text("剪贴板")
        retry_copy=reader.locator(".copyAnswer").first
        await retry_copy.press("Enter")
        await expect(retry_copy).to_be_focused()
        await expect(pc.locator("#banner")).to_be_empty()
        await pc.evaluate("""()=>{
          Object.defineProperty(navigator,"clipboard",{configurable:true,value:{
            writeText:()=>new Promise((ok,no)=>window.rejectCopy=no)
          }});
        }""")
        await reader.locator(".copyAnswer").first.click()
        await pc.locator("#agentClose").click()
        await expect(reader).to_be_hidden()
        # The text center can fall inside the previous close tap's guard
        # with narrow fallback fonts. Reopen from the leading end of the row.
        await worker.click(position={"x":24,"y":24})
        await expect(reader).to_be_visible()
        await pc.evaluate("""()=>{
          delete navigator.clipboard;delete document.execCommand;
          window.rejectCopy();delete window.rejectCopy;
        }""")
        await expect(reader.locator("#agentError")).to_be_empty()
        await expect(pc.locator("#banner")).to_be_empty()
        await pc.set_viewport_size({"width":960,"height":540})
        await pc.keyboard.press("Escape")
        await expect(reader).to_be_hidden()
        await expect(pc.locator("#agents .agentRow")).to_be_focused()
        await expect(pc.locator("#agents .agentRow")).to_be_in_viewport(ratio=1)
        await pc.keyboard.press("Escape")
        await expect(pc.locator("#agentToggle")).to_be_focused()
        await check_tool_expand(pc)
        await check_spawn_return(pc)
        # Closing computer files after a resize must leave a visible keyboard target.
        await pc.locator("#computerFiles").press("Enter")
        await pc.set_viewport_size({"width":704,"height":260})
        await expect(pc.locator("#switcher")).to_be_visible()
        await pc.keyboard.press("Escape")
        await expect(pc.locator("#switcher")).to_be_focused()
        await pc.set_viewport_size({"width":1250,"height":820})
        await expect(pc.locator("#text")).to_have_value("继续原会话")
        # Holding Enter to open the menu must not activate its first action.
        await pc.locator("#commands").focus()
        await hold_key(pc,"Enter")
        await expect(pc.locator("#choicePanel")).to_contain_text("新建分支")
        await check_surface(pc,"#choicePanel")
        await capture(pc,"title-menu")
        await expect(pc.locator("#choicePanel .actionRow").first).to_contain_text("置顶")
        await pc.keyboard.press("p")
        await expect(pc.locator("#roster .pinMark")).to_have_count(1)
        await expect(pc.locator("#recent .log").filter(has_text="Start 0")).to_have_count(0)
        await expect(pc.locator("#count")).to_be_hidden()
        await pc.locator("#commands").click()
        await pc.locator("#choicePanel").get_by_text("取消置顶",exact=True).click()
        await expect(pc.locator("#roster .pinMark")).to_have_count(0)
        await expect(links).to_have_count(2)
        await check_composer(pc)
        await capture(pc,"history-draft")
        # A compact transition must leave real hit targets, not just visible styles.
        await bar.press("End")
        for width,height in [(900,341),(900,240),(1250,820)]:
            await pc.set_viewport_size({"width":width,"height":height})
            await expect(pc.locator("aside")).to_be_visible(visible=height>340)
            for selector in ("#attach","#policy","#modelPicker","#send"):
                await expect(pc.locator(selector)).to_be_in_viewport(ratio=1)
            await check_model_labels(pc)
        await bar.press("Enter")
        await expect(pc.locator("#text")).to_have_value("继续原会话")
        # A selected log has a separate watch from both the roster and the
        # history index. Its own read must recover before resuming a draft.
        log_offline=True
        async def interrupt_log(route):
            if log_offline and route.request.post_data_json["op"]=="watch":return await route.abort()
            await route.continue_()
        await pc.route("**/rpc",interrupt_log)
        try:
            await pc.wait_for_function("()=>observing!==version")
            await pc.evaluate("refreshDesktop()")
            await expect(pc.locator("#live")).to_have_text("同步中")
            await expect(pc.locator("#pair")).to_be_enabled()
            await expect(pc.locator("#text")).to_have_value("继续原会话")
            async with hold_disabled(pc,pc.locator("#send")):
                log_offline=False
                await pc.evaluate("refreshDesktop()")
        finally:
            await pc.unroute("**/rpc",interrupt_log)
        await expect(pc.locator("#send")).to_be_enabled()
        await expect(pc.locator("#text")).to_have_value("继续原会话")
        lockfile=b.project/".codex"/"thread-writer-locks"/(parent+".lock")
        lockfile.parent.mkdir(exist_ok=True)
        async def occupied(page,label):
            with lockfile.open("a") as lock:
                fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
                await page.evaluate("refreshDesktop()")
                await expect(page.locator("#writerNotice")).to_be_visible()
                await expect(page.locator("#forkWriter")).to_be_visible()
                await expect(page.locator("#send")).to_be_disabled()
                await expect(page.locator("#text")).to_be_enabled()
                await expect(page.locator("#writerMessage")).to_contain_text("未检测到执行")
                # Fast successive notices must not cover retry or branch.
                assert await page.evaluate("""()=>{
                  flash("已复制",$("shell"));
                  const tip=flash(errors.CODEX_MODELS_FAILED);
                  try{
                    return document.querySelectorAll("body>.toast,#shell>.toast").length===1&&
                      tip.getBoundingClientRect().bottom<=$("writerNotice").getBoundingClientRect().top;
                  }finally{tip.remove();}
                }""")
                await capture(page,label+"-occupied")
                if label=="phone":
                    original=page.viewport_size
                    await page.set_viewport_size({"width":568,"height":274})
                    for action in ("#retryWriter","#forkWriter","#text","#send"):
                        await expect(page.locator(action)).to_be_in_viewport(ratio=1)
                    await page.set_viewport_size(original)
                await page.locator("#retryWriter").click()
                await expect(page.locator("#writerMessage")).to_contain_text("仍被占用")
                await expect(page.locator("#send")).to_be_disabled()
                if label=="desktop":
                    # A late manual probe must not undo a newer list outage.
                    paused,resume=asyncio.Event(),asyncio.Event()
                    async def slow_check(route):
                        op=route.request.post_data_json["op"]
                        if op=="list" and paused.is_set():return await route.abort()
                        if op=="transcript":
                            result=await route.fetch()
                            paused.set()
                            await resume.wait()
                            return await route.fulfill(response=result)
                        await route.continue_()
                    await page.route("**/rpc",slow_check)
                    try:
                        await page.locator("#retryWriter").click()
                        await asyncio.wait_for(paused.wait(),6)
                        await page.evaluate("refresh()")
                        await expect(page.locator("#live")).to_have_text("离线")
                        resume.set()
                        await page.wait_for_function("()=>!checkingWriter")
                        await expect(page.locator("#live")).to_have_text("离线")
                    finally:
                        resume.set()
                        await page.unroute("**/rpc",slow_check)
                    await page.evaluate("refresh()")
            # Only the lock changed. No log write, file deletion or retry click.
            await expect(page.locator("#writerNotice")).to_be_hidden(timeout=9000)
        await occupied(pc,"desktop")
        await pc.locator("#policy").click()
        await pc.locator("#choicePanel .choiceRow").filter(has_text="由我审批").click()
        await pc.get_by_text("下一轮使用",exact=True).click()
        await expect(pc.locator("#reviewer")).to_have_value("user")
        # The same lock is ambiguous while our resume is in flight. A log
        # update can beat the roster. Native refusal settles that ambiguity.
        gate=b.project/"hold-resume"
        gate.touch()
        try:
            await pc.locator("#send").click()
            async with asyncio.timeout(8):
                while not (b.project/"resume-started").exists():await asyncio.sleep(.02)
            with lockfile.open("a") as lock:
                fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
                await pc.evaluate("refreshDesktop()")
                await pc.wait_for_function("()=>snapshot.writer_busy")
                await expect(pc.locator("#writerNotice")).to_be_hidden()
                await pc.evaluate("refresh()")
                opening,=await b.call("list")
                assert opening["state"]=="active" and not opening.get("readonly_reason")
                assert not {"send","steer","interrupt","close"}.intersection(opening["actions"])
                assert not (await b.call("history",opening["session"]))["active_turn"]
                await expect(pc.locator("#draftError")).to_be_hidden()
                await expect(pc.locator("#writerNotice")).to_be_hidden()
                gate.unlink()
                await expect(pc.locator("#writerNotice")).to_be_visible()
                await expect(pc.locator("#text")).to_have_value("继续原会话")
                assert (await b.call("list"))[0]["readonly_reason"]=="WRITER_BUSY"
                await pc.evaluate("refresh({writerCheck:true})")
                await expect(pc.locator("#reviewer")).to_have_value("user")
                await expect(pc.locator("#send")).to_be_disabled()
                # Keep the external lock through retry. A background watch
                # may otherwise remove the button before the click lands.
                await b.call("close",opening["session"])
                await pc.locator("#retryWriter").click()
                await expect(pc.locator("#writerMessage")).to_contain_text("仍被占用")
        finally:
            gate.unlink(missing_ok=True)
        await expect(pc.locator("#writerNotice")).to_be_hidden(timeout=9000)
        await expect(pc.locator("#text")).to_have_value("继续原会话")
        await expect(pc.locator("#receipt")).to_contain_text("消息未发送")
        await expect(pc.locator("#reviewer")).to_have_value("user")
        await expect(pc.locator("#send")).to_be_enabled()
        assert not await b.call("list")
        await pc.locator("#filter").fill("Start 1")
        await expect(links).to_have_count(1)
        await pc.keyboard.press("ArrowDown")
        await expect(links.first).to_be_focused()
        await pc.keyboard.press("Enter")
        await expect(pc.locator("#draftError")).to_contain_text("目录")
        await expect(pc.locator("#scroll")).to_be_focused()
        await expect(pc.locator("#sessionFacts")).to_have_count(0)
        await expect(pc.locator("#modelPicker")).to_have_text("other")
        await expect(pc.locator("#modelPicker")).to_be_disabled()
        await capture(pc,"history-error")
        await expect(pc.locator("#send")).to_be_disabled()
        await expect(pc.locator("#pair")).to_be_enabled()
        await pc.locator("#filter").fill("")
        await expect(links).to_have_count(2)
        await links.first.press("Enter")
        await expect(pc.locator("#text")).to_have_value("继续原会话")
        await expect(pc.locator("#text")).to_be_focused()
        # A draft can outlive its one-shot choice. The host still uses automatic review.
        await expect(pc.locator("#reviewer")).to_have_value("")
        await expect(pc.locator("#draftError")).to_contain_text("由我审批")
        await expect(pc.locator("#send")).to_be_disabled()
        await pc.keyboard.press("Enter")
        await pc.locator("#policy").click()
        keep=pc.locator("#choicePanel button").filter(has_text="沿用当前权限")
        await expect(keep).to_contain_text("Approve for me")
        await keep.click()
        await expect(pc.locator("#send")).to_be_enabled()
        await expect(pc.locator("#text")).to_have_value("继续原会话")
        # System colors remove the usual border color and focus shadow.
        for scheme in ("light","dark"):
            await pc.emulate_media(forced_colors="active",color_scheme=scheme)
            # A decoded black mark can still disappear against a black button.
            mark=await links.first.locator(".badge.codex").screenshot()
            low,high=Image.open(io.BytesIO(mark)).convert("L").getextrema()
            assert high>low
            for field in ("#filter","#text"):
                await pc.locator(field).focus()
                assert await pc.locator(field).evaluate("e=>parseFloat(getComputedStyle(e).outlineWidth)>0"),field
        await pc.emulate_media(forced_colors="none",color_scheme="light")
        assert not await b.call("list")
        # Leaving a log while resume is pending must not strand its progress text.
        release_denial=asyncio.Event()
        async def deny_resume(route):
            if route.request.post_data_json["op"]!="create":return await route.continue_()
            await release_denial.wait()
            await route.fulfill(json={"ok":False,"error":"DENIED"})
        await pc.route("**/rpc",deny_resume)
        try:
            await pc.locator("#send").click()
            await expect(pc.locator("#outgoing .bubble")).to_have_text("继续原会话")
            await links.filter(has_text="Start 1").click()
        finally:
            release_denial.set()
        await pc.wait_for_function("()=>!busy.size")
        await pc.unroute("**/rpc",deny_resume)
        await expect(pc.locator("#draftError")).to_contain_text("目录")
        await links.filter(has_text="Start 0").click()
        await expect(pc.locator("#draftError")).to_contain_text("没有权限")
        await expect(pc.locator("#receipt")).to_be_empty()
        await expect(pc.locator("#text")).to_have_value("继续原会话")
        # Drop a real create receipt. A status lookup must not send the draft.
        sent,bind,queried=[],[],[]
        resume=asyncio.Event()
        async def observe_send(route):
            req=route.request.post_data_json
            if req["op"]=="create" and not bind:
                bind.append(req["id"])
                await resume.wait()
                await route.fetch()
                return await route.abort()
            if req["op"]=="status":
                queried.append(req["id"])
                if sent:
                    result={"state":"accepted"} if req["id"]==sent[0]["id"] else {"state":"rejected","detail":"BUSY"}
                    return await route.fulfill(json={"ok":True,"data":result})
            if req["op"]=="send":
                sent.append(req)
                if len(sent)==1:return await route.abort()
                if len(sent)==3:return await route.fulfill(content_type="application/json",body='{"ok":')
                await route.fulfill(json={"ok":True,"data":{"state":"rejected","detail":"BUSY"}})
            else: await route.continue_()
        await pc.route("**/rpc",observe_send)
        try:
            await pc.locator("#send").click()
            await expect(pc.locator("#outgoing .bubble")).to_have_text("继续原会话")
            await expect(pc.locator("#text")).to_have_value("")
            await expect(pc.locator("#send")).to_be_disabled()
        finally:
            resume.set()
        await pc.locator("#receipt").get_by_text("查询状态").click()
        await expect(pc.locator("#outgoing")).to_be_hidden()
        await expect(pc.locator("#text")).to_have_value("继续原会话")
        await expect(pc.locator("#receipt")).to_contain_text("消息尚未发送")
        assert queried==bind and not sent
        # Lose the send response too. An unrelated draft must start clean
        # even before the user reconciles the earlier operation.
        await pc.locator("#policy").click()
        await pc.locator("#choicePanel .fullAccess").click()
        await pc.get_by_text("下一轮使用",exact=True).click()
        async def attach_note(name):
            await pc.locator("#attach").click()
            async with pc.expect_file_chooser() as choose:
                await pc.get_by_text("添加图片或文件",exact=True).click()
            await (await choose.value).set_files({"name":name,"mimeType":"text/plain","buffer":b"once"})
            await expect(pc.locator("#attachments .chip")).to_contain_text(name)
        await check_file_drop(pc)
        await attach_note("one.txt")
        await pc.locator("#text").fill("只用一次")
        await pc.locator("#send").click()
        await expect(pc.locator("#receipt")).to_contain_text("查询状态")
        await expect(pc.locator("#text")).to_be_focused()
        await expect(pc.locator("#attachments .chip")).to_have_count(0)
        await pc.locator("#text").fill("继续原会话")
        await pc.locator("#send").click()
        await expect(pc.locator("#receipt")).to_contain_text("上次发送时会话正忙，消息未发送")
        await pc.locator("#receipt").get_by_text("查询状态").click()
        await pc.locator("#dialogBody").get_by_text("查询状态").click()
        await expect(pc.locator("#dialogBody")).to_contain_text("引擎已接收")
        await pc.locator("#close").click()
        resumed,=await b.call("list")
        first,second=sent
        assert first["permission"]=="full_access" and first["attachments"] and queried[-1]==first["id"]
        assert not {"reviewer","permission","model","effort","attachments"}.intersection(second),sent
        assert second["session"]==resumed["session"] and second["text"]=="继续原会话"
        await expect(pc.locator("#text")).to_have_value("继续原会话")
        # Even without text, the next attachment is a separate draft. A late
        # rejection cannot silently combine it with a previous instruction.
        await attach_note("previous.txt")
        await pc.locator("#send").click()
        await expect(pc.locator("#receipt")).to_contain_text("查询状态")
        await pc.locator("#attach").click()
        async with pc.expect_file_chooser() as choose:
            await pc.get_by_text("添加图片或文件",exact=True).click()
        # Reconcile while the system file chooser still owns the next attachment.
        await pc.locator("#receipt").get_by_text("查询状态").click()
        await expect(pc.locator("#receipt")).to_contain_text("上次发送时会话正忙，消息未发送")
        await expect(pc.locator("#receipt")).to_contain_text("原消息的 1 个附件未保留")
        local_draft=b.project/"next.txt"
        local_draft.write_text("next")
        await (await choose.value).set_files(str(local_draft))
        await expect(pc.locator("#text")).to_have_value("")
        await expect(pc.locator("#attachments .chip")).to_contain_text("next.txt")
        await pc.locator("#receipt").get_by_text("查看未发送的消息").click()
        await expect(pc.locator("#modal .bubble")).to_have_text("继续原会话")
        await pc.locator("#close").click()
        # Export the bytes just viewed, even after the original disappears.
        await pc.get_by_label("预览 next.txt").click()
        await expect(pc.locator("#fileBody pre")).to_have_text("next")
        local_draft.unlink()
        async with pc.expect_download() as ticket:
            await pc.locator("#fileViewer .primary").click()
        assert (await (await ticket.value).path()).read_bytes()==b"next"
        await pc.locator("#fileClose").click()
        await pc.get_by_label("预览 next.txt").click()
        await expect(pc.locator("#fileBody")).to_contain_text("无法读取附件「next.txt」，请重新选择")
        await pc.locator("#fileClose").click()
        await pc.get_by_role("button",name="移除 next.txt").press("Enter")
        await expect(pc.locator("#text")).to_be_focused()
        assert len(sent)==3 and queried[-1]==sent[2]["id"]
        await pc.unroute("**/rpc",observe_send)
        await pc.locator("#text").fill("继续原会话")
        release_close=asyncio.Event()
        @asynccontextmanager
        async def held_rejection(text):
            entered,release=asyncio.Event(),asyncio.Event()
            async def reject(route):
                if route.request.post_data_json["op"]!="send":return await route.fallback()
                entered.set()
                await release.wait()
                await route.fulfill(json={"ok":True,"data":{"state":"rejected","detail":"BUSY"}})
            await pc.route("**/rpc",reject)
            try:
                await pc.locator("#text").fill(text)
                await pc.locator("#send").click()
                await asyncio.wait_for(entered.wait(),5)
                yield
            finally:
                release.set()
                await pc.wait_for_function("()=>!busy.size")
                await pc.unroute("**/rpc",reject)
        async def disconnect(select_binding):
            # The managed close is created by the native fixture while this
            # browser is focused on the history row. Refresh once so the
            # Bridge binding is visible before opening its command menu.
            await pc.evaluate("void refresh({afterMutation:true})")
            await expect(pc.locator("#roster .entry")).to_contain_text("Bridge")
            if select_binding:
                await pc.locator("#roster .entry").click()
                await pc.locator("#receipt").get_by_text("查询状态").click()
                await pc.locator("#dialogBody").get_by_text("查询状态").click()
                await expect(pc.locator("#dialogBody")).to_contain_text("消息尚未发送")
                await expect(pc.locator("#dialogBody")).to_contain_text("原消息的 1 个附件未保留")
                await pc.locator("#close").click()
                await expect(pc.locator("#text")).to_have_value("继续原会话")
                async with held_rejection("断开前被拒的消息"):
                    await pc.locator("#text").fill("继续原会话")
                await expect(pc.locator("#receipt")).to_contain_text("查看未发送的消息")
            await pc.locator("#commands").click()
            await pc.locator("#choicePanel").get_by_text("断开 Bridge 连接",exact=True).click()
            await pc.get_by_role("button",name="确认断开").click()
            latest="继续原会话"
            if select_binding:
                # While Close waits, return to the same binding, update its draft
                # and start an unrelated task form. Both edits must survive.
                try:
                    await pc.locator("#close").click()
                    await links.filter(has_text="Start 1").click()
                    await pc.locator("#roster .entry").click()
                    latest="返回后修改的草稿"
                    await pc.locator("#text").fill(latest)
                    await expect(pc.locator("#send")).to_be_disabled()
                    await pc.locator("#commands").click()
                    await expect(pc.locator("#choicePanel .actionRow span")).to_have_text(["复制","会话详情"])
                    await pc.keyboard.press("Escape")
                    await pc.locator("#new").click()
                    await pc.locator("#prompt").fill("新任务草稿")
                finally:
                    release_close.set()
            await expect(pc.locator("#roster .entry")).to_have_count(0)
            await expect(pc.locator("#count")).to_be_hidden()
            await expect(pc.locator("#recent .log.selected")).to_contain_text("Start 0")
            if select_binding:
                await expect(pc.locator("#prompt")).to_have_value("新任务草稿")
                await pc.locator("#close").click()
                await pc.get_by_role("button",name="放弃修改并退出").click()
                await expect(pc.locator("#modal")).to_be_hidden()
                await pc.locator("#receipt").get_by_text("查看未发送的消息").click()
                await expect(pc.locator("#dialogBody .bubble")).to_have_text("断开前被拒的消息")
                await pc.locator("#close").click()
            await expect(pc.locator("#text")).to_have_value(latest)
            await expect(pc.locator("#send")).to_be_enabled()
            # An old resume receipt must not send later drafts back to the closed binding.
            await pc.locator("#text").fill("断开后继续编辑")
            await links.filter(has_text="Start 1").click()
            await expect(pc.locator("#draftError")).to_contain_text("目录")
            await links.filter(has_text="Start 0").click()
            await expect(pc.locator("#text")).to_have_value("断开后继续编辑")
            await pc.locator("#text").fill("继续原会话")
            assert not await b.call("list")
        await disconnect(False)
        # The binding hides the log before create returns. Switching tasks
        # cancels dispatch. Checking a lost receipt must recover the text there.
        bound,release_binding=asyncio.Event(),asyncio.Event()
        resumed_ops=[]
        async def delay_binding(route):
            req=route.request.post_data_json
            if req["op"]=="send":resumed_ops.append(req["id"])
            if req["op"]=="close":await release_close.wait()
            if req["op"]!="create":return await route.continue_()
            await route.fetch()
            bound.set()
            await release_binding.wait()
            await route.abort()
        await pc.route("**/rpc",delay_binding)
        try:
            await attach_note("resume.txt")
            await pc.locator("#send").click()
            await asyncio.wait_for(bound.wait(),10)
            await links.filter(has_text="Start 1").click()
        finally:
            release_binding.set()
        await pc.wait_for_function("()=>!busy.size")
        await pc.evaluate("refresh()")
        await disconnect(True)
        await pc.unroute("**/rpc",delay_binding)
        assert not resumed_ops
        # A failed startup is final for this request, with the original draft intact.
        (b.project/"startup").write_text("missing")
        events=[]
        async def startup(route):
            body=route.request.post_data_json
            if body["op"] in ("models","send","status") or body["op"]=="catalog" and not body.get("scope_only"):
                events.append(body["op"])
            await route.continue_()
        await pc.locator("#new").click()
        await expect(pc.locator("#harness")).to_have_value("codex")
        await pc.locator("#prompt").fill("首次启动草稿")
        await pc.route("**/rpc",startup)
        await pc.locator("#startTask").click()
        await expect(pc.locator("#receipt")).to_contain_text("没有返回会话 ID")
        await expect(pc.locator("#receipt button")).to_have_count(0)
        await expect(pc.locator("#text")).to_have_value("首次启动草稿")
        assert events==["send"],events
        # An empty list allows an in-place retry without sending or polling the CLI.
        for retry in ("#modelPicker","#refresh","#roster .entry"):
            events.clear()
            (b.project/"bad-model-page").touch()
            await pc.evaluate("models(current.session,version)")
            (b.project/"bad-model-page").unlink()
            await pc.evaluate("refresh()")
            await expect(pc.locator("#modelPicker")).to_be_enabled()
            assert events==["models"],events
            if retry=="#refresh":
                await pc.locator("#settings").click()
            await pc.locator(retry).click()
            if retry=="#modelPicker":
                await expect(pc.locator("#choicePanel")).to_be_visible()
                await pc.keyboard.press("Escape")
            await expect(pc.locator("#model option").nth(1)).to_have_count(1)
            await expect(pc.locator("#modelPicker")).to_be_enabled()
            await expect(pc.locator("#model")).to_have_value("")
            await expect(pc.locator("#text")).to_have_value("首次启动草稿")
            assert events==["models","models"],events
        await pc.unroute("**/rpc",startup)
        await capture(pc,"startup-rejected")
        # The same UI must not invite a blind retry when a side effect is possible.
        await pc.evaluate("""()=>{
          const r=attempts.get(current.session);
          record(r,{state:'unknown',detail:'DISPATCH_RESTARTED'});
          receipt();
        }""")
        await expect(pc.locator("#receipt")).to_contain_text("重启")
        await pc.locator("#receipt").get_by_text("查询状态").click()
        await expect(pc.locator("#receipt")).to_contain_text("没有返回会话 ID")
        assert (b.project/"opened").read_text().splitlines()==["missing"]
        session=await pc.evaluate("current.session")
        # Another tab closed the binding. Its receipt cannot choose a new
        # destination. Preserve rejected texts on both sides of the close.
        async with held_rejection("先拒绝的消息"):
            await pc.locator("#text").fill("稍后拒绝的消息")
        async with held_rejection("稍后拒绝的消息"):
            await pc.locator("#text").fill("首次启动草稿")
            await b.call("close",session)
            await pc.evaluate("refresh()")
            await expect(pc.locator("#roster .entry")).to_have_count(0)
        await pc.get_by_role("button",name="查看已断开任务的草稿").click()
        saved=["先拒绝的消息","首次启动草稿","稍后拒绝的消息"]
        while saved:
            await expect(pc.locator("#dialogBody .bubble")).to_have_text(saved)
            await expect(pc.locator("#dialogBody").get_by_role("button",name="复制消息").first).to_be_visible()
            await pc.get_by_role("button",name="丢弃草稿").first.click()
            await pc.get_by_role("button",name="确认丢弃").click()
            saved.pop(0)
        await expect(pc.locator("#taskCheck")).to_be_hidden()
        assert not await pc.evaluate("key=>drafts.has(key)",session)
        await expect(pc.locator("#dialogBody")).to_be_empty()
        # Same catalog contract as a Windows machine. Missing tools should never
        # discard the prompt or prevent selecting another installed harness.
        saved_default=dict(harness="codex",model="retired",effort="high")
        async def retired(route):
            # Both lightweight reads and a fresh engine discovery must see
            # the same saved value, even after the model has been retired.
            if route.request.post_data_json["op"]!="catalog":
                return await route.continue_()
            payload=await (await route.fetch()).json()
            payload["data"]["defaults"]=saved_default
            await route.fulfill(json=payload)
        await pc.route("**/rpc",retired)
        await pc.locator("#new").click()
        await expect(pc.locator("#dialogBody")).to_contain_text("retired")
        await expect(pc.locator("#startTask")).to_be_disabled()
        await check_editor_reconnect(pc)
        retry_models=pc.get_by_role("button",name="重新检测",exact=True)
        await expect(retry_models).to_be_visible()
        # Clearing the warning can put Create at the exact same coordinates.
        # Keep both taps in one event loop turn, independent of CI load.
        await pc.get_by_role("button",name="使用引擎默认值",exact=True).evaluate("""reset=>{
          const tap=target=>target.dispatchEvent(new MouseEvent("click",{detail:1,clientX:200,clientY:140,cancelable:true}));
          reset.focus();tap(reset);
          if($("startTask").disabled||tap($("startTask")))throw Error("repeat activated Create");
        }""")
        await expect(pc.locator("#taskPicker")).to_be_focused()
        await expect(pc.locator("#startTask")).to_be_enabled()
        await expect(retry_models).not_to_be_visible()
        await pc.locator("#close").click()
        # The model still exists but its old effort no longer does. Reselect
        # that same model without switching away or dropping the model itself.
        saved_default.update(harness="claude",model="haiku")
        await pc.locator("#settings").click()
        await pc.locator("#defaults").click()
        await expect(pc.locator("#startTask")).to_be_disabled()
        await pc.unroute("**/rpc",retired)
        # Reconnecting restores discovery, not a stale default's eligibility to save.
        assert await pc.evaluate("""()=>{
          const retry=document.querySelector(".installHint button"),save=$("startTask");
          try{
            online=false;controls();
            if(!retry.disabled||!save.disabled)return false;
            online=true;controls();
            return !retry.disabled&&save.disabled;
          }finally{online=true;controls();}
        }""")
        await pc.locator("#taskPicker").click()
        await pc.locator('[data-model="haiku"]').click()
        await expect(pc.locator("#taskModel")).to_have_value("haiku")
        await expect(pc.locator("#taskEffort")).to_have_value("")
        assert await pc.evaluate("""()=>{
          try{online=false;controls();return $("startTask").disabled;}
          finally{online=true;controls();}
        }""")
        await expect(pc.locator("#startTask")).to_be_enabled()
        await pc.locator("#close").click()
        await pc.get_by_role("button",name="放弃修改并退出").click()
        await pc.evaluate("""()=>{
          catalog.defaults={harness:"codex"};
          // A catalog default can differ from the model configured for the project.
          catalog.harnesses.codex.find(m=>m.id==="gpt-5.5").is_default=true;
          catalog.harnesses.codex.push({id:"single",efforts:["high"]});
          about.windows=true;
          catalog.installations={
            codex:{status:"incomplete",selected:null,sources:["desktop"]},
            claude:{status:"found",selected:"native",sources:["native"]}};
          catalogAt=performance.now();
        }""")
        await pc.locator("#new").click()
        await pc.locator("#prompt").fill("保留草稿")
        await expect(pc.locator(".installHint")).to_contain_text("桌面应用")
        await expect(pc.locator("#startTask")).to_be_disabled()
        await expect(pc.locator("#harness")).to_be_visible()
        await pc.locator("#harness").select_option("claude")
        await expect(pc.locator("#startTask")).to_be_enabled()
        await check_editor_reconnect(pc)
        await expect(pc.locator("#prompt")).to_have_value("保留草稿")
        await pc.locator("#harness").select_option("codex")
        await expect(pc.locator("#taskPicker")).to_have_attribute("title","引擎默认")
        await pc.locator("#taskPicker").click()
        await expect(pc.locator("#effortRange")).to_have_count(0)
        await pc.locator('[data-model="gpt-5.5"]').click()
        await expect(pc.locator("#taskPicker")).to_have_attribute("title","GPT-5.5")
        await expect(pc.locator("#taskEffort")).to_have_value("")
        await expect(pc.locator(".rangeHint")).to_contain_text("模型默认强度 · Medium")
        await pc.locator("#effortRange").press("End")
        await pc.get_by_role("button",name="恢复默认强度 · Medium").click()
        await expect(pc.locator("#taskPicker")).to_have_attribute("title","GPT-5.5")
        await expect(pc.locator("#taskEffort")).to_have_value("")
        await pc.locator("#taskPicker").click()
        await pc.locator(".pickerModel").click()
        await pc.locator('[data-model="single"]').click()
        await expect(pc.locator("#taskEffort")).to_have_value("")
        await pc.get_by_role("radio",name="High",exact=True).click()
        await expect(pc.locator("#taskEffort")).to_have_value("high")
        await pc.locator("#taskPicker").click()
        await pc.locator(".pickerModel").click()
        await pc.locator('[data-model="gpt-5.5"]').click()
        await pc.locator("#effortRange").press("End")
        await pc.keyboard.press("Escape")
        missing=True
        check_failed=False
        rejection="BAD_EFFORT"
        delayed_creates=[]
        async def refreshed(route):
            request=route.request.post_data_json
            if request["op"]=="create" and rejection in ("CODEX_MODELS_TIMEOUT","PROJECT_UNAVAILABLE"):
                delayed_creates.append(request["id"])
                return await route.fulfill(json={"ok":True,"data":{"state":"unknown","detail":"TIMEOUT"}})
            if request["op"]=="create" or request["op"]=="status" and request["id"] in delayed_creates:
                return await route.fulfill(json={"ok":True,"data":{"state":"rejected","detail":rejection}})
            if request["op"]!="catalog" or request.get("scope_only"):
                return await route.continue_()
            if check_failed:
                return await route.fulfill(status=503,body="")
            result=await route.fetch()
            body=await result.json()
            # Installation is confirmed before the probe can list any models.
            body["data"]["installations"]={"codex":dict(status="found",selected="npm",sources=["npm"]),
                                           "claude":dict(status="found",selected="native",sources=["native"]),
                                           "antigravity":dict(status="not_found",sources=[])}
            if missing:
                body["data"]["harnesses"]["codex"]=[]
            await route.fulfill(response=result,json=body)
        await pc.route("**/rpc",refreshed)
        # Inspect synchronously before a fast host can reply.
        await retry_models.evaluate("""button=>{
          button.focus();button.click();
          if($("prompt").matches(":disabled")||!$("startTask").disabled||
              !document.querySelector(".taskLoading")?.textContent.includes("正在重新检测"))
            throw Error("Cannot continue drafting during a model retry");
        }""")
        await expect(pc.locator(".defaultWarning")).to_contain_text("gpt-5.5")
        await expect(retry_models).to_be_focused()
        await expect(pc.locator(".installHint")).to_contain_text("未读到 Codex 模型列表")
        await expect(pc.locator("#startTask")).to_be_disabled()
        missing=False
        await retry_models.click()
        await expect(pc.locator(".installHint")).to_contain_text("npm")
        await expect(pc.locator("#taskModel")).to_have_value("gpt-5.5")
        await expect(pc.locator("#taskEffort")).to_have_value("xhigh")
        await expect(pc.locator("#startTask")).to_be_enabled()
        await expect(retry_models).not_to_be_visible()
        long_draft="保留草稿\n"*45
        await pc.locator("#prompt").fill(long_draft)
        await pc.locator("#prompt").evaluate("e=>{e.setSelectionRange(25,29);e.scrollTop=112}")
        await pc.locator("#startTask").click()
        await expect(pc.locator("#dialogError")).to_contain_text("不支持此推理强度")
        await expect(pc.locator("#startTask")).to_be_disabled()
        await expect(retry_models).to_be_enabled()
        await expect(retry_models).to_be_focused()
        await expect(pc.locator("#prompt")).to_have_value(long_draft)
        assert await pc.locator("#prompt").evaluate("e=>e.scrollTop===112&&e.selectionStart===25&&e.selectionEnd===29")
        # A rejection belongs to the engine and selection that caused it.
        await pc.locator("#harness").select_option("claude")
        await expect(pc.locator("#dialogError")).to_be_empty()
        await expect(retry_models).not_to_be_visible()
        await pc.locator("#harness").select_option("codex")
        await expect(pc.locator("#dialogError")).to_contain_text("不支持此推理强度")
        await expect(pc.locator("#startTask")).to_be_disabled()
        await expect(retry_models).to_be_enabled()
        await pc.locator("#taskPicker").click()
        await pc.locator("#effortRange").press("Home")
        await pc.keyboard.press("Escape")
        await expect(pc.locator("#dialogError")).to_be_empty()
        await expect(pc.locator("#startTask")).to_be_enabled()
        await expect(retry_models).not_to_be_visible()
        await pc.locator("#taskPicker").click()
        await pc.locator("#effortRange").press("End")
        await pc.keyboard.press("Escape")
        await expect(pc.locator("#startTask")).to_be_disabled()
        await retry_models.click()
        await expect(pc.locator("#startTask")).to_be_enabled()
        # A rejection learned from a later receipt uses the same recovery UI.
        rejection="CODEX_MODELS_TIMEOUT"
        await pc.locator("#startTask").click()
        await pc.locator("#dialogBody").get_by_text("查询状态",exact=True).click()
        await expect(pc.locator("#dialogError")).to_contain_text("读取 Codex 模型列表超时")
        assert len(delayed_creates)==1
        await expect(retry_models).to_be_focused()
        # The CLI disappeared after discovery. Only a fresh catalog can
        # retire this engine's failure, even when switching away and back.
        await retry_models.click()
        await expect(pc.locator("#dialogError")).to_be_empty()
        await expect(retry_models).not_to_be_visible()
        rejection="PROJECT_UNAVAILABLE"
        # Recheck replaces the old retry control before the catalog returns.
        await expect(pc.locator("#startTask")).to_be_enabled()
        await pc.locator("#startTask").press("Enter")
        await pc.locator("#dialogBody").get_by_text("查询状态",exact=True).press("Enter")
        await expect(pc.locator("#taskProject")).to_be_focused()
        await expect(pc.locator("#taskProject")).to_have_attribute("aria-errormessage","dialogError")
        await pc.locator("#taskProject").select_option(index=0)
        await expect(pc.locator("#dialogError")).to_be_empty()
        rejection="HARNESS_DESKTOP_ONLY"
        await pc.locator("#startTask").press("Enter")
        await expect(pc.locator(".installHint")).to_contain_text("没有找到可用的 Codex CLI")
        await expect(pc.locator("#startTask")).to_be_disabled()
        await pc.locator("#harness").select_option("antigravity")
        await expect(pc.locator(".installHint")).to_contain_text("也可切换到 Claude Code。")
        await pc.locator("#harness").select_option("claude")
        await expect(pc.locator("#modal")).not_to_contain_text("Codex CLI")
        await expect(pc.locator("#startTask")).to_be_enabled()
        await pc.locator("#harness").select_option("codex")
        await expect(pc.locator("#startTask")).to_be_disabled()
        # A failed recheck must not present the old installation error as a new result.
        check_failed=True
        await retry_models.press("Enter")
        await expect(pc.locator(".installHint [role=alert]")).to_contain_text("完整响应")
        await expect(pc.locator(".installHint")).not_to_contain_text("没有找到")
        await expect(pc.locator("#startTask")).to_be_disabled()
        await expect(retry_models).to_be_focused()
        check_failed=False
        await retry_models.click()
        await expect(pc.locator(".installHint")).not_to_contain_text("完整响应")
        await expect(pc.locator("#startTask")).to_be_enabled()
        await expect(pc.locator("#prompt")).to_have_value(long_draft)
        await expect(pc.locator("#taskEffort")).to_have_value("xhigh")
        await pc.unroute("**/rpc",refreshed)
        await pc.locator("#close").click()
        await pc.get_by_role("button",name="放弃修改并退出").click()
        scan_ready,wsl_ready,release_scan=asyncio.Event(),asyncio.Event(),asyncio.Event()
        release_wsl=asyncio.Event()
        cli_path="C:/Users/Example/npm/node_modules/@openai/codex/bin/codex.exe"
        scans=[]
        async def engine_check(route):
            op=route.request.post_data_json["op"]
            if op=="about":
                response=await route.fetch()
                body=await response.json()
                body["data"]["windows"]=True
                return await route.fulfill(response=response,json=body)
            if op in ("engine_check","check_wsl"):
                scans.append(op)
            if op=="engine_check":
                scan_ready.set()
                await release_scan.wait()
                data={"codex":dict(status="found",selected="npm",sources=["npm","desktop"],
                                   path=cli_path)}
            elif op=="check_wsl":
                wsl_ready.set()
                await release_wsl.wait()
                data={"items":[dict(distribution="Ubuntu",harnesses=["codex"]),
                               dict(distribution="Ubuntu  24.04",harnesses=[])]}
            else:
                return await route.continue_()
            await route.fulfill(json={"ok":True,"data":data})
        await pc.route("**/rpc",engine_check)
        await links.filter(has_text="Start 0").click()
        await pc.locator("#text").fill("检测后继续编辑")
        await pc.locator("#modelPicker").click()
        await pc.locator("#effortRange").press("End")
        await pc.keyboard.press("Escape")
        await pc.locator("#settings").click()
        await pc.locator("#engineCheck").click()
        try:
            await asyncio.wait_for(scan_ready.wait(),6)
            await expect(pc.get_by_role("button",name="重新检测")).to_be_disabled()
            assert scans==["engine_check"]
            await pc.get_by_text("检查 WSL",exact=True).click()
            await asyncio.wait_for(wsl_ready.wait(),6)
            await pc.locator("#dialogBack").click()
            await pc.locator("#engineCheck").click()
            await expect(pc.get_by_text("检查 WSL",exact=True)).to_be_disabled()
        finally:
            release_scan.set()
            release_wsl.set()
        await expect(pc.locator(".detectedEngine")).to_contain_text("npm")
        await expect(pc.locator("#dialogBody")).to_contain_text("Ubuntu · Codex")
        wsl_report=pc.locator("#checkWsl + [role=status]")
        assert "Ubuntu  24.04" in await wsl_report.inner_text()
        assert scans==["engine_check","check_wsl"]
        await capture(pc,"windows-engines")
        # The short pending view can place Check WSL beneath the second tap.
        await pc.evaluate("""()=>{
          const tap=id=>$(id).dispatchEvent(new MouseEvent("click",
            {detail:1,clientX:241,clientY:242,bubbles:true,cancelable:true}));
          tap("recheckEngines");tap("checkWsl");
        }""")
        await expect(pc.locator(".detectedEngine")).to_contain_text("npm")
        assert scans==["engine_check","check_wsl","engine_check"]
        # A slow installation scan can insert long paths above the WSL report.
        # Keep the reader's place unless they already scrolled back to the top.
        size=pc.viewport_size
        cli_path=cli_path.replace("npm/","packages/"*48+"npm/")
        first_distro=wsl_report.locator("p").first
        try:
            for height,scrolled_away in [(500,False),(260,True)]:
                await pc.set_viewport_size({"width":900,"height":height})
                release_scan.clear()
                await pc.locator("#recheckEngines").press("Enter")
                await expect(pc.locator("#recheckEngines")).to_be_disabled()
                await pc.locator("#checkWsl").press("Enter")
                await expect(wsl_report).to_be_focused()
                await expect(first_distro).to_be_in_viewport(ratio=.95)
                if scrolled_away:
                    await pc.locator("#dialogBody").evaluate("body=>body.scrollTop=0")
                    await expect(wsl_report).not_to_be_in_viewport()
                release_scan.set()
                await expect(pc.locator(".detectedEngine code")).to_have_text(cli_path)
                if scrolled_away:
                    assert await pc.locator("#dialogBody").evaluate("body=>body.scrollTop===0")
                else:
                    await expect(first_distro).to_be_in_viewport(ratio=.95)
        finally:
            release_scan.set()
            await pc.set_viewport_size(size)
        await pc.keyboard.press("Escape")
        await expect(pc.locator("#engineCheck")).to_be_visible()
        await pc.locator("#close").click()
        # A normal roster poll must not revoke an open history draft's model.
        await pc.evaluate("refresh({writerCheck:true})")
        await expect(pc.locator("#send")).to_be_enabled()
        await expect(pc.locator("#text")).to_have_value("检测后继续编辑")
        intent=await pc.evaluate("[$('model').value,$('effort').value]")
        assert all(intent)
        await links.filter(has_text="Start 1").click()
        await expect(pc.locator("#model")).to_have_value("")
        await links.filter(has_text="Start 0").click()
        await expect(pc.locator("#send")).to_be_enabled()
        await expect(pc.locator("#text")).to_have_value("检测后继续编辑")
        assert await pc.evaluate("[$('model').value,$('effort').value]")==intent
        await pc.locator("#text").fill("继续原会话")
        await pc.unroute("**/rpc",engine_check)
        await pc.evaluate("delete about.windows; delete catalog.installations")
        await check_default_save(pc)
        await check_picker_refresh(pc)
        await check_creation_recovery(pc)
        # Zooming out can replace the drawer while its child dialog stays open.
        size=pc.viewport_size
        for opener,entry in (("#drawerQuota","aside .quotaRing"),(".drawerTools button","#new")):
            await pc.set_viewport_size({"width":640,"height":360})
            await expect(pc.locator("#switcher")).to_be_visible()
            await pc.locator("#switcher").press("Enter")
            await pc.locator(opener).press("Enter")
            await pc.set_viewport_size(size)
            await expect(pc.locator(entry)).to_be_visible()
            await pc.keyboard.press("Escape")
            await expect(pc.locator(entry)).to_be_focused()
        # The focused shortcut itself can disappear in the next resize.
        await pc.set_viewport_size({"width":640,"height":360})
        await expect(pc.locator("#switcher")).to_be_focused()
        await pc.keyboard.press("Enter")
        await pc.locator("#disconnect").press("Tab")
        await expect(pc.locator("#drawerQuota")).to_be_focused()
        await pc.set_viewport_size(size)
        await expect(pc.locator("aside .quotaRing")).to_be_focused()
        # A slow first discovery must not block editing. Reopening a warm form
        # must not rediscover the engines or lose defaults.
        requests=[]
        release=asyncio.Event()
        async def slow_catalog(route):
            body=route.request.post_data_json
            if body["op"]=="catalog" and not body.get("scope_only"):
                requests.append(True)
                await release.wait()
            await route.continue_()
        await pc.route("**/rpc",slow_catalog)
        await pc.evaluate("delete catalog.harnesses")
        await pc.locator("#new").click()
        try:
            await pc.locator("#prompt").fill("先写任务")
            await expect(pc.locator("#startTask")).to_have_count(0)
            before_catalog=await pc.locator("#prompt").bounding_box()
        finally:
            release.set()
        await expect(pc.locator("#harness")).to_have_value("codex")
        await expect(pc.locator("#prompt")).to_have_value("先写任务")
        await expect(pc.locator("#prompt")).to_be_focused()
        assert await pc.locator("#prompt").bounding_box()==before_catalog
        await pc.keyboard.press("Escape")
        await expect(pc.get_by_role("button",name="继续编辑")).to_be_focused()
        await pc.keyboard.press("Escape")
        await expect(pc.locator("#prompt")).to_have_value("先写任务")
        await pc.locator("#close").click()
        await pc.get_by_role("button",name="放弃修改并退出").click()
        # Emulate a second client changing defaults without invalidating this
        # client's model cache. An open form stays local to its user.
        await pc.evaluate("rpc('configure',{harness:'claude'})")
        await pc.locator("#new").click()
        await expect(pc.locator("#harness")).to_have_value("claude")
        await pc.evaluate("rpc('configure',{harness:'codex'})")
        await expect(pc.locator("#harness")).to_have_value("claude")
        await pc.locator("#close").click()
        await pc.locator("#new").click()
        await expect(pc.locator("#harness")).to_have_value("codex")
        assert len(requests)==1
        await pc.unroute("**/rpc",slow_catalog)
        assert await pc.locator("#prompt").evaluate("e=>e.clientHeight>=160&&e.clientWidth>=540")
        await capture(pc,"task-editor")
        await pc.locator(".taskOptions summary").click()
        await pc.locator("#harness").select_option("claude")
        await pc.locator("#taskPicker").click()
        await check_surface(pc,"#modal")
        await check_surface(pc,"#choicePanel")
        await capture(pc,"desktop-model-list")
        await pc.locator('[data-model="sonnet"]').click()
        await check_surface(pc,"#choicePanel")
        await pc.emulate_media(forced_colors="active")
        await expect(pc.locator("#effortRange")).to_have_css("appearance","auto")
        await pc.locator("#effortRange").press("Home")
        await expect(pc.locator("#taskEffort")).to_have_value("low")
        await pc.emulate_media(forced_colors="none")
        await pc.locator("#effortRange").press("End")
        await expect(pc.locator("#taskEffort")).to_have_value("high")
        await pc.locator(".pickerModel").click()
        await pc.locator('[data-model="opus"]').click()
        await expect(pc.locator("#taskEffort")).to_have_value("high")
        await pc.locator("#effortRange").press("End")
        await expect(pc.locator("#taskEffort")).to_have_value("max")
        await pc.locator(".pickerModel").click()
        await pc.locator('[data-model="sonnet"]').click()
        await expect(pc.locator("#taskEffort")).to_have_value("")
        await pc.keyboard.press("Escape")
        await expect(pc.locator("#modal")).to_be_visible()
        # Comparing engines must not reset a choice or transfer it between engines.
        await pc.locator("#taskPicker").click()
        await pc.locator("#effortRange").press("End")
        await pc.set_viewport_size({"width":320,"height":240})
        await expect(pc.locator("#effortRange")).to_be_in_viewport(ratio=1)
        await pc.keyboard.press("Escape")
        await expect(pc.locator("#taskPicker")).to_be_focused()
        await expect(pc.locator("#taskPicker")).to_be_in_viewport(ratio=1)
        # The native select sizes itself to the longest available engine.
        assert await pc.locator("#harness").evaluate("""select=>{
          const style=select.style.cssText;
          try{
            select.style.fontSize="24px";
            const width=select.offsetWidth;
            select.style.maxWidth="none";
            return width>=select.offsetWidth-1;
          }finally{select.style.cssText=style;}
        }""")
        await pc.set_viewport_size(size)
        await pc.locator("#harness").select_option("codex")
        await expect(pc.locator("#taskModel")).to_have_value("")
        await pc.locator("#harness").select_option("claude")
        await expect(pc.locator("#taskModel")).to_have_value("sonnet")
        await expect(pc.locator("#taskEffort")).to_have_value("high")
        await pc.locator("#harness").select_option("antigravity")
        assert not await pc.locator("#taskModel").input_value()
        assert not await pc.locator("#taskEffort").input_value()
        prompt="    if ready:\n        check()\n    else:\n        wait()\n"
        draft="留给下一轮的草稿"
        await pc.locator("#prompt").fill(prompt)
        # Let watch arrive before any competing history read. Once editable,
        # the composer belongs to the next draft, never to the create action.
        edited,created,ack=asyncio.Event(),asyncio.Event(),asyncio.Event()
        sent=[]
        async def delay_history(route):
            op=route.request.post_data_json["op"]
            if op=="create": await created.wait()
            if op=="history": await edited.wait()
            if op=="send":
                sent.append(route.request.post_data_json["text"])
                await edited.wait()
                result=await route.fetch()
                await ack.wait()
                return await route.fulfill(response=result)
            await route.continue_()
        await pc.route("**/rpc",delay_history)
        try:
            editor=await pc.locator("#prompt").bounding_box()
            await pc.locator("#startTask").click()
            await expect(pc.locator("#modal .me .bubble")).to_have_text(prompt)
            await expect(pc.locator("#dialogTitle")).to_have_text("正在创建任务…")
            await expect(pc.locator("#modal .me button")).to_be_hidden()
            assert await pc.locator("#modal .me").bounding_box()==editor
            # A fieldset does not disable a native summary by itself.
            assert await pc.locator(".taskOptions").evaluate("""section=>{
                section.querySelector("summary").click();return section.open;
            }""")
            await expect(pc.locator("#harness")).to_be_disabled()
            await expect(pc.locator("#taskProject")).to_be_disabled()
            created.set()
            await expect(pc.locator("#modal")).not_to_be_visible(timeout=12000)
            await expect(pc.locator("#outgoing .bubble")).to_have_text(prompt)
            await expect(pc.locator("#text")).to_have_value("")
            await pc.locator("#text").fill(draft)
            edited.set()
            # The real watch can overtake the write receipt. Display exactly one copy.
            await expect(pc.locator("#messages .me .bubble")).to_have_text([prompt])
            await expect(pc.locator("#outgoing")).to_be_hidden()
            await expect(pc.locator("#draftError")).to_contain_text("上一条消息的回执")
            await expect(pc.locator("#draftError")).to_have_attribute("role","status")
            await expect(pc.locator("#send")).to_be_disabled()
        finally:
            created.set();edited.set();ack.set()
        await expect(pc.locator("#draftError")).to_be_hidden()
        assert sent==[prompt]
        await pc.get_by_text("used a",exact=True).wait_for()
        await pc.unroute("**/rpc",delay_history)
        await expect(pc.locator("#messages .me .bubble")).to_have_text([prompt])
        await expect(pc.locator("#text")).to_have_value(draft)
        await expect(pc.locator("#send")).to_be_enabled()
        # A repeat must survive stale redraws. A later edit must survive rejection.
        release=asyncio.Event()
        reject_op="send"
        async def reject(route):
            op=route.request.post_data_json["op"]
            if op=="send" and reject_op=="status":return await route.abort()
            if op!=reject_op:return await route.continue_()
            await release.wait()
            await route.fulfill(json={"ok":True,"data":{"state":"rejected","detail":"BUSY"}})
        await pc.route("**/rpc",reject)
        try:
            # A held click cannot send a changed draft or retry the same
            # text restored by a fast refusal of a keyboard submission.
            editor,submit=pc.locator("#text"),pc.locator("#send")
            for rejected in (True,False):
                await editor.fill(draft)
                rect=await submit.bounding_box()
                point=(rect["x"]+rect["width"]/2,rect["y"]+rect["height"]/2)
                await pc.mouse.move(*point)
                await pc.mouse.down()
                try:
                    if rejected:
                        await pc.keyboard.press("Enter")
                        await expect(pc.locator("#outgoing")).to_be_visible()
                        release.set()
                        await expect(editor).to_have_value(draft)
                        release.clear()
                    else:
                        await pc.keyboard.insert_text("。")
                    await expect(submit).to_be_enabled()
                    assert await submit.evaluate("(b,xy)=>b.contains(document.elementFromPoint(...xy))",point)
                finally:
                    await pc.mouse.up()
                # A second request would be held by the same route with its input cleared.
                assert await editor.input_value()==(draft if rejected else draft+"。")
            await pc.locator("#text").fill(prompt)
            await pc.locator("#text").press("Enter")
            await pc.evaluate("draw(snapshot)")
            await expect(pc.locator("#scroll .me .bubble")).to_have_text([prompt,prompt])
            await pc.locator("#text").fill(draft)
        finally:
            release.set()
        await expect(pc.locator("#outgoing")).to_be_hidden()
        await expect(pc.locator("#text")).to_have_value(draft)
        recover = pc.locator("#receipt").get_by_text("查看未发送的消息")
        await recover.focus()
        await pc.evaluate("controls()")
        await expect(recover).to_be_focused()
        # Sending the new draft before opening the earlier rejection must
        # not discard the text the user still needs to recover.
        await pc.locator("#send").click()
        await expect(pc.locator("#text")).to_have_value(draft)
        await recover.click()
        await expect(pc.locator("#modal .bubble")).to_have_text(prompt)
        await pc.locator("#close").click()
        await pc.locator("#send").click()
        await expect(pc.locator("#text")).to_have_value(draft)
        await expect(recover).to_have_count(0)
        # The next draft starts in the task folder, before a file is chosen.
        # A direct rejection and a late status must both keep the old text apart.
        worker=pc.locator('.fileEntry[title="worker.md"]')
        for reject_op,previous in (("send","原来的指令"),("status","待核对的指令")):
            release.clear()
            try:
                await pc.locator("#text").fill(previous)
                await pc.locator("#send").click()
                if reject_op=="status":
                    await pc.locator("#receipt").get_by_text("查询状态").click()
                    await pc.locator("#attach").click()
                    await pc.get_by_text("浏览项目文件",exact=True).click()
                else:
                    await pc.locator("#taskFolder").click()
                await expect(worker).to_be_visible()
            finally:
                release.set()
            await expect(recover).to_have_count(1)
            await worker.click()
            await pc.locator("#fileViewer").get_by_text("引用路径",exact=True).click()
            await expect(pc.locator("#text")).to_have_value("@worker.md ")
            await recover.click()
            await expect(pc.locator("#modal .bubble")).to_have_text(previous)
            await pc.locator("#close").click()
        await pc.unroute("**/rpc",reject)
        command="/new 写给新任务的内容"
        await pc.locator("#text").fill(command)
        await pc.locator("#text").press("Enter")
        await expect(pc.locator("#prompt")).to_have_value("写给新任务的内容")
        # Both the original slash command and a listed path can be recovered.
        await pc.locator("#taskProject").select_option("")
        await pc.locator("#projectPath").fill(str(b.project))
        await pc.keyboard.press("Escape")
        await expect(pc.locator("#modal")).to_be_hidden()
        await expect(pc.locator("#text")).to_have_value(command)
        await pc.locator("#text").press("Enter")
        await pc.locator("#taskProject").select_option("")
        size=pc.viewport_size
        await pc.set_viewport_size({"width":790,"height":340})
        await pc.locator("#startTask").press("Enter")
        await expect(pc.locator("#dialogError")).to_have_text("请选择项目目录")
        await expect(pc.locator("#projectPath")).to_be_focused()
        await expect(pc.locator("#projectPath")).to_have_attribute("aria-errormessage","dialogError")
        for control in ("#close","#dialogError","#projectPath"):
            await expect(pc.locator(control)).to_be_in_viewport(ratio=1)
        await pc.set_viewport_size(size)
        await pc.locator("#projectPath").fill("示例")
        await pc.locator("#startTask").click()
        await expect(pc.locator("#dialogError")).to_contain_text("绝对路径")
        await expect(pc.locator("#projectPath")).to_be_focused()
        await expect(pc.locator(".installHint")).not_to_be_visible()
        # Repeated and trailing spaces can distinguish real project directories.
        path=str(b.project/"no  such project ")
        await pc.locator("#projectPath").fill(path)
        await expect(pc.locator("#dialogError")).to_be_empty()
        await pc.keyboard.press("Escape")
        await pc.get_by_role("button",name="继续编辑").click()
        await expect(pc.locator("#projectPath")).to_be_focused()
        await expect(pc.locator("#projectPath")).to_have_value(path)
        for blocked in ("/review","/NEW：不要发送","/rename:Title","/?"):
            await pc.locator("#prompt").fill(blocked)
            await pc.locator("#startTask").click()
            await expect(pc.locator("#dialogError")).to_contain_text("会话中使用命令")
            await expect(pc.locator("#prompt")).to_have_value(blocked)
        await expect(pc.locator("#prompt")).to_be_focused()
        await expect(pc.locator("#prompt")).to_have_attribute("aria-invalid","true")
        await pc.locator("#prompt").fill("写给新任务的内容")
        await expect(pc.locator("#dialogError")).to_be_empty()
        await expect(pc.locator("#modal [aria-invalid=true]")).to_have_count(0)
        await pc.locator("#startTask").press("Enter")
        await expect(pc.locator("#dialogError")).not_to_be_empty()
        await expect(pc.locator("#projectPath")).to_be_focused()
        # A rejection after closing must recover the *edited* prompt and its
        # task options independently of the original slash command.
        full="补充的任务说明\n    check()"
        await pc.locator("#prompt").fill(full)
        await pc.locator(".taskOptions summary").click()
        await pc.locator("#harness").select_option("antigravity")
        release=asyncio.Event()
        async def delay_creation(route):
            if route.request.post_data_json["op"]=="create":await release.wait()
            await route.continue_()
        await pc.route("**/rpc",delay_creation)
        try:
            # A late rejection cannot pull focus away from Close.
            await pc.locator("#startTask").press("Enter")
            await pc.locator("#close").focus()
            release.set()
            await expect(pc.locator("#dialogError")).not_to_be_empty()
            await expect(pc.locator("#close")).to_be_focused()
            release.clear()
            await pc.locator("#startTask").click()
            await pc.keyboard.press("Escape")
        finally:
            release.set()
        await pc.locator("#taskCheck").click()
        assert await pc.locator("#dialogBody .fixedProject").inner_text()==path
        assert await pc.locator("#dialogBody .creationText").inner_text()==full
        await expect(pc.locator(".creationSummary")).to_contain_text("Antigravity")
        await expect(pc.locator("#dialogBody .receiptIssue")).to_contain_text("绝对路径")
        await pc.get_by_role("button",name="重新编辑").click()
        await expect(pc.locator("#prompt")).to_have_value(full)
        await expect(pc.locator("#harness")).to_have_value("antigravity")
        await expect(pc.locator("#taskProject")).to_have_value("")
        await expect(pc.locator("#projectPath")).to_be_editable()
        await expect(pc.locator("#projectPath")).to_have_value(path)
        await expect(pc.locator("#projectPath")).to_have_attribute("aria-invalid","true")
        await pc.keyboard.press("Escape")
        await pc.locator("#taskCheck").click()
        await pc.get_by_role("button",name="丢弃草稿").click()
        assert await pc.locator("#dialogBody .fixedProject").inner_text()==path
        assert await pc.locator("#dialogBody .creationText").inner_text()==full
        await pc.get_by_role("button",name="确认丢弃").click()
        await expect(pc.locator("#taskCheck")).to_be_hidden()
        await pc.unroute("**/rpc",delay_creation)
        await expect(pc.locator("#text")).to_have_value(command)
        await pc.locator("#text").fill("")
        key=(await b.call("list"))[0]["session"]
        await pc.evaluate("""()=>{
          // This rendering exercise owns both fake channels. Reject late frames
          // from the actual ACP peer until its real snapshot is restored below.
          ++observationRevision;
          const events=Array.from({length:8},(_,i)=>({kind:"tool",id:"cmd"+i,name:"commandExecution",input:JSON.stringify({command:"git status "+i}),output:"result "+i,status:i===7?"running":i===5?"failed":"done"}));
          // Preserve live controls when the disclosure becomes visible.
          const pair=events.slice(0,2).map((e,i)=>({...e,id:"scroll"+i,output:"line\\n".repeat(100)}));
          draw({events:pair,active_turn:"synthetic"});
          const record=$("messages").querySelector(".record");
          if(record.querySelector(".callBox"))throw Error("rendered an unopened live preview");
          record.querySelector("summary").click();
          const output=record.querySelector(".output");
          output.scrollTop=500;
          // Reading a tool while drafting a follow-up must not depend on
          // the summary keeping focus. A later explicit collapse still wins.
          const parent=record.closest(".activityLog").parentElement;
          $("text").focus();draw({events:pair});
          const group=output.closest(".steps[open]");
          if(group!==parent)throw Error("grouping would cancel a native press");
          if(!group||output.scrollTop!==500)throw Error("grouping reset tool output");
          group.open=false;draw({events:pair});
          if(group.open)throw Error("an open call cancelled a manual collapse");
          events.splice(5,0,...[5,6].map(position=>({role:"system",position,text:"已压缩上下文"})));
          events.unshift({role:"system",position:0,text:"本轮已中断"});
          window.demoView={active_turn:"synthetic",events};draw(demoView);
        }""")
        await expect(pc.locator("#messages>.liveSteps .record")).to_have_count(8)
        await expect(pc.locator("#messages .compaction")).to_have_text("已压缩上下文 × 2")
        await pc.locator("#messages .note>summary").click()
        await capture(pc,"tools-running")
        assert await pc.evaluate("""()=>{
          const summary=$("messages").querySelector(".note>summary");
          summary.focus();
          demoView.events[0].text+="，等待确认";draw(demoView);
          return summary===document.activeElement&&!summary.parentElement.open;
        }""")
        # The external log can advance without an app-server turn handle.
        first_call=pc.locator("#messages .record>summary").first
        await first_call.click()
        assert await pc.evaluate("""()=>{
          const first=$("messages").querySelector(".record"),note=$("messages").querySelector(".note");
          first.querySelector("summary").focus();
          const output=first.querySelector("pre.output");
          getSelection().setBaseAndExtent(output.firstChild,0,output.firstChild,6);
          demoView.events[1].output+=" continued";
          demoView.events.at(-1).output="more tool output";
          draw({...demoView,active_turn:null,desktop_running:true});
          const kept=output.textContent.endsWith(" continued")&&getSelection().toString()==="result";
          getSelection().removeAllRanges();
          return kept&&note.isConnected&&first.contains(document.activeElement)&&first.open&&
            !$("messages").querySelector(".steps");
        }""")
        await first_call.click()
        await pc.evaluate("""()=>{
          document.activeElement.blur();end(); // Back at the tail without an active reader.
          // The stream is already rendering a reply. Its next patch beats
          // the matching tool in the synthetic watch, independent of the host.
          liveAssistant=true;
          renderFlow([{id:"cmd7",role:"patch",text:"patch-before-watch"},
                      {id:"cmd6",role:"command",text:"command-before-watch"},
                      {id:"new",role:"command",text:"another-command"},
                      {id:"reply",role:"assistant",text:"reply-in-progress"}]);
        }""")
        await expect(pc.locator("#flow .delta")).to_have_count(4)
        # A start event alone cannot replace output. Finishing the tool and
        # appending the next delta must leave the selected reply intact.
        await pc.evaluate("draw(demoView)")
        await expect(pc.locator("#flow pre")).to_have_text(["patch-before-watch","another-command","reply-in-progress"])
        assert await pc.evaluate("""()=>{
          const reply=$("flow").lastChild.lastChild.firstChild;
          getSelection().setBaseAndExtent(reply,0,reply,5);
          demoView.events.at(-1).status="done";draw(demoView);
          if($("flow").querySelector('[data-tool="cmd7"]'))return false;
          // The next stream frame can still contain the completed command.
          const original=snapshot,changes=new MutationObserver(()=>{});
          changes.observe($("flow"),{childList:true});
          try{
            snapshot=demoView;
            renderFlow([{id:"cmd7",role:"patch",text:"patch-before-watch"},
                        {id:"new",role:"command",text:"another-command"},
                        {id:"reply",role:"assistant",text:"reply-in-progress…"}]);
            return !changes.takeRecords().length&&reply.isConnected&&getSelection().toString()==="reply";
          }finally{snapshot=original;changes.disconnect();}
        }""")
        await expect(pc.locator("#flow pre")).to_have_text(["another-command","reply-in-progress…"])
        await expect(pc.locator("#messages .note")).to_have_count(1)
        await expect(pc.locator("#messages .note[open]")).to_have_count(0)
        await expect(pc.locator("#messages .steps:not([open])")).to_have_count(1)
        await expect(pc.locator("#messages .steps>summary")).to_contain_text("运行了 8 条命令")
        await expect(pc.locator("#messages .steps .failed").first).to_contain_text("1 步未成功")
        await pc.evaluate("""()=>{liveAssistant=false;renderFlow([]);draw(demoView)}""")
        await expect(pc.locator("#messages .steps:not([open])")).to_have_count(1)
        await capture(pc,"tools-folded")
        await pc.locator("#messages .steps>summary").click()
        await pc.evaluate("""()=>{
          liveAssistant=false;
          window.checkedLine={role:"assistant",text:"已检查工作目录。",timestamp:Date.now()};
          draw({...demoView,active_turn:null,events:demoView.events.concat(checkedLine)});
        }""")
        await expect(pc.locator("#messages .steps[open] .record")).to_have_count(8)
        # Appending a message must not disrupt copying text from an earlier reply.
        assert await pc.evaluate("""()=>{
          const selection=getSelection(),node=document.querySelector("#messages .bubble");
          selection.selectAllChildren(node);
          const stamp=document.querySelector("#messages time"),today=stamp.textContent;
          const tomorrow=new Date(checkedLine.timestamp);
          tomorrow.setDate(tomorrow.getDate()+1);
          refreshCalendar(tomorrow);
          if(stamp.textContent===today)return false;
          draw({...demoView,active_turn:null,events:demoView.events.concat(
            checkedLine,{role:"assistant",text:"继续检查。"})});
          refreshCalendar();
          if(selection.toString()!=="已检查工作目录。"||!node.isConnected)return false;
          const more=node.parentElement.querySelector(".messageMore");
          selection.setBaseAndExtent(node.firstChild,0,node.firstChild,3);
          draw({...demoView,active_turn:null,events:demoView.events.concat(
            {...checkedLine,text:checkedLine.text+"继续检查。"})});
          delete window.checkedLine;
          return more.isConnected&&selection.toString()==="已检查"&&node.textContent.endsWith("继续检查。");
        }""")
        await expect(pc.locator("#messages .steps .compaction")).to_be_visible()
        await expect(pc.locator("#messages .note[open]")).to_have_count(0)
        await capture(pc,"tools-expanded")
        await pc.evaluate("()=>{draw(snapshot);observeSession(current)}")
        # Global pairing must ignore the selected live session and still require an owner decision.
        await pc.locator("#settings").click()
        # A split window can put Confirm exactly where Copy was. Deliver the
        # first press just before the real claim arrives and inspect the new
        # form synchronously, independent of the test driver's round trip.
        await pc.evaluate("""()=>{
          const call=rpc,body=$("dialogBody");
          rpc=async(...args)=>{
            const data=await call(...args);
            if(args[0]==="pair_check"&&data.peer){
              rpc=call;
              body.querySelector("button.wide").dispatchEvent(new PointerEvent("pointerdown",{bubbles:true,pointerType:"mouse"}));
              const observer=new MutationObserver(()=>{
                observer.disconnect();
                window.copyGuarded=body.querySelector("button.primary")?.matches(":disabled");
              });
              observer.observe(body,{childList:true});
            }
            return data;
          };
        }""")
        await pc.locator("#pairComputer").click()
        await expect(pc.locator("#dialogBody")).to_contain_text("整台电脑 · 所有项目与历史")
        guest = Phone()
        invitation=json.loads(zxingcpp.read_barcode(Image.open(io.BytesIO(await pc.locator("canvas").screenshot()))).text)
        secret=invitation.pop("token")
        guest.target=invitation
        verify=await guest.call("pair_claim",token=secret)
        await expect(pc.locator(".digits")).to_have_text(verify["code"])
        assert await pc.evaluate("window.copyGuarded")
        await expect(pc.get_by_text("确认连接",exact=True)).to_be_enabled()
        await expect(pc.locator("#pairScope")).to_have_value("*")
        for check in ["write","decide","canInterrupt","fileGrant"]:
            await expect(pc.locator("#"+check)).not_to_be_checked()
        await guest.call("list",error="DENIED")
        # A definitive rejection ends confirmation. An expired ticket must
        # not obscure the reason or leave the old confirmation actionable.
        async def retired_project(route):
            if route.request.post_data_json["op"]=="pair_confirm":
                return await route.fulfill(json={"ok":False,"error":"PROJECT_UNAVAILABLE"})
            await route.continue_()
        await pc.route("**/rpc",retired_project)
        await pc.get_by_text("确认连接",exact=True).click()
        await expect(pc.locator("#dialogBody")).to_contain_text("原项目目录")
        await expect(pc.get_by_text("重新生成",exact=True)).to_be_visible()
        await pc.unroute("**/rpc",retired_project)
        await pc.locator("#close").click()
        await pc.locator("#pair").click()
        qr=await pc.locator("canvas").screenshot()
        barcode=zxingcpp.read_barcode(Image.open(io.BytesIO(qr)))
        assert barcode
        device_ui = Device(app)
        claims=approved=0
        pairing_steps=[]
        scanning,release_scan=asyncio.Event(),asyncio.Event()
        scan_exits=[{"ok":False,"error":code} for code in
                    ("CAMERA_DENIED","CAMERA_PERMISSION","CAMERA_PREVIEW","CANCELLED")]
        scan_exits.append({"ok":True,"data":{"manual":True}})
        resetting,release_reset=asyncio.Event(),asyncio.Event()
        rejected,release_rejection=asyncio.Event(),asyncio.Event()
        first_watch,release_first=asyncio.Event(),asyncio.Event()
        hold_approval,release_approval=asyncio.Event(),asyncio.Event()
        next_watch,resume_watch=asyncio.Event(),asyncio.Event()
        hold_catalog,hold_scope,release_catalog=asyncio.Event(),asyncio.Event(),asyncio.Event()
        hold_recheck=asyncio.Event()
        held_upload,release_upload=asyncio.Event(),asyncio.Event()
        held_image,release_image=asyncio.Event(),asyncio.Event()
        held_inbox,release_inbox=asyncio.Event(),asyncio.Event()
        phone_sends,phone_uploads=[],[]
        delay_catalog=delay_inbox=delay_image=False
        async def native(raw):
            nonlocal claims,approved
            v = json.loads(raw)
            action=v["action"]
            local = await device_ui.local(v)
            if local is not None: return local
            if action == "noticeTarget":
                return {"ok":True,"data":store.get("notice") if v.get("peek") else store.pop("inbox",None)}
            if action == "notifications":
                if "enabled" in v:
                    if gate:=store.get("notice_gate"):
                        started,release=gate
                        started.set()
                        await release.wait()
                    store["enabled"]=v["enabled"]
                return {"ok":True,"data":store.get("enabled",False)}
            if action == "systemSettings":
                store["settings"]=True
                return {"ok":True,"data":True}
            if action == "scan":
                if scan_exits:return scan_exits.pop(0)
                ticket=barcode.text
                if not scanning.is_set():
                    scanning.set()
                    await release_scan.wait()
                return {"ok":True,"data":ticket}
            if action == "load": return {"ok":True,"data":store.get("target")}
            if action == "save":
                if not v.get("routeOnly"): store["enabled"]=False
                store["target"]=v["target"]
                return {"ok":True}
            if action == "forget":
                store.clear()
                return {"ok":True}
            op=v.get("body",{}).get("op")
            if op=="list" and store.get("deny_lists"):
                return {"ok":False,"error":"DENIED"}
            if op=="attachment" and store.pop("expired_attachment",False):
                return {"ok":False,"error":"DENIED"}
            if op=="attachment" and (dropped:=store.pop("offline_thumbnail",None)):
                dropped.set()
                return {"ok":False,"error":"OFFLINE"}
            if op=="files" and store.pop("offline_directory",False):
                return {"ok":False,"error":"OFFLINE"}
            if op=="file_chunk" and (picture:=store.get("offline_picture")) and v["body"]["path"]==picture[0]:
                store.pop("offline_picture")[1].set()
                return {"ok":False,"error":"OFFLINE"}
            if op=="file_chunk" and v["body"]["path"]=="plan.md" and store.pop("offline_plan",False):
                return {"ok":False,"error":"OFFLINE"}
            if (op=="file_chunk" and v["body"]["path"]=="plan.md" and
                    v["body"].get("offset",0)>=32768 and store.pop("interrupt_plan",False)):
                return {"ok":False,"error":"OFFLINE"}
            if (op=="files" and v["body"].get("query") and (gate:=store.pop("deny_search",None)) or
                    op=="library" and v["body"].get("project") and (gate:=store.pop("deny_filter",None)) or
                    op=="transcript" and (gate:=store.pop("deny_history",None))):
                started,release=gate
                started.set()
                await release.wait()
                return {"ok":False,"error":"DENIED"}
            if op=="catalog" and not v["body"].get("scope_only") and store.pop("fail_discovery",False):
                return {"ok":False,"error":"OFFLINE"}
            if op=="quota" and v["body"]["harness"]==store.get("offline_quota"):
                return {"ok":False,"error":"OFFLINE"}
            if op=="library" and (gate:=store.get("drawer_gate")):
                started,release=gate
                started.set()
                await release.wait()
            if op=="catalog" and (gate:=store.get("grant_gate")):
                started,release=gate
                started.set()
                await release.wait()
            if op=="send":phone_sends.append(v["body"]["id"])
            if op=="upload":
                phone_uploads.append(v["body"]["name"])
                if replies:=store.get("upload_replies"):
                    return {"ok":True,"data":replies.pop(0)}
            if op in ("pair_claim","pair_withdraw"):
                pairing_steps.append(op)
                if error:=store.get("claim_error"):
                    return {"ok":False,"error":error if op=="pair_claim" else "OFFLINE"}
            if op=="watch" and not first_watch.is_set():
                first_watch.set()
                await release_first.wait()
            if op=="watch" and release_approval.is_set() and not next_watch.is_set():
                next_watch.set()
                await resume_watch.wait()
            if action=="disconnect" and not resetting.is_set():
                resetting.set()
                await release_reset.wait()
            result=await asyncio.to_thread(phone.native,v)
            if op=="pin" and (gate:=store.get("pin_gate")):
                started,release,writes=gate
                writes.append(v["body"]["pinned"])
                started.set()
                await release.wait()
            if op=="file_chunk" and "plan_reads" in store and v["body"]["path"]=="plan.md" and result.get("ok"):
                store["plan_reads"].append(len(base64.b64decode(result["data"]["data"])))
            if op=="file_chunk" and "archive_reads" in store and v["body"]["path"].endswith("资料.tar.gz") and result.get("ok"):
                store["archive_reads"].append((v["body"].get("archive_entry"),len(base64.b64decode(result["data"]["data"]))))
            if op=="file_chunk" and "binary_reads" in store and result.get("ok") and v["body"]["path"]==binary.name:
                store["binary_reads"].append(len(base64.b64decode(result["data"]["data"])))
            if op=="file_chunk" and "zip_reads" in store and result.get("ok") and v["body"]["path"]==package.name:
                part=result["data"]
                store["zip_reads"].append((part["offset"],len(base64.b64decode(part["data"]))))
            if op=="list" and result.get("ok") and store.pop("empty_roster",False):
                return {"ok":True,"data":[]}
            if op=="list" and delay_inbox and not held_inbox.is_set():
                held_inbox.set()
                await release_inbox.wait()
            if op=="upload" and v["body"]["name"]=="plan.md":
                held_upload.set()
                await release_upload.wait()
            if op=="attachment" and delay_image and result.get("ok") and result["data"].get("next") and result["data"].get("data"):
                held_image.set()
                await release_image.wait()
            if op=="watch" and result.get("ok") and (result["data"].get("snapshot") or {}).get("pending") and not hold_approval.is_set():
                hold_approval.set()
                await release_approval.wait()
            if op=="catalog" and delay_catalog:
                gate=hold_scope if v["body"].get("scope_only") else hold_catalog
                if not gate.is_set():
                    gate.set()
                    await release_catalog.wait()
                elif gate is hold_scope and not hold_recheck.is_set():
                    # A grant edit can invalidate a read before the host's final check.
                    hold_recheck.set()
                    await release_catalog.wait()
                    return {"ok":False,"error":"DENIED"}
                elif gate is hold_scope and not release_catalog.is_set():
                    # A legacy host rejects scope_only. The foreground fallback
                    # must not join the full catalog held before suspension.
                    return {"ok":False,"error":"BAD_FRAME"}
            if action=="disconnect": pairing_steps.append(action)
            if op=="pair_claim":
                claims+=1
                if claims==2:
                    assert result["ok"]
                    return {"ok":False,"error":"OFFLINE"}
                if claims==3:
                    assert result.get("error")=="EXPIRED"
                    rejected.set()
                    await release_rejection.wait()
            if op=="pair_poll" and result.get("ok") and result["data"]["approved"]:
                approved+=1
                if approved==1: return {"ok":False,"error":"OFFLINE"}
            return result

        await open_phone(app,link,native)
        await app.locator("#scan").wait_for()
        await capture(app,"phone-scan")
        await agent_contract(app)
        await device_ui.updates(capture)
        await app.locator("#scan").click()
        await app.get_by_text("重新申请",exact=True).click()
        await app.get_by_text("打开应用设置",exact=True).wait_for()
        await touch_targets(app,"#dialogBody button:visible")
        viewport=app.viewport_size
        await app.set_viewport_size({"width":568,"height":320})
        await expect(app.locator("#dialogBody button",has_text="粘贴配对信息")).to_be_in_viewport(ratio=1)
        await app.set_viewport_size(viewport)
        await app.get_by_text("打开应用设置",exact=True).click()
        await expect(app.locator("#modal button",has_text="打开应用设置")).to_be_enabled()
        assert store.pop("settings")
        await app.get_by_text("重试扫码",exact=True).click()
        await expect(app.locator("#dialogTitle")).to_have_text("相机预览未启动")
        await app.locator("#modal button",has_text="粘贴配对信息").click()
        await expect(app.get_by_label("配对信息",exact=True)).to_have_value("")
        await app.locator("#close").click()
        # Exiting the camera never submits a code or reads the clipboard.
        await app.locator("#scan").click()
        await expect(app.locator("#scan")).to_be_enabled()
        await expect(app.locator("#welcomeError")).to_be_empty()
        await app.locator("#scan").click()
        await expect(app.get_by_label("配对信息",exact=True)).to_have_value("")
        await app.locator("#close").click()
        assert not pairing_steps
        # The next scan finishes after the user starts a manual pairing.
        # Never open a second claim or withdraw the wrong ticket.
        await app.locator("#scan").click()
        try:
            await asyncio.wait_for(scanning.wait(),5)
            await app.locator("#paste").click()
            field=app.get_by_label("配对信息",exact=True)
            submit=app.get_by_text("连接",exact=True)
            ticket=json.loads(barcode.text)
            for invalid in ["  ", "https://console.invalid/", '{"v":1}',
                            json.dumps(dict(ticket,v=2,relay=False,rendezvous="")),
                            json.dumps(dict(ticket,token=[ticket["token"]])),
                            json.dumps(dict(ticket,v=3,service={},entry="0"*64))]:
                await field.fill(invalid)
                await expect(app.locator("#dialogError")).to_be_empty()
                await submit.click()
                await expect(field).to_be_focused()
                await expect(app.locator("#dialogError")).to_contain_text("复制配对信息")
                if invalid.startswith("https:"):
                    await expect(field).to_have_value("")
                    await expect(app.locator("#dialogError")).to_contain_text("控制台链接")
            # A landscape keyboard can leave one editable line above the error.
            viewport=app.viewport_size
            await app.set_viewport_size({"width":844,"height":161})
            try:
                await field.fill('{"v":1}')
                await expect(submit).to_be_in_viewport(ratio=1)
                await submit.click()
                await expect(field).to_be_focused()
                await expect(field).to_be_in_viewport(ratio=.98)
                await expect(app.locator("#dialogError")).to_contain_text("复制配对信息")
            finally:
                await app.set_viewport_size(viewport)
            await field.fill(barcode.text)
            await expect(app.locator("#dialogError")).to_be_empty()
        finally:
            release_scan.set()
        await app.wait_for_function("()=>!pending.size")
        assert not pairing_steps
        await submit.click()
        await app.locator("#digits").wait_for()
        await expect(field).to_have_count(0)
        await pc.locator(".digits").wait_for()
        # A notification from an earlier grant must not disturb the handshake.
        store["inbox"]="previous-grant"
        await app.evaluate("bridgeNotice()")
        assert store.pop("inbox",None)=="previous-grant"
        await expect(app.get_by_text("取消配对",exact=True)).to_be_enabled()
        # The same button becomes manual pairing while Space is held.
        await app.locator("#paste").focus()
        await app.keyboard.down("Space")
        assert await app.evaluate("bridgeBack() && bridgeBack()")
        try:
            await asyncio.wait_for(resetting.wait(),5)
            await expect(app.locator("#scan")).to_be_disabled()
            await expect(app.locator("#paste")).to_be_disabled()
        finally:
            release_reset.set()
        await expect(app.locator("#scan")).to_be_visible()
        await expect(app.locator("#paste")).to_be_enabled()
        await app.locator("#paste").focus()
        await app.keyboard.up("Space")
        await expect(app.locator("#modal")).to_be_hidden()
        await expect(pc.locator("#dialogBody")).to_contain_text("手机已取消")
        await expect(pc.locator(".digits")).to_have_count(0)
        assert "target" not in store
        # The host accepted the next claim but its code never arrived.
        # Cancel that ticket and never install a target or retry the claim.
        await pc.get_by_text("重新生成",exact=True).click()
        barcode=zxingcpp.read_barcode(Image.open(io.BytesIO(await pc.locator("canvas").screenshot())))
        await app.locator("#scan").click()
        await expect(app.locator("#welcomeError")).to_contain_text("电脑已取消本次配对")
        await expect(app.locator("#welcomeError")).to_contain_text("暂时连不上电脑")
        await expect(pc.locator("#dialogBody")).to_contain_text("手机已取消")
        assert "target" not in store
        await pc.get_by_text("重新生成",exact=True).click()
        await pc.locator("canvas").wait_for()
        # The phone still sees the old QR. Cancelling before the rejection
        # arrives must not withdraw another request or hide the real error.
        await app.locator("#scan").click()
        try:
            await asyncio.wait_for(rejected.wait(),5)
            await app.get_by_text("取消配对",exact=True).click()
            await expect(app.locator("#paste")).to_be_disabled()
        finally:
            release_rejection.set()
        await expect(app.locator("#welcomeError")).to_contain_text("二维码已失效")
        await expect(app.locator("#scan")).to_be_enabled()
        cancelled=["pair_claim","pair_withdraw","disconnect"]
        assert pairing_steps==cancelled*2+["pair_claim","disconnect"],pairing_steps
        pairing_steps.clear()

        # A failed withdrawal must not obscure why the phone got no code.
        # Only the initial failure is diagnostic, never retry the claim.
        for error,hint in [("OFFLINE","暂时连不上电脑"),("DIRECT_FAILED","同一 Wi-Fi"),
                           ("RELAY_OFFLINE","中继")]:
            store["claim_error"]=error
            await app.locator("#scan").click()
            note=app.locator("#welcomeError")
            await expect(note).to_contain_text(hint)
            await expect(note).to_contain_text("未收到电脑的取消确认")
            await expect(app.locator("#scan")).to_be_enabled()
            assert pairing_steps==cancelled and "target" not in store
            pairing_steps.clear()
        del store["claim_error"]

        barcode=zxingcpp.read_barcode(Image.open(io.BytesIO(await pc.locator("canvas").screenshot())))
        await app.locator("#scan").click()
        await app.locator("#digits").wait_for()
        await app.keyboard.press("Escape")
        await expect(pc.locator("#dialogBody")).to_contain_text("手机已取消")
        assert "target" not in store
        await pc.get_by_text("重新生成",exact=True).click()
        barcode=zxingcpp.read_barcode(Image.open(io.BytesIO(await pc.locator("canvas").screenshot())))
        await app.locator("#scan").click()
        await pc.locator(".digits").wait_for()
        await expect(app.locator("#digits")).to_have_text(await pc.locator(".digits").inner_text())
        label=app.locator("#welcomeText .phoneLabel")
        await expect(label).to_be_visible()
        phone_tag=await label.inner_text()
        await expect(pc.locator(".digits + p")).to_contain_text(phone_tag)
        await capture(pc,"desktop-confirm")
        await pc.locator("#write").check()
        await pc.locator("#canInterrupt").check()
        file_hint=pc.get_by_text("「查看设备」→「权限」")
        file_grant=pc.locator("#fileGrant")
        await expect(file_hint).to_be_visible()
        await expect(file_grant).to_be_hidden()
        await expect(file_grant).to_be_disabled()
        await pc.locator("#workspace").check()
        await expect(file_hint).to_be_hidden()
        await file_grant.check()
        await pc.locator("#workspace").uncheck()
        await expect(file_hint).to_be_visible()
        await expect(file_grant).not_to_be_checked()
        await pc.locator("#workspace").check()
        await pc.locator("#pairScope").select_option("*")
        await expect(pc.locator(".digits + p")).to_contain_text("整台电脑")
        await file_grant.check()
        await pc.locator("#decide").check()
        await expect(pc.locator("#duration")).to_have_value("3600")
        await pc.locator("#duration").select_option("persistent")
        await expect(pc.locator("#duration")).to_have_accessible_description(re.compile("持续授权"))
        # Interrupt a read before the click and lose the committed grant's
        # response after it. Neither situation should require another scan.
        interrupted_check=asyncio.Event()
        confirms=[]
        async def pair_loss(route):
            op=route.request.post_data_json["op"]
            if op=="pair_check" and not interrupted_check.is_set():
                interrupted_check.set()
                return await route.abort()
            if op=="pair_confirm":
                response=await route.fetch()
                confirms.append((await response.json())["ok"])
                return await route.abort()
            await route.continue_()
        await pc.route("**/rpc",pair_loss)
        await asyncio.wait_for(interrupted_check.wait(),6)
        await expect(pc.locator("#dialogBody")).to_contain_text("重新查询")
        await expect(pc.locator("#duration")).to_have_value("persistent")
        await expect(pc.get_by_text("确认连接",exact=True)).to_have_accessible_description(re.compile("持续授权"))
        await pc.get_by_text("确认连接", exact=True).click()
        # A receipt proves a grant even while polling and phone storage are pending.
        await expect(pc.locator("#dialogTitle")).to_have_text("电脑已授权")
        await expect(pc.locator("#dialogBody")).to_contain_text(phone_tag)
        await expect(pc.get_by_text("完成",exact=True)).to_be_visible()
        await pc.get_by_text("查看设备",exact=True).click()
        permission=pc.locator(".grantRow").filter(has_text=phone_tag).get_by_role("button",name=re.compile("^权限"))
        await expect(permission).to_be_focused()
        await expect(permission).to_be_in_viewport()
        # This scan came from the toolbar after a Settings pairing was closed.
        await pc.keyboard.press("Escape")
        await expect(pc.locator("#devices")).to_be_focused()
        await pc.locator("#close").click()
        await pc.unroute("**/rpc",pair_loss)
        assert confirms==[True]
        # The initial watch can change the menu or bring a pending decision.
        try:
            await asyncio.wait_for(first_watch.wait(),10)
            await app.wait_for_function("()=>online&&catalog&&!refreshing")
            assert device_ui.tour_offers==0
        finally:
            release_first.set()
        await app.get_by_text("used a",exact=True).wait_for()
        await app.locator('#tour[data-topic="task"]').wait_for()
        await app.locator("#commands").click()
        await expect(app.locator("#choicePanel #tour")).to_be_visible()
        await app.locator("#tour .primary").click()
        await device_ui.tour(capture,store)
        assert (claims,approved)==(5,2)
        assert '"token"' not in json.dumps(store["target"])
        # Reopen an older single-route installation before adding a second real host.
        store["target"]=store["target"]["entries"][0]["target"]
        # UI24: a fast tap on quota can precede the first grant on cold start.
        started,release_grant=store["grant_gate"]=asyncio.Event(),asyncio.Event()
        device_ui.list_offline=True
        store["offline_quota"]="claude"
        try:
            await app.reload()
            await asyncio.wait_for(started.wait(),5)
            await app.locator("#switcher").click()
            await app.locator("#drawerQuota").click()
            await expect(app.locator(".quotaList")).to_have_text("正在核对权限…")
            release_grant.set()
            await expect(app.locator(".quotaList section")).to_have_count(3)
            await expect(app.locator(".quotaList")).to_contain_text("暂时连不上电脑")
            await expect(app.locator(".quotaList")).to_contain_text("剩余 43%")
        finally:
            del store["grant_gate"],store["offline_quota"]
            device_ui.list_offline=False
            release_grant.set()
        await app.wait_for_function("()=>!refreshing")
        await app.evaluate("refresh()")
        await expect(app.locator(".quotaList")).to_contain_text("剩余 87%")
        await expect(app.locator(".quotaList")).not_to_contain_text("暂时连不上电脑")
        await app.locator("#close").click()
        await app.get_by_text("used a",exact=True).wait_for()
        assert device_ui.tour_offers==1
        await expect(app.locator("#tour")).to_have_count(0)
        await device_ui.foreground(visibility)

        async def second_host(_, url):
            other = await view(1000,720)
            await other.goto(url)
            await other.wait_for_function("()=>online")
            await other.locator("#settings").click()
            await other.locator("#pairComputer").click()
            code = await other.locator("canvas").screenshot()
            invitation=zxingcpp.read_barcode(Image.open(io.BytesIO(code))).text
            await device_ui.computers(other,invitation,store,capture)
            await other.close()

        await main(second_host)
        assert pairing_steps[:6]==cancelled+["pair_claim","disconnect","pair_claim"],pairing_steps
        await device_ui.offline_switch(store)
        await app.get_by_text("used a",exact=True).wait_for()
        await device_ui.interrupted_grant()
        device,=await pc.evaluate("rpc('devices')")
        assert phone_tag=="手机 · "+device["peer"][:8]
        async def change_scope(enabled,files=True,**options):
            await pc.evaluate("grant=>rpc('scope',grant)",dict(peer=device["peer"],workspace=True,files=files,decide=enabled,**options))
        assert device["persistent"] and device["expires"] is None
        await app.locator("#switcher").click()
        await app.locator("#disconnect").click()
        await device_ui.settings_grants(change_scope,visibility,phone_tag)
        notices=app.get_by_role("switch",name="后台审批提醒")
        await expect(notices).to_have_attribute("aria-checked","false")
        # A delayed scope read alone must not restore controls during a list outage.
        defaults=app.get_by_text("新任务默认设置",exact=True)
        await notices.focus()
        device_ui.list_offline=True
        try:
            await app.evaluate("refresh()")
            await expect(defaults).to_have_count(0)
            await app.evaluate("queryScope()")
            await expect(notices).to_have_count(0)
            await expect(app.locator(".settingsAccess",has_text="后台审批提醒")).to_be_focused()
            await app.locator("#replayTour").click()
            await expect(app.locator("#dialogError")).to_contain_text("连接电脑后")
        finally:
            device_ui.list_offline=False
            await app.wait_for_function("()=>!refreshing")
            await app.evaluate("refresh()")
        await expect(defaults).to_be_visible()
        await expect(app.locator("#dialogError")).to_be_empty()
        await expect(notices).to_have_attribute("aria-checked","false")
        started,release_notice=store["notice_gate"]=asyncio.Event(),asyncio.Event()
        try:
            await app.get_by_role("switch",name="后台审批提醒",checked=False).click()
            await asyncio.wait_for(started.wait(),5)
            await app.locator("#close").click()
            await app.locator("#switcher").click()
            await app.locator("#disconnect").click()
            await expect(app.locator(".noticeSettings")).to_be_visible()
        finally:
            del store["notice_gate"]
            release_notice.set()
        await expect(notices).to_have_attribute("aria-checked","true")
        assert store.get("enabled")
        # Stopping alerts is local even while the computer has yet to reply.
        await app.locator("#close").click()
        await app.wait_for_function("()=>!scopeRequest&&!catalogRequest")
        started,release_grant=store["grant_gate"]=asyncio.Event(),asyncio.Event()
        try:
            await app.locator("#switcher").click()
            await app.locator("#disconnect").click()
            await asyncio.wait_for(started.wait(),5)
            await expect(notices).to_have_attribute("aria-checked","true")
            await notices.click()
            await expect(notices).to_have_count(0)
            assert not store["enabled"]
        finally:
            del store["grant_gate"]
            release_grant.set()
        await expect(notices).to_have_attribute("aria-checked","false")
        await notices.click()
        await expect(notices).to_have_attribute("aria-checked","true")
        # Android also lets the user stop alerts from the ongoing notification.
        for background in (True,False):
            if background:await visibility(app,True)
            else:await app.evaluate("window.dispatchEvent(new Event('blur'))")
            store["enabled"]=False
            if background:await visibility(app,False)
            else:await app.evaluate("window.dispatchEvent(new Event('focus'))")
            await app.get_by_role("switch",name="后台审批提醒",checked=False).click()
            await expect(notices).to_have_attribute("aria-checked","true")
            assert store.get("enabled")
        await app.locator("#close").click()
        await device_ui.speech(capture)
        await app.locator("#modelPicker").click()
        assert not await app.locator("#effortRange").count()
        await app.locator('[data-model="b"]').click()
        await app.locator("#text").fill("请继续检查手机端。")
        await app.locator("#send").click()
        await pc.get_by_text("used b",exact=True).wait_for()
        await app.get_by_text("used b",exact=True).wait_for()
        # The final text can precede the idle roster. While stopping the
        # same plus button may open the project directly without upload.
        await expect(app.locator("#attach")).to_have_accessible_name("添加附件或浏览项目",timeout=12000)
        await pc.context.grant_permissions(["clipboard-write","clipboard-read"])
        await pc.bring_to_front()
        # UTF-8 byte limit applies to the whole paste, including the selection.
        text=pc.locator("#text")
        await text.fill("原稿")
        await pc.evaluate("navigator.clipboard.writeText('中'.repeat(11000))")
        await text.press("Control+v")
        await expect(pc.locator("#banner")).to_contain_text("32 KiB")
        await expect(text).to_have_value("原稿")
        await text.select_text()
        await pc.evaluate("navigator.clipboard.writeText('x'.repeat(32765)+'尾')")
        await text.press("Control+v")
        await pc.wait_for_function("()=>document.getElementById('text').value.endsWith('尾')")
        await text.fill("")
        for selector in (".msg.me",".msg:not(.me)"):
            row=pc.locator("#messages "+selector).last
            await row.locator(".copyAnswer").click()
            assert await pc.evaluate("navigator.clipboard.readText()")==await row.locator(".bubble").inner_text()
        # An exposed Web Share API need not accept this message. A rejection
        # keeps the preview in place and never copies without another click.
        await pc.evaluate("""()=>{
          const test=window.textShare={supported:true,copies:[],calls:[]};
          navigator.clipboard.writeText=async text=>test.copies.push(text);
          Object.defineProperties(navigator,{
            canShare:{configurable:true,value:({text})=>test.supported&&!!text},
            share:{configurable:true,value:async({text})=>{
              test.calls.push(text);throw new DOMException("Blocked","NotAllowedError");
            }}
          });
        }""")
        try:
            action=pc.locator(".shareChoices button").first
            for label in ("分享文本","复制文本"):
                await row.locator(".messageMore").press("Enter")
                await pc.locator("#choicePanel").get_by_text("分享",exact=True).click()
                await expect(action).to_have_text(label)
                await action.press("Enter")
                if label=="分享文本":
                    await expect(pc.locator("#dialogError")).to_contain_text("复制")
                    await expect(action).to_be_focused()
                    assert not await pc.evaluate("textShare.copies.length")
                    await pc.keyboard.press("Escape")
                    await pc.evaluate("textShare.supported=false")
            await expect(pc.locator("#modal")).to_be_hidden()
            assert await pc.evaluate("textShare.calls.length===1&&textShare.copies.length===1&&textShare.calls[0]===textShare.copies[0]")
        finally:
            await pc.evaluate("delete navigator.clipboard.writeText;delete navigator.canShare;delete navigator.share;delete window.textShare")
        # The desktop text fallback confirms the copy in the conversation
        # after closing the preview, never in the next message's dialog.
        await pc.evaluate('Object.defineProperty(navigator,"share",{value:undefined,configurable:true})')
        try:
            await row.locator(".messageMore").click()
            await pc.locator("#choicePanel").get_by_text("分享",exact=True).click()
            await pc.locator(".shareChoices").get_by_text("复制文本",exact=True).click()
            await expect(pc.locator("#modal")).to_be_hidden()
            await expect(pc.locator("body>.toast").last).to_have_text("已复制")
        finally:
            await pc.evaluate("delete navigator.share")
        # Browsers without the async Clipboard API still support a user-initiated copy.
        await pc.evaluate("""()=>{
          Object.defineProperty(navigator,"clipboard",{value:null,configurable:true});
          const node=document.createElement('div');
          const sample=document.createElement('div');
          renderResponse(sample,"> ~~~sh\\n> > report.log\\n> >>> print(1)\\n> ~~~\\n\\n    a\\n\\n    b");
          const copied=Array.from(sample.querySelectorAll("pre"),pre=>pre.textContent);
          if(json(copied)!==json(["> report.log\\n>>> print(1)","a\\n\\nb"]))throw Error("changed code example");
          const table="键 | 值\\n-- | --\\nA | 1\\n",code="~~~js\\nlet answer";
          renderResponse(node,table);
          sessionModal("代码",node);
          function grow(text,selector){
            const selected=node.querySelector(selector),selection=getSelection();
            selection.selectAllChildren(selected);
            const value=selection.toString(),next=document.createDocumentFragment();
            renderResponse(next,text);
            extendResponse(node,next);
            if(!value||!selected.isConnected||selection.toString()!==value)throw Error("lost "+selector);
          }
          const prefix=table+"B | 2\\n"+code;
          grow(table+"B | 2\\n~~~js\\n","td");
          const copy=node.querySelector(".snippet button");
          if(!copy.disabled)throw Error("empty code could overwrite the clipboard");
          grow(prefix,"td");
          if(!copy.isConnected||copy.disabled)throw Error("code copy did not become available");
          grow(prefix+" = 42;\\n~~~","pre");
          if(node.querySelectorAll("tr").length!==3||node.querySelectorAll("pre").length!==1)
            throw Error("missing table row or nested code block");
          const line=prefix+" = 42;\\n~~~\\n- Keep **bold";
          const staged=document.createDocumentFragment();
          renderResponse(staged,line);
          extendResponse(node,staged);
          const word=node.querySelector("li").firstChild,next=document.createDocumentFragment();
          getSelection().setBaseAndExtent(word,0,word,4);
          renderResponse(next,line+"**");
          extendResponse(node,next);
          if(getSelection().toString()!=="Keep"||!node.querySelector("li strong"))throw Error("closing markup");
        }""")
        await pc.locator("#modal .snippet button").click()
        await expect(pc.locator("#modal .snippet button")).to_have_text("已复制")
        await pc.evaluate("delete navigator.clipboard")
        assert await pc.evaluate("navigator.clipboard.readText()")=="let answer = 42;"
        await pc.locator("#close").click()
        await capture(pc,"desktop")
        await capture(app,"phone")
        # System bars are already outside the WebView. Keep the first tap
        # target reachable and leave no empty status row below the composer.
        await expect(app.locator("#receipt")).to_be_empty()
        assert await app.evaluate("""()=>{
            const rect=id=>document.getElementById(id).getBoundingClientRect();
            const menu=rect("switcher"),gap=innerHeight-rect("composer").bottom;
            return menu.top>=0&&menu.top<=8&&menu.height>=48&&gap>=4&&gap<=12;
        }""")
        # A landscape keyboard leaves enough width to show a lost
        # receipt alongside the next draft, with both actions reachable.
        screen_size=app.viewport_size
        try:
            await app.set_viewport_size({"width":670,"height":198})
            await app.evaluate("""()=>{
              showReceipt($("receipt"),{check:true,message:checkReason(Error("OFFLINE"))});
              $("text").focus();
            }""")
            await expect(app.locator("#receipt button")).to_be_in_viewport(ratio=.99)
            await expect(app.locator("#text")).to_be_in_viewport(ratio=.99)
            await expect(app.locator("#send")).to_be_in_viewport(ratio=.99)
        finally:
            await app.evaluate("receiptKey=null;receipt()")
            await app.set_viewport_size(screen_size)
        (b.project/"plan.md").write_text("概要\nUI preview safe <script>demo</script>")
        large=b.project/"超限.bin"
        with large.open("wb") as out:out.truncate(64*1024*1024+1)
        broken=b.project/"截断.png"
        broken.write_bytes(b"\x89PNG\r\n\x1a\ninvalid")
        # A member inherits its archive's read policy. Rotating the policy
        # must close the open member even if files stays enabled.
        package=b.project/"预览  文件.zip"
        with zipfile.ZipFile(package,"w") as archive:
            archive.writestr("加密.txt","locked")
            archive.writestr("未选中.bin",b"x"*600000)
            archive.writestr("超长.html",b"x"*(16*1024*1024+1),zipfile.ZIP_DEFLATED)
            archive.writestr("损坏.png",b"\x89PNG\r\n\x1a\ninvalid")
            archive.writestr("损坏.pdf",b"%PDF-1.7\ninvalid")
            archive.writestr("摘要.html","<h1>项目摘要</h1>")
        # The first entry declares encryption in the central directory.
        packed=bytearray(package.read_bytes())
        central=packed.index(b"PK\x01\x02")
        footer=len(packed)-22
        packed[central+8]|=1
        with zipfile.ZipFile(package) as archive:
            first_selected=archive.getinfo("超长.html").header_offset
        package.write_bytes(packed)
        await change_scope(True,preview_only=True)
        await app.evaluate("queryScope()")
        # A connected phone can reach the current project from the drawer
        # without asking the computer for locations outside its grant.
        await app.locator("#switcher").click()
        folder_button=app.locator(".navDrawer #dialogTitle + #drawerFiles")
        await expect(folder_button).to_have_accessible_name("浏览项目文件")
        await folder_button.tap()
        await expect(app.locator(".filePane .fileTrail")).to_be_visible()
        await app.locator(".fileScopeHelp summary").tap()
        await expect(app.locator(".fileScopeHelp p")).to_contain_text("已配对设备")
        await expect(app.locator(".dialogTop #drawerFiles")).to_have_count(0)
        await app.locator("#dialogBack").click()
        await expect(folder_button).to_be_focused()
        await app.locator("#close").click()
        await app.locator("#attach").click()
        await app.get_by_text("浏览项目文件",exact=True).click()
        viewer=app.locator("#fileViewer")
        await stream_archive(app,b.project,store)
        # Message paths and older hosts omit size. Keep the host's limit
        # authoritative and allow only a copy under the preview-only grant.
        await app.evaluate("""name=>messageFiles.open({name,path:name,
            project:current.project,fileSession:current.session})""",large.name)
        await expect(viewer).to_contain_text("超过 64 MiB")
        await expect(viewer.locator(".fileActions button:visible")).to_have_text(["复制路径"])
        await app.locator("#fileClose").click()
        entry=app.locator('.fileEntry[title="预览  文件.zip"] b')
        assert await entry.inner_text()==package.name
        reads=store["zip_reads"]=[]
        await entry.click()
        await viewer.get_by_text("加密.txt",exact=True).click()
        await expect(viewer.locator(".problem")).to_contain_text("加密")
        # Neither opening the directory nor rejecting encryption reads any payload.
        assert reads==[(0,0),(footer,22),(central,footer-central)],reads
        await expect(viewer).not_to_contain_text("保存")
        for name in ("超长.html","损坏.png","损坏.pdf"):
            await viewer.get_by_text(name,exact=True).click()
            await expect(viewer).to_contain_text("请在电脑上")
            if name=="超长.html":await expect(viewer).to_contain_text("文本预览上限（16 MiB）")
            await expect(viewer).not_to_contain_text("保存")
            await expect(viewer).not_to_contain_text("下载")
            await viewer.get_by_label("返回压缩包").click()
        await viewer.get_by_text("摘要.html",exact=True).click()
        await expect(viewer.locator(".fileHtml h1")).to_have_text("项目摘要")
        # Back reuses the pinned directory. No reads of the large sibling or the index.
        assert all(first_selected<=pos<pos+length<=central for pos,length in reads[3:]),reads
        # Reopening the same ZIP and choosing a member are separate
        # actions. Each checks the host once, even with every range cached.
        await app.locator("#fileClose").click()
        reads.clear()
        await entry.click()
        await expect(viewer.get_by_text("摘要.html",exact=True)).to_be_visible()
        assert reads==[(0,0)],reads
        await viewer.get_by_text("摘要.html",exact=True).click()
        await expect(viewer.locator(".fileHtml h1")).to_have_text("项目摘要")
        assert reads==[(0,0),(0,0)],reads
        del store["zip_reads"]
        await expect(viewer.get_by_role("button",name="保存到设备")).to_have_count(0)
        await change_scope(True)
        await app.evaluate("queryScope()")
        await expect(viewer).to_be_hidden()
        # An unsupported prefix should not transfer an entire file. An
        # explicit export must still produce every byte of the original.
        binary=b.project/"原始数据.bin"
        binary.write_bytes(b"\0"+b"data"*50000)
        reads=store["binary_reads"]=[]
        await app.evaluate("""name=>messageFiles.open({name,path:name,
            project:current.project,fileSession:current.session})""",binary.name)
        await expect(viewer.locator(".unavailable")).to_contain_text("无法预览")
        assert 0<sum(reads)<=64,reads
        save=viewer.get_by_role("button",name="保存到设备")
        await save.click()
        await expect(save).to_be_enabled()
        assert device_ui.exports.pop(binary.name)==binary.read_bytes()
        assert sum(reads)==binary.stat().st_size
        del store["binary_reads"]
        await app.locator("#fileClose").click()
        # A replaced archive must never satisfy a member read from the old index.
        await app.evaluate("""name=>messageFiles.open({name,path:name,
            project:current.project,fileSession:current.session})""",package.name)
        member=viewer.get_by_text("摘要.html",exact=True)
        await expect(member).to_be_visible()
        save=viewer.get_by_role("button",name="保存到设备")
        await save.click()
        await expect(save).to_be_enabled()
        assert device_ui.exports.pop(package.name)==packed
        with package.open("ab") as out:out.write(b"!")
        await member.click()
        await expect(viewer.locator(".problem")).to_contain_text("文件已更新")
        await app.locator("#fileClose").click()
        # Same browser and preview for a task and a computer location. Editing
        # another grant must not leave the previous location or its bytes open.
        await app.locator("#text").fill("目录浏览不应丢失草稿")
        store["offline_directory"]=True
        await app.locator("#taskFolder").click()
        retry=app.locator(".fileStatus").get_by_text("重试",exact=True)
        await expect(retry).to_be_visible()
        await touch_targets(app,".fileStatus button")
        await retry.press("Enter")
        await expect(app.locator(".filePane")).to_contain_text("plan.md")
        await expect(app.locator(".fileEntry").first).to_be_focused()
        await expect(app.locator("#dialogBack")).to_be_hidden()
        await capture(app,"phone-task-files")
        row=app.locator('.fileEntry[title="超限.bin"]')
        await expect(row).to_contain_text("超过 64 MiB")
        # Two failed queries must narrow and then restore the same listing.
        for term in ("plan.md",""):
            store["offline_directory"]=True
            await app.get_by_label("搜索当前目录").fill(term)
            await expect(retry).to_be_visible()
            await expect(app.locator('.fileEntry[title="plan.md"]')).to_be_visible()
            await expect(row).to_have_count(0 if term else 1)
        # Even a successful empty search must leave the original rows
        # available when a disconnect interrupts clearing the field.
        search=app.get_by_label("搜索当前目录")
        await search.fill("no-such-fixture.txt")
        await expect(app.locator(".fileStatus")).to_have_text("没有匹配的项目")
        store["offline_directory"]=True
        await search.press("Escape")
        await expect(retry).to_be_visible()
        await expect(row).to_contain_text("超过 64 MiB")
        # An explicit denial retires every filter for this directory.
        denied=asyncio.Event()
        denied.set()
        store["deny_search"]=asyncio.Event(),denied
        await search.fill("plan.md")
        await expect(app.locator(".fileStatus")).to_contain_text("不在授权范围内")
        store["offline_directory"]=True
        await search.press("Escape")
        await expect(retry).to_be_visible()
        await expect(app.locator(".filePane .fileEntry")).to_have_count(0)
        await retry.press("Enter")
        await expect(row).to_contain_text("超过 64 MiB")
        # With size already known, do not read even if the file has since shrunk.
        large.write_bytes(b"new")
        await app.wait_for_function("()=>sessionReady()&&!$('text').disabled")
        await row.click(button="right")
        await expect(app.locator("#choicePanel button")).to_have_text(["文件信息","复制路径","引用路径"])
        # The conversation can reconnect after the file list. Lose and
        # restore readiness without closing the reader's open context menu.
        await app.evaluate("""async()=>{
          const previous=watchError,first=$("choicePanel").querySelector("button");
          try{
            watchError="OFFLINE";controls();await Promise.resolve();
            if(!first.isConnected||!$("choicePanel").querySelector("button:last-child").disabled)
              throw Error("reading a file should survive a paused conversation");
          }finally{watchError=previous;controls();}
          await Promise.resolve();
          if(!first.isConnected||$("choicePanel").querySelector("button:last-child").disabled)
            throw Error("reconnecting closed the menu or left the action disabled");
        }""")
        await app.locator("#choicePanel").get_by_text("文件信息",exact=True).click()
        await expect(viewer).to_contain_text("超过 64 MiB")
        await expect(viewer.locator(".fileActions button:visible")).to_have_text(["引用路径","复制路径"])
        await app.locator("#fileClose").click()
        await app.locator('.fileEntry[title="截断.png"]').click()
        await expect(viewer).to_contain_text("无法显示此图片")
        await expect(viewer.get_by_role("button",name="作为附件添加")).to_have_count(0)
        save=viewer.get_by_role("button",name="保存到设备")
        await save.click()
        await expect(save).to_be_enabled()
        assert device_ui.exports.pop(broken.name)==broken.read_bytes()
        await app.locator("#fileClose").click()
        await choose_field(app,".fileSearch select","modified")
        # The refreshed directory sees the smaller file even if its earlier
        # preview was too large. Its menu must follow the updated listing.
        await expect(row).to_contain_text("3 B")
        await row.press("Shift+F10")
        await expect(app.locator("#choicePanel")).to_contain_text("保存到设备")
        await app.keyboard.press("Escape")
        # A delayed directory read can cross a change of approval authority.
        started,release=store["deny_search"]=asyncio.Event(),asyncio.Event()
        await app.get_by_label("搜索当前目录").fill("plan.md")
        await app.get_by_text("plan.md",exact=True).click(button="right")
        await expect(app.locator("#fileViewer")).to_be_hidden()
        await app.locator("#choicePanel").get_by_text("分享文件",exact=True).click()
        await expect(app.locator("#fileViewer").get_by_role("button",name="分享文件",exact=True)).to_be_enabled()
        assert device_ui.shared_file==("plan.md",(b.project/"plan.md").read_bytes())
        # The host denies old revisions. A fresh listing under the new
        # grant must preserve the original file and its return target.
        try:
            await asyncio.wait_for(started.wait(),6)
            await change_scope(False)
        finally:
            release.set()
        await expect(app.locator(".fileStatus")).to_be_empty()
        await expect(viewer).to_be_visible()
        await app.locator("#fileClose").click()
        await expect(app.get_by_label("搜索当前目录")).to_have_value("plan.md")
        await expect(app.locator(".fileSearch .fieldPicker")).to_have_text("最近修改")
        await expect(app.locator('.fileEntry[title="plan.md"]')).to_be_focused()
        await app.locator("#close").click()
        await change_scope(True)
        await app.evaluate("queryScope()")
        await expect(app.locator("#text")).to_have_value("目录浏览不应丢失草稿")
        pages=b.project/"分页"
        pages.mkdir()
        for i in range(501):
            (pages/f"文件 {i:03}.md").touch()
        await pc.locator("#settings").click()
        await pc.locator("#devices").click()
        await pc.get_by_text("权限",exact=True).click()
        await pc.locator("#fileMode").select_option("custom")
        await pc.get_by_text("选择文件夹",exact=True).click()
        await pc.locator(".filePane").get_by_text("主目录",exact=True).click()
        size=pc.viewport_size
        await pc.set_viewport_size({"width":820,"height":360})
        await pc.locator(".filePane").get_by_text("分页",exact=True).click()
        await expect(pc.locator(".fileStatus")).to_have_text("没有可进入的子文件夹")
        await expect(pc.locator(".fileTrail [aria-current]")).to_be_in_viewport()
        await expect(pc.get_by_label("文件排序").locator("option")).to_have_text(["名称","最近修改"])
        pick_folder=pc.get_by_text("选择此文件夹",exact=True)
        await expect(pick_folder).to_be_enabled()
        moved_pages=pages.with_name("暂移分页目录")
        pages.rename(moved_pages)
        try:
            await pc.get_by_label("文件排序").select_option("modified")
            await expect(pc.locator(".fileStatus")).to_contain_text("已移动")
            await expect(pick_folder).to_be_disabled()
        finally:
            moved_pages.rename(pages)
        await pc.get_by_label("文件排序").select_option("name")
        await expect(pick_folder).to_be_enabled()
        await pc.locator("#dialogBack").click()
        await pc.set_viewport_size(size)
        await pick_folder.click()
        await pc.locator("#fileExport").uncheck()
        manual=pc.get_by_label("授权目录路径")
        await manual.fill(str(b.project/"bin"))
        await expect(pc.get_by_text("保存权限",exact=True)).to_be_disabled()
        await pc.get_by_text("添加",exact=True).click()
        await pc.locator(".fileGrantOptions .row").filter(has_text=str(b.project/"bin")).get_by_text("移除").click()
        extra_root=b.project/("shared-"*10+"  资料")
        extra_root.mkdir()
        await manual.fill(str(extra_root))
        await pc.get_by_text("添加",exact=True).click()
        assert await pc.locator(".fileGrantOptions span").last.inner_text()==str(extra_root)
        # Equivalent paths are one grant. A rejected folder must not discard the others.
        await manual.fill(str(extra_root)+"/")
        await manual.press("Enter")
        await expect(pc.locator(".fileGrantOptions span")).to_have_count(2)
        await manual.fill(str(b.project/"missing-folder"))
        await pc.set_viewport_size({"width":820,"height":360})
        await manual.press("Enter")
        await expect(manual).to_be_focused()
        await expect(manual).to_be_in_viewport(ratio=0.95)
        await pc.set_viewport_size(size)
        await save_scope.click()
        await expect(pc.locator("#dialogError")).to_contain_text("未保存")
        await expect(manual).to_be_focused()
        await expect(pc.locator("#fileExport")).not_to_be_checked()
        # After a removal the previous directory can take the exact same
        # position. Two taps at that position may delete only one row.
        await pc.locator(".fileGrantOptions").evaluate("""options=>{
          const tap=()=>[...options.querySelectorAll(".row button.quiet")].at(-1)
            .dispatchEvent(new MouseEvent("click",{detail:1,clientX:145,clientY:92,cancelable:true}));
          tap();tap();
        }""")
        await expect(pc.locator(".fileGrantOptions .row").filter(has_text=str(extra_root))).to_be_focused()
        await capture(pc,"desktop-file-access")
        await pc.get_by_text("保存权限",exact=True).click()
        await expect(pc.locator("#dialogTitle")).to_have_text("已配对设备")
        await expect(pc.locator("#dialogBody")).to_contain_text("自定义目录 · 仅预览")
        await expect(pc.locator("#dialogBody")).to_contain_text("审批和回答问题")
        await pc.locator("#close").click()
        await app.locator("#switcher").click()
        await expect(folder_button).to_have_accessible_name("电脑文件")
        await capture(app,"phone-drawer-files")
        await touch_targets(app,".navDrawer #drawerFiles,#close")
        await folder_button.tap()
        locations=app.locator(".filePane>.results .fileEntry")
        await expect(locations).to_have_count(2)
        assert await locations.last.locator("small").evaluate("s=>s.innerText===s.textContent&&s.scrollWidth<=s.clientWidth+1")
        await capture(app,"phone-file-access")
        await locations.last.click()
        crumb=app.locator(".fileTrail [aria-current]")
        await expect(crumb).to_have_text(extra_root.name)
        deep=extra_root/("子目录"*15+"测试版")
        deep.mkdir()
        await crumb.click()
        await app.locator(".fileEntry").get_by_text(deep.name,exact=True).click()
        portrait=app.viewport_size
        await expect(crumb).to_have_accessible_name(deep.name)
        for viewport in [{"width":850,"height":390},{"width":320,"height":305},portrait]:
            await app.set_viewport_size(viewport)
            await expect(crumb).to_be_in_viewport(ratio=0.98)
            assert await crumb.evaluate("""b=>{
              const suffix=b.lastElementChild||b;
              return suffix.scrollWidth<=suffix.clientWidth+1;
            }""")
        await app.locator("#dialogBack").click()
        await app.locator("#dialogBack").click()
        await expect(locations.last).to_be_focused()
        await locations.first.click()
        await choose_field(app,".fileSearch select","size")
        await app.get_by_text("plan.md",exact=True).click()
        await expect(app.locator(".filePreview")).to_contain_text("概要")
        await expect(app.locator(".fileActions button:visible")).to_have_text(["复制路径"])
        # A denied path copy remains keyboard-retryable. Retry clears its error.
        path_copy=viewer.get_by_role("button",name="复制路径",exact=True)
        restore=await app.evaluate_handle("""()=>{
          const saved=Object.getOwnPropertyDescriptor(navigator,"clipboard");
          Object.defineProperty(navigator,"clipboard",{value:null,configurable:true});
          document.execCommand=()=>false;
          return ()=>{
            delete navigator.clipboard;delete document.execCommand;
            if(saved)Object.defineProperty(navigator,"clipboard",saved);
          };
        }""")
        try:
            await path_copy.press("Enter")
            await expect(viewer.locator(".problem")).to_contain_text("剪贴板")
            await expect(path_copy).to_be_focused()
            await app.evaluate('document.execCommand=()=>true')
            await app.keyboard.press("Enter")
            await expect(viewer.locator(".toast")).to_have_text("已复制相对路径")
            await expect(viewer.locator(".problem")).to_be_empty()
            # A successful copy of the other kind also retires the denial.
            content=viewer.get_by_role("button",name="复制正文",exact=True)
            for denied,retry in [(content,path_copy),(path_copy,content)]:
                await app.evaluate("document.execCommand=()=>false")
                await denied.press("Enter")
                await expect(viewer.locator(".problem")).to_contain_text("剪贴板")
                await app.evaluate("document.execCommand=()=>true")
                await retry.press("Enter")
                await expect(viewer.locator(".toast")).to_contain_text("已复制")
                await expect(viewer.locator(".problem")).to_be_empty()
            # A failed directory copy must not leave the last success visible.
            await app.locator("#fileClose").click()
            entry=app.locator('.fileEntry[title="plan.md"]')
            tip=app.locator("#modal>.toast")
            for allowed in (True,False):
                await app.evaluate("ok=>document.execCommand=()=>ok",allowed)
                await entry.press("Shift+F10")
                await app.locator("#choicePanel").get_by_role("button",name="复制路径",exact=True).press("Enter")
                if allowed:await expect(tip).to_have_text("已复制相对路径")
            await expect(app.locator("#dialogError")).to_contain_text("剪贴板")
            assert not await tip.count()
            await entry.press("Enter")
            await expect(viewer).to_be_visible()
        finally:
            await restore.evaluate("run=>run()")
            await restore.dispose()
        await change_scope(True)
        await app.evaluate("readScope()")
        await expect(app.locator("#fileViewer")).to_be_hidden()
        await expect(app.locator("#modal")).to_be_hidden()
        await expect(app.locator("#text")).to_have_value("目录浏览不应丢失草稿")
        await app.locator("#text").fill("")
        twins=[b.project/name/"报表" for name in ("东  区","西区")]
        for twin in twins:
            twin.mkdir(parents=True)
            (twin/"明细.txt").write_text(twin.parent.name)
        async def custom_grant(decide):
            roots=[str(b.project),str(extra_root),*map(str,twins)]
            await pc.evaluate("g=>rpc('scope',g)",dict(peer=device["peer"],workspace=True,files=True,
                file_mode="custom",file_roots=roots if decide else roots[::-1],decide=decide))
            await app.evaluate("queryScope()")
        await custom_grant(True)
        # Identical leaves and filenames still identify the selected location.
        await app.locator("#switcher").click()
        await folder_button.click()
        for twin in twins:
            root_label=str(twin.relative_to(b.project))
            location=locations.filter(has_text=str(twin))
            await location.click()
            await expect(crumb).to_have_text(root_label)
            await app.locator('.fileEntry[title="明细.txt"]').press("Enter")
            await expect(viewer.locator(".filePreview")).to_have_text(twin.parent.name)
            assert root_label in await viewer.locator(".fileInfo").inner_text()
            await app.locator("#fileClose").click()
            await app.locator("#dialogBack").click()
            await expect(location).to_be_focused()
        # An approval change rotates location IDs, but still permits project files.
        await custom_grant(False)
        await expect(app.locator("#modal")).to_be_hidden()
        access_notice=app.locator("#fileAccessNotice")
        await expect(access_notice).to_have_text("授权已更新，请重新打开「电脑文件」")
        await app.locator("#taskFolder").press("Enter")
        await app.locator('.fileEntry[title="plan.md"]').press("Enter")
        await expect(viewer.locator(".filePreview")).to_contain_text("概要")
        await change_scope(False,files=False)
        await app.evaluate("queryScope()")
        await expect(viewer).to_be_hidden()
        await expect(app.locator("#modal")).to_be_hidden()
        await expect(app.locator("#taskFolder")).to_be_hidden()
        await expect(app.locator("#commands")).to_be_focused()
        await expect(access_notice).to_have_text("电脑已关闭文件浏览权限")
        await app.locator("#switcher").click()
        await expect(app.locator(".navDrawer .entry").first).to_be_visible()
        await expect(folder_button).to_be_hidden()
        await app.locator("#close").click()
        await custom_grant(True)
        await expect(access_notice).to_have_count(0)
        for client in (pc,app):
            await directory_return(client,b.project)
        # Withhold the upload receipt while the project file grant is revoked
        # and restored. Never send a file that has left the draft.
        before_upload=len(phone_sends)
        await app.locator("#attach").click()
        await app.get_by_text("浏览项目文件",exact=True).click()
        await app.get_by_text("分页",exact=True).click()
        rows=app.locator(".filePane .fileEntry")
        await expect(rows.first).to_contain_text("文件 000.md")
        await expect(app.locator(".fileStatus button")).to_have_text("加载更多")
        assert 0<await rows.count()<60
        # A file can outgrow its listing. Recycling the button must not
        # restore the old size or offer an export that already failed.
        growing=pages/"文件 001.md"
        stamp=growing.stat()
        entry=app.locator('.fileEntry[title="文件 001.md"]')
        with growing.open("wb") as out:out.truncate(64*1024*1024+1)
        await entry.press("Enter")
        await expect(viewer).to_contain_text("超过 64 MiB")
        await app.keyboard.press("Escape")
        await app.get_by_label("搜索当前目录").focus()
        scroll=app.locator(".fileScroll")
        await scroll.evaluate("s=>s.scrollTop=s.scrollHeight/2")
        await expect(entry).to_have_count(0)
        await scroll.evaluate("s=>s.scrollTop=0")
        await expect(entry).to_contain_text("超过 64 MiB")
        await entry.press("Shift+F10")
        await expect(app.locator("#choicePanel button")).to_have_text(["文件信息","复制路径","引用路径"])
        await app.keyboard.press("Escape")
        # Even restoring the exact original listing needs fresh metadata.
        growing.write_bytes(b"")
        os.utime(growing,ns=(stamp.st_atime_ns,stamp.st_mtime_ns))
        await app.locator(".fileTrail [aria-current]").click()
        await expect(entry).to_contain_text("0 B")
        # A changed sort key can bring the same name back on page two.
        moving=pages/"文件 499.md"
        with moving.open("wb") as out:out.truncate(64*1024*1024+1)
        await choose_field(app,".fileSearch select","size")
        await expect(rows.first).to_contain_text("超过 64 MiB")
        moving.write_bytes(b"")
        await app.locator(".fileScroll").evaluate("""s=>{
            s.querySelector(".fileStatus button").focus({preventScroll:true});
            s.scrollTop=s.scrollHeight;
        }""")
        await expect(rows.last).to_contain_text("文件 500.md")
        moved=app.locator('.filePane .fileEntry[title="文件 499.md"]')
        await expect(moved).to_contain_text("0 B")
        assert await rows.count()<60
        await expect(rows.last).to_be_focused()
        # The directory can shrink under a preview while its focus is elsewhere.
        await app.keyboard.press("Enter")
        await expect(viewer).to_be_visible()
        await app.set_viewport_size({"width":844,"height":390})
        await app.keyboard.press("Escape")
        await expect(rows.last).to_be_focused()
        await expect(rows.last).to_be_in_viewport(ratio=0.95)
        await app.set_viewport_size(portrait)
        await app.keyboard.press("Shift+Tab")
        await app.set_viewport_size({"width":844,"height":390})
        await expect(moved).to_be_in_viewport(ratio=0.95)
        await expect(moved).to_be_focused()
        await app.keyboard.press("Enter")
        await expect(viewer.locator(".fileInfo")).to_contain_text("0 B")
        await app.keyboard.press("Escape")
        await app.set_viewport_size(portrait)
        # The surviving row stays mounted from input through the new first page.
        kept=await rows.last.evaluate_handle("row=>row")
        await app.get_by_label("搜索当前目录").fill("500.MD")
        await expect(rows).to_have_count(1)
        await expect(app.locator(".fileStatus")).to_be_empty()
        assert await kept.evaluate("row=>row.isConnected&&row.getClientRects().length>0")
        await kept.dispose()
        await expect(rows).to_contain_text("文件 500.md")
        # A landscape keyboard can pan and shrink only the visual viewport.
        # The search controls and first match must remain tappable together.
        await app.set_viewport_size({"width":780,"height":430})
        assert await rows.evaluate("""async row=>{
            const view=visualViewport;
            const settle=async()=>{
                view.dispatchEvent(new Event("resize"));
                await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
            };
            try{
                Object.defineProperty(view,"height",{configurable:true,value:174});
                Object.defineProperty(view,"offsetTop",{configurable:true,value:40});
                await settle();
                const search=document.querySelector(".fileSearch input");
                const targets=[row,$("dialogBack"),$("close"),document.querySelector(".fileTrail [aria-current]"),
                    search,document.querySelector(".fileSearch .fieldPicker")];
                return document.activeElement===search&&targets.every(target=>{
                    const r=target.getBoundingClientRect();
                    return r.top>=view.offsetTop&&r.bottom<=view.offsetTop+view.height&&
                        target.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
                });
            }finally{
                delete view.height;delete view.offsetTop;
                await settle();
            }
        }""")
        await app.set_viewport_size(portrait)
        # If the parent read fails, retry should recover the row we left.
        await app.evaluate("""()=>{
          const send=rpc;
          try{
            rpc=(op,args)=>op==="files"?Promise.reject(Error("OFFLINE")):send(op,args);
            $("dialogBack").click();
          }finally{rpc=send;}
        }""")
        retry=app.locator(".fileStatus").get_by_role("button",name="重试")
        await expect(retry).to_be_focused()
        await expect(retry).to_be_in_viewport()
        await expect(rows.filter(has_text="分页")).to_be_in_viewport()
        await app.keyboard.press("Enter")
        await expect(rows.filter(has_text="分页")).to_be_focused()
        store["offline_directory"]=True
        await rows.filter(has_text="分页").click()
        await expect(retry).to_be_visible()
        await expect(rows.first).to_contain_text("文件 000.md")
        # Hold the page containing the original folder. Earlier rows must
        # never become clickable before the saved position can be restored.
        assert await app.evaluate("""async()=>{
          const send=rpc;
          let release,waiting=false;
          const gate=new Promise(resolve=>release=resolve);
          try{
            rpc=async(op,args)=>{
              if(op!=="files")return send(op,args);
              if(!args.after)return {items:[{name:"首段",directory:true}],next:"rest"};
              waiting=true;await gate;
              return send(op,{...args,after:undefined});
            };
            $("dialogBack").click();document.querySelector(".fileSearch input").focus();
            await new Promise(requestAnimationFrame);
            const displayed=[...document.querySelectorAll(".filePane .fileEntry")].map(n=>n.title);
            return waiting&&!displayed.includes("首段")&&displayed.includes("分页");
          }finally{rpc=send;release();}
        }""")
        await expect(rows.filter(has_text="分页")).to_be_visible()
        await expect(app.get_by_label("搜索当前目录")).to_be_focused()
        # Keep the source directory in the draft only, even for two identical basenames.
        for twin in twins:
            await app.locator(f'.fileEntry[title="{twin.parent.name}"]').press("Enter")
            await app.locator('.fileEntry[title="报表"]').press("Enter")
            await app.locator('.fileEntry[title="明细.txt"]').press("Enter")
            await app.get_by_text("作为附件添加",exact=True).press("Enter")
            if twin!=twins[-1]:await app.locator("#taskFolder").press("Enter")
        drafts=app.locator("#attachments")
        await expect(drafts.locator(".fileFolder")).to_have_text(["东  区/报表/","西区/报表/"])
        await expect(app.locator("#attach")).to_have_accessible_name(re.compile("已选 2 个附件"))
        await expect(drafts.locator(".chip").last).to_be_in_viewport(ratio=0.95)
        assert await drafts.locator(".fileFolder").evaluate_all("labels=>labels.every(e=>e.clientWidth>0&&e.scrollWidth<=e.clientWidth)")
        await drafts.get_by_label("移除 东  区/报表/明细.txt").press("Enter")
        await expect(drafts.get_by_label("预览 西区/报表/明细.txt")).to_be_focused()
        await app.locator("#taskFolder").press("Enter")
        await app.get_by_text("plan.md",exact=True).click()
        await app.get_by_text("作为附件添加",exact=True).click()
        # Rechecking a changed grant must not blur the local editor.
        await app.locator("#text").focus()
        for enabled in (False,True):
            await custom_grant(enabled)
            await expect(app.locator("#text")).to_be_focused()
            await expect(app.locator("#attachments .chip b")).to_have_text(["明细.txt","plan.md"])
        local_note=b.project/"本机.txt"
        local_note.write_text("原始内容")
        await app.locator("#attach").click()
        async with app.expect_file_chooser() as pick_note:
            await app.get_by_text("添加图片或文件",exact=True).click()
        await (await pick_note.value).set_files(str(local_note))
        await app.locator("#text").fill("草稿中的项目文件")
        await app.locator("#send").click()
        try:
            await asyncio.wait_for(held_upload.wait(),8)
            assert phone_uploads[-2:]==["明细.txt","plan.md"]
            await expect(app.locator("#outgoing .fileCard")).to_have_count(3)
            await expect(drafts.locator(".chip button.quiet").last).to_be_disabled()
            # An editor can replace a later input while an earlier file uploads.
            local_note.write_text("本机已更新")
            await app.locator("#outgoing").get_by_label("预览 本机.txt").click()
            await expect(app.locator("#fileBody pre")).to_have_text("原始内容")
            await change_scope(True,files=False)
            await app.evaluate("queryScope()")
            await expect(app.locator("#fileBody pre")).to_have_text("原始内容")
            await app.locator("#fileClose").click()
            await expect(app.locator("#outgoing .fileCard b")).to_have_text(["本机.txt"])
            await expect(app.locator("#attachments")).to_be_hidden()
            await change_scope(True)
            await app.evaluate("queryScope()")
        finally:
            release_upload.set()
        await app.wait_for_function("()=>!busy.size")
        assert len(phone_sends)==before_upload
        await expect(app.locator("#text")).to_have_value("草稿中的项目文件")
        await expect(app.locator("#receipt")).to_contain_text("已移除 2 个项目附件")
        await expect(app.locator("#attachments .chip b")).to_have_text(["本机.txt"])
        await app.get_by_label("移除 本机.txt").click()
        # A root copy and a local namesake must remain distinguishable even at equal size.
        for _ in range(2):
            await app.locator("#taskFolder").click()
            await app.locator('.fileEntry[title="plan.md"]').click()
            await app.get_by_text("作为附件添加",exact=True).click()
        await expect(drafts.locator(".fileFolder")).to_have_text(["副本 1 · 项目根目录","副本 2 · 项目根目录"])
        await drafts.get_by_label("移除 副本 1 · plan.md（项目根目录）",exact=True).press("Enter")
        await app.locator("#attach").click()
        async with app.expect_file_chooser() as local_plan:
            await app.get_by_text("添加图片或文件",exact=True).click()
        await (await local_plan.value).set_files({"name":"plan.md","mimeType":"text/plain",
            "buffer":b"x"*(b.project/"plan.md").stat().st_size})
        await expect(drafts.locator(".fileFolder")).to_have_text("项目根目录")
        await expect(drafts.get_by_label("移除 plan.md（项目根目录）",exact=True)).to_be_visible()
        await expect(drafts.get_by_label("移除 plan.md",exact=True)).to_be_visible()
        await app.locator("#switcher").tap()
        await app.locator("#drawerComputer").tap()
        await expect(app.locator("#choicePanel #deviceDraftHint")).to_be_visible()
        await expect(app.locator("#choicePanel").get_by_text("添加电脑",exact=True)).to_be_visible()
        await app.keyboard.press("Escape")
        await app.locator("#disconnect").click()
        await app.locator(".computers").click()
        await expect(app.get_by_text("返回时请重选草稿附件",exact=False)).to_be_visible()
        await app.locator("#close").click()
        # Revocation during a held press must not submit a different set of files.
        uploads=len(phone_uploads)
        await app.locator("#send").focus()
        await app.keyboard.down("Space")
        try:
            await change_scope(True,files=False)
            await app.evaluate("queryScope()")
        finally:
            await app.keyboard.up("Space")
        await app.locator("#text").press("End")
        await app.keyboard.insert_text("。")
        await app.keyboard.press("Backspace")
        await expect(app.locator("#draftError")).to_contain_text("项目附件已移除")
        await change_scope(True)
        await app.evaluate("queryScope()")
        await expect(drafts.locator(".fileOpen")).to_have_count(1)
        await expect(drafts.get_by_label("预览 plan.md",exact=True)).to_be_visible()
        await expect(app.locator("#text")).to_have_value("草稿中的项目文件")
        assert len(phone_sends)==before_upload and len(phone_uploads)==uploads
        # Changing tasks preserves the text only. Warn as the files leave the draft.
        await app.locator("#switcher").click()
        await app.locator("#dialogBody .log").first.click()
        await expect(app.locator("#shell>.toast")).to_have_text("返回时请重选附件")
        await expect(app.locator("#attachments .chip")).to_have_count(0)
        await app.locator("#switcher").click()
        await app.locator(f'#dialogBody .entry[data-session="{key}"]').click()
        await expect(app.locator("#text")).to_have_value("草稿中的项目文件")
        await expect(app.locator("#attachments .chip")).to_have_count(0)
        await app.locator("#text").fill("")
        # Removing a copy can shift another button under the same fingertip.
        await app.locator("#attach").click()
        async with app.expect_file_chooser() as duplicate:
            await app.get_by_text("添加图片或文件",exact=True).click()
        # Unicode normalization must not leave visually identical labels on
        # different uploads, nor replace the name sent to the host.
        assert await app.evaluate(r"""()=>{
          const files=["cafe\u0301.txt","café.txt"].map(name=>new File(["a"],name));
          const items=messageFiles.localAttachments(files);
          return items[0].copyNumber===1&&items[1].copyNumber===2&&items[0].name!==items[1].name;
        }""")
        # Keep the distinguishing part of similarly named attachments visible before sending.
        reports=["门店反馈-"+region+"-最终汇总.txt" for region in ("华东","西南")]
        await (await duplicate.value).set_files([
            {"name":name,"mimeType":"text/plain","buffer":data}
            for name,data in zip(reports+["a.txt","a.txt"],(b"east",b"west",b"a",b"b"))])
        await expect(drafts.locator(".chip b")).to_have_text(reports+["a.txt","a.txt"])
        assert await drafts.locator(".chip b,.chip b bdi").evaluate_all(
            "nodes=>nodes.every(n=>n.clientWidth>0&&n.scrollWidth<=n.clientWidth&&n.scrollHeight<=n.clientHeight)")
        previous_size=app.viewport_size
        try:
            await app.set_viewport_size({"width":890,"height":510})
            await app.locator("#text").press("Shift+Tab")
            last=drafts.get_by_label("移除 a.txt（本机 2）")
            await expect(last).to_be_focused()
            await app.set_viewport_size({"width":360,"height":570})
            await expect(last).to_be_in_viewport(ratio=.95)
            # Reading a different attachment takes precedence over an off-screen tab stop.
            await drafts.evaluate("tray=>{tray.scrollTop=0;return new Promise(requestAnimationFrame)}")
            await app.set_viewport_size({"width":350,"height":540})
            await expect(drafts.locator(".fileOpen").first).to_be_in_viewport(ratio=.95)
            await last.press("Shift+Tab")
            opener=drafts.get_by_label("预览 a.txt（本机 2）")
            await opener.press("Enter")
            await expect(app.locator("#fileBody pre")).to_have_text("b")
            await app.set_viewport_size({"width":700,"height":320})
            await app.keyboard.press("Escape")
            await expect(opener).to_be_focused()
            await expect(opener).to_be_in_viewport(ratio=.95)
        finally:
            await app.set_viewport_size(previous_size)
        for name in reports:
            await drafts.get_by_label("移除 "+name,exact=True).press("Enter")
        await expect(drafts.locator(".fileFolder")).to_have_text(["本机 1","本机 2"])
        await expect(drafts.get_by_label("移除 a.txt（本机 2）")).to_be_visible()
        await drafts.evaluate("""tray=>{
          for(let i=0;i<2;i++)tray.querySelector("button.quiet").dispatchEvent(
            new MouseEvent("click",{bubbles:true,detail:1,clientX:140,clientY:320}));
        }""")
        await expect(drafts.locator(".chip")).to_have_count(1)
        await drafts.get_by_label("移除 a.txt",exact=True).press("Enter")
        await expect(drafts.locator(".chip")).to_have_count(0)
        # Send through the phone bridge, then reopen from the owner's independently
        # projected timeline. Preview and export are the same actions for both sources.
        buf=io.BytesIO()
        Image.new("RGB",(32,32),"#1c9568").save(buf,format="PNG")
        photo=buf.getvalue()
        (b.project/"test.png").write_bytes(photo)
        await app.locator("#attach").click()
        async with app.expect_file_chooser() as choice:
            await app.get_by_text("添加图片或文件",exact=True).click()
        await (await choice.value).set_files([{"name":"图.png","mimeType":"image/png","buffer":photo},
                                               {"name":"笔记.txt","mimeType":"text/plain","buffer":b"only-in-preview"}])
        await expect(app.locator("#attachments .chip")).to_have_count(2)
        # A same-name addition relabels both files. Keep the original
        # thumbnail, including while its decode is still pending.
        await drafts.evaluate("""async tray=>{
          const mark=tray.querySelector(".fileMark"),file=selected[0];
          const adding=addLocalFiles([new File([file],file.name,{type:file.type})]);
          if(!$("send").disabled||$("attach").getAttribute("aria-busy")!=="true")
            throw Error("unchecked file enabled Send or lacked progress");
          await adding;
          if(!tray.lastElementChild.textContent.includes("本机 2")||mark!==tray.querySelector(".fileMark"))
            throw Error("copy changed thumbnail or lost numbering");
          tray.lastElementChild.querySelector("button.quiet").click();
          if(mark!==tray.querySelector(".fileMark")||tray.querySelector(".fileFolder")||
              $("attach").getAttribute("aria-busy")==="true"||$("send").disabled)
            throw Error("original attachment failed to settle");
        }""")
        # Choosing the highlighted task again only closes the drawer.
        await app.locator("#switcher").click()
        await app.locator('#modal .entry[aria-current="true"]').click()
        await expect(app.locator("#modal")).to_be_hidden()
        await expect(app.locator("#attachments .chip")).to_have_count(2)
        # The old receipt must not tell the user to replace the new local files.
        await expect(app.locator("#receipt")).to_contain_text(re.compile("上次发送.*项目文件权限.*消息未发送"))
        # A file-only draft needs read-only guidance. Hidden files in a
        # pending message do not. Restoring write access must not resume Send.
        assert await app.evaluate("""async()=>{
          const saved=catalog;
          function checkHint(){
            try{
              applyScope({...saved,write:false});
              return !$("draftError").hidden&&$("draftError").textContent.includes("草稿已保留");
            }finally{applyScope(saved,true);}
          }
          const draft=!$("text").value&&checkHint();
          const delivery=submit("send"),pending=checkHint();
          await delivery;
          return draft&&!pending;
        }""")
        assert len(phone_sends)==before_upload
        await expect(app.locator("#receipt")).to_contain_text("写入权限已变更")
        await expect(app.locator("#receipt")).not_to_contain_text("附件未保留")
        await expect(app.locator("#attachments .chip")).to_have_count(2)
        # A rejected pick must leave the existing upload queue intact.
        await app.locator("#attach").click()
        async with app.expect_file_chooser() as choice:
            await app.get_by_text("添加图片或文件",exact=True).click()
        await (await choice.value).set_files({"name":"fake.png","mimeType":"image/png","buffer":b"x"*(4*1024*1024+1)})
        await expect(app.locator("#dialogBody")).to_contain_text("4 MiB")
        await app.locator("#close").click()
        await expect(app.locator("#attachments .chip")).to_have_count(2)
        assert await app.evaluate("""()=>{
            const valid=new File(["y".repeat(4*1024*1024)],"large.txt");
            const more=Array(6).fill(valid);
            if(checkedSelection(more).length!==8)return false;
            try{addFiles([...more,valid]);return false;}
            catch(e){if(!e.message.includes("8 个"))return false;}
            try{addFiles([new File(['x'],'文'.repeat(84)+'.txt')]);}
            catch(e){return e.message.includes("255")&&selected.length===2;}
        }""")
        assert await app.locator("#attachments").evaluate("tray=>tray.scrollWidth<=tray.clientWidth")
        await expect(app.locator("#attachments").get_by_text(f"{len(photo)} B",exact=True)).to_be_in_viewport(ratio=1)
        await capture(app,"phone-draft-files")
        await device_ui.keyboard(capture)
        await app.get_by_label("预览 笔记.txt").click()
        await expect(app.locator("#fileBody pre")).to_have_text("only-in-preview")
        await device_ui.check_sheet("#fileViewer")
        await app.evaluate("""()=>{
            const bar=document.querySelector('#fileViewer .dialogTop');
            function finger(y){return new Touch({identifier:0,target:bar,clientX:130,clientY:y});}
            function drag(){
                bar.dispatchEvent(new TouchEvent('touchstart',{bubbles:true,touches:[finger(400)]}));
                bar.dispatchEvent(new TouchEvent('touchend',{bubbles:true,changedTouches:[finger(505)]}));
            }
            Object.defineProperty(visualViewport,"scale",{configurable:true,value:2});
            try{
                drag();
                if(!$("fileViewer").open)throw Error("zoom pan closed the sheet");
            }finally{delete visualViewport.scale}
            drag();
        }""")
        await expect(app.locator("#fileViewer")).not_to_be_visible()
        await app.locator("#text").fill("预览附件")
        # The last invalid file must block even the first valid upload.
        # Identify it by copy number and clear the error when it is removed.
        uploads=len(phone_uploads)
        await app.evaluate("""addFiles([new File([new Uint8Array([65,0,66])],"笔记.txt",{type:"image/png"})])""")
        await app.locator("#send").click()
        await expect(app.locator("#receipt")).to_contain_text(re.compile("本机 2.*笔记.txt"))
        await expect(app.locator("#text")).to_have_value("预览附件")
        assert len(phone_uploads)==uploads and len(phone_sends)==before_upload
        await app.get_by_label("移除 笔记.txt（本机 2）").click()
        await expect(app.locator("#receipt")).not_to_contain_text("本机 2")
        await expect(app.locator("#attachments .chip")).to_have_count(2)
        # Missing and repeated upload references must both stop before Send.
        store["upload_replies"]=[None]+[dict(token="same",offset=n,finished=True)
                                        for n in (len(photo),len(b"only-in-preview"))]
        for count in (1,3):
            await app.locator("#send").press("Enter")
            await app.wait_for_function("()=>!busy.size")
            assert len(phone_uploads)==uploads+count and len(phone_sends)==before_upload
            await expect(app.locator("#receipt")).to_contain_text("附件上传未完成")
            await expect(app.locator("#text")).to_have_value("预览附件")
            await expect(drafts.locator(".chip")).to_have_count(2)
        thumbnail_lost=store["offline_thumbnail"]=asyncio.Event()
        await app.locator("#send").click()
        # The phone journey replaces plan.md and restores its bytes with a
        # new version. Verify both readers' warm cards before that edit.
        for page,name in [(pc,"desktop"),(app,"phone")]:
            file_links=page.locator("#messages .fileLink")
            await expect(file_links).to_have_text(["查看计划","示例"])
            plan_link=file_links.first
            await expect(page.locator("#messages .me .fileCard")).to_have_count(2)
            await expect(page.locator("#messages")).not_to_contain_text("only-in-preview")
            await expect(page.locator("#outgoing")).not_to_be_visible()
            if page is app:
                await expect(app.locator("#latest")).to_be_hidden()
            # The expanded reply can be taller than the viewport. Follow
            # its last file, then verify we can scroll back to our photos.
            await reply_cards(page,name,capture)
            if page is app:
                await expect(app.locator("#messages .replyFile").last).to_be_in_viewport(ratio=1)
            # A short-lived row above a long, fast reply may never have
            # intersected the viewport. Only visible thumbnails are fetched.
            sent_photo=page.locator("#messages .me .fileCard").first
            await sent_photo.scroll_into_view_if_needed()
            await expect(sent_photo).to_be_in_viewport(ratio=1)
            if page is app:
                await asyncio.wait_for(thumbnail_lost.wait(),6)
                await app.evaluate("messageFiles.reconnect()")
            await expect(page.locator("#messages .me .fileCard img")).to_have_count(1)
            await capture(page,name+"-attachments")
            # The link owns the hold even inside a message with its own menu.
            if page is app:
                await plan_link.dispatch_event("pointerdown",{"pointerType":"touch","isPrimary":True})
            else:
                await plan_link.click(button="right")
            await expect(page.locator("#choicePanel")).to_contain_text("复制路径")
            await expect(page.locator("#fileViewer")).to_be_hidden()
            await page.keyboard.press("Escape")
            await expect(plan_link).to_be_focused()
            if page is pc:
                await page.keyboard.press("Shift+F10")
                await expect(page.locator("#choicePanel")).to_contain_text("复制路径")
                await page.keyboard.press("Escape")
                await expect(plan_link).to_be_focused()
            await page.keyboard.press("Enter")
            await expect(plan_link).to_be_enabled()
            await expect(page.locator("#fileViewer mark")).to_have_text("UI preview safe <script>demo</script>")
            assert await page.locator("#fileBody pre").text_content()==(b.project/"plan.md").read_text()
            await page.keyboard.press("/")
            await expect(page.locator("#modal")).to_be_hidden()
            await capture(page,name+"-file")
            # The conversation may have followed a growing reply behind the file.
            await page.evaluate("""()=>{
              const later=el("div");
              later.id="laterReply";later.style.height="200vh";
              $("scroll").append(later);end();
              // Replay a pending resize before the restored link's scroll event.
              $("fileClose").addEventListener("click",()=>reflowReader($("scroll"),pages),{once:true});
            }""")
            try:
                await page.locator("#fileClose").click()
                await expect(plan_link).to_be_focused()
                await expect(plan_link).to_be_in_viewport()
            finally:
                await page.evaluate('$("laterReply").remove()')
            if page is app:
                # Observe payload bytes on a repeat open and a same-size edit.
                plan=b.project/"plan.md"
                original=plan.read_text()
                # Losing a revalidation before the host identifies a new
                # version cannot erase the excerpt already in the conversation.
                excerpt=app.locator("#messages .excerptHit code")
                await expect(excerpt).to_have_text(original.splitlines()[1])
                store["offline_plan"]=True
                await plan_link.click()
                await expect(app.locator("#fileBody .fileInfo")).to_contain_text("暂时连不上电脑")
                await app.locator("#fileClose").click()
                await expect(excerpt).to_have_text(original.splitlines()[1])
                reads=store["plan_reads"]=[]
                try:
                    # An equal-length replacement with CR line endings must
                    # still highlight the same logical line in both views.
                    longer=original+"\n"+("1234567890"*8+"\n")*3000
                    for content in (original,original.replace("safe","edit").replace("\n","\r"),longer):
                        if content!=original:plan.write_text(content)
                        if content==longer:store["interrupt_plan"]=True
                        await plan_link.click()
                        if content==longer:
                            # The phone has the previous revision, but this transfer
                            # already received part of a newer one. Keep its retry.
                            await expect(app.locator("#fileBody .fileInfo")).to_contain_text("暂时连不上电脑")
                            assert 0<sum(reads)<plan.stat().st_size,reads
                            viewer=app.locator("#fileViewer")
                            await expect(viewer.get_by_role("button",name="查看本机副本")).to_be_visible()
                            await viewer.get_by_role("button",name="重试").click()
                        await expect(app.locator("#fileViewer mark")).to_have_text(content.splitlines()[1])
                        await app.locator("#fileClose").click()
                        # Returning focuses the link. The card can be below the fold.
                        await app.locator('#messages .replyFile').first.scroll_into_view_if_needed()
                        await expect(app.locator("#messages .excerptHit code")).to_have_text(content.splitlines()[1])
                        assert reads and sum(reads)==(0 if content==original else plan.stat().st_size),reads
                        reads.clear()
                finally:
                    del store["plan_reads"]
                    plan.write_text(original)
            # Capture the action positions just before the image's load handlers run.
            await page.locator("#fileViewer").evaluate("""viewer=>{
              viewer.addEventListener("load",()=>{
                const positions=()=>JSON.stringify([...viewer.querySelectorAll(".fileActions button:not([hidden])")]
                  .map(b=>b.getBoundingClientRect()));
                const before=positions();
                viewer.stableActions=()=>before===positions();
              },{capture:true,once:true});
            }""")
            await page.get_by_label("预览 test.png").click()
            await expect(page.locator(".fileCanvas img")).to_be_visible()
            add=page.get_by_role("button",name="作为附件添加")
            await expect(add).to_be_visible()
            await expect(add).to_be_enabled()
            assert await page.locator("#fileViewer").evaluate("viewer=>viewer.stableActions()")
            await page.get_by_role("button",name="放大图片").press("Enter")
            frame=page.locator(".fileCanvas")
            geometry=await frame.evaluate("""e=>[e.clientWidth,e.scrollLeft,e.scrollWidth,
                e.clientHeight,e.scrollTop,e.scrollHeight]""")
            w,x,sw,h,y,sh=geometry
            assert sw>w and abs(2*x+w-sw)<3 and abs(2*y+h-sh)<3,(name,geometry)
            # Reuse the loaded picture, not its zoom, listeners or disabled actions.
            image=frame.locator("img")
            first=await image.get_attribute("src")
            await page.keyboard.press("Escape")
            await page.get_by_label("预览 test.png").click()
            await expect(image).to_have_attribute("src",first)
            await expect(page.get_by_role("button",name="复制图片",exact=True)).to_be_enabled()
            await expect(add).to_be_enabled()
            await page.get_by_role("button",name="放大图片").press("Enter")
            await page.get_by_role("button",name="还原图片").press("Space")
            await page.keyboard.press("Escape")
        assert len(phone_sends)==before_upload+1
        await expect(app.locator("#receipt")).not_to_contain_text("项目文件权限")
        # A cached response must track new grants without disabling its embedded attachments.
        project_card=app.get_by_label("预览 test.png")
        await project_card.press("Enter")
        await expect(app.locator(".fileCanvas img")).to_be_visible()
        await change_scope(True,files=False)
        await app.evaluate("readScope()")
        await expect(app.locator("#fileViewer")).to_be_hidden()
        await expect(app.locator("#messages .fileLink:disabled")).to_have_count(2)
        await expect(project_card).to_be_disabled()
        await expect(project_card).to_have_attribute("aria-description","未获文件权限")
        await expect(app.locator(".fileCard").filter(has=project_card)).to_be_focused()
        await expect(app.locator("#messages .replyFile .fileExcerpt")).to_have_count(0)
        photo_button=app.get_by_label("预览 图.png")
        await expect(photo_button).to_be_enabled()
        # Hold a stale recovery. Reopening under the new grant must get
        # its own transcript even before the previous read finishes.
        started,release=store["deny_history"]=asyncio.Event(),asyncio.Event()
        try:
            store["expired_attachment"]=True
            await photo_button.click()
            await asyncio.wait_for(started.wait(),6)
            await app.locator("#fileClose").click()
            await change_scope(True)
            await app.evaluate("queryScope()")
            store["expired_attachment"]=True
            await photo_button.click()
            await expect(app.locator(".fileCanvas img")).to_be_visible()
        finally:
            release.set()
        await app.locator("#fileClose").click()
        await expect(app.locator("#messages .fileLink:enabled")).to_have_count(2)
        await expect(app.get_by_label("预览 test.png")).to_be_enabled()
        # Sharing a message must never include its uploaded files or the
        # contents of the local preview. Reuse the existing OS boundary.
        attached=app.locator("#messages .me").filter(has_text="预览附件").last
        await attached.locator(".messageMore").click()
        await app.locator("#choicePanel").get_by_text("分享",exact=True).click()
        await app.get_by_text("分享文本",exact=True).click()
        await expect(app.locator("#modal")).to_be_hidden()
        assert device_ui.steps[-1]==dict(action="shareMessage",format="text",text="预览附件")
        await download_once(pc,pc.get_by_label("下载 笔记.txt"),"笔记.txt",b"only-in-preview")
        await app.emulate_media(color_scheme="dark")
        # The OS share sheet is a mock. Scroll the photo into view first:
        # its clipped edge can coincide with the preceding Share tap.
        await photo_button.evaluate("b=>b.scrollIntoView({block:'center'})")
        await photo_button.click()
        await expect(app.locator(".fileCanvas img")).to_be_visible()
        await check_surface(app,"#fileViewer",dark=True)
        assert await app.evaluate("window.sheetOpen===true")
        await capture(app,"phone-image-dark")
        await app.get_by_text("保存到设备",exact=True).click()
        await expect(app.locator("#fileViewer .primary")).to_be_enabled()
        assert device_ui.exports["图.png"]==photo
        await app.locator("#fileClose").click()
        assert await app.evaluate("window.sheetOpen===false")
        # Close during native transfer, then export the same name again.
        device_ui.hold_export=True
        export="""byte=>messageFiles.open({name:'测'.repeat(100)+'.txt',
            local:new Blob([new Uint8Array(65537).fill(byte)])},"save")"""
        await app.evaluate(export,1)
        await asyncio.wait_for(device_ui.export_started.wait(),5)
        saving=app.locator("#fileViewer").get_by_role("button",name="保存到设备")
        await expect(saving).to_have_text(re.compile("准备 .*%"))
        await expect(saving).to_have_attribute("aria-busy","true")
        await app.locator("#fileClose").click()
        await app.evaluate(export,2)
        await asyncio.wait_for(device_ui.export_cancelled.wait(),5)
        await expect(app.locator("#fileViewer")).to_be_hidden()
        assert not device_ui.transfers
        assert device_ui.exports["测"*83+".txt"]==bytes([2])*65537
        # A project on another OS may have a longer name than a message copy.
        # Keep its actual path and do not push an existing draft past 32 KiB.
        size=app.viewport_size
        await app.set_viewport_size({"width":390,"height":300})
        await app.evaluate("""()=>{
          const name="测".repeat(100)+".txt";
          $("text").value="字".repeat(10922);resize();
          messageFiles.open({name,path:name,line:120,project:current.project,local:new Blob(["note"])});
        }""")
        await expect(app.locator("#fileTitle")).to_have_text("测"*100+".txt")
        await expect(app.locator("#fileBody .fileInfo")).to_contain_text("测"*100+".txt")
        await app.set_viewport_size({"width":380,"height":300})
        await app.evaluate("new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)))")
        await expect(app.locator("#fileBody .fileInfo")).to_contain_text("当前文件只有 1 行")
        await app.get_by_text("引用路径",exact=True).click()
        await expect(app.locator("#fileViewer .problem")).to_contain_text("32 KiB")
        await expect(app.locator("#fileViewer .problem")).to_be_in_viewport(ratio=1)
        await app.get_by_text("作为附件添加",exact=True).click()
        await app.set_viewport_size(size)
        await expect(app.locator("#text")).to_have_value("字"*10922)
        await app.get_by_label("移除 "+"测"*83+".txt").click()
        await app.locator("#text").fill("")
        await app.emulate_media(color_scheme="light")
        # File names stay untouched. Only labels on the matching parts change.
        for page in (pc,app):
            assert await page.evaluate("""()=>{
              const file={id:"first",name:"样例.txt",size:2};
              const cards=messageFiles.cards({attachments:[file,{...file,name:"其他.txt"},{...file,id:"last"}]},current);
              const expected=["样例.txt（同名 1/2）","其他.txt","样例.txt（同名 2/2）"];
              return cards.children.length===3&&[...cards.children].every((card,i)=>
                !!card.querySelector(".nameOrder")===(i!==1)&&
                card.querySelector(".fileOpen").title===expected[i]&&
                card.querySelector(".fileSave").title.endsWith(expected[i]))&&!file.nameOrder;
            }""")
        # Windows and POSIX paths, encoded spaces, boundary checks and inert external URLs.
        assert await pc.evaluate(r"""()=>{
          const text=String.raw`[ok](C:\work\src\main.rs:8) [encoded](docs/a%20b.md#L4) [escape](%2e%2e/a.md) [other](C:/work2/src.rs) [bad](file://bad/demo)`;
          const node=messageRow({role:"assistant",text:text+" src/native.rs:25"},
            {engine:"codex",project:"C:/work"});
          return [...node.querySelectorAll('.replyFiles .fileOpen')].map(b=>b.title).join('|');
        }""")=="src/main.rs · 第 8 行|docs/a b.md · 第 4 行|src/native.rs · 第 25 行"
        assert await pc.evaluate("""()=>{
          const thread={project:"/work"},event={name:"fileChange",cwd:"/work/src",input:JSON.stringify({changes:[
            null,{path:"a%20b.rs"},{path:"a%20b.rs"},{path:"/outside.txt"},{path:"[已隐藏]"}]})};
          const node=messageFiles.tool(event,thread);
          const parts=messageFiles.cards({attachments:[{path:""},{path:"图.png"}]},thread);
          return parts.querySelector(".fileOpen").title==="图.png"&&parts.firstChild.textContent==="附件不可用"&&
            node.querySelectorAll(".fileCard").length===1&&node.querySelector(".fileOpen").title==="src/a%20b.rs"&&
            !messageFiles.tool({...event,cwd:{}},thread);
        }""")
        for page in (pc,app):
            # A partial link to A/复核说明.txt would open a different project file.
            assert await page.evaluate(r"""()=>{
              const text=String.raw`见：./初稿  A/复核说明.txt#L2，./交付 1.txt src/main.rs。另见 .\目录 B\复核 2.txt。`+
                " `cat README.md` `交付 1.txt` https://example.org/(./a.txt) ./../外部 A/说明.txt\n"+
                "~~~sh\ncat ./初稿 A/复核说明.txt\n~~~";
              const row=messageRow({role:"assistant",cwd:"/work/docs",text},{engine:"codex",project:"/work"});
              return [...row.querySelectorAll(".fileLink")].map(b=>[b.textContent,b.title]);
            }""")==[["./初稿  A/复核说明.txt#L2","docs/初稿  A/复核说明.txt · 第 2 行"],
                    ["./交付 1.txt","docs/交付 1.txt"],["src/main.rs","docs/src/main.rs"],
                    [r".\目录 B\复核 2.txt","docs/目录 B/复核 2.txt"]]
            # Adjacent project cards may save different files with the same basename.
            await reply_references(page)
            await reply_file_limits(page,b.project)
            assert await page.evaluate("""()=>{
              const thread={engine:"codex",project:"/work"},paths=["初稿  A/说明.txt","终稿 B/说明.txt"];
              const tool=messageFiles.tool({name:"fileChange",input:JSON.stringify({changes:paths.map(path=>({path}))})},thread);
              const reply=messageRow({role:"assistant",text:paths.map(path=>"![](<"+path+">)").join(" ")},thread);
              return [tool,reply].every(row=>{
                const cards=row.querySelectorAll(".fileCard");
                return cards.length===2&&paths.every((path,i)=>{
                  const card=cards[i],save=card.querySelector(".fileSave");
                  return card.querySelector(".fileLabel").textContent.includes(path.split("/")[0])&&
                    card.querySelector(".fileOpen").getAttribute("aria-label")==="预览 "+path&&
                    save.title===(mobile?"保存到设备 ":"下载 ")+path&&save.getAttribute("aria-label")===save.title;
                });
              });
            }""")
            assert await page.evaluate("""()=>{
              const row=messageRow({role:"assistant",cwd:"C:/WORK",text:
                "[`main.rs`](src/main.rs:9:4) [`web.rs`](https://example.com/file) ![](img/p.png) `src/util.rs:3:1` `报告.markdown` `数据.tsv` `图.webp`"},
                {engine:"codex",project:"C:/work"});
              return [...row.querySelectorAll(".replyFiles .fileOpen")].map(b=>b.title);
            }""")==["src/main.rs · 第 9 行","img/p.png","src/util.rs · 第 3 行","报告.markdown","数据.tsv","图.webp"]
            assert await page.evaluate("""()=>{
              const row=messageRow({role:"assistant",text:
                "[PlugHelm](https://github.com/test/plughelm/commit/1234) and https://github.com/test/other"},
                {engine:"codex",project:"C:/work"});
              return [...row.querySelectorAll(".webLink")].map(a=>[a.textContent,a.href,a.target]);
            }""")==[
              ["PlugHelm","https://github.com/test/plughelm/commit/1234","_blank"],
              ["https://github.com/test/other","https://github.com/test/other","_blank"]]
            # Literal half-open intervals and a link still streaming must not swallow adjacent cells.
            assert await page.evaluate("""()=>tableCells("| [09:00, 10:00) | [说明](src/ | 甲 |")""")==[
                "[09:00, 10:00)","[说明](src/","甲"]
            assert await page.evaluate("""()=>{
              const text='[原件]( 报告.txt ) [前空格]( < 报告.txt> ) [后空格](<报告.txt > "标题") ![](< 图.png >) ` 样本/设计.txt`';
              const row=messageRow({role:"assistant",text},{engine:"codex",project:"/work"});
              return [...row.querySelectorAll(".replyFiles .fileOpen")].map(b=>b.title);
            }""")==["报告.txt"," 报告.txt","报告.txt "," 图.png "," 样本/设计.txt"]
            # Examples in code are not instructions to fetch project files.
            # A similar name arriving mid-reply must not detach the first action.
            assert await page.evaluate("""()=>{
              const thread={engine:"codex",project:"/work"},shape={role:"assistant"};
              const first="[表格](交付/本月渠道销售明细-上海-最终修订.xlsx)";
              const row=assistantRow(null,shape,first,thread),opener=row.querySelector(".fileOpen");
              const link=row.querySelector(".fileLink");
              link.classList.add("touching");
              link.setAttribute("aria-expanded","true");
              assistantRow(row,shape,first+" 和 "+first.replace("上海","广州"),thread);
              const buttons=row.querySelectorAll(".fileOpen");
              return link.isSameNode(row.querySelector(".fileLink"))&&buttons.length===2&&
                buttons[0]===opener&&buttons[1].title.includes("广州");
            }""")
            # Reference labels and soft-wrapped links must not turn example
            # paths into live previews, even before the next chunk arrives.
            assert await page.evaluate(r"""()=>{
              const thread={engine:"codex",project:"/work"},shape={role:"assistant"};
              let row;
              const parts=["参考 [`src/a.js`][note]、![图片 `src/b.png`][] 和 [换行\n`src/c.js`",
                "](https://example.invalid/doc) 以及 [示例](\n`src/d.js`\n)",
                "\n[1][多行\n`src/e.js`](docs/example.md)\n\n[note]: docs/other.md"];
              for(const part of parts){
                const text=(row?.message.text||"")+part;
                row=assistantRow(row,shape,text,thread);
                if(row.querySelector(".fileOpen,.fileLink")||row.querySelector(".bubble").textContent!==text)return false;
              }
              row=assistantRow(row,shape,row.message.text+"\n\n[1][本地](docs/readme.md#L8)",thread);
              return [".fileLink",".fileOpen"].every(selector=>{
                const links=row.querySelectorAll(selector);
                return links.length===1&&links[0].title==="docs/readme.md · 第 8 行";
              });
            }""")
            # Keep one card per real path even when it occurs more than once.
            assert await page.evaluate(r"""()=>{
              const thread={engine:"codex",project:"/work"};
              const text="- 生成结果\n  - 先看日志\n    ```sh\n    cat docs/log.txt\n    ```\n"+
                "> ```md\n> [example](docs/a.md)\n> ```\n\n    ![](x.png)\n\n"+
                "```md\r\n[示例](docs/example.md)\r\n```\r\n"+
                "`./scripts/check.sh src/main.ts` `./bin/runner ./src/app.js` `./bin/export --format csv reports/orders.csv` "+
                "`cat docs/a.md` `data/*.csv` `订单.xlsx` [表格](订单.xlsx) `trace.log` [目录](data/)"+
                " `Next.js` `console.log` `./node.js` `Node.js`";
              const row=messageRow({role:"assistant",text},thread);
              return [...row.querySelectorAll(".replyFiles .fileOpen")].map(b=>b.title);
            }""")==["订单.xlsx","trace.log","node.js"]
            # Never fetch an example while its code span or destination is
            # incomplete. A later image still needs its label in the sentence.
            assert await page.evaluate(r"""()=>{
              const thread={engine:"codex",project:"/work"},shape={role:"assistant"};
              let row;
              for(const text of ["运行 `node tools/example.js","运行 `node tools/example.js`，参考 [`manual.md`]",
                  "运行 `node tools/example.js`，参考 [`manual.md`](https://example.invalid/)。"]){
                row=assistantRow(row,shape,text,thread);
                if(row.querySelector(".fileOpen"))return false;
              }
              row=assistantRow(row,shape,row.message.text+"对比 ![原图](a.png) 和 ![更新后](b.png)。",thread);
              return row.querySelector(".bubble").textContent.endsWith("对比 原图 和 更新后。")&&
                row.querySelectorAll(".fileOpen").length===2;
            }""")
        long_name="w"*70+"  文件.md"
        (b.project/long_name).touch()
        await app.locator("#attach").click()
        await app.get_by_text("浏览项目文件",exact=True).click()
        long_item=app.get_by_text(long_name,exact=True)
        await expect(long_item).to_be_visible()
        assert await long_item.inner_text()==long_name
        assert await app.locator("#dialogBody .results").evaluate("d=>d.scrollWidth<=d.clientWidth+1")
        await app.locator(".filePane").get_by_text("plan.md",exact=True).click()
        await expect(app.locator(".filePreview")).to_contain_text("UI preview safe")
        assert not await app.locator(".filePreview script").count()
        # Losing chat writes hides both ways of adding to the conversation.
        assert await app.evaluate("""()=>{
          const saved=catalog;
          try{
            applyScope({...saved,write:false});
            const buttons=$("fileBody").querySelectorAll(".fileActions button:not([hidden])");
            return [...buttons].map(b=>b.textContent).join("|")==="复制路径|分享文件|保存到设备";
          }finally{applyScope(saved,true);}
        }""")
        await app.get_by_text("引用路径",exact=True).click()
        await expect(app.locator("#text")).to_have_value("@plan.md ")
        await app.locator("#text").fill("")
        # The same project can be reopened under a different binding.
        await app.locator("#attach").click()
        await app.get_by_text("浏览项目文件",exact=True).click()
        await app.locator(".filePane").get_by_text("plan.md",exact=True).click()
        await expect(app.locator(".filePreview")).to_be_visible()
        await app.evaluate("select(current)")
        await expect(app.locator(".filePreview")).to_have_count(0)
        await expect(app.locator("#modal")).to_be_hidden()
        await expect(app.locator("#text")).to_be_enabled()
        await device_ui.tools(capture)
        await device_ui.message_actions(capture)
        await app.locator("#messages .activity").first.click()
        await capture(app,"tool")
        await app.evaluate("""()=>{
          const saved=catalog;
          try{
            applyScope({...saved,decide:true});
            applyScope({...saved,decide:false});
            if(!$("modal").open)throw Error("approval change closed ordinary tool details");
          }finally{applyScope(saved,true);}
        }""")
        await app.get_by_text("查看工具记录",exact=True).first.click()
        await expect(app.locator(".source")).to_contain_text("tool_call")
        assert "PRIVATE" not in await app.locator(".source").inner_text()
        await app.locator("#close").click()
        await pc.locator("#text").fill("ask")
        # An earlier watch finishing after list failed must preserve both
        # the draft and the offline lock until list itself recovers.
        held_watch,release_watch=asyncio.Event(),asyncio.Event()
        claimed_watch=False
        async def list_outage(route):
            nonlocal claimed_watch
            body=route.request.post_data_json
            if body["op"]=="list":return await route.abort()
            # Claim one initial read before yielding. A prior long poll may
            # still be running, and a second fetch must not share its gate.
            if body["op"]=="watch" and not body.get("since") and not claimed_watch:
                claimed_watch=True
                response=await route.fetch()
                held_watch.set()
                await release_watch.wait()
                return await route.fulfill(response=response)
            await route.continue_()
        await pc.route("**/rpc",list_outage)
        try:
            await pc.evaluate("select(current)")
            await asyncio.wait_for(held_watch.wait(),8)
            await pc.wait_for_function("()=>!refreshing")
            await pc.evaluate("refresh()")
            await expect(pc.locator("#live")).to_have_text("离线")
            release_watch.set()
            await pc.wait_for_function("()=>!!snapshot")
            assert not await pc.evaluate("online")
            await expect(pc.locator("#send")).to_be_disabled()
            await expect(pc.locator("#text")).to_have_value("ask")
            await pc.locator("#settings").click()
            await expect(pc.locator("#pairComputer")).to_be_disabled()
            await expect(pc.locator("#dialogBody")).to_contain_text("电脑服务暂不可用")
        finally:
            release_watch.set()
            # Finish each intercepted request before installing the next outage.
            await pc.unroute_all(behavior="wait")
        # Both the roster and the conversation must refresh on resume
        # before either of the suspended requests finishes.
        held_list,held_read,release_list=asyncio.Event(),asyncio.Event(),asyncio.Event()
        aborts=[]
        async def late_list(route):
            body=route.request.post_data_json
            gate=None
            if body["op"]=="list":gate=held_list
            if body["op"]=="watch" and not body.get("since"):gate=held_read
            if gate and not gate.is_set():
                aborted=asyncio.Event()
                aborts.append(aborted)
                gate.set()
                await release_list.wait()
                await route.abort()
                aborted.set()
                return
            await route.continue_()
        await pc.route("**/rpc",late_list)
        await pc.evaluate("select(current)")
        previous=asyncio.create_task(pc.evaluate("refresh()"))
        try:
            await asyncio.wait_for(held_list.wait(),6)
            await asyncio.wait_for(held_read.wait(),6)
            await visibility(pc,True)
            await visibility(pc,False)
            await pc.wait_for_function("()=>online&&!refreshing&&!!snapshot",timeout=6000)
        finally:
            release_list.set()
            try:
                await asyncio.wait_for(previous,20)
            except asyncio.TimeoutError:
                previous.cancel()
            # Hiding the page can settle the original JS calls before the
            # intercepted requests have been aborted. Removing the last
            # handler early lets Chromium handle those requests a second time.
            for aborted in aborts:await asyncio.wait_for(aborted.wait(),6)
            await pc.unroute_all(behavior="ignoreErrors")
        assert await pc.evaluate("online&&!watchError")
        await expect(pc.locator("#pairComputer")).to_be_enabled()
        await expect(pc.locator("#dialogBody")).to_contain_text("局域网直连")
        await pc.locator("#close").click()
        await expect(pc.locator("#text")).to_have_value("ask")
        # The reverse order matters too. Reopening the task replaces the
        # reader while the foreground roster is still checking the device.
        await visibility(pc,True)
        roster_gate=asyncio.Event()
        async def slow_roster(route):
            if route.request.post_data_json["op"]=="list":
                await roster_gate.wait()
            await route.continue_()
        await pc.route("**/rpc",slow_roster)
        try:
            await visibility(pc,False)
            await pc.evaluate("select(current)")
            await pc.wait_for_function("()=>online&&snapshot&&sessionReadable()")
            await expect(pc.locator("#text")).to_be_editable()
            await expect(pc.locator("#text")).to_have_value("ask")
            await expect(pc.locator("#send")).to_be_disabled()
        finally:
            roster_gate.set()
            await pc.unroute_all(behavior="wait")
        # Returning to a tab with a valid old snapshot must still wait for
        # the new watch. The list can succeed before a stale prompt disappears.
        await expect(pc.locator("#send")).to_be_enabled()
        await visibility(pc,True)
        resumed_watch,allow_watch=asyncio.Event(),asyncio.Event()
        async def delay_resume(route):
            if route.request.post_data_json["op"]=="watch":
                resumed_watch.set()
                await allow_watch.wait()
            await route.continue_()
        await pc.route("**/rpc",delay_resume)
        try:
            await visibility(pc,False)
            await asyncio.wait_for(resumed_watch.wait(),6)
            await pc.wait_for_function("()=>online&&!refreshing")
            await expect(pc.locator("#send")).to_be_disabled()
            await expect(pc.locator("#text")).to_be_editable()
        finally:
            allow_watch.set()
            await pc.unroute_all(behavior="wait")
        await pc.locator("#send").click()
        # This real watch left the host before the decision grant changed.
        # Let it reach the WebView after the newer scope response.
        try:
            await asyncio.wait_for(hold_approval.wait(),10)
            await change_scope(False)
            await app.evaluate("queryScope()")
        finally:
            release_approval.set()
        async def notify_task(session):
            store["inbox"]=session
            await app.evaluate("window.bridgeNotice()")
            await app.wait_for_function("()=>!refreshing&&!noticeSession",timeout=6000)
        async def offer_tour():
            device_ui.tour_offers=0
            # Arrange the offer in the same browser task as the idle check.
            # A poll between two driver calls would defer takeTour until its reply.
            await asyncio.wait_for(app.evaluate("""async()=>{
                while(refreshing)await new Promise(requestAnimationFrame);
                document.activeElement.blur();tour.paired();await tour.ready();
            }"""),6)
            assert device_ui.tour_offers==1
        async def check_pending_tour():
            await offer_tour()
            await expect(app.locator("#tour")).to_have_count(0)
        try:
            await asyncio.wait_for(next_watch.wait(),10)
            assert not await app.locator("#decisions .primary").count()
            await change_scope(True)
            await app.evaluate("queryScope()")
            # The authorized list knows about this approval before watch
            # delivers its card. Do not hide the menu, but allow a replay.
            await app.evaluate("refresh()")
            await app.wait_for_function("()=>roster.some(row=>row.pending_count>0)",timeout=8000)
            await check_pending_tour()
            await app.locator("#switcher").click()
            await app.locator("#disconnect").click()
            await app.locator("#replayTour").click()
            await app.locator("#commands").click()
            await app.locator("#choicePanel #tour").wait_for()
            await notify_task("expired")
            await expect(app.locator("#choicePanel #tour")).to_be_visible()
        finally:
            resume_watch.set()
        await app.get_by_text("Read project",exact=True).wait_for()
        await expect(app.locator("#tour,dialog[open]")).to_have_count(0)
        await app.locator("#decisions .primary").first.click(trial=True)
        # A first-run offer arriving after watch must yield to the existing decision.
        await check_pending_tour()
        # A notification requires a fresh list, even on the selected task.
        # Keep its pending form in place when an earlier list finishes late.
        await app.evaluate('window.noticeCard=$("decisions").querySelector(".primary")')
        await app.locator("#commands").click()
        await expect(app.locator("#choicePanel")).to_be_visible()
        delay_inbox=True
        earlier=asyncio.create_task(app.evaluate("refresh()"))
        try:
            await asyncio.wait_for(held_inbox.wait(),6)
            store["inbox"]=key
            await app.evaluate("window.bridgeNotice()")
            await app.wait_for_function("()=>!refreshing&&!noticeSession",timeout=6000)
        finally:
            delay_inbox=False
            release_inbox.set()
            await earlier
        await expect(app.locator("#choicePanel")).to_be_hidden()
        # A confirmed notification uncovers this same task, including a nested
        # preview. A stale notification cannot close it or discard a local edit.
        await app.locator("#taskFolder").click()
        await app.locator('.fileEntry[title="plan.md"]').click()
        await expect(viewer).to_be_visible()
        await notify_task("expired")
        await expect(viewer).to_be_visible()
        await notify_task(key)
        await expect(app.locator("dialog[open]")).to_have_count(0)
        await app.locator("#messages .messageMore").first.click()
        await app.locator("#choicePanel").get_by_text("选择文本",exact=True).click()
        editor=app.locator(".messageEdit")
        await editor.fill("副本仍在编辑")
        await notify_task(key)
        await expect(editor).to_have_value("副本仍在编辑")
        await app.locator("#close").click()
        assert await app.evaluate('window.noticeCard===$("decisions").querySelector(".primary")')
        # Newer input and navigation both win over a delayed notification.
        for open_editor in (False,True):
            held_inbox.clear()
            release_inbox.clear()
            delay_inbox=True
            try:
                store["inbox"]=key
                await app.evaluate("window.bridgeNotice()")
                await asyncio.wait_for(held_inbox.wait(),6)
                if open_editor:
                    await app.locator("#switcher").click()
                    await app.locator("#dialogBody").get_by_text("新建任务",exact=True).click()
                    await app.locator("#prompt").fill("查看待办前的草稿")
                else:
                    await app.locator("#text").fill("继续写当前回答")
                assert await app.evaluate("!noticeSession")
            finally:
                delay_inbox=False
                release_inbox.set()
            await app.wait_for_function("()=>!refreshing",timeout=6000)
            if not open_editor:
                await expect(app.locator("#text")).to_have_value("继续写当前回答")
                await app.locator("#text").fill("")
        await expect(app.locator("#prompt")).to_be_visible()
        await expect(app.locator("#prompt")).to_have_value("查看待办前的草稿")
        await app.locator("#close").click()
        await app.get_by_role("button",name="放弃修改并退出").click()
        await capture(app,"decision")
        await touch_targets(app,"#decisions button:visible")
        approval=app.get_by_text("允许本次",exact=True)
        # Keep one full approval target alongside the focused draft under the keyboard.
        before_keyboard=app.viewport_size
        # Rotating after Tab must not leave Enter aimed at an invisible approval.
        await app.get_by_text("拒绝",exact=True).press("Tab")
        await expect(approval).to_be_focused()
        await app.set_viewport_size({"width":735,"height":340})
        await expect(approval).to_be_in_viewport(ratio=.95)
        await expect(approval).to_be_focused()
        await app.locator("#text").focus()
        await app.set_viewport_size({"width":640,"height":150})
        await approval.scroll_into_view_if_needed()
        await expect(approval).to_be_in_viewport(ratio=.95)
        await expect(app.locator("#text")).to_be_focused()
        await app.set_viewport_size(before_keyboard)
        # A denied list can precede a slow grant recheck. The previous
        # approval stays visible, but cannot be submitted in that interval.
        store["deny_lists"]=True
        started,release=store["grant_gate"]=asyncio.Event(),asyncio.Event()
        checking=asyncio.create_task(app.evaluate("refresh({writerCheck:true})"))
        try:
            await asyncio.wait_for(started.wait(),6)
            await expect(approval).to_be_disabled()
            assert not await app.evaluate("sessionReady()")
        finally:
            del store["deny_lists"],store["grant_gate"]
            release.set()
            await checking
        await expect(approval).to_be_enabled()
        # A tap outside the title menu can land directly above Approve.
        # Cover both a quick second tap and a menu retired during contact.
        # The same button may survive both an outage and recovery during contact.
        for held in (app.locator("#stop"),approval):
            await held.evaluate("""b=>b.addEventListener("pointerdown",()=>{
              online=false;controls();online=true;controls();
            },{once:true})""")
            await held.tap()
            await expect(held).to_be_enabled()
        await approval.scroll_into_view_if_needed()
        rect=await approval.bounding_box()
        point=(rect["x"]+rect["width"]/2,rect["y"]+rect["height"]/2)
        # Rebuild the card during contact, as when the pending set changes.
        await approval.evaluate("""b=>b.addEventListener("pointerdown",()=>{
          decisions([]);decisions(snapshot.pending);
        },{once:true})""")
        await app.touchscreen.tap(*point)
        # A removed button can suppress the first click entirely. The same
        # finger's second tap must not approve the newly exposed card.
        assert await approval.evaluate("(b,xy)=>document.elementFromPoint(...xy)===b",point)
        await app.touchscreen.tap(*point)
        await expect(approval).to_be_enabled()
        for retire in (False,True):
            await app.locator("#commands").tap()
            panel=app.locator("#choicePanel")
            assert await panel.evaluate("(p,xy)=>document.elementFromPoint(...xy)===p",point)
            if retire:
                await panel.evaluate('p=>p.addEventListener("pointerdown",()=>pickers.close(),{once:true})')
            await app.touchscreen.tap(*point)
            if not retire:await app.touchscreen.tap(*point)
            await expect(panel).to_be_hidden()
            await expect(approval).to_be_enabled()
            # A discarded tap must not aim the next Enter at Approve.
            await expect(approval).not_to_be_focused()
        # Closing the drawer restores focus, without approving the request.
        await approval.focus()
        await app.keyboard.press("/")
        await expect(app.get_by_role("searchbox")).to_be_focused()
        await app.locator("#close").focus()
        await hold_key(app,"Enter")
        await expect(approval).to_be_focused()
        # Selecting the same pending task lands on its reader instead.
        await app.keyboard.press("/")
        await app.locator("#modal .entry.selected").focus()
        await hold_key(app,"Enter")
        await expect(app.locator("#scroll")).to_be_focused()
        await expect(approval).to_be_enabled()
        await pc.set_viewport_size({"width":667,"height":375})
        await expect(pc.locator("#decisions")).to_be_visible()
        for selector in ("#scroll","#decisions","#text","#stop"):
            await expect(pc.locator(selector)).to_be_in_viewport(ratio=1)
        await check_approval_outline(pc)
        await pc.set_viewport_size({"width":1250,"height":820})
        # A lost desktop approval cannot be retried as a fresh command. The
        # still-pending request is answered once over the real phone transport.
        decisions=[]
        list_offline=True
        resolving,release_reply=asyncio.Event(),asyncio.Event()
        release_watch=asyncio.Event()
        async def offline_approval(route):
            req=route.request.post_data_json
            if req["op"]=="watch":await release_watch.wait()
            if list_offline and req["op"]=="list":return await route.abort()
            if req["op"] in ("resolve","status"): decisions.append((req["op"],req["id"]))
            if req["op"]=="resolve":
                resolving.set()
                await release_reply.wait()
                return await route.abort()
            await route.continue_()
        await pc.route("**/rpc",offline_approval)
        allow=pc.get_by_text("允许本次",exact=True)
        # The approval is disabled through its fieldset. Reconnecting
        # while the mouse is held must still require a fresh click.
        await pc.evaluate("refresh({writerCheck:true})")
        async with hold_disabled(pc,allow):
            try:
                list_offline=False
                await pc.evaluate("refresh({writerCheck:true})")
                # The recovered roster cannot confirm a specific decision.
                await expect(allow).to_be_disabled()
            finally:
                release_watch.set()
        assert await allow.is_enabled() and not decisions
        await allow.click()
        await asyncio.wait_for(resolving.wait(),5)
        try:
            # Reopen the same task before the first request returns.
            await pc.evaluate("select(current)")
            await expect(allow).to_be_disabled()
        finally:
            release_reply.set()
        query=pc.locator("#decisions").get_by_text("查询状态",exact=True)
        await query.press("Enter")
        await expect(pc.locator("#decisions")).to_contain_text("未查到该命令")
        await expect(query).to_be_focused()
        await expect(allow).to_be_disabled()
        assert decisions==[("resolve",decisions[0][1]),("status",decisions[0][1])]
        await pc.unroute("**/rpc",offline_approval)
        await app.get_by_text("允许本次",exact=True).click()
        await pc.get_by_text("allowed once",exact=True).wait_for()
        await expect(pc.locator("#decisions")).to_be_hidden()
        await expect(pc.locator("#receipt")).to_contain_text("查询状态")
        await app.locator("#switcher").click()
        await app.locator("#dialogBody").get_by_text("新建任务",exact=True).click()
        await app.locator(".taskOptions summary").click()
        await expect(app.locator("#harness")).to_have_value("codex")
        await check_surface(app,"#harnessButton")
        await app.locator("#harnessButton").click()
        await check_surface(app,"#choicePanel")
        assert await app.evaluate("window.sheetOpen&&bridgeBack()")
        await expect(app.locator("#choicePanel")).to_be_hidden()
        await expect(app.locator("#modal")).to_be_visible()
        assert await app.evaluate("window.sheetOpen")
        await capture(app,"task")
        # A known outage must not turn a local draft into an uncertain creation.
        device_ui.list_offline=True
        try:
            await app.evaluate("refresh({writerCheck:true})")
            await expect(app.locator("#startTask")).to_be_disabled()
            await expect(app.locator("#startTask")).to_contain_text("等待连接")
            await app.locator("#prompt").fill("保留正在写的任务")
            await choose_field(app,"#harness","antigravity")
            await expect(app.locator("#startTask")).to_be_disabled()
        finally:
            device_ui.list_offline=False
        await app.evaluate("refresh({writerCheck:true})")
        await expect(app.locator("#startTask")).to_be_enabled()
        await expect(app.locator("#harness")).to_have_value("antigravity")
        await expect(app.locator("#prompt")).to_have_value("保留正在写的任务")
        # Narrowing file access must not erase an unrelated, writable task.
        await choose_field(app,"#harness","claude")
        await change_scope(True,files=False)
        await app.evaluate("queryScope()")
        await expect(app.locator("#prompt")).to_be_visible()
        await expect(app.locator("#prompt")).to_have_value("保留正在写的任务")
        await expect(app.locator("#harness")).to_have_value("claude")
        await change_scope(True)
        await app.evaluate("queryScope()")
        await app.locator("#close").click()
        await app.get_by_role("button",name="放弃修改并退出").click()
        # Typing after / must not wait for a round trip to the computer.
        await app.wait_for_function("()=>!scopeRequest&&!refreshing")
        started,release=store["grant_gate"]=asyncio.Event(),asyncio.Event()
        search=app.get_by_role("searchbox")
        try:
            await app.locator("#switcher").press("/")
            await app.keyboard.type("Start 0")
            await asyncio.wait_for(started.wait(),5)
            await expect(search).to_have_value("Start 0")
            # The previous directory can be read and filtered, never used
            # as a live binding or to enable writes before scope verification.
            assert await app.evaluate("""()=>{
              const rows=[...$("dialogBody").querySelectorAll(".entry")];
              return !drawer&&!historyPanels().length&&!document.querySelector(".drawerTools .primary")&&
                rows.every(b=>b.task.local&&!b.task.actions&&b.textContent.includes("Start 0"));
            }""")
            # An unrelated grant edit lets the roster verify the new scope
            # before the drawer's own read finishes.
            del store["grant_gate"]
            await change_scope(True,files=False)
            await app.evaluate("refresh({writerCheck:true})")
            await expect(app.locator("#dialogBody .log")).to_have_count(1)
            await expect(search).to_be_focused()
            await app.keyboard.press("Escape")
            await expect(app.locator("#dialogBody .log")).to_have_count(2)
            # The next visit must not join the superseded lookup either.
            await app.locator("#close").click()
            await app.locator("#switcher").click()
            project_filter=app.get_by_role("button",name="按项目筛选")
            await project_filter.tap(trial=True)
            assert await project_filter.evaluate("""node=>{
              const field=document.querySelector(".drawerTools input").getBoundingClientRect();
              const r=node.getBoundingClientRect();
              return Math.abs(field.top-r.top)<1 && field.right<=r.left+1;
            }""")
        finally:
            store.pop("grant_gate",None)
            release.set()
        # The host can reject an old index read at its final grant check.
        started,release=store["deny_filter"]=asyncio.Event(),asyncio.Event()
        try:
            await choose_field(app,"#projectFilter",other_project)
            await asyncio.wait_for(started.wait(),5)
            await change_scope(True)
        finally:
            release.set()
        await app.evaluate("refresh({writerCheck:true})")
        await expect(app.locator("#dialogBody .caption > span")).to_have_text("1")
        await expect(app.locator("#dialogBody .log")).to_contain_text("Start 1")
        label=app.locator(".drawerTools .projectLabel")
        await expect(label).to_have_text(other_label)
        await choose_field(app,"#projectFilter","")
        await expect(label).to_be_empty()
        await expect(app.locator("#dialogBody .log")).to_have_count(2)
        await capture(app,"phone-list")
        async def check_quota_layout(page):
            # A long report must stay inside its own card in stacked and landscape layouts.
            await expect(page.locator('.quotaList [data-harness="claude"] .quotaLine small')).to_have_count(6)
            reader=page.get_by_role("region",name="账户额度")
            await reader.focus()
            await expect(reader).to_be_focused()
            original=page.viewport_size
            sizes=[(320,568),(640,360),(844,390)] if page is app else [(320,568),(690,480),(640,156)]
            try:
                for width,height in [(original["width"],original["height"]),*sizes]:
                    await page.set_viewport_size({"width":width,"height":height})
                    last=page.locator(".quotaList .quotaLine").last
                    await last.scroll_into_view_if_needed()
                    await expect(last).to_be_in_viewport(ratio=.99)
                    await expect(page.locator("#close")).to_be_in_viewport(ratio=.99)
                    overflow=await page.locator(".quotaList section").evaluate_all("""cards=>cards
                      .filter(card=>card.scrollHeight>card.clientHeight+1||card.scrollWidth>card.clientWidth+1)
                      .map(card=>card.dataset.harness)""")
                    assert not overflow,(width,height,overflow)
                    if width==320:
                        assert await page.locator("#dialogBody").evaluate("""body=>{
                          const title=body.querySelector('[data-harness="claude"] h3'),plan=title.querySelector("small");
                          const label=plan.textContent;
                          try{
                            title.style.fontSize="28px";plan.textContent="Enterprise 套餐";
                            return body.scrollWidth<=body.clientWidth+1;
                          }finally{title.style.fontSize="";plan.textContent=label;}
                        }""")
            finally:
                await page.set_viewport_size(original)
                await page.locator("#dialogBody").evaluate("body=>body.scrollTop=0")

        for page,selector,tag in [(pc,"aside","desktop"),(app,"#modal","phone")]:
            if page is app:
                # The historical order does not affect the live tasks above it.
                await app.set_viewport_size({"width":640,"height":220})
                order=app.locator("#historyOrderButton")
                await order.press("ArrowDown")
                await expect(order).to_have_text("最早更新")
                await expect(order).to_be_focused()
                await expect(order).to_be_in_viewport(ratio=.99)
                await app.set_viewport_size(portrait)
                await choose_field(app,"#historyOrder","title")
                await app.get_by_role("searchbox").fill("Start 0")
                await expect(app.locator("#dialogBody .log")).to_have_count(1)
            else:
                # Snapshot the close target in the opening click, before any
                # of the three independent quota reads can grow the panel.
                await pc.evaluate("""()=>document.querySelector("aside .quotaRing").addEventListener("click",()=>{
                  window.quotaClose=$("close").getBoundingClientRect().top;
                },{once:true})""")
            await page.locator(selector+" .quotaRing").click()
            await expect(page.locator(".quotaList section")).to_have_count(3)
            for value in ("剩余 43%","22,118","剩余 87%","剩余 61%","剩余 12"):
                await expect(page.locator(".quotaList")).to_contain_text(value)
            assert "never return me" not in str(await page.evaluate("rpc('quota',{harness:'codex'})"))
            if page is pc:
                assert await pc.evaluate("Math.abs($('close').getBoundingClientRect().top-quotaClose)<1")
            # Exercise the same action on desktop and phone. Hold the reply so
            # repeat taps cannot queue another probe or blank the old reading.
            reload=page.get_by_role("button",name="刷新 Codex 额度")
            await expect(reload).to_be_enabled()
            await page.evaluate("""()=>{
              const call=rpc;
              window.forced=[];
              rpc=async(op,args,signal)=>{
                if(op==="quota"&&args.refresh){
                  forced.push(args.harness);
                  await new Promise(resolve=>window.finishQuota=()=>{rpc=call; resolve()});
                }
                return call(op,args,signal);
              };
            }""")
            await reload.click()
            await expect(reload).to_have_attribute("aria-busy","true")
            await reload.evaluate("button=>button.click()")
            await expect(page.locator(".quotaList")).to_contain_text("剩余 43%")
            assert await page.evaluate("forced")==["codex"]
            await page.evaluate("finishQuota()")
            await expect(reload).to_be_enabled()
            await expect(page.locator(".quotaList")).to_contain_text("剩余 43%")
            await capture(page,tag+"-quota")
            await check_quota_layout(page)
            # A still-open card must advance when the cache expires. A slow
            # replacement must not clear the previous value or duplicate its plan.
            # Wait and start within one browser turn to avoid coalescing
            # the simulated outage with an earlier in-flight refresh.
            await page.wait_for_function("""async ()=>{
              while(refreshing)await new Promise(requestAnimationFrame);
              const now=Date.now,call=rpc,body=$("dialogBody");
              let finish,offline=false,offlineReads=0,short=true;
              try{
                rpc=(op,args)=>{
                  if(offline&&op==="list")return Promise.reject(Error("OFFLINE"));
                  if(op!=="quota")return call(op,args);
                  if(offline)offlineReads++;
                  if(args.harness==="codex")return new Promise(resolve=>{finish=resolve});
                  if(args.harness==="claude"&&short)return Promise.resolve({status:"ok",
                    windows:[{label:"5 小时限额",remaining:28,resets:Date.now()/1000+5}]});
                  return call(op,args);
                };
                let at=now()+46000;
                Date.now=()=>at;
                await refresh();
                if(!finish||!document.querySelector(".quotaList").textContent.includes("剩余 43%"))
                  throw Error("quota heartbeat did not retain its card");
                // If the startup catalog failed, an earlier missing quota still
                // proves this CLI was unavailable before the first good catalog.
                const found={codex:{selected:"path"}};
                for(const previous of [undefined,found]){
                  const first=finish;
                  quota.recheckInstallations(found,previous);
                  first({status:"unavailable",live_error:"missing"});
                  await new Promise(requestAnimationFrame);
                  if(finish===first)throw Error("stale missing quota after installation");
                }
                // A detection completed while the old quota lookup was in flight.
                // Return to the same dialog after installation, login or switching plans.
                for(const status of ["missing","sign_in","no_plan"]){
                  const pending=finish;
                  quota.recheckInstallations();
                  if(finish!==pending)throw Error("overlapping quota lookup");
                  pending({status});
                  await new Promise(requestAnimationFrame);
                  if(finish===pending)throw Error("stale quota result after detection: "+status);
                }
                finish({status:"unavailable",live_error:"bad_path"});
                await new Promise(requestAnimationFrame);
                if(!document.querySelector(".quotaList").textContent.includes(errors.HARNESS_BAD_PATH))
                  throw Error("installation problem lost on quota card");
                quota.recheckInstallations();
                await new Promise(requestAnimationFrame);
                const weekly={label:"每周限额",remaining:41};
                const sample={status:"ok",plan:"pro",source:"standalone",checked:Date.now()/1000};
                const shortWindow={label:"5 小时限额",remaining:0,resets:sample.checked+9};
                // A second viewer opens near the end of a cached host reading.
                finish({...sample,checked:sample.checked-40,credits:0.001,windows:[shortWindow,weekly]});
                await new Promise(requestAnimationFrame);
                const card=document.querySelector('.quotaList [data-harness="codex"]');
                if(!card.textContent.includes("剩余 0%")||!card.textContent.includes("<0.01"))
                  throw Error("missing window or tiny credit rounded to zero");
                finish=null;
                at+=7000;
                quota.tick();
                if(!finish||!card.textContent.includes("剩余 0%"))throw Error("quota cache lifetime restarted");
                const pending=finish;
                at+=3000;
                quota.tick();
                if(finish!==pending||card.textContent.includes("剩余 0%")||!card.textContent.includes("剩余 41%"))
                  throw Error("pending quota lookup retained an expired window or ran twice");
                finish({...sample,windows:[{...shortWindow,resets:sample.checked+12},weekly]});
                await new Promise(requestAnimationFrame);
                finish=null;short=false;offline=true;
                at+=4000;
                await refresh({writerCheck:true});
                if(offlineReads||online||card.textContent.includes("剩余 0%")||!card.textContent.includes("剩余 41%"))
                  throw Error("offline heartbeat must expire only reset windows without new reads");
                // Keep the last card in view when the six-line report above it arrives.
                body.style.maxHeight="240px";
                body.scrollTop=body.scrollHeight;
                offline=false;
                await refresh({writerCheck:true});
                if(!finish)throw Error("expired quota not queried on reconnect");
                finish({...sample,windows:[weekly]});
              }finally{Date.now=now;rpc=call;}
              return true;
            }""")
            await expect(page.locator('.quotaList [data-harness="claude"] .quotaLine')).to_have_count(6)
            assert await page.locator("#dialogBody").evaluate("""body=>{
              const atEnd=body.scrollTop>0&&body.scrollTop+body.clientHeight>=body.scrollHeight-1;
              body.style.maxHeight="";body.scrollTop=0;
              return atEnd;
            }""")
            await expect(page.locator(".quotaList")).to_contain_text("剩余 41%")
            await expect(page.locator(".quotaList")).to_contain_text("独立引擎实时查询")
            await expect(page.locator(".quotaList")).not_to_contain_text("来自本地记录")
            await expect(page.locator('.quotaList [data-harness="codex"] h3 small')).to_have_count(1)
            # A failed quota read may precede the loss of the roster. Keep
            # valid readings but never show them as a new live measurement.
            await page.evaluate("""async ()=>{
              const call=rpc,now=Date.now;
              try{
                rpc=(op,args)=>op==="quota"?Promise.reject(Error("OFFLINE")):call(op,args);
                Date.now=()=>now()+110000;
                quota.tick();
                await new Promise(requestAnimationFrame);
                const text=document.querySelector('.quotaList [data-harness="codex"]').textContent;
                if(!text.includes("剩余 41%")||!text.includes("上次读取")||text.includes("剩余 0%"))
                  throw Error("quota timeout discarded the valid window or revived an expired one");
                // A cold page with no valid readings gets one explanation.
                document.querySelector(".quotaRefresh").focus();
                quota.reset();quota.tick();
                await new Promise(requestAnimationFrame);
                if(document.querySelector(".quotaList").textContent!=="暂时连不上电脑")
                  throw Error("duplicate connection errors");
                if(document.activeElement!==document.querySelector(".quotaList"))
                  throw Error("lost quota focus after disconnect");
              }finally{rpc=call;Date.now=now;}
              quota.reconnect();
            }""")
            await expect(page.locator(".quotaList section")).to_have_count(3)
            await expect(page.locator(".quotaList")).to_contain_text("剩余 87%")
            if page is app:
                # The grant that matters here is machine scope, not file access.
                await change_scope(True,files=False)
                await app.evaluate("queryScope()")
                await expect(app.locator(".quotaList")).to_be_visible()
                await change_scope(True)
                await app.evaluate("queryScope()")
                # Restoring a drawer must use the reconnected grant without
                # another tap, preserving the original filter and return focus.
                await app.wait_for_function("()=>!scopeRequest&&!refreshing")
                device_ui.scope_offline=device_ui.list_offline=True
                try:
                    await app.locator("#dialogBack").click()
                    await expect(app.locator("#dialogBody")).to_contain_text("暂时连不上电脑")
                    await app.evaluate("refresh()")
                    await app.wait_for_function("()=>!online&&!refreshing")
                    await expect(app.locator("#dialogBody .readRetry")).to_be_visible()
                    await touch_targets(app,"#dialogBody button:visible")
                finally:
                    device_ui.scope_offline=device_ui.list_offline=False
                await app.evaluate("refresh()")
                await expect(app.locator("#modal .quotaRing")).to_be_focused()
                await expect(app.get_by_role("searchbox")).to_have_value("Start 0")
                await expect(app.locator("#historyOrder")).to_have_value("title")
            await page.locator("#close").click()
            await check_quota_preferences(page,page is app)
        # The foreground grant supersedes an unfinished drawer read.
        await app.wait_for_function("()=>!scopeRequest&&!refreshing")
        started,release=store["grant_gate"]=asyncio.Event(),asyncio.Event()
        try:
            await app.locator("#switcher").click()
            await asyncio.wait_for(started.wait(),5)
            del store["grant_gate"]
            await app.locator("#disconnect").focus()
            await visibility(app,True)
            await visibility(app,False)
            await expect(app.locator("#dialogBody .log")).to_have_count(2)
            await expect(app.locator("#disconnect")).to_be_focused()
        finally:
            store.pop("grant_gate",None)
            release.set()
        await app.set_viewport_size({"width":640,"height":310})
        await app.locator("#modal").evaluate("d=>Promise.all(d.getAnimations().map(a=>a.finished))")
        assert await app.evaluate("""()=>{
          const drawer=document.querySelector("#modal.navDrawer"), rect=drawer.getBoundingClientRect();
          const body=drawer.querySelector("#dialogBody"), settings=drawer.querySelector("#disconnect");
          const top=settings.getBoundingClientRect().top;
          body.scrollTop=body.scrollHeight;
          return rect.left===0&&rect.width<innerWidth&&body.scrollTop>0&&
            top===settings.getBoundingClientRect().top&&settings.getBoundingClientRect().bottom<=innerHeight;
        }""")
        await app.wait_for_function("()=>online&&!refreshing&&!!catalog?.grant_revision")
        assert await app.evaluate("""async()=>{
          while(refreshing)await new Promise(requestAnimationFrame);
          const call=rpc;
          let lists=0,stale=1;
          // An already-issued roster can arrive after a newer grant read.
          // No write or session change is involved in reconciling them.
          rpc=async(op,args)=>{
            const data=await call(op,args);
            if(op==="list"&&++lists<=stale)return data.map(row=>({...row,grant_revision:"previous"}));
            return data;
          };
          try{
            await refresh();
            if(lists!==2||!online||roster[0]?.grant_revision!==catalog.grant_revision)return false;
            lists=0;stale=2;await refresh();
            if(lists!==2||!isConnecting()||online||drawer.count.textContent.includes("中断"))return false;
            await refresh();
            return online&&!isConnecting();
          }finally{rpc=call;}
        }""")
        # Losing access to one action should not close the whole drawer.
        assert await app.evaluate("""()=>{
          const saved=catalog,create=document.querySelector(".drawerTools .primary");
          try{
            create.focus({preventScroll:true});
            applyScope({...saved,write:false,decide:false,files:false});
            if(!create.hidden||!$("modal").open||drawer.count.textContent.includes("可操作"))return false;
          }finally{applyScope(saved,true);}
          return create.isConnected&&!create.hidden&&document.activeElement===$("close");
        }""")
        await capture(app,"phone-drawer-landscape")
        delayed_search=await app.evaluate_handle("()=>drawer.panel.load")
        await app.mouse.click(620,140)
        await expect(app.locator("#modal")).to_be_hidden()
        # A debounced search can fire after dismissal while its DOM remains.
        assert await delayed_search.evaluate("async load=>{const before=activityRead;await load();return activityRead===before}")
        await delayed_search.dispose()
        await app.set_viewport_size({"width":390,"height":844})
        # A denied history read can finish after the user started another
        # task. The workspace grant still allows writing the new prompt.
        started,release_history=store["deny_history"]=asyncio.Event(),asyncio.Event()
        try:
            await app.locator("#switcher").click()
            await app.locator("#dialogBody .log").filter(has_text="Start 0").click()
            await asyncio.wait_for(started.wait(),6)
            await app.locator("#switcher").click()
            await app.locator(".drawerTools .primary").click()
            await app.locator("#prompt").fill("独立的新任务")
            await app.locator(".taskOptions summary").click()
            await choose_field(app,"#harness","claude")
        finally:
            release_history.set()
        await app.wait_for_function("()=>current?.state!=='history'")
        await expect(app.locator("#prompt")).to_be_visible()
        await expect(app.locator("#prompt")).to_have_value("独立的新任务")
        await expect(app.locator("#harness")).to_have_value("claude")
        await app.locator("#close").click()
        await app.get_by_role("button",name="放弃修改并退出").click()
        await app.locator("#switcher").click()
        await app.locator("#dialogBody .log").filter(has_text="Start 0").click()
        await expect(app.locator("#text")).to_be_enabled()
        await expect(app.locator("#sessionFacts")).to_have_count(0)
        await expect(app.locator("#policy")).to_have_attribute("title","Approve for me")
        await expect(app.locator("#modelPicker")).to_have_attribute("title",re.compile(".*5\\.5.*High",re.I))
        # Repeated taps must not pick the model under the heading or
        # change the strength under the second model.
        model=await app.evaluate_handle("""()=>{
          const rows=["first","second","last"].map(id=>({id,efforts:["low","medium","high"],default_effort:"medium"}));
          const m=el("select"),e=el("select");
          m.append(new Option("",""),...rows.map(r=>new Option(r.id,r.id)));
          pickers.models($("modelPicker"),rows,m,e,{model:"first",effort:"medium"},()=>{},()=>true);
          return {m,e};
        }""")
        try:
            rect=await app.locator(".pickerModel").bounding_box()
            x,y=rect["x"]+rect["width"]/2,rect["y"]+rect["height"]/2
            await app.touchscreen.tap(x,y)
            assert await app.evaluate("([x,y])=>document.elementFromPoint(x,y).closest('button')?.dataset.model==='first'",[x,y])
            await app.touchscreen.tap(x,y)
            assert await model.evaluate("({m})=>!m.value")
            row=await app.locator('#choicePanel [data-model="second"]').bounding_box()
            y=row["y"]+row["height"]/2
            await app.touchscreen.tap(x,y)
            assert await app.evaluate("([x,y])=>document.elementFromPoint(x,y)===$('effortRange')",[x,y])
            await app.touchscreen.tap(x,y)
            assert await model.evaluate("({m,e})=>m.value==='second'&&!e.value")
            await app.locator("#effortRange").press("End")
            assert await model.evaluate("({e})=>e.value==='high'")
        finally:
            await app.evaluate("pickers.close()")
            await model.dispose()
        await check_composer(app)
        await app.emulate_media(color_scheme="dark")
        await app.locator("#modelPicker").click()
        await expect(app.locator("#effortRange")).to_have_attribute("aria-valuetext","High")
        await capture(app,"model-effort")
        await app.locator(".pickerModel").click()
        await expect(app.locator('#choicePanel [aria-checked=true]')).to_contain_text("默认")
        await check_surface(app,"#choicePanel",dark=True)
        await capture(app,"model-list")
        await app.emulate_media(color_scheme="light")
        await check_surface(app,"#choicePanel")
        assert await app.locator("#choicePanel .choiceRow").first.evaluate("n=>getComputedStyle(n).color===getComputedStyle(document.body).color")
        await capture(app,"phone-light-list")
        await app.emulate_media(color_scheme="dark")
        # A keyboard can pan the viewport again without changing its height.
        assert await app.evaluate("""async()=>{
            const view=visualViewport,box=$("choicePanel");
            const frame=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
            try{
                Object.defineProperty(view,"height",{configurable:true,value:260});
                view.dispatchEvent(new Event("resize"));
                await frame();
                Object.defineProperty(view,"offsetTop",{configurable:true,value:365});
                view.dispatchEvent(new Event("scroll"));
                await frame();
                const r=box.getBoundingClientRect();
                if(!box.open||r.top<view.offsetTop||r.bottom>view.offsetTop+view.height)return false;
                Object.defineProperty(view,"width",{configurable:true,value:240});
                Object.defineProperty(view,"offsetLeft",{configurable:true,value:80});
                view.dispatchEvent(new Event("resize"));
                await frame();
                const zoom=box.getBoundingClientRect();
                return zoom.left>=view.offsetLeft&&zoom.right<=view.offsetLeft+view.width;
            }finally{
                delete view.width;delete view.offsetLeft;
                delete view.height;delete view.offsetTop;
                view.dispatchEvent(new Event("resize"));
                await frame();
            }
        }""")
        assert await app.evaluate("window.bridgeBack()")
        await expect(app.locator("#effortRange")).to_be_visible()
        await app.locator(".pickerModel").click()
        await app.keyboard.press("Escape")
        await app.locator("#effortRange").press("End")
        await expect(app.locator("#model")).to_have_value("gpt-5.5")
        assert await app.locator("#effort").input_value()
        await app.keyboard.press("Escape")
        await expect(app.locator("#reviewer")).to_have_value("")
        await capture(app,"phone-history")
        # A failed discovery must not silently send the draft with session defaults.
        assert await app.evaluate("""async()=>{
          const saved=catalog,text=$("text").value,level=$("effort").value,read=projectCatalog;
          try{
            $("text").value="继续原会话";
            applyScope({...saved,harnesses:{...saved.harnesses,codex:[]}},true);
            if(!$("send").disabled||!$("draftError").textContent.includes("核对此项目"))return false;
            const reads=[];
            projectCatalog=async path=>{reads.push(path);return catalog;};
            await $("modelPicker").onclick();
            if(reads.length!==1||reads[0]!==current.project||!$("send").disabled)return false;
            if(!$("choicePanel").open||$("choicePanel").querySelector("[data-model]"))return false;
            applyScope(saved,true);
            return !$("choicePanel").open&&!$("send").disabled&&$("model").value==="gpt-5.5"&&
              $("effort").value===level&&$("text").value==="继续原会话";
          }finally{projectCatalog=read;pickers.close();$("text").value=text;applyScope(saved,true);}
        }""")
        # Reopening a creation receipt must survive an unrelated file downgrade.
        assert await app.evaluate("""()=>{
          const saved=catalog,r={creation:{project:"demo",text:"draft"},check:true};
          try{
            unconfirmed.add(r);taskChecks();
            const query=$("dialogBody").querySelector("button");
            applyScope({...saved,files:false});
            return saved.files&&query&&inDialog(query);
          }finally{unconfirmed.delete(r);dismiss();applyScope(saved,true);}
        }""")
        # A project grant also applies while the current archive is read-only.
        assert await app.evaluate("""()=>{
          const saved=catalog;
          try{
            applyScope({...saved,write:false});
            $("attach").click();
            return current.state==="history"&&!has("upload")&&$("text").disabled&&
              !$("attach").hidden&&!$("attach").disabled&&$("attach").title==="浏览项目文件"&&
              $("modal").matches("[open].fileBrowser")&&$("dialogBack").hidden;
          }finally{dismiss();applyScope(saved,true);}
        }""")
        # Restoring authority must not restore an override from a revoked grant.
        await expect(app.locator("#model")).to_have_value("")
        await expect(app.locator("#effort")).to_have_value("")
        await expect(app.locator("#modelPicker")).to_have_attribute("title","GPT-5.5 · High")
        await occupied(app,"phone")
        await app.locator("#commands").click()
        await app.locator("#choicePanel").get_by_text("置顶",exact=True).click()
        await expect(app.locator(".toast").last).to_have_text("已置顶")
        # Hold the index across a roster repaint. A live task must never be
        # offered at the position the pinned history row will occupy.
        for opening in (True,False):
            started,release=store["drawer_gate"]=asyncio.Event(),asyncio.Event()
            try:
                if opening:await app.locator("#switcher").click()
                else:await choose_field(app,"#historyOrder","title")
                await asyncio.wait_for(started.wait(),5)
                await expect(app.get_by_role("searchbox")).to_be_visible()
                await expect(app.locator("#disconnect")).to_be_enabled()
                assert await app.evaluate("()=>{renderList();return roster.some(row=>!row.pinned)}")
                visible=await app.locator("#dialogBody .entry:visible").all_text_contents()
                # On a sort change an existing pin must remain in place.
                assert (opening and not visible) or (visible and "Start 0" in visible[0]),visible
            finally:
                del store["drawer_gate"]
                release.set()
            await expect(app.locator(".liveTasks .entry").first).to_contain_text("Start 0")
        await expect(app.locator(".liveTasks .pinMark")).to_have_count(1)
        await capture(app,"phone-pinned")
        await app.locator(".liveTasks .entry").first.click()
        await expect(app.locator("#text")).to_be_enabled()
        # An open history reader has no drawer. It must still pick up a pin
        # changed on the computer, and dismiss a menu offering the old action.
        phone_log=await app.evaluate("current.session")
        await app.locator("#commands").click()
        await expect(app.locator("#choicePanel .actionRow").first).to_contain_text("取消置顶")
        await b.call("pin",phone_log,"--pinned","false")
        await app.evaluate("async()=>{nextActivity=0;await refreshDesktop()}")
        await expect(app.locator("#choicePanel")).to_be_hidden()
        await app.locator("#commands").click()
        await expect(app.locator("#choicePanel .actionRow").first).to_have_text("置顶")
        # The host commits the phone pin, then the desktop unpins the same
        # log. Both reads reach the closed drawer before the first receipt.
        await expect(app.locator(".toast")).to_have_count(0)
        started,release,writes=store["pin_gate"]=asyncio.Event(),asyncio.Event(),[]
        try:
            await app.locator("#choicePanel").get_by_text("置顶",exact=True).click()
            await asyncio.wait_for(started.wait(),5)
            await app.evaluate("async()=>{nextActivity=0;await refreshDesktop()}")
            assert await app.evaluate("current.pinned")
            await b.call("pin",phone_log,"--pinned","false")
            await app.evaluate("async()=>{nextActivity=0;await refreshDesktop()}")
            assert not await app.evaluate("current.pinned")
        finally:
            release.set()
        await app.wait_for_function("()=>!pinning.size")
        del store["pin_gate"]
        assert writes==[True] and not await app.locator(".toast").count()
        await app.locator("#commands").click()
        await expect(app.locator("#choicePanel .actionRow").first).to_have_text("置顶")
        await app.keyboard.press("Escape")
        await b.call("pin",phone_log,"--pinned","true")
        await app.evaluate("async()=>{nextActivity=0;await refreshDesktop()}")
        await app.locator("#commands").click()
        await app.locator("#choicePanel").get_by_text("取消置顶",exact=True).click()
        await expect(app.locator(".toast").last).to_have_text("已取消置顶")
        await app.locator("#policy").click()
        await expect(app.locator("#choicePanel")).to_contain_text("按需请求")
        await expect(app.locator("#choicePanel [role=radio]")).to_have_count(3)
        await expect(app.locator("#choicePanel")).not_to_contain_text("没有审批和回答问题的权限")
        await expect(app.locator("#choicePanel .fullAccess")).to_be_disabled()
        await check_surface(app,"#choicePanel",dark=True)
        await capture(app,"approval-options")
        await app.keyboard.press("Escape")
        await app.emulate_media(color_scheme="light")
        # The child transcript remains readable after losing project file access.
        await change_scope(True,files=False)
        await app.evaluate("queryScope()")
        await app.locator("#switcher").click()
        await app.locator("#disconnect").click()
        await app.locator("#replayTour").click()
        await app.locator("#tour .primary").click()
        await app.locator("#tour").get_by_text("下一步",exact=True).click()
        await expect(app.locator("#tour")).to_have_attribute("data-topic","agents")
        await app.locator("header #agentToggle").click()
        await expect(app.locator("#agents")).to_be_visible()
        await app.locator("#agents #tour .quiet").click()
        await expect(app.locator("#tour")).to_have_count(0)
        await change_scope(True)
        await app.evaluate("queryScope()")
        await touch_targets(app,"#agentToggle,#agentsClose,#agents .agentRow")
        await device_ui.check_sheet("#agents")
        await capture(app,"phone-children")
        await check_child_foreground(app,app.locator("#agentRows .agentRow").filter(has_text="test_runner"))
        await app.get_by_text("test_runner",exact=True).click()
        reader=app.locator("#agentDialog")
        await expect(reader.locator(".fileCard img")).to_have_count(len(photos))
        await device_ui.check_sheet("#agentDialog")
        await expect(reader.locator("#agentBranch")).to_be_visible()
        await touch_targets(app,"#agentBranch")
        nested,top=await nested_row(app)
        await nested.click()
        await expect(reader.get_by_text("Nested result",exact=True)).to_be_visible()
        await touch_targets(app,"#agentBack,#agentClose")
        assert await app.evaluate("bridgeBack()")
        await expect(nested).to_be_focused()
        assert await app.evaluate("$('dialogBody').scrollTop")==top
        assert await app.evaluate("bridgeBack()")
        # A new tool sheet must not inherit the nested list's scroll position.
        await reader.locator(".steps>summary").click()
        await reader.locator(".activity").last.click()
        await expect(app.locator("#dialogBody")).to_contain_text("child second")
        assert await app.locator("#dialogBody").evaluate("n=>n.scrollHeight>n.clientHeight&&n.scrollTop===0")
        assert await app.evaluate("bridgeBack()")
        await expect(reader.locator(".fileOpen").first).to_be_visible()
        await change_scope(True,files=False)
        await app.evaluate("queryScope()")
        # The thumbnail has already delivered this image to the phone. Start
        # cold to exercise a real second chunk, not a zero-byte version check.
        await app.evaluate("async()=>{await offlineFiles.erase(target.to.id);fileSnapshots.clear()}")
        delay_image=True
        await reader.locator(".fileOpen").first.click()
        try:
            await asyncio.wait_for(held_image.wait(),8)
            # A second grant revision between chunks must not strand the preview.
            await change_scope(True)
            await app.evaluate("queryScope()")
        finally:
            release_image.set()
        await expect(app.locator("#fileViewer .fileCanvas img")).to_be_visible()
        await app.locator("#fileClose").click()
        await app.locator("#agentClose").click()
        assert await app.evaluate("bridgeBack()")
        await expect(app.locator("#agents")).to_be_hidden()
        await check_tool_expand(app)
        await check_spawn_return(app)
        # The history view has no live capabilities of its own. Reconcile
        # independent file and approval revocation while the preview is open.
        await app.locator("#attach").click()
        await app.get_by_text("浏览项目文件",exact=True).click()
        await app.locator(".filePane").get_by_text("plan.md",exact=True).click()
        await expect(app.locator(".filePreview")).to_be_visible()
        # Resuming must not wait on a pre-suspension grant read. Neither it
        # nor the full catalog may later reinstate revoked grants.
        await app.wait_for_function("()=>!refreshing&&!scopeRequest&&!catalogRequest")
        delay_catalog=True
        old_catalog=asyncio.create_task(app.evaluate("loadCatalog().then(d=>[d.files,d.decide])"))
        old_scope=asyncio.create_task(app.evaluate("readScope().then(d=>[d.files,d.decide])"))
        try:
            await asyncio.wait_for(hold_catalog.wait(),10)
            await asyncio.wait_for(hold_scope.wait(),10)
            old_recheck=asyncio.create_task(app.evaluate("recheckGrant()"))
            await asyncio.wait_for(hold_recheck.wait(),10)
            await visibility(app,True)
            await change_scope(False,files=False)
            await visibility(app,False)
            await app.wait_for_function("()=>catalog.files===false&&catalog.decide===false",timeout=7000)
        finally:
            delay_catalog=False
            release_catalog.set()
        # A stale failure cannot discard the newer valid connection either.
        await old_recheck
        await expect(app.locator("#shell")).to_be_visible()
        assert await old_catalog==[False,False]
        assert await old_scope==[False,False]
        assert await app.evaluate("[catalog.files,catalog.decide]")==[False,False]
        await expect(app.locator("#modal")).not_to_be_visible()
        await expect(app.locator(".filePreview")).to_have_count(0)
        await app.locator("#policy").click()
        await expect(app.locator("#choicePanel")).to_contain_text("按需请求")
        await expect(app.locator("#choicePanel [role=radio]")).to_have_count(0)
        await expect(app.locator("#choicePanel")).to_contain_text("没有审批和回答问题的权限")
        # A read-only explanation can still overflow above the keyboard.
        await app.locator("#choicePanel").evaluate("panel=>panel.style.maxHeight='64px'")
        await app.keyboard.press("End")
        await app.wait_for_function("()=>{const p=$('choicePanel');return p.scrollTop>0&&p.scrollTop+p.clientHeight>=p.scrollHeight-1}")
        await app.keyboard.press("Home")
        await expect(app.locator("#choicePanel")).to_have_js_property("scrollTop",0)
        await app.keyboard.press("Escape")
        await change_scope(True)
        # Another edit can invalidate the recheck itself. The paired client
        # must accept the current grant without reissuing the original action.
        hold_recheck.clear()
        delay_catalog=True
        try:
            await app.evaluate("recheckGrant()")
            assert hold_recheck.is_set()
            assert await app.evaluate("catalog?.files&&catalog.decide")
            await expect(app.locator("#shell")).to_be_visible()
        finally:
            delay_catalog=False
        # A grant edit can also interrupt a concurrent list poll. Verify
        # the roster before freezing automatic selection for this drawer.
        await app.evaluate("""async()=>{
          await refresh({writerCheck:true});
          if(!online||isConnecting()||!catalog?.grant_revision||roster[0]?.grant_revision!==catalog.grant_revision)
            throw Error("task list did not confirm the current grant");
          select(null);refreshing={client:agentClient,version};
        }""")
        # The file browser and the new task must use the same project filter.
        try:
            await app.locator("#switcher").click()
            await choose_field(app,"#projectFilter",other_project)
            await expect(app.locator(".results .log")).to_have_count(1)
            await expect(app.locator(".liveTasks .entry")).to_have_count(0)
            await app.locator("#drawerFiles").click()
            await expect(app.locator(".fileTrail [aria-current]")).to_have_attribute("title",other_project)
            assert await app.locator(".fileTrail [aria-current]").inner_text()==other_label
            await app.locator("#dialogBack").click()
            await expect(app.locator("#projectFilter")).to_have_value(other_project)
        finally:
            await app.evaluate("refreshing=false")
        # A retry still belongs to the project picked in this drawer, even
        # though the drawer has already been replaced by the task editor.
        await app.evaluate("delete catalog.harnesses")
        store["fail_discovery"]=True
        await app.locator(".drawerTools .primary").click()
        await app.locator("#prompt").fill("保留项目和内容")
        await app.locator("#prompt").evaluate("e=>e.setSelectionRange(2,4)")
        retry_options=app.get_by_role("button",name="重新读取任务选项")
        await expect(retry_options).to_be_visible()
        # If a manual retry also loses its connection, resume only the read.
        store["fail_discovery"]=True
        await retry_options.click()
        await expect(retry_options).to_be_visible()
        device_ui.list_offline=True
        try:await app.evaluate("refresh({writerCheck:true})")
        finally:device_ui.list_offline=False
        await app.evaluate("refresh({writerCheck:true})")
        await expect(app.locator("#taskProject")).to_have_value(other_project)
        await check_editor_reconnect(app)
        assert await app.locator("#prompt").evaluate("e=>e.selectionStart===2&&e.selectionEnd===4")
        await expect(app.locator("#taskProject option:checked")).to_have_text(other_label)
        await expect(app.locator("#selectedProject")).to_have_text(other_project)
        await expect(app.locator("#prompt")).to_have_value("保留项目和内容")
        await check_project_browser(app,b.project,change_scope,store)
        await choose_field(app,"#taskProject","")
        await expect(app.locator("#selectedProject")).to_be_hidden()
        await touch_targets(app,"#projectPath")
        # A keyboard can shrink only the visual viewport after focus.
        assert await app.locator("#projectPath").evaluate("""async path=>{
            const view=visualViewport;
            const settle=async()=>{
                view.dispatchEvent(new Event("resize"));
                await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
            };
            try{
                path.focus();
                Object.defineProperty(view,"height",{value:198,configurable:true});
                await settle();
                const box=$("dialogBody").getBoundingClientRect(),r=path.getBoundingClientRect();
                return document.activeElement===path&&r.top>=box.top-1&&r.bottom<=box.bottom+1;
            }finally{delete view.height;await settle();}
        }""")
        # Swiping away a sheet must protect the same draft as Back.
        manual_path=app.locator("#projectPath")
        await manual_path.fill("/tmp/example")
        await manual_path.evaluate("n=>n.setSelectionRange(5,12)")
        await app.locator("#modal .dialogTop").evaluate("""bar=>{
            for(const [type,key,y] of [["touchstart","touches",40],["touchend","changedTouches",150]]){
                const event=new Event(type,{bubbles:true});
                Object.defineProperty(event,key,{value:[{clientX:100,clientY:y}]});
                bar.dispatchEvent(event);
            }
        }""")
        await app.get_by_role("button",name="继续编辑").click()
        await expect(app.locator("#prompt")).to_have_value("保留项目和内容")
        await expect(manual_path).to_be_focused()
        await app.keyboard.insert_text("updated")
        await expect(manual_path).to_have_value("/tmp/updated")
        await app.locator("#dialogBack").click()
        await app.get_by_role("button",name="继续编辑").click()
        await expect(manual_path).to_be_focused()
        await expect(app.locator("#prompt")).to_have_value("保留项目和内容")
        await expect(app.locator("#projectPath")).to_be_visible()
        # The first message is optional. The manual path can be the only draft.
        await app.locator("#prompt").fill("")
        await manual_path.focus()
        await manual_path.evaluate("n=>n.setSelectionRange(5,12)")
        assert await app.evaluate("bridgeBack()")
        await app.get_by_role("button",name="继续编辑").click()
        await expect(manual_path).to_be_focused()
        await app.keyboard.insert_text("reports")
        await expect(manual_path).to_have_value("/tmp/reports")
        await app.evaluate("bridgeBack()")
        # Returning to a filtered drawer must not hide the active filter
        # while the first index page is still pending.
        started,release=store["drawer_gate"]=asyncio.Event(),asyncio.Event()
        try:
            await app.get_by_role("button",name="放弃修改并退出").click()
            await asyncio.wait_for(started.wait(),5)
            await expect(app.locator("#projectFilter")).to_have_value(other_project)
            await expect(app.locator(".drawerTools .projectLabel")).to_have_text(other_label)
            await app.locator("#projectFilterButton").tap()
            await expect(app.get_by_role("radio",checked=True)).to_contain_text(other_project)
            assert await app.evaluate("bridgeBack()")
        finally:
            del store["drawer_gate"]
            release.set()
        # With the keyboard open, sticky controls must leave the focused
        # search result visible to both keyboard and touch users.
        search=app.get_by_role("searchbox")
        await search.fill("Start 1")
        match=app.locator("#dialogBody .results .log")
        await expect(match).to_have_count(1)
        await search.press("ArrowDown")
        await expect(match).to_be_focused()
        await app.set_viewport_size({"width":640,"height":160})
        await expect(match).to_be_in_viewport(ratio=.95)
        await expect(match).to_be_focused()
        await touch_targets(app,".drawerTools input,.drawerTools button,#close,#drawerQuota,#disconnect")
        # A narrow split view may not have space for sticky search and a row.
        await app.set_viewport_size({"width":320,"height":96})
        await app.keyboard.press("/")
        await expect(search).to_be_focused()
        await expect(search).to_be_in_viewport(ratio=.95)
        await app.keyboard.press("ArrowDown")
        await expect(match).to_be_focused()
        await match.tap()
        await app.set_viewport_size(portrait)
        await expect(app.locator("#messages")).to_contain_text("Start 1")
        assert other_project in await app.locator("#sessionMeta").inner_text()
        await app.locator("#commands").click()
        await app.get_by_text("会话详情",exact=True).click()
        assert other_project in await app.locator("#dialogBody").inner_text()
        await app.locator("#close").click()
        assert not await app.get_by_text("新建分支",exact=True).count()
        await expect(app.locator("#draftError")).to_be_visible()
        await expect(app.locator("#text")).to_be_disabled()
        await app.locator("#switcher").click()
        await app.locator("#dialogBody .liveTasks .entry").first.click()
        await app.get_by_text("allowed once",exact=True).wait_for()
        await app.reload()
        await app.get_by_text("used b",exact=True).wait_for()
        await app.locator("#switcher").click()
        await expect(app.locator("#dialogBody .entry:not(.log)").first).to_be_visible()
        for page in (pc,app):
            await check_running_order(page)
            await check_tool_interrupt(page)
        running=pc.locator("#roster").get_by_role("img",name="正在执行")
        await expect(running).to_have_count(0)
        await pc.locator("#text").fill("wait")
        await pc.locator("#send").click()
        await expect(running).to_be_visible()
        source_task=pc.locator(f'#roster [data-session="{key}"]')
        unread=source_task.get_by_role("img",name="有未读回复")
        await expect(unread).to_have_count(0)
        await expect(pc.locator("#count")).to_contain_text("正在执行 1")
        await expect(app.locator("#dialogBody").get_by_role("img",name="正在执行")).to_be_visible()
        assert await running.evaluate("n=>n.getAnimations().some(a=>a.playState==='running')")
        await capture(pc,"running-task")
        await pc.emulate_media(reduced_motion="reduce")
        await expect(running).to_have_css("animation-name","none")
        await pc.emulate_media(reduced_motion="no-preference")
        await app.locator("#close").click()
        # Both clients branch in the source engine, regardless of new-task defaults.
        async def fork_from_menu(page):
            draft="尚未发送的草稿"
            await page.locator("#text").fill(draft)
            if page == pc:
                await expect(page.locator("#send")).to_be_enabled()
                await expect(page.locator("#send")).to_have_accessible_name("追加指令")
                await expect(page.locator("#stop")).to_be_enabled()
            await page.locator("#commands").click()
            await page.locator("#choicePanel").get_by_text("新建分支",exact=True).click()
            await page.wait_for_function("key=>current?.session!==key && !!snapshot",arg=key)
            child=await page.evaluate("current.session")
            assert child!=key and await page.evaluate("current.engine")=="antigravity"
            await expect(page.locator("#text")).to_have_value(draft)
            assert not (await b.call("history",child))["events"]
        await fork_from_menu(pc)
        assert (await b.call("history",key))["active_turn"]
        await app.locator("#stop").click()
        await expect(running).to_have_count(0)
        await b.until(key,lambda s:s["stop_reason"]=="cancelled")
        await b.call("send",key,"failed-turn","--id","failed-turn")
        await expect(app.locator("#draftError")).to_contain_text("上一轮未完成")
        await expect(app.locator("#draftError")).to_be_visible()
        await b.call("send",key,"<img src=x onerror=alert(1)>","--id","html")
        await app.get_by_text("<img src=x onerror=alert(1)>", exact=True).wait_for()
        await expect(unread).to_be_visible(timeout=8000)
        # Earlier attachments can have legitimate previews. Only allow those
        # decoded local blobs, never an image element from the message text.
        assert await app.locator("#messages img").evaluate_all(
            """images=>images.every(img=>img.matches('.fileExcerpt.excerptImage > img[src^="blob:"]:not([onerror])'))""")
        await expect(app.locator("#draftError")).to_be_hidden()
        await fork_from_menu(app)
        await app.evaluate("""() => {
            const events=[{kind:"tool",name:"read",id:"1",status:"done",input:"file"},
                          {kind:"tool",name:"patch",id:"2",status:"failed",output:"no"}];
            const group=toolGroup(events.concat(events),new Set());
            if(group.open||group.querySelectorAll(".activity").length!==4||!group.querySelector(".failed"))
                throw Error("group");
            if(mergeParts([{id:"a",role:"assistant",text:"之"}],[{id:"a",role:"assistant",text:"后",append:true}])[0].text!=="之后")throw Error("delta");
        }""")
        await app.locator("#switcher").click()
        # A completed turn in another task stays unread in the open drawer.
        source=app.locator(f'#dialogBody .entry[data-session="{key}"]')
        dot=source.get_by_role("img",name="有未读回复")
        await b.call("send",key,"未读回信","--id","drawer-reply")
        await expect(dot).to_be_visible(timeout=8000)
        await source.click()
        await expect(app.locator("#messages")).to_contain_text("未读回信")
        await app.locator("#switcher").click()
        await expect(source).to_be_visible()
        await expect(dot).to_have_count(0)
        # A live snapshot behind the drawer doesn't count as a read either.
        await b.call("send",key,"抽屉后面的回复","--id","covered-reply")
        await expect(dot).to_be_visible(timeout=8000)
        # The first offer can arrive behind a drawer. Show it once, only
        # when Back returns to the chat, without acknowledging the reply.
        await offer_tour()
        await expect(app.locator("#tour")).to_have_count(0)
        await app.evaluate("window.bridgeBack()")
        await app.locator("#tour").wait_for()
        assert device_ui.tour_offers==1
        await expect(app.locator("#messages")).to_contain_text("抽屉后面的回复")
        assert await app.evaluate("()=>taskReplies.unread(threadKey(current))")
        await app.locator("#tour .quiet").click()
        await app.wait_for_function("()=>!taskReplies.unread(threadKey(current))")
        # With a landscape keyboard, the tail can show just the reply menu.
        previous=await app.evaluate("snapshot.reply_at")
        await app.set_viewport_size({"width":640,"height":180})
        try:
            await app.locator("#text").focus()
            await b.call("send",key,"横屏键盘后的回复","--id","keyboard-reply")
            await app.wait_for_function("at=>snapshot.reply_at>at",arg=previous)
            assert await app.evaluate("""async()=>{
                await new Promise(requestAnimationFrame);
                const body=$("messages").lastElementChild.querySelector(".bubble").getBoundingClientRect();
                return nearEnd()&&body.bottom<=$("scroll").getBoundingClientRect().top&&
                  taskReplies.unread(threadKey(current));
            }""")
        finally:
            await app.set_viewport_size(portrait)
        await app.wait_for_function("()=>!taskReplies.unread(threadKey(current))")
        await expect(unread).to_be_visible()
        await app.locator("#switcher").click()
        await expect(source).to_be_visible()
        await expect(dot).to_have_count(0)
        await app.locator("#dialogBody").get_by_text("新建任务",exact=True).click()
        await expect(app.locator("#prompt")).to_be_visible()
        assert await app.locator("#prompt").evaluate("e=>e.clientHeight>=140&&e.closest('dialog').scrollWidth<=innerWidth")
        await capture(app,"phone-task-editor")
        await touch_targets(app,".taskOptions summary")
        # A correction must remain editable above a landscape keyboard.
        original_size=app.viewport_size
        await app.locator("#prompt").fill("/rename 应在会话内执行")
        await app.locator("#startTask").click()
        await expect(app.locator("#dialogError")).not_to_be_empty()
        await app.set_viewport_size({"width":672,"height":148})
        await app.locator("#prompt").focus()
        await app.wait_for_function("""()=>{
          const p=$("prompt"),r=p.getBoundingClientRect(),body=$("dialogBody").getBoundingClientRect();
          const top=r.top+parseFloat(getComputedStyle(p).paddingTop);
          return body.top<=top&&top+parseFloat(getComputedStyle(p).fontSize)<=Math.min(body.bottom,innerHeight)&&
            document.elementFromPoint(r.x+r.width/2,top+8)===p;
        }""")
        # Closing the keyboard restores taller lines without changing width.
        # Keep the last line visible unless the reader has scrolled away.
        await app.locator("#prompt").fill("逐条核对\n"*20+"最后一项")
        await app.locator("#prompt").evaluate("""p=>{
          p.setSelectionRange(p.value.length-2,p.value.length);
          p.scrollTop=p.scrollHeight;
        }""")
        await app.set_viewport_size({"width":672,"height":326})
        await app.wait_for_function("""()=>{
          const p=$("prompt");
          return !document.body.classList.contains("shortViewport")&&document.activeElement===p&&
            p.selectionStart===p.value.length-2&&p.selectionEnd===p.value.length&&
            p.scrollTop>0&&p.scrollHeight-p.clientHeight-p.scrollTop<=1;
        }""")
        await app.locator("#prompt").evaluate("""async p=>{
          p.scrollTop=0;
          await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
        }""")
        await app.set_viewport_size(original_size)
        await expect(app.locator("#prompt")).to_have_js_property("scrollTop",0)
        await app.locator("#prompt").fill("")
        await app.locator("#startTask").click()
        await expect(app.locator("#modal")).not_to_be_visible(timeout=12000)
        await app.locator("#policy").click()
        await app.locator("#choicePanel .choiceRow").last.wait_for()
        await check_surface(app,"#choicePanel")
        await expect(app.locator("#choicePanel .fullAccess")).to_be_disabled()
        await capture(app,"phone-permissions")
        await app.locator("#choicePanel .choiceRow").filter(has_text="Approve for me").click()
        await app.get_by_text("下一轮使用",exact=True).click()
        await expect(app.locator("#reviewer")).to_have_value("auto_review")
        await app.locator("#policy").click()
        await app.locator("#choicePanel .choiceRow").filter(has_text="由我审批").click()
        await app.locator("#close").click()
        await expect(app.locator("#reviewer")).to_have_value("auto_review")
        await app.locator("#attach").click()
        async with app.expect_file_chooser() as choice:
            await app.get_by_text("添加图片或文件",exact=True).click()
        await (await choice.value).set_files({"name":"note.txt","mimeType":"text/plain","buffer":b"note"})
        await expect(app.locator(".chip")).to_contain_text("note.txt")
        await expect(app.locator("#send")).to_be_enabled()
        await capture(app,"codex")
        # Revoking approvals retires the override, even after the grant returns.
        # Keep the warning with the text. Visiting a namesake must not apply it there.
        await app.locator("#text").fill("核对报表")
        await app.evaluate("""()=>{
          const grant=catalog;
          try{applyScope({...grant,decide:false});}finally{applyScope(grant,true);}
        }""")
        await expect(app.locator("#send")).to_be_disabled()
        await expect(app.locator("#attachments .chip")).to_contain_text("note.txt")
        await app.get_by_label("移除 note.txt").click()
        await expect(app.locator(".chip")).to_have_count(0)
        await app.evaluate("""()=>{
          const saved=current;
          select({...saved,session:"other",project:"/another",thread_ref:"other",
            state:"history",managed:false,actions:["transcript"]});
          if(withdrawnReview||$("text").value)throw Error("policy warning crossed projects");
          select(saved);
        }""")
        await expect(app.locator("#text")).to_be_enabled()
        await expect(app.locator("#text")).to_have_value("核对报表")
        await expect(app.locator("#reviewer")).to_have_value("")
        await expect(app.locator("#draftError")).to_contain_text("Approve for me")
        await expect(app.locator("#send")).to_be_disabled()
        await app.locator("#policy").click()
        await app.locator("#choicePanel button").filter(has_text="沿用当前权限").click()
        await expect(app.locator("#send")).to_be_enabled()
        original=await app.evaluate("current.session")
        async def leave_computer():
            await device_ui.device_menu()
            await app.locator(".addComputer").click()
            await app.locator("#savedDevices").wait_for()
        async def reopen_computer():
            # Immediately returning to the list can hit the same coordinates
            # as Add. Opening the list must still require an explicit choice.
            await app.locator("#savedDevices").click()
            await expect(app.locator(".deviceSelect")).to_be_visible()
            await app.locator(".deviceSelect").click()
            await app.wait_for_function("()=>catalog?.workspace===false&&!!snapshot")
        # The same session no longer belongs to the same grant.
        await app.locator("#text").fill("整机范围的草稿")
        await leave_computer()
        await b.call("grant",device["peer"],original,"--write")
        await reopen_computer()
        await expect(app.locator("#text")).to_have_value("")
        # Missing the first discovery probe does not prove the task changed.
        await app.locator("#text").fill("仅此任务")
        await leave_computer()
        store["empty_roster"]=True
        await reopen_computer()
        await expect(app.locator("#text")).to_have_value("仅此任务")
        # UI27: grant a separate folder while the single-task menu tip is open.
        await app.locator("#switcher").click()
        await app.locator("#disconnect").click()
        await app.locator("#replayTour").click()
        await app.locator("#tour .primary").click()
        await app.locator("#tour").get_by_text("下一步",exact=True).click()
        await expect(app.locator("#tour")).to_have_attribute("data-topic","menu")
        await expect(app.locator("#tourText")).not_to_contain_text("电脑文件")
        await pc.evaluate("grant=>rpc('scope',grant)",dict(peer=device["peer"],workspace=False,
            files=True,file_mode="custom",file_roots=[str(extra_root)]))
        await app.evaluate("queryScope()")
        await expect(app.locator("#taskFolder")).to_be_hidden()
        await expect(app.locator("#tourText")).to_contain_text("电脑文件")
        await app.locator("#switcher").click()
        await expect(app.locator("#tour .primary")).to_have_text("查看文件")
        await app.locator("#drawerFiles").click()
        await expect(app.locator("#modal.fileBrowser #tour")).to_be_visible()
        await app.locator("#dialogBack").click()
        await expect(app.locator("#tour")).to_have_attribute("data-topic","settings")
        await app.locator("#tour .quiet").click()
        await app.locator("#close").click()
        await expect(app.locator("#text")).to_have_value("仅此任务")
        print("PASS UI27")
        await b.call("grant",device["peer"],key,"--write")
        await pc.evaluate("""peer=>rpc("scope",{peer,workspace:false,files:true,file_mode:"project"})""",device["peer"])
        await app.wait_for_function("key=>roster[0]?.session===key",arg=key)
        assert await app.evaluate("old=>current?.session===roster[0].session&&!drafts.has(old)",original)
        # Opening the drawer reads a lightweight grant with a redacted project.
        await app.locator("#switcher").click()
        await app.locator("#dialogBody .entry").click()
        await app.locator("#taskFolder").click()
        await app.locator('.fileEntry[title="plan.md"]').click()
        await expect(app.get_by_text("作为附件添加",exact=True)).to_be_visible()
        await app.get_by_text("引用路径",exact=True).click()
        await expect(app.locator("#text")).to_have_value("@plan.md ")
        await app.locator("#text").fill("")
        await app.evaluate("window.oldSession=agentClient.session(current.session)")
        await app.locator("#mic").click()
        await expect(app.locator("#hearing")).to_have_text("请核对")
        await pc.locator("#settings").click()
        await pc.locator("#devices").click()
        await pc.get_by_text("撤销",exact=True).click()
        await pc.get_by_text("确认撤销",exact=True).click()
        await app.locator("#scan").wait_for()
        assert not await app.locator("#messages").inner_text()
        await expect(app.locator("#dictation")).to_be_hidden()
        await expect(app.locator("#text")).to_have_value("")
        assert await app.evaluate("""async()=>{
            try{await oldSession.call("history")}catch(e){return e.message==="STALE_BINDING"}
            return false
        }""")
        # Finish outstanding native calls before closing the Playwright binding.
        for _ in range(100):
            if not await app.evaluate("pending.size"): break
            await asyncio.sleep(.1)
        assert not await app.evaluate("pending.size")
        await pc.bring_to_front()
        await pc.locator("#close").click()
        # A desktop-only task can run without a shared CLI. Keep the rail scrollable
        # and remove the indicator on completion without moving the reader.
        def event(kind,**data):
            return json.dumps({"type":kind,"payload":data},ensure_ascii=False)+"\n"
        for i in range(18):
            active_file=folder/f"active-{i}.jsonl"
            title="分析输入记录" if i==17 else f"检查项目 {i+1} 的测试结果"
            active_file.write_text(event("session_meta",id=f"10000000-0000-4000-8000-{i:012d}",cwd=str(b.project),
                                         source="vscode",originator="codex-tui",thread_source="user")+
                                   event("event_msg",type="user_message",message=title))
        with active_file.open("a") as f:
            f.write(event("response_item",type="message",role="assistant",content=[{"text":history_line(0)}]))
        # Bind the history while idle, then simulate another app starting a turn.
        await b.call("create","--resume","log-missing","--id","index-idle")
        origin,=(await b.call("library","--query","分析输入记录"))["items"]
        idle=await b.call("create","--resume",origin["session"],"--id","idle-copy")
        await pc.evaluate("refresh()")
        idle_row=pc.locator(f'#roster [data-session="{idle["session"]}"]')
        await idle_row.click()
        await pc.locator("#text").fill("最初的草稿")
        # A roster that read pins before this write must not undo the receipt.
        # A newer change of the same thread from another client must still win.
        assert await pc.evaluate("""async session=>{
          while(refreshing)await new Promise(requestAnimationFrame);
          if(current?.session!==session||current.pinned||!current.can_pin)return false;
          const call=rpc,previous=roster.map(row=>({...row})),next=nextActivity;
          nextActivity=Date.now()+16000;
          let release;
          const held=new Promise(resolve=>{release=resolve});
          rpc=(op,args)=>op==="list"?held:call(op,args);
          const pending=refresh();
          try{
            await setPin(current,true);
            release(previous);await pending;
            return current?.session===session&&current.pinned&&roster.find(row=>row.session===session)?.pinned;
          }finally{release(previous);rpc=call;nextActivity=next;}
        }""",idle["session"])
        await expect(idle_row.locator(".pinMark")).to_have_count(1)
        # A resumed idle binding can outlive an external rename. The live
        # row and open snapshot must follow it without losing the draft.
        for title in ("另一端重命名","分析输入记录"):
            names_file.write_text(json.dumps({"id":"10000000-0000-4000-8000-000000000017",
                                               "thread_name":title})+"\n")
            await expect(idle_row.locator("b")).to_have_text(title,timeout=12000)
            await expect(pc.locator("#sessionTitle")).to_have_text(title,timeout=12000)
            await expect(idle_row.locator(".pinMark")).to_have_count(1)
            await expect(pc.locator("#text")).to_have_value("最初的草稿")
        names_file.unlink()
        await b.call("pin",origin["session"],"--pinned","false")
        await pc.evaluate("sidebar.load()")
        await expect(idle_row.locator(".pinMark")).to_have_count(0)
        # The filtered page predates a reply from another app. The activity
        # poll must update the read target without clearing the search.
        await pc.locator("#filter").fill("分析输入记录")
        await expect(pc.locator("#recent .results")).to_be_empty()
        await expect(pc.locator("#recent .caption")).to_be_hidden()
        # Force the activity result to win the race. If the managed watch
        # has already shown the reply, it is correctly marked as read.
        await pc.evaluate("""session=>{
          const call=rpc;
          let release;
          const gate=new Promise(resolve=>{release=resolve});
          window.releaseBinding=()=>{rpc=call;release();delete window.bindingWaiting;delete window.releaseBinding;};
          rpc=async(op,args)=>{
            if(op==="watch"&&args.session===session){window.bindingWaiting=true;await gate;}
            else if(op==="list")await gate;
            return call(op,args);
          };
        }""",idle["session"])
        try:
            await pc.wait_for_function("()=>window.bindingWaiting",timeout=8000)
            with active_file.open("a") as f:
                f.write(event("response_item",type="message",role="assistant",content=[{"text":history_line(1)}]))
                f.write(json.dumps(dict(type="event_msg",timestamp=datetime.datetime.now(datetime.timezone.utc).isoformat(),
                                        payload=dict(type="task_complete",turn_id="first")))+"\n")
            await b.call("create","--resume","log-missing","--id","index-reply")
            await pc.evaluate("async()=>{nextActivity=0;await refreshDesktop();sidebar.redraw();renderList()}")
            idle_dot=idle_row.get_by_role("img",name="有未读回复")
            await expect(idle_dot).to_be_visible()
            # Reopening a managed reader on its stale first frame is not a read receipt.
            await expect(pc.locator("#messages")).to_contain_text(history_line(0))
            await pc.evaluate("""async()=>{
                taskReplies.opened(current);taskReplies.visible();
                await new Promise(requestAnimationFrame);
            }""")
            await expect(idle_dot).to_be_visible()
            # An approval still belongs to the live binding, even with a newer unread log.
            assert await idle_row.evaluate("row=>taskReplies.source({...row.task,pending_count:1}).session===row.dataset.session")
            # The newer log can show the reply while the original send is in
            # flight. Keep editing, without starting another resume.
            async with held_rejection("上次发言"):
                await pc.locator("#text").fill("最初的草稿")
                await idle_row.click()
                await expect(pc.locator("#messages")).to_contain_text(history_line(1))
                await expect(pc.locator("#draftError")).to_contain_text("可继续编辑草稿")
                await expect(pc.locator("#draftError")).to_have_attribute("role","status")
                await expect(pc.locator("#send")).to_be_disabled()
                await expect(pc.locator("#text")).to_be_editable()
                await pc.locator("#text").press("Enter")
        finally:
            await pc.evaluate("releaseBinding()")
        await expect(pc.locator("#messages")).to_contain_text(history_line(1))
        assert await pc.evaluate("current.session")==origin["session"]
        await expect(pc.locator("#text")).to_have_value("最初的草稿")
        await expect(idle_dot).to_have_count(0)
        # Reading clears the dot. Reselecting the highlighted idle binding
        # while editing must not load an older timeline or discard the draft.
        await pc.locator("#text").fill("先核对新回复")
        await idle_row.click()
        await expect(pc.locator("#text")).to_have_value("先核对新回复")
        await expect(pc.locator("#messages")).to_contain_text(history_line(1))
        await expect(pc.locator("#filter")).to_have_value("分析输入记录")
        # Editing in the newer history reader replaces the original draft.
        # The same row opens the idle binding after the reply has been read.
        await pc.locator("#text").fill("等本轮结束后再发")
        # The original refusal belongs to the receipt. A subsequent resume
        # can return the same binding without permission to dispatch the edit.
        assert await pc.evaluate("id=>attempts.get(id).unsent.map(item=>item.text)",idle["session"])==["上次发言"]
        resumed_binding=[]
        async def read_only_binding(route):
            body=route.request.post_data_json
            if body["op"] not in ("create","send"):return await route.fallback()
            resumed_binding.append(body.get("resume"))
            await route.fulfill(json={"ok":True,"data":dict(idle,actions=["history"],readonly_reason="ARCHIVED")})
        await pc.route("**/rpc",read_only_binding)
        try:
            await pc.locator("#send").click()
            await expect(pc.locator("#draftError")).to_contain_text("已归档")
            assert resumed_binding==[origin["session"]]
        finally:
            await pc.unroute("**/rpc",read_only_binding)
        await pc.locator("#filter").fill("")
        await pc.get_by_text("检查项目 1 的测试结果",exact=True).click()
        await expect(pc.locator("#text")).to_have_value("")
        await idle_row.click()
        await expect(pc.locator("#text")).to_have_value("等本轮结束后再发")
        await expect(pc.locator("#send")).to_be_enabled()
        await pc.locator("#receipt").get_by_text("查看未发送的消息").click()
        await expect(pc.locator("#dialogBody .bubble")).to_have_text(["上次发言"])
        await pc.locator("#close").click()
        await idle_row.focus()
        # A delayed sidebar page can finish after the next activity check.
        old_page,release_page,page_delivered=asyncio.Event(),asyncio.Event(),asyncio.Event()
        async def late_page(route):
            request=route.request.post_data_json
            if request["op"]!="library" or "query" not in request or old_page.is_set():
                return await route.continue_()
            response=await route.fetch()
            old_page.set()
            await release_page.wait()
            await route.fulfill(response=response)
            page_delivered.set()
        await pc.evaluate("nextActivity=Date.now()+16000")
        await pc.route("**/rpc",late_page)
        earlier=asyncio.create_task(pc.evaluate("sidebar.load()"))
        try:
            await asyncio.wait_for(old_page.wait(),6)
            await visibility(pc,True)
            with active_file.open("a") as f:
                for no in range(2,216):
                    role="user" if no in (38,136,205,211) else "assistant"
                    f.write(event("response_item",type="message",role=role,content=[{"text":history_line(no)}]))
                f.write(event("turn_context",model="gpt-5.5",effort="high"))
                f.write(event("event_msg",type="task_started",turn_id="first-desktop"))
            await b.call("create","--resume","log-missing","--id","index-start")
            # A short absence must not leave the idle binding writable for the
            # remainder of the desktop activity polling period.
            await visibility(pc,False)
            await expect(pc.locator("#hint")).to_have_text("执行中",timeout=6000)
        finally:
            release_page.set()
            await earlier
            await pc.unroute("**/rpc",late_page)
        await expect(pc.locator("#hint")).to_have_text("执行中")
        await expect(pc.locator("#send")).to_be_disabled()
        await expect(pc.locator("#text")).to_have_value("等本轮结束后再发")
        await expect(pc.locator(f'#roster [data-session="{origin["session"]}"]')).to_be_focused()
        await pc.locator("#sideOrder").select_option("recent")
        await expect(pc.locator("#recent .log")).to_have_count(19)
        pane=pc.locator("#sessionPane")
        active=pc.locator(f'#roster .entry[data-session="{origin["session"]}"]')
        await expect(active).to_have_count(1)
        await expect(active.locator(".taskInfo")).to_have_text(re.compile("^仅查看"))
        await expect(active.locator(".taskSpinner")).to_have_accessible_name("正在执行")
        await expect(active).to_have_accessible_name(re.compile("Codex.*分析输入记录.*正在执行"))
        # The running log wins over its idle binding. Its stale pin cannot
        # cover the new roster while the next activity poll is still pending.
        for pinned in (True,False):
            await b.call("pin",idle["session"],"--pinned",str(pinned).lower())
            assert await pc.evaluate("""async ([session,pinned])=>{
              while(refreshing)await new Promise(requestAnimationFrame);
              const next=nextActivity;
              try{
                nextActivity=Date.now()+16000;
                await refresh();
                return roster.find(row=>row.session===session)?.pinned===pinned;
              }finally{nextActivity=next;}
            }""",[idle["session"],pinned])
            await expect(active.locator(".pinMark")).to_have_count(int(pinned))
        # The idle binding is searchable by its own ID, but the external
        # turn still owns the running indicator and the reader.
        await pc.locator("#filter").fill(idle["session"])
        await expect(pc.locator("#recent .caption")).to_be_hidden()
        await expect(active).to_have_attribute("data-session",origin["session"])
        await expect(active.locator(".taskSpinner")).to_be_visible()
        await pc.evaluate("library()")
        await expect(pc.locator("#modal .entry").filter(has_text="分析输入记录").locator(".taskSpinner")).to_be_visible()
        await pc.keyboard.press("Escape")
        await expect(pc.locator("#filter")).to_have_value(idle["session"])
        await pc.locator("#filter").fill("分析输入记录")
        await expect(pc.locator("#sessionPane .entry").filter(has_text="分析输入记录")).to_have_count(1)
        # A narrower query cannot clear an unrelated busy task. A later
        # search for the original log ID sees that exact task stop, and
        # must lead back to the reusable binding with its draft intact.
        await pc.evaluate("nextActivity=Date.now()+16000")
        await pc.locator("#filter").fill("检查项目")
        await expect(pc.locator("#recent .log")).to_have_count(17)
        await expect(pc.locator("#send")).to_be_disabled()
        with active_file.open("a") as f:
            f.write(event("event_msg",type="turn_aborted",turn_id="first-desktop"))
        await b.call("create","--resume","log-missing","--id","index-paused")
        await pc.locator("#filter").fill(origin["session"])
        await expect(pc.locator("#recent .results")).to_be_empty()
        await expect(idle_row).to_be_visible()
        await expect(pc.locator("#recent .log")).to_have_count(0)
        await expect(pc.locator("#send")).to_be_enabled()
        await expect(pc.locator("#text")).to_have_value("等本轮结束后再发")
        with active_file.open("a") as f:
            f.write(event("event_msg",type="task_started",turn_id="native"))
        await b.call("create","--resume","log-missing","--id","index-restarted")
        await pc.locator("#filter").fill("")
        await expect(pc.locator("#recent .log")).to_have_count(19)
        await expect(pc.locator("#recent .log").filter(has_text="分析输入记录")).to_have_count(0)
        await expect(pc.locator("#send")).to_be_disabled()
        await expect(pc.locator("#count")).to_contain_text("正在执行 1")
        await expect(pc.locator("#count")).to_contain_text("仅查看")
        await expect(pc.locator("#count")).to_contain_text("可操作")
        await expect(active.get_by_role("img",name="正在执行")).to_be_visible()
        # An activity poll can finish between pressing and releasing this row.
        await active.evaluate("""row=>row.addEventListener("pointerdown",()=>{
            sidebar.redraw();renderList();
        },{once:true})""")
        await active.click()
        # Selection starts an asynchronous local read. Wait for the exact
        # binding instead of racing the pointerup redraw with that read.
        await pc.wait_for_function("id=>current?.session===id",arg=origin["session"])
        await expect(pc.locator("#draftError")).to_be_hidden()
        await expect(pc.locator("#hint")).to_have_text("执行中")
        await expect(pc.locator("#text")).to_be_enabled()
        await pc.locator("#text").fill("等本轮结束后再发")
        await pc.evaluate("controls()")
        await expect(pc.locator("#text")).to_be_focused()
        await expect(pc.locator("#send")).to_be_visible()
        await expect(pc.locator("#send")).to_be_disabled()
        # Archiving and restoring the very same file changes observation
        # without changing its mtime. Check the rail before reopening the log.
        archived=b.project/".codex"/"archived_sessions"/active_file.name
        archived.parent.mkdir(exist_ok=True)
        active_file.rename(archived)
        await b.call("create","--resume","log-missing","--id","index-archived")
        await pc.evaluate("async()=>{nextActivity=0;await refreshDesktop()}")
        await expect(idle_row).to_be_visible()
        # The old turn no longer runs, but archiving also withdrew write
        # access from its idle binding. Preserve the draft for restoration.
        await expect(pc.locator("#draftError")).to_contain_text("已归档")
        await expect(pc.locator("#send")).to_be_disabled()
        await expect(pc.locator("#text")).to_have_value("等本轮结束后再发")
        await pc.locator("#recent").get_by_text("检查项目 1 的测试结果",exact=True).click()
        archived.rename(active_file)
        await b.call("create","--resume","log-missing","--id","index-restored")
        await pc.evaluate("async()=>{nextActivity=0;await refreshDesktop()}")
        await expect(active).to_have_attribute("data-session",origin["session"])
        await expect(active.locator(".taskSpinner")).to_be_visible()
        await expect(idle_row).to_have_count(0)
        await active.click()
        await expect(pc.locator("#text")).to_have_value("等本轮结束后再发")
        await expect(pc.locator("#send")).to_be_disabled()
        # A running history must leave the model and effort readable even
        # with the status, attachment and permission controls all visible.
        size=pc.viewport_size
        await pc.set_viewport_size({"width":320,"height":653})
        await check_model_labels(pc)
        await pc.set_viewport_size(size)
        # Let the rotation restore its scroll intent before manually
        # moving to the middle of the transcript in check_live_pages.
        await pc.wait_for_function("()=>!reflowing($('scroll'),pages)")
        async def push_line(text):
            lines=text if isinstance(text,list) else [text]
            with active_file.open("a") as f:
                f.write("".join(event("response_item",type="message",role="assistant",content=[{"text":line}]) for line in lines))
            await pc.evaluate("refreshDesktop()")
            await expect(pc.locator("#messages .bubble").last).to_have_text(lines[-1])
        await check_live_pages(pc,push_line)
        await expect(pc.locator("#send")).to_be_disabled()
        await expect(pc.locator("#stop")).to_be_hidden()
        await pane.evaluate("p=>p.scrollTop=0")
        assert await pane.evaluate("""p=>{
            const thumb=getComputedStyle(p,'::-webkit-scrollbar-thumb');
            return p.scrollHeight>p.clientHeight && p.scrollWidth<=p.clientWidth &&
                   thumb.backgroundColor!=='rgba(0, 0, 0, 0)' && parseFloat(thumb.borderRadius)>0
        }""")
        await capture(pc,"desktop-running")
        await pane.hover()
        await pc.mouse.wheel(0,200)
        await expect(pc.locator("#roster .entry").first).not_to_be_in_viewport()
        # A reader looking at older text has not seen the new reply yet.
        await pc.locator("#scroll").evaluate("s=>s.scrollTop-=800")
        await expect(pc.locator("#latest")).to_be_visible()
        with active_file.open("a") as f:
            f.write(json.dumps(dict(type="event_msg",timestamp=datetime.datetime.now(datetime.timezone.utc).isoformat(),
                                    payload=dict(type="task_complete",turn_id="native")))+"\n")
        await b.call("close",idle["session"])
        await pc.evaluate("refresh()")
        # A completed watch takes precedence even while the account index is stale.
        await pc.evaluate("async()=>{nextActivity=Date.now()+16000;await refreshDesktop()}")
        await expect(active).to_have_count(0)
        selected=pc.locator("#recent .log.selected")
        await expect(selected).to_contain_text("分析输入记录")
        await expect(selected.get_by_role("img",name="正在执行")).to_have_count(0)
        await expect(selected.get_by_role("img",name="有未读回复")).to_be_visible()
        await expect(selected).to_have_accessible_name(re.compile("Codex.*分析输入记录.*有未读回复"))
        await b.call("create","--resume","log-missing","--id","index-stop")
        await pc.evaluate("async()=>{nextActivity=0;await refreshDesktop()}")
        await expect(active).to_have_count(0)
        await expect(pc.locator("#recent .log.selected")).to_contain_text("分析输入记录")
        await expect(pc.locator("#text")).to_be_enabled()
        await expect(pc.locator("#hint")).to_be_empty()
        await expect(pc.locator("#text")).to_have_value("等本轮结束后再发")
        await expect(pc.locator("#send")).to_be_enabled()
        assert await pane.evaluate("p=>p.scrollTop>0")
        await pc.locator("#latest").click()
        await expect(selected.get_by_role("img",name="有未读回复")).to_have_count(0)
        await pc.locator("#filter").fill("Start 0")
        await pc.locator("#recent .log").filter(has_text="Start 0").first.click()
        await pc.locator("#text").fill("branch draft")
        with lockfile.open("a") as lock:
            fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
            await expect(pc.locator("#forkWriter")).to_be_visible(timeout=9000)
            await pc.locator("#forkWriter").dblclick()
            await expect(pc.locator("#sessionTitle")).to_have_text("原生分支名称")
            await expect(pc.locator("#text")).to_have_value("branch draft")
            await expect(pc.locator("#send")).to_be_enabled()
            await expect(pc.locator("#messages")).to_contain_text("Start 0")
            await expect(pc.locator("#writerNotice")).to_be_hidden()
            branches=[r for r in await b.call("list") if r.get("title")=="原生分支名称"]
            assert len(branches)==1 and "branch draft" not in str(await b.call("history",branches[0]["session"]))
        # Searching invalidates the old cursor. Inserting a task between pages
        # must not duplicate the boundary or omit the new task.
        def task(i, title=None):
            (folder/f"page-{i}.jsonl").write_text(
                event("session_meta",id=f"20000000-0000-4000-8000-{i:012d}",cwd=str(b.project))+
                event("event_msg",type="user_message",message=title or f"分页任务 {i:02d}"))
        for i in range(1,63):task(i)
        os.utime(folder/"page-1.jsonl",(1,1))  # Older than the initial page.
        # Both logs beyond page one are already in the active group.
        # Releasing them must make the real next page available again.
        for i in (61,62):
            with (folder/f"page-{i}.jsonl").open("a") as f:
                f.write(event("event_msg",type="task_started",turn_id=f"tail-{i}"))
        await b.call("create","--resume","log-missing","--id","page-tail")
        await pc.locator("#sideOrder").select_option("title")
        await pc.locator("#filter").fill("分页任务")
        await expect(pc.locator("#roster .taskSpinner")).to_have_count(2)
        await expect(links).to_have_count(60)
        await expect(pc.locator("#recent .caption.historyFilters span")).to_have_text("60")
        await expect(pc.locator("#recent .more")).to_have_count(0)
        await pc.locator("#sideOrder").select_option("recent")
        for i in (61,62):task(i)
        first_page_task=folder/"page-20.jsonl"
        with first_page_task.open("a") as f:
            f.write(event("event_msg",type="task_started",turn_id="page-one"))
        await b.call("create","--resume","log-missing","--id","page-first")
        search,more=pc.locator("#filter"),pc.locator("#recent .more")
        # A selected result outside page one stays visible while retyping
        # its name, including the local preview before the host answers.
        await search.fill("分页任务 01")
        await links.filter(has_text="分页任务 01").click()
        await expect(pc.locator("#text")).to_be_enabled()
        await search.fill("")
        await expect(more).to_be_visible()
        assert await search.evaluate("""q=>{
          q.value="分页任务 01";q.dispatchEvent(new Event("input"));
          return $("recent").querySelector(".log.selected")?.dataset.session===current.session;
        }""")
        await pc.locator("#sideOrder").select_option("title")
        await search.fill("分页任务")
        await expect(links).to_have_count(59)
        await expect(pc.locator("#roster .taskSpinner")).to_be_visible()
        # The second page reports a completion on the first page without
        # resending that row. No background poll should be necessary.
        with first_page_task.open("a") as f:
            f.write(event("event_msg",type="task_complete",turn_id="page-one"))
        # An unnamed rollout moves inside page one while page two is requested.
        # No key crosses the boundary and the native name revision stays put.
        task(60,"分页任务 00a")
        await b.call("create","--resume","log-missing","--id","page-stopped")
        # A passive refresh must not scroll back to the focused paging button.
        assert await more.evaluate("""b=>{
          b.focus();$("sessionPane").scrollTop=0;
          sidebar.redraw();renderList();
          return b===document.activeElement&&!$("sessionPane").scrollTop;
        }""")
        await more.evaluate("""b=>b.addEventListener("pointerdown",()=>{
            sidebar.redraw();renderList();
        },{once:true})""")
        await more.click()
        await expect(links).to_have_count(62)
        await expect(links.locator(".taskSpinner")).to_have_count(0)
        await pc.evaluate("async()=>{nextActivity=0;await refreshDesktop()}")
        await expect(links.first).to_contain_text("分页任务 00a")
        await expect(links).to_have_count(62)
        await search.fill("分页任务 62")
        await expect(more).to_be_hidden()
        await expect(links).to_have_count(1)
        await expect(links).to_contain_text("分页任务 62")
        last_log=await links.get_attribute("data-session")
        await search.fill("分页任务")
        await expect(links).to_have_count(60)
        # The other device can pin an older match not yet in this page.
        # When this evicts the focused row, keep keyboard navigation on
        # the button that can bring it back. Never open the new last row.
        await links.last.focus()
        await b.call("pin",last_log,"--pinned","true")
        await pc.evaluate("async()=>{nextActivity=0;await refreshDesktop()}")
        await expect(pc.locator("#roster .entry:has(.pinMark)")).to_contain_text("分页任务 62")
        await expect(links).to_have_count(59)
        await expect(more).to_be_focused()
        await expect(more).to_be_in_viewport()
        # Unpinning moves this filtered result back beyond the first page.
        await pc.locator("#roster .entry:has(.pinMark)").focus()
        await b.call("pin",last_log,"--pinned","false")
        await pc.evaluate("async()=>{nextActivity=0;await refreshDesktop()}")
        await expect(pc.locator("#roster .pinMark")).to_have_count(0)
        await expect(links).to_have_count(60)
        await expect(more).to_be_focused()
        await expect(more).to_be_in_viewport()
        # Previously visible rows move in both directions across the boundary.
        task(59,"分页任务 61a")
        task(0)
        await b.call("create","--resume","log-missing","--id","page-insert")
        # Rebuild the list as a roster poll would, after activation and
        # before the next page arrives. Focus must survive both renders.
        await more.evaluate("""b=>b.addEventListener("click",()=>{
            sidebar.redraw();renderList();
        },{once:true})""")
        await more.press("Enter")
        expected=sorted(["分页任务 00a","分页任务 61a"]+[f"分页任务 {i:02d}" for i in range(63) if i not in (59,60)])
        await expect(links.locator("b")).to_have_text(expected)
        # A title may contain the whole preceding title in its shared prefix.
        next_row=links.filter(has=pc.locator("b").filter(has_text=re.compile("^分页任务 61$")))
        await expect(next_row).to_be_focused()
        await expect(next_row).to_be_in_viewport()
        assert await next_row.evaluate("""row=>{
            const entries=[...$("sessionPane").querySelectorAll(".entry")];
            sidebar.redraw();renderList();
            return entries.every(n=>n.isConnected)&&row===document.activeElement;
        }""")
        await expect(next_row).to_be_focused()
        await expect(next_row).to_be_in_viewport()
        await links.last.click()
        # Returning to a row must remain possible during an outstanding read.
        assert await links.last.evaluate("row=>{row.click();return !row.disabled;}")
        await expect(pc.locator("#sessionTitle")).to_have_text("分页任务 62")
        # A second client pins a row while this filtered, two-page result is
        # scrolled to the bottom. The activity read must keep both pages.
        await expect(pc.locator("#text")).to_be_enabled()
        await pc.locator("#text").focus()
        top=await pane.evaluate("p=>p.scrollTop")
        assert top>0
        await b.call("pin",last_log,"--pinned","true")
        await pc.evaluate("async()=>{nextActivity=0;await refreshDesktop()}")
        await expect(pc.locator("#roster .selected .pinMark")).to_have_count(1)
        await expect(links).to_have_count(62)
        await expect(search).to_have_value("分页任务")
        assert await pane.evaluate("p=>p.scrollTop")==top
        await pc.locator("#commands").click()
        await expect(pc.locator("#choicePanel .actionRow").first).to_contain_text("取消置顶")
        await pc.keyboard.press("Escape")
        # The keyboard focus is still on the pin, but the reader scrolled
        # away. Demotion must not move the viewport to that task's new row.
        await pc.locator("#roster .entry.selected").focus()
        middle=links.nth(30)
        await middle.evaluate('row=>row.scrollIntoView({block:"center"})')
        offset=await middle.evaluate("row=>row.getBoundingClientRect().top")
        await b.call("pin",last_log,"--pinned","false")
        await pc.evaluate("async()=>{nextActivity=0;await refreshDesktop()}")
        await expect(links).to_have_count(63)
        await expect(links.last).to_have_class(re.compile("selected"))
        assert await pc.evaluate("current.pinned===false")
        await expect(links.last).to_be_focused()
        assert abs(await middle.evaluate("row=>row.getBoundingClientRect().top")-offset)<=1
        # The write reaches the host. Only the acknowledgement is lost.
        async def lose_pin(route):
            if route.request.post_data_json["op"]!="pin":return await route.continue_()
            await route.fetch()
            await route.abort("connectionreset")
        await pc.route("**/rpc",lose_pin)
        await pc.locator("#commands").click()
        await pc.keyboard.press("p")
        await expect(pc.locator("#banner")).to_contain_text("核对")
        await pc.unroute("**/rpc",lose_pin)
        await pc.locator("#settings").click()
        await pc.locator("#refresh").click()
        await expect(pc.locator("#roster .pinMark")).to_have_count(1)
        await expect(pc.locator("#banner")).to_be_hidden()
        for label in ("取消置顶","置顶","取消置顶"):
            await pc.locator("#commands").click()
            await pc.locator("#choicePanel").get_by_text(label,exact=True).click()
            # The preceding “已取消置顶” also contains “置顶” while a new pin is pending.
            await expect(pc.locator(".toast").last).to_have_text("已"+label)
        await expect(links.last).to_have_class(re.compile("selected"))
        await expect(links).to_have_count(63)
        # Narrow and short windows share one drawer with accessible actions.
        for width,height in [(900,240),(720,390)]:
            await pc.set_viewport_size({"width":width,"height":height})
            await expect(pc.locator("aside")).to_be_hidden()
            if not await pc.locator("#modal").is_visible():
                await pc.locator("#switcher").click()
            await expect(pc.get_by_role("searchbox")).to_have_value("分页任务")
            await expect(pc.locator("#historyOrder")).to_have_value("title")
            await expect(pc.locator("#dialogBody .entry.selected")).to_be_in_viewport(ratio=1)
            await expect(pc.get_by_role("searchbox")).to_be_in_viewport(ratio=1)
            await expect(pc.locator("#modal").get_by_role("button",name="新建任务")).to_be_in_viewport(ratio=1)
            await pc.keyboard.press("/")
            await expect(pc.get_by_role("searchbox")).to_be_focused()
            await pc.locator("#close").focus()
            await expect(pc.locator("#modal #disconnect")).to_be_in_viewport(ratio=1)
            await expect(pc.locator("#modal .quotaRing")).to_be_in_viewport(ratio=1)
        # Jump from quota to settings before the drawer has reloaded its pages.
        await pc.locator("#drawerQuota").click()
        old_page.clear();release_page.clear();page_delivered.clear()
        await pc.route("**/rpc",late_page)
        try:
            await pc.keyboard.press("Escape")
            await asyncio.wait_for(old_page.wait(),6)
            await pc.locator("#disconnect").click()
            # Wait for delivery before removing the last interceptor. The
            # drawer that made this request is no longer mounted.
            release_page.set()
            await asyncio.wait_for(page_delivered.wait(),6)
        finally:
            release_page.set()
            await pc.unroute("**/rpc",late_page)
        await expect(pc.locator("#dialogBack")).to_be_visible()
        # Losing the second page on the return trip must not discard the
        # saved position or offer a partial first page as a successful retry.
        async def lose_second_page(route):
            body=route.request.post_data_json
            if body["op"]=="library" and body.get("offset")==60:
                return await route.abort("connectionreset")
            await route.continue_()
        await pc.route("**/rpc",lose_second_page)
        try:
            await hold_key(pc,"Escape")
            retry=pc.locator("#dialogBody .more")
            await expect(retry).to_have_text("重试")
            # Reaching Retry a second time can scroll the short error page.
            await pc.set_viewport_size({"width":720,"height":257})
            await retry.press("Enter")
            await expect(retry).to_have_text("重试")
        finally:
            await pc.unroute("**/rpc",lose_second_page)
        # A retry with the saved sort and page depth can stall in the
        # background. A foreground activity poll is not the requested list.
        old_page.clear();release_page.clear();page_delivered.clear()
        await pc.route("**/rpc",late_page)
        try:
            await retry.click()
            await asyncio.wait_for(old_page.wait(),6)
            # The pending list can fit briefly before the window shrinks back.
            await pc.set_viewport_size({"width":720,"height":550})
            await pc.wait_for_function("()=>!$('dialogBody').scrollTop")
            await pc.set_viewport_size({"width":720,"height":390})
            await visibility(pc,True)
            await visibility(pc,False)
            await expect(pc.locator("#modal #disconnect")).to_be_focused()
            await expect(pc.locator("#dialogBody .log")).to_have_count(63)
            release_page.set()
            await asyncio.wait_for(page_delivered.wait(),6)
        finally:
            release_page.set()
            await pc.unroute("**/rpc",late_page)
        await expect(pc.locator("#modal #disconnect")).to_be_focused()
        await expect(pc.locator("#dialogBody .log")).to_have_count(63)
        await expect(pc.locator("#dialogBody .entry.selected")).to_be_in_viewport(ratio=1)
        # While settings covers the drawer, another client promotes a row
        # below the reader. Restore the same task, not just the old scrollTop.
        reading=pc.locator("#dialogBody .log").filter(has=pc.locator("b").filter(has_text=re.compile("^分页任务 30$")))
        await reading.evaluate('row=>row.scrollIntoView({block:"center"})')
        offset=await reading.evaluate("row=>row.getBoundingClientRect().top")
        await pc.locator("#disconnect").click()
        await b.call("pin",last_log,"--pinned","true")
        await hold_key(pc,"Escape")
        await expect(pc.locator("#modal #disconnect")).to_be_focused()
        await expect(pc.locator("#dialogBody .log")).to_have_count(62)
        assert abs(await reading.evaluate("row=>row.getBoundingClientRect().top")-offset)<=1
        await pc.locator("#disconnect").click()
        await pc.set_viewport_size({"width":720,"height":257})
        await pc.keyboard.press("Escape")
        await expect(reading).to_be_in_viewport(ratio=.95)
        await pc.set_viewport_size({"width":720,"height":390})
        await b.call("pin",last_log,"--pinned","false")
        # Bring the selection across the breakpoint before the first page arrives.
        query=pc.get_by_role("searchbox")
        await query.focus()
        await query.evaluate("input=>input.setSelectionRange(2,4,'backward')")
        for width in (1250,700):
            await pc.set_viewport_size({"width":width,"height":730})
            await expect(pc.locator("aside")).to_be_visible(visible=width>760)
            await expect(query).to_be_focused()
            assert await query.evaluate("input=>[input.selectionStart,input.selectionEnd]")==[2,4]
        # A keyboard user should still see the exact row Enter would open.
        task=pc.locator("#dialogBody .entry[data-session]").nth(7)
        await expect(task).to_be_visible()
        for _ in range(8):
            await pc.keyboard.press("ArrowDown")
        await expect(task).to_be_focused()
        session=await task.get_attribute("data-session")
        # At 341 px even the loading sidebar can retain a previous scroll.
        for width,height in [(700,285),(790,341),(1250,730),(1250,382),(700,730)]:
            await pc.set_viewport_size({"width":width,"height":height})
            pane="#sessionPane" if width>760 else "#dialogBody"
            row=pc.locator(f'{pane} .entry[data-session="{session}"]')
            await expect(row).to_be_focused()
            await expect(row).to_be_in_viewport(ratio=.95)
        await pc.locator("#projectFilter").select_option(other_project)
        await pc.locator("#dialogBody").get_by_text("新建任务",exact=True).click()
        await expect(pc.locator("#taskProject")).to_have_value(other_project)
        await pc.locator("#close").click()
        # The narrow drawer remembers its filter without silently applying it
        # to /new when the user is back in the current conversation.
        await pc.locator("#text").fill("/new 当前项目")
        await pc.locator("#text").press("Enter")
        await expect(pc.locator("#taskProject")).to_have_value(str(b.project))
        await pc.locator("#close").click()
        await pc.set_viewport_size({"width":1250,"height":820})
        await expect(pc.locator("#sideProject")).to_have_value(other_project)
        # An uncertain create outlives the editor. Status identifies the new
        # binding, but only the user may dispatch the first message.
        await pc.locator("#sideProject").select_option(str(b.project))
        created_ids,checked_ids,dispatched=[],[],[]
        checking,release_check=asyncio.Event(),asyncio.Event()
        created,resume_create=asyncio.Event(),asyncio.Event()
        async def lose_create(route):
            req=route.request.post_data_json
            if req["op"]=="create":
                response=await route.fetch()
                if resume_after_switch:
                    created.set()
                    await resume_create.wait()
                    return await route.fulfill(response=response)
                reply=await response.json()
                created_ids.append((req["id"],reply["data"]["session"]))
                return await route.abort()
            if req["op"]=="status":
                checked_ids.append(req["id"])
                checking.set()
                await release_check.wait()
            if req["op"]=="send":dispatched.append(req["id"])
            await route.continue_()
        resume_after_switch=False
        await pc.route("**/rpc",lose_create)
        source_command="/new 仅保留为新任务草稿"
        await pc.locator("#text").fill(source_command)
        await pc.locator("#text").press("Enter")
        await expect(pc.locator("#prompt")).to_have_value("仅保留为新任务草稿")
        await pc.locator("#startTask").click()
        await expect(pc.locator("#dialogBody")).to_contain_text("查询状态")
        await pc.locator("#close").click()
        await expect(pc.locator("#text")).to_have_value(source_command)
        # Reopening mid-query follows the original receipt, never a second
        # creation, query or draft recovery.
        await pc.locator("#text").press("Enter")
        try:
            await pc.locator("#dialogBody").get_by_text("查询状态").click()
            await asyncio.wait_for(checking.wait(),6)
            await pc.locator("#close").click()
            await pc.locator("#taskCheck").click()
            await expect(pc.locator("#dialogBody").get_by_text("正在查询…")).to_be_disabled()
        finally:
            release_check.set()
        await expect(pc.locator("#dialogBody")).to_contain_text("消息尚未发送")
        await expect(pc.locator("#text")).to_have_value("")
        (identifier,session),=created_ids
        await pc.get_by_role("button",name="打开新任务").click()
        await expect(pc.locator("#text")).to_have_value("仅保留为新任务草稿")
        assert await pc.evaluate("current.session")==session
        assert await pc.evaluate("id=>roster.some(row=>row.session===id)",session)
        await expect(search).to_have_value("分页任务")
        await expect(pc.locator(f'#roster [data-session="{session}"]')).to_have_count(0)
        await search.fill("")
        assert checked_ids==[identifier] and not dispatched
        # The new task may already be visible while create is unresolved.
        # A model-only draft must stay separate from the recovered message.
        await pc.locator("#new").click()
        await pc.locator("#prompt").fill("单独保留的首条消息")
        await pc.locator(".taskOptions summary").click()
        await pc.locator("#harness").select_option("antigravity")
        await pc.locator("#startTask").click()
        await expect(pc.locator("#dialogBody")).to_contain_text("查询状态")
        await pc.locator("#close").click()
        other_id,other_session=created_ids[-1]
        await pc.evaluate("refresh()")
        await pc.locator(f'#roster [data-session="{other_session}"]').click()
        await pc.locator("#modelPicker").click()
        await pc.locator('[data-model="b"]').click()
        await pc.locator("#taskCheck").click()
        await pc.locator("#dialogBody").get_by_text("查询状态").press("Enter")
        await expect(pc.locator("#dialogBody")).to_contain_text("消息尚未发送")
        await expect(pc.get_by_role("button",name="打开新任务")).to_be_focused()
        await pc.get_by_role("button",name="打开新任务").click()
        await expect(pc.locator("#modal")).to_be_hidden()
        await expect(pc.locator("#text")).to_have_value("")
        await expect(pc.locator("#model")).to_have_value("b")
        assert checked_ids==[identifier,other_id] and not dispatched
        await pc.locator("#text").fill("另发的一条消息")
        await pc.locator("#send").click()
        await expect(pc.locator("#messages")).to_contain_text("used b")
        await pc.locator("#receipt").get_by_text("查看未发送的首条消息").click()
        await expect(pc.locator("#dialogBody")).to_contain_text("单独保留的首条消息")
        assert len(dispatched)==1
        # Returning to the foreground before the receipt is just as much
        # an interruption as leaving during the initial watch.
        await pc.locator("#close").click()
        resume_after_switch=True
        await pc.locator("#new").click()
        await pc.locator("#prompt").fill("切回前台保留首稿")
        try:
            await pc.locator("#startTask").click()
            await asyncio.wait_for(created.wait(),6)
            await visibility(pc,True)
            await visibility(pc,False)
        finally:
            resume_create.set()
        await expect(pc.locator("#modal")).to_be_hidden()
        await expect(pc.locator("#text")).to_have_value("切回前台保留首稿")
        await expect(pc.locator("#send")).to_be_enabled()
        assert len(dispatched)==1
        await pc.unroute("**/rpc",lose_create)
        # Opening a reader on another device must not acknowledge this browser.
        await pc.reload()
        await expect(unread).to_be_visible()
        await source_task.click()
        await expect(pc.locator("#messages")).to_contain_text("未读回信")
        await expect(unread).to_have_count(0)
        await pc.reload()
        await expect(source_task).to_be_visible()
        await expect(unread).to_have_count(0)
        await check_history_reply(b,pc)
    print("PASS UI02 UI03 UI04 UI05 UI06 UI07 UI08 UI09 UI10 UI11 UI12 UI13 UI14 UI15 UI16 UI17 UI18 UI19 UI20 UI21 UI22 UI23 UI24 UI25")


async def isolated_screens(mode):
    # Each app owns the native library's process-wide disconnect signal.
    # A separate browser context alone would still cancel the other phone.
    child=await asyncio.create_subprocess_exec(sys.executable,"-B",__file__,"--"+mode,
        stdout=asyncio.subprocess.PIPE,stderr=asyncio.subprocess.STDOUT,
        start_new_session=os.name == "posix")
    passed=[]
    tail=[]
    try:
        # Stream the child output instead of retaining a whole browser trace in
        # the parent. Keep only public PASS lines and a short failure tail.
        while line:=await child.stdout.readline():
            text=line.decode(errors="replace").rstrip("\r\n")
            if text.startswith("PASS "):
                passed.append(text)
            tail.append(text)
            if len(tail)>10:
                del tail[0]
        status=await child.wait()
        if status:
            # ci/admission.py keeps only the final lines of a failed suite.
            # Emit a compact child tail so the actual assertion survives the
            # public annotation instead of leaving only this wrapper error.
            print("ISOLATED_SCREENS_CHILD_TAIL "+mode,file=sys.stderr)
            print("\n".join(tail),file=sys.stderr)
        else:
            # ci/admission.py validates the complete coverage set from the
            # parent stdout. Preserve the child suite's PASS identifiers while
            # keeping ordinary browser output private to the isolated process.
            for line in passed:
                print(line)
        assert status==0,f"{mode} screens exited with {status}"
    finally:
        if child.returncode is None:
            try:
                if os.name == "posix":
                    os.killpg(child.pid, signal.SIGTERM)
                else:
                    child.terminate()
            except ProcessLookupError:
                pass
            try:
                await asyncio.wait_for(child.wait(),10)
            except asyncio.TimeoutError:
                try:
                    if os.name == "posix":
                        os.killpg(child.pid,signal.SIGKILL)
                    else:
                        child.kill()
                except ProcessLookupError:
                    pass
                await child.wait()


async def check_screens():
    # The outer admission timeout sends SIGTERM. Cancel both journeys so
    # their browser, phone and temporary host contexts can shut down.
    loop=asyncio.get_running_loop()
    loop.add_signal_handler(signal.SIGTERM,asyncio.current_task().cancel)
    try:
        if sys.argv[1:]==["--independent"]:
            await main(preview_screens)
            await main(offline_history)
            return
        if sys.argv[1:]==["--screens"]:
            await main(screens)
            return
        # The two journeys already use separate processes, phones and browser
        # contexts. Run them in sequence so two Chromium instances do not
        # compete for the CI runner's shared memory and close each other's
        # pages under load.
        await isolated_screens("independent")
        await isolated_screens("screens")
    finally:
        loop.remove_signal_handler(signal.SIGTERM)
    # UI26 covers both the paired transfer and the file format samples.
    print("PASS UI26")


if __name__ == "__main__":
    asyncio.run(check_screens())
