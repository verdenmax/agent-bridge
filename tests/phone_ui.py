"""OS boundary fixtures only. Existing Host + native transport stay live in screens.py."""
import asyncio
import json
import re
from playwright.async_api import expect


async def choose_field(page,selector,value):
    """Drive the visible control, including the real phone choice menu."""
    control=page.locator(selector)
    if not await page.evaluate("mobile"):
        await control.select_option(value)
        return
    await expect(control).to_be_attached()
    await expect(page.locator("select:visible")).to_have_count(0)
    trigger=control.locator("..").locator(".fieldPicker")
    await trigger.click()
    panel=page.locator("#choicePanel")
    await expect(panel).to_be_visible()
    index,label=await control.evaluate("""(s,value)=>{
        const i=Array.from(s.options).findIndex(o=>o.value===value);
        if(i<0)throw Error("missing option");
        return [i,s.options[i].label];
    }""",value)
    selected=panel.get_by_role("radio",checked=True)
    await expect(selected).to_have_count(1)
    choice=panel.get_by_role("radio").nth(index)
    await expect(choice).to_contain_text(label)
    await choice.click()
    await expect(panel).to_be_hidden()
    await expect(control).to_have_value(value)
    await expect(trigger).to_contain_text(label)


class FileStore:
    """The OS owns encrypted chunks, the WebView owns versions and eviction."""
    def __init__(self):
        self.records={}

    def call(self,request):
        records=self.records.setdefault(request["peer"],{})
        key=(request.get("token"),request["slot"])
        op=request["op"]
        if op=="clear":records.clear()
        if op=="write":records[key]=request["data"]
        if op=="prune":
            for token,slot in list(records):
                if token and token not in request["keep"]:del records[token,slot]
        return dict(ok=True,data=records.get(key) if op=="read" else True)


async def touch_targets(page,selector):
    """Check actual hit boxes, independently of the size of their glyphs."""
    # A sliding dialog translates both edges independently at fractional
    # pixels. Measure its final target, keeping the full 48px minimum.
    await page.locator(selector).evaluate_all("""async nodes=>{
      const dialogs=new Set(nodes.map(n=>n.closest("dialog")).filter(Boolean));
      const moves=[...dialogs].flatMap(d=>d.getAnimations()).filter(a=>
        a.playState==="running"&&Number.isFinite(a.effect.getComputedTiming().endTime));
      await Promise.allSettled(moves.map(a=>a.finished));
    }""")
    # Re-resolve after the transition in case a host refresh replaced a row.
    sizes=await page.locator(selector).evaluate_all("""nodes=>nodes.map(n=>{
      const r=n.getBoundingClientRect(),s=getComputedStyle(n);
      return [n.ariaLabel||n.textContent.slice(0,16),r.width,r.height,n.isConnected,
              s.minWidth,s.minHeight,s.fontSize,n===document.activeElement];
    })""")
    assert sizes and all(w>=48 and h>=48 and live for _,w,h,live,*_ in sizes),(selector,sizes)


class Device:
    duplicate_name = "工作电脑"*8

    def __init__(self, page):
        self.page = page
        self.copies=FileStore()
        self.history=FileStore()
        self.voice = {}
        self.voice_failure = None
        self.steps = []
        self.exports = {}
        self.transfers = {}
        self.export_started = asyncio.Event()
        self.export_cancelled = asyncio.Event()
        self.hold_export = False
        self.unsupported = set()
        self.speech_error = None
        self.update_errors = {}
        self.download_gate = None
        self.verifying = False
        self.check_gate = None
        self.partial = 0
        self.camera_granted = False
        self.scan_reply = None
        self.settings_failure = False
        self.notice_read_failure = False
        self.stale_defaults = False
        self.save_gate = None
        self.save_error = None
        self.watch_gate = None
        self.disconnect_gate = None
        self.scope_gate = None
        self.scope_reads = 0
        self.scope_offline = False
        self.list_offline = False
        self.pair_poll_offline = False
        self.lost_send = None
        self.tour_offers = 0

    async def local(self, req):
        action = req["action"]
        if action=="takeTour":
            self.tour_offers+=1
            return {"ok":True,"data":self.tour_offers==1}
        if action in self.unsupported:return {"ok":False,"error":"UNSUPPORTED"}
        if action=="notifications" and "enabled" not in req and self.notice_read_failure:
            return {"ok":False,"error":"OFFLINE"}
        if action=="scan" and self.scan_reply:
            return {"ok":True,"data":await self.scan_reply}
        if action=="historyCache":return self.history.call(req)
        if action=="fileCache":return self.copies.call(req)
        body=req.get("body",{})
        if body.get("op")=="configure" and self.stale_defaults:
            return {"ok":False,"error":"STALE_DEFAULTS"}
        if body.get("scope_only"):self.scope_reads+=1
        if ((body.get("scope_only") and self.scope_offline) or
                (body.get("op")=="list" and self.list_offline) or
                (body.get("op")=="pair_poll" and self.pair_poll_offline)):
            return {"ok":False,"error":"OFFLINE"}
        if body.get("scope_only") and self.scope_gate:
            await asyncio.wait_for(self.scope_gate.wait(),15)
        if body.get("op")=="watch" and self.watch_gate:
            await asyncio.wait_for(self.watch_gate.wait(),15)
        if body.get("op")=="send" and self.lost_send=="armed":
            self.lost_send=body["id"]
            return {"ok":False,"error":"OFFLINE"}
        if body.get("op")=="status" and self.lost_send:
            assert body["id"]==self.lost_send
            self.lost_send=None
            return {"ok":True,"data":{"state":"rejected","detail":"BUSY"}}
        if action=="save" and self.save_gate:
            await self.save_gate.wait()
            if self.save_error:return {"ok":False,"error":self.save_error}
        if action=="disconnect" and self.disconnect_gate:
            await asyncio.wait_for(self.disconnect_gate.wait(),15)
        if action in ("savePart","copyImagePart","shareFilePart"):
            import base64
            token=req["token"]
            data=self.transfers.setdefault(token,bytearray())
            assert req["offset"]==len(data)
            data.extend(base64.b64decode(req["data"],validate=True))
            # Saving hands the final part to the picker. A clipboard transfer
            # can still be cancelled while the OS decodes the complete image.
            copying=action=="copyImagePart"
            if self.hold_export and (not copying or req["finish"]):
                self.hold_export=False
                self.export_started.set()
                await asyncio.wait_for(self.export_cancelled.wait(),10)
                return {"ok":False,"error":"CANCELLED"}
            if req["finish"]:
                if copying:self.clip_image=self.transfers.pop(token)
                elif action=="shareFilePart":self.shared_file=(req["name"],self.transfers.pop(token))
                else:self.exports[req["name"]]=self.transfers.pop(token)
            value=True
        elif action == "cancelSave":
            self.transfers.pop(req["token"])
            self.export_cancelled.set()
            value=True
        elif action=="permissionStatus":
            value={"camera":self.camera_granted,"microphone":True}
        elif action == "appInfo":
            value = {"name":"Agent Bridge Preview","version":"v0.1.0-beta.2"}
        elif action == "releases":
            value = """<feed xmlns="http://www.w3.org/2005/Atom"><entry>
            <link rel="alternate" href="https://example.org/releases/tag/v9.0.0"/>
            <link rel="alternate" href="https://github.com/verdenmax/agent-bridge/releases/tag/v0.1.0-beta.10"/>
            <link rel="alternate" href="https://github.com/verdenmax/agent-bridge/releases/tag/v0.1.0-beta.3"/>
            </entry></feed>"""
        elif action=="updateProgress":
            value={"bytes":4194304 if self.verifying else 1048576,"total":4194304,
                   "speed":0 if self.verifying else 524288,"verifying":self.verifying}
        elif action=="pauseUpdate":
            self.partial=1048576
            value=True
        elif action in ("checkAsset","downloadUpdate","installUpdate"):
            self.steps.append((action,req["tag"]))
            if action in self.update_errors:
                return {"ok":False,"error":self.update_errors[action]}
            if action=="checkAsset" and self.check_gate:
                started,release=self.check_gate
                started.set()
                await asyncio.wait_for(release.wait(),10)
            if action=="downloadUpdate" and self.download_gate:
                await asyncio.wait_for(self.download_gate.wait(),10)
            value = {"paused":True,"partial":self.partial} if self.partial else True
        elif action in ("microphoneSettings","recognitionSettings"):
            self.steps.append(action)
            value = True
        elif action in ("readMessage","stopReading","shareMessage"):
            self.steps.append({k:v for k,v in req.items() if k!="id"})
            value = True
        elif action == "dictate":
            if self.speech_error and not req.get("system"):
                return {"ok":False,"error":self.speech_error}
            gate=self.voice_failure
            event = self.voice[req["token"]] = asyncio.Event()
            await self.page.evaluate("token=>window.voicePreview(token,'请核对')",req["token"])
            await asyncio.wait_for(event.wait(),12)
            if gate:
                await gate.wait()
                return {"ok":False,"error":"SPEECH_FAILURE"}
            value = "请核对手机端。"
        elif action in ("cancelVoice","finishVoice"):
            self.voice[req["token"]].set()
            value = True
        elif action == "systemSettings" and self.settings_failure:
            self.settings_failure=False
            return {"ok":False,"error":"NO_HANDLER"}
        elif action == "openLink":
            self.steps.append((action,req["url"]))
            value = True
        else:
            return None
        return {"ok":True,"data":value}

    async def native_waits(self):
        # Trigger the timers created in this turn, then return the delayed
        # native results. Keep the browser clock and actual transport intact.
        deadlines,results=await self.page.evaluate("""async()=>{
          const post=BridgeNative.post,clock=window.setTimeout,calls=[],timers=[];
          const send=req=>native(req).catch(e=>e.message);
          let waits;
          try{
            BridgeNative.post=raw=>calls.push(JSON.parse(raw).id);
            window.setTimeout=(run,ms)=>-timers.push({run,ms});
            waits=[send({action:"scan"}),send({action:"dictate"}),send({action:"savePart",finish:true}),
              send({action:"notifications",enabled:true}),send({action:"rpc"}),send({action:"savePart",finish:false}),
              send({action:"notifications"}),send({action:"notifications",enabled:false}),send({action:"downloadUpdate"}),
              ...["load","save","forget","noticeTarget"].map(action=>send({action}))];
            for(const {run} of timers)run();
            for(const id of calls)bridgeResult(id,{ok:true,data:true});
            waits.push(send({action:"scan"}));
            window.dispatchEvent(new Event("pagehide"));
            const retired=calls.at(-1);
            waits.push(send({action:"scan"}));
            bridgeResult(retired,{ok:true,data:true});
            bridgeResult(calls.at(-1),{ok:false,error:"CANCELLED"});
          }finally{window.setTimeout=clock;BridgeNative.post=post;}
          if(!calls.every(id=>Number.isInteger(id)&&id>0xffff&&id<=0x7fffffff))throw Error("native ID");
          return [timers.map(t=>t.ms),await Promise.all(waits)];
        }""")
        assert deadlines==[39000,120000,39000,39000,1860000]+[39000]*4
        assert results[:9]==[True]*4+["OFFLINE","SAVE_FAILED"]+["OFFLINE"]*3
        assert all(text in error for text,error in zip(("读取手机","保存电脑列表","移除这台电脑","通知来自"),results[9:13],strict=True))
        assert results[13:]==["CANCELLED"]*2

        # Leaving a page during the first native write must retire its viewer.
        self.hold_export=True
        await self.page.evaluate("""()=>messageFiles.open({name:"pending.bin",
          local:new Blob([new Uint8Array(32769)])},"save")""")
        await asyncio.wait_for(self.export_started.wait(),5)
        await self.page.evaluate("()=>window.dispatchEvent(new Event('pagehide'))")
        await asyncio.wait_for(self.export_cancelled.wait(),5)
        await self.page.wait_for_function("()=>!pending.size&&!$('fileViewer').open")
        assert not self.transfers and "pending.bin" not in self.exports
        self.export_started.clear()
        self.export_cancelled.clear()

    async def updates(self,capture):
        await self.native_waits()
        page = self.page
        async def repeat_tap(label):
            # Deliver a second tap as soon as the new action appears, independent
            # of the latency of this fixture's OS response or the test driver.
            await page.evaluate("""label=>{
              const observer=new MutationObserver(()=>{
                const action=[...$("dialogBody").querySelectorAll("button")].find(b=>b.textContent===label);
                if(!action)return;
                observer.disconnect();action.click();
              });
              observer.observe($("dialogBody"),{childList:true,subtree:true});
            }""",label)
        self.unsupported.add("appInfo")
        await page.locator("#welcomeSettings").click()
        await expect(page.locator("#dialogBody")).to_contain_text("手机应用不支持")
        await expect(page.locator("#dialogBody")).not_to_contain_text("正在读取")
        await page.locator("#close").click()
        self.unsupported.clear()
        # The Android worker is serialized. Re-entry during manifest lookup
        # must observe the same result without enqueueing a second check.
        started,release=self.check_gate=asyncio.Event(),asyncio.Event()
        try:
            await page.locator("#welcomeSettings").click()
            await asyncio.wait_for(started.wait(),6)
            await page.locator("#close").click()
            await repeat_tap("查看 GitHub 发布页")
            await repeat_tap("下载更新")
            await page.locator("#welcomeSettings").click()
            await expect(page.locator("#phoneRecheck")).to_have_attribute("aria-disabled","true")
        finally:
            release.set()
            self.check_gate=None
        download = page.get_by_text("下载更新",exact=True)
        await download.wait_for()
        assert self.steps == [("checkAsset","v0.1.0-beta.10")]
        await capture(page,"phone-update")
        self.update_errors["downloadUpdate"]="SIGNATURE"
        await download.click()
        await expect(page.locator("#dialogBody")).to_contain_text("签名")
        assert not await page.get_by_text("确认安装",exact=True).count()
        self.update_errors.clear()
        self.download_gate = asyncio.Event()
        try:
            await download.dblclick()
            await page.locator("#close").click()
            await page.locator("#welcomeSettings").click()
            await expect(page.locator("#dialogBody")).to_contain_text("正在下载并校验")
            assert [action for action,_ in self.steps]==["checkAsset","downloadUpdate","downloadUpdate"]
            await expect(page.locator(".downloadMeter")).to_contain_text("25%")
            await expect(page.locator(".downloadMeter")).to_contain_text("512.0 KiB/s")
            await capture(page,"phone-download")
            await page.locator("#phoneReleases").click()
            await expect(page.locator("#phoneReleases")).to_be_enabled()
            assert self.steps.pop()==("openLink","https://github.com/verdenmax/agent-bridge/releases/tag/v0.1.0-beta.10")
            await page.get_by_text("暂停下载",exact=True).click()
            # A pause can be acknowledged while a blocking native read unwinds.
            await expect(page.locator("#dialogBody")).to_contain_text("正在暂停")
            await page.locator("#close").click()
            await page.locator("#welcomeSettings").click()
            await expect(page.locator("#dialogBody")).to_contain_text("正在暂停")
            await expect(page.get_by_text("暂停下载",exact=True)).to_be_disabled()
            await repeat_tap("继续下载")
            self.download_gate.set()
            await page.get_by_text("继续下载",exact=True).wait_for()
            assert len(self.steps)==3
            await page.locator("#close").click()
            await page.locator("#welcomeSettings").click()
            await expect(page.locator("#dialogBody")).to_contain_text("已下载 1.0 MiB")
            self.partial=0
            await page.get_by_text("继续下载",exact=True).click()
        finally:
            self.download_gate.set()
        self.update_errors["installUpdate"]="OFFLINE"
        install=page.get_by_text("确认安装",exact=True)
        await expect(install).to_be_enabled()
        await install.scroll_into_view_if_needed()
        # A pending native response may unlock the focused button while
        # a second finger press is still in progress.
        # The pending state can belong to a whole group, as in the share sheet.
        for group in (False,True):
            await install.evaluate("""(button,group)=>{
              const scope=group?button.parentElement:button;
              scope.setAttribute("aria-disabled","true");
              button.addEventListener("pointerdown",()=>scope.removeAttribute("aria-disabled"),{once:true});
            }""",group)
            rect=await install.bounding_box()
            await page.touchscreen.tap(rect["x"]+rect["width"]/2,rect["y"]+rect["height"]/2)
            await expect(install).to_be_enabled()
            assert not any(step[0]=="installUpdate" for step in self.steps)
        await install.click()
        await expect(page.locator(".releaseCard [role=status]")).to_contain_text("未能确认系统安装界面")
        assert sum(step[0]=="installUpdate" for step in self.steps)==1
        # The OS can evict a previously verified APK before the installation tap.
        self.update_errors["installUpdate"]="BAD_UPDATE"
        await page.get_by_text("确认安装",exact=True).click()
        await expect(page.locator("#dialogBody")).to_contain_text("校验失败")
        await expect(page.get_by_text("确认安装",exact=True)).to_have_count(0)
        self.update_errors.clear()
        await page.locator("#dialogBody").get_by_text("检查更新",exact=True).click()
        await download.click()
        await page.get_by_text("确认安装",exact=True).click()
        await expect(page.locator("#dialogBody")).to_contain_text("系统安装")
        assert self.steps[-2:] == [("downloadUpdate","v0.1.0-beta.10"),("installUpdate","v0.1.0-beta.10")]
        await page.locator("#close").click()
        self.update_errors["downloadUpdate"]="UPDATE_STORAGE"
        await page.locator("#welcomeSettings").click()
        await download.click()
        await expect(page.locator("#dialogBody")).to_contain_text("空间")
        await expect(page.get_by_text("确认安装",exact=True)).to_have_count(0)
        self.update_errors.clear()
        self.update_errors["checkAsset"]="OFFLINE"
        await page.locator("#dialogBody").get_by_text("检查更新",exact=True).click()
        await expect(page.locator(".releaseCard [role=status]")).to_contain_text("v0.1.0-beta.10 · 暂时无法连接 GitHub")
        await expect(page.get_by_text("下载更新",exact=True)).to_have_count(0)
        self.update_errors.clear()
        await page.locator("#close").click()
        await page.evaluate("""() => {
            const feed=tag=>'<feed><entry><link rel="alternate" href="https://github.com/verdenmax/agent-bridge/releases/tag/'+tag+'"/></entry></feed>';
            try{phone.nextTag('<feed/>','v1.0.0');throw Error('accepted empty feed');}
            catch(e){if(e.message!=="UPDATE_EMPTY")throw e;}
            if(phone.nextTag(feed('v1.0.0-beta.9'),'v1.0.0')||
                phone.nextTag(feed('v1.0.0'),'v1.0.0-beta.99')!=='v1.0.0')throw Error('ordering');
            for(const input of [feed('../v8.0.0'),'<!DOCTYPE feed><feed/>','<html/>']){
              try{phone.nextTag(input,'v1.0.0')}catch{continue}
              throw Error('invalid feed');
            }
        }""")

    async def tour(self,capture,store):
        """Operate the real paired phone, including the menus behind the tips."""
        page=self.page
        guide=page.locator("#tour")
        await expect(guide).to_have_attribute("data-topic","files")
        await touch_targets(page,"#tour button")
        await capture(page,"phone-tour")
        await guide.get_by_text("跳过",exact=True).click()
        await expect(guide).to_have_count(0)
        await expect(page.locator("#taskFolder")).to_be_focused()
        await page.locator("#text").fill("保留草稿")
        await page.locator("#switcher").click()
        await page.locator("#disconnect").click()
        await expect(page.locator(".settingsRows button").first).to_have_text("使用教程")
        original=await page.evaluate("[target.to.id,current.session]")
        await page.locator("#replayTour").click()
        async def tap(topic,selector):
            await expect(guide).to_have_attribute("data-topic",topic)
            await page.locator(selector).click()
        await tap("task","#commands")
        await expect(page.locator("#choicePanel")).to_be_visible()
        # Back leaves the menu open. Enter must never operate an offscreen row.
        size=page.viewport_size
        await page.set_viewport_size({"width":640,"height":180})
        await expect(page.locator("#choicePanel #tour")).to_be_visible()
        await page.wait_for_function("""()=>{
          const menu=$("choicePanel");
          return menu.clientHeight>0&&menu.scrollHeight>menu.clientHeight;
        }""")
        await page.evaluate('()=>{$("choicePanel").scrollTop=$("choicePanel").scrollHeight;}')
        assert await page.evaluate("bridgeBack()")
        await expect(page.locator("#choicePanel button:focus")).to_be_in_viewport(ratio=.9)
        assert await page.evaluate("bridgeBack()")
        await page.set_viewport_size(size)
        await page.locator("#switcher").click()
        await page.locator("#disconnect").click()
        await page.locator("#replayTour").click()
        await tap("task","#commands")
        await expect(page.locator("#choicePanel #tour")).to_be_visible()
        # Two watches can invalidate the menu and restore the same actions
        # within a single layout frame. Rebuild the step without navigating.
        await page.evaluate("""()=>{
          const previous=current;
          current={...current,state:"active",actions:["steer","interrupt"]};controls();
          current=previous;controls();
        }""")
        await expect(page.locator("#choicePanel #tour")).to_be_visible()
        # An external turn changes the picker while this step is being read.
        # Refresh the live idle row afterwards and keep the lesson both ways.
        await page.evaluate("""()=>{
          current={...current,state:"active",actions:["steer","interrupt"]};
          controls();
        }""")
        await expect(page.locator("#choicePanel #tour")).to_be_visible()
        await page.evaluate("refresh()")
        await expect(page.locator("#choicePanel #tour")).to_be_visible()
        # Rotate with the real action menu open. The narrow landscape case
        # has no room beside the menu, even when it has only three actions.
        viewport=page.viewport_size
        for width,height in [(320,480),(480,320),(568,320)]:
            await page.set_viewport_size(dict(width=width,height=height))
            await page.wait_for_function("""()=>{
                const card=document.querySelector("#choicePanel .tourCard");
                if(!card)return false;
                const a=card.getBoundingClientRect(),b=$("choicePanel").getBoundingClientRect();
                const text=card.querySelector(".tourContent");
                return a.top>=0&&a.left>=0&&a.right<=innerWidth&&a.bottom<=innerHeight&&
                    (a.top>b.bottom||a.left>b.right)&&text.scrollHeight<=text.clientHeight+1;
            }""")
        await page.set_viewport_size(viewport)
        # Keyboard navigation stays inside the tip, not the underlying menu.
        await page.keyboard.press("Shift+Tab")
        await expect(guide.locator(".primary")).to_be_focused()
        await page.keyboard.press("Enter")
        await tap("files","#taskFolder")
        await expect(page.locator("#modal.fileBrowser")).to_be_visible()
        # A short folder should still look populated behind the explanation.
        await page.wait_for_function("""()=>{
            const row=document.querySelector("#modal .fileEntry"),tip=document.querySelector("#modal .tourCard");
            return row&&tip&&row.getBoundingClientRect().bottom<tip.getBoundingClientRect().top;
        }""")
        # Pinch magnification leaves the layout viewport unchanged. With large
        # text the actions must fit, even when Close is outside the visible area.
        zoom=await page.context.new_cdp_session(page)
        try:
            await guide.locator("button").evaluate_all("nodes=>nodes.forEach(b=>b.style.fontSize='30px')")
            await zoom.send("Emulation.setPageScaleFactor",{"pageScaleFactor":1.65})
            await page.wait_for_function("""()=>{
                const card=document.querySelector("#tour .tourCard"),v=visualViewport;
                return v.width<250&&$("close").getBoundingClientRect().left>v.offsetLeft+v.width&&
                    card.getBoundingClientRect().right<=v.offsetLeft+v.width&&card.scrollWidth<=card.clientWidth&&
                    getComputedStyle(card,"::before").content==="none";
            }""")
            await touch_targets(page,"#tour button")
        finally:
            await zoom.send("Emulation.setPageScaleFactor",{"pageScaleFactor":1})
            await zoom.detach()
            await guide.locator("button").evaluate_all("nodes=>nodes.forEach(b=>b.style.fontSize='')")
        await page.wait_for_function("""()=>visualViewport.scale===1&&
            getComputedStyle(document.querySelector("#tour .tourCard"),"::before").content!=="none" """)
        await page.locator("#modal .fileEntry").first.click(button="right")
        await expect(page.locator("#choicePanel")).to_be_hidden()
        await tap("files","#close")
        # On a slow connection the drawer footer works before its list arrives.
        await page.wait_for_function("()=>!scopeRequest&&!catalogRequest")
        started,release=store["grant_gate"]=asyncio.Event(),asyncio.Event()
        try:
            await tap("menu","#switcher")
            await asyncio.wait_for(started.wait(),5)
            await tap("usage","#drawerQuota")
            await expect(page.locator(".quotaList")).to_be_visible()
            await tap("usage","#dialogBack")
        finally:
            del store["grant_gate"]
            release.set()
        await tap("settings","#disconnect")
        await expect(page.locator("#computerPicker")).to_be_visible()
        # After rotation the ring must still point to the real row before
        # Playwright scrolls it into view for the click.
        size=page.viewport_size
        await page.set_viewport_size({"width":568,"height":240})
        await page.wait_for_function("""()=>{
          const r=document.querySelector("#tour .tourRing")?.getBoundingClientRect();
          return r&&$("computerPicker").contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
        }""")
        await tap("settings","#computerPicker")
        await expect(page.locator("#computerPicker")).to_be_visible()
        await tap("settings","#tour .primary")
        await page.set_viewport_size(size)
        await expect(guide).to_have_count(0)
        assert original==await page.evaluate("[target.to.id,current.session]")
        await expect(page.locator("#text")).to_have_value("保留草稿")
        await page.locator("#text").fill("")

    async def device_menu(self):
        page=self.page
        await page.locator("#switcher").click()
        await page.locator("#disconnect").click()
        await page.locator(".computers").click()

    async def foreground(self,visibility):
        page=self.page
        draft,send=page.locator("#text"),page.locator("#send")
        await draft.fill("回到手机")
        await expect(send).to_be_enabled()
        for first_watch,part in ((False,"继续"),(True,"输入")):
            # An old decision stands in for a request already handled on the
            # computer. A fresh snapshot must remove it, even if grants lag.
            await visibility(page,True)
            gate=asyncio.Event()
            if first_watch:self.scope_gate=gate
            else:self.watch_gate=gate
            try:
                await page.evaluate("""()=>decisions([{kind:"approval",request:"before-hide",
                  title:"等待核对",decisions:["deny","approve"]}])""")
                approval=page.locator('#decisions [data-request="before-hide"] .primary')
                await visibility(page,False)
                if first_watch:
                    await expect(approval).to_have_count(0)
                else:
                    await page.wait_for_function("()=>!refreshing")
                    await expect(approval).to_be_disabled()
                await expect(page.locator("#live")).to_have_text("同步中")
                await expect(send).to_be_disabled()
                await expect(draft).to_be_focused()
                await page.keyboard.insert_text(part)
            finally:
                gate.set()
                self.scope_gate=self.watch_gate=None
            await expect(send).to_be_enabled()
            await expect(approval).to_have_count(0)
        # A follow-up is sent as ordinary text. The roster alone cannot
        # reveal that another client answered during an outage or route change.
        for outage in (True,False):
            self.watch_gate=asyncio.Event()
            try:
                await page.evaluate("""()=>{
                  const followup={id:"before-reconnect",questions:[{question:"如何汇总？"}]};
                  snapshot={...snapshot,events:[...snapshot.events,{kind:"text",role:"assistant",followup}]};
                  draw(snapshot);controls();
                }""")
                answer=page.locator(".replyCard .primary")
                await expect(answer).to_be_enabled()
                if outage:
                    self.list_offline=True
                    await page.evaluate("refresh({writerCheck:true})")
                    self.list_offline=False
                    await page.evaluate("refresh({writerCheck:true})")
                else:
                    await page.evaluate("restartObservations()")
                await page.wait_for_function("()=>online&&!refreshing")
                await expect(answer).to_be_disabled()
                await expect(draft).to_be_focused()
            finally:
                self.list_offline=False
                self.watch_gate.set()
                self.watch_gate=None
            await expect(answer).to_have_count(0)
            await expect(send).to_be_enabled()
        await expect(draft).to_have_value("回到手机继续输入")
        # A question can first appear on the new route. Its fresh snapshot
        # cannot authorize an answer while the grant check is outstanding.
        self.scope_gate,self.watch_gate=asyncio.Event(),asyncio.Event()
        try:
            await page.evaluate("""()=>{
              const original=rpc;
              const followup={id:"new-route",questions:[{question:"选择城市？"}]};
              const events=[...snapshot.events,{kind:"text",role:"assistant",followup}];
              try{
                rpc=(op,...args)=>op==="watch"?Promise.resolve({snapshot:{...snapshot,events}}):original(op,...args);
                changeRoute({...target});
              }finally{rpc=original;}
            }""")
            answer=page.locator(".replyCard .primary")
            await expect(answer).to_be_visible()
            await expect(answer).to_be_disabled()
            await expect(send).to_be_disabled()
            await expect(draft).to_be_focused()
            self.scope_gate.set()
            await expect(answer).to_be_enabled()
            await expect(send).to_be_enabled()
        finally:
            self.scope_gate.set()
            self.watch_gate.set()
            self.scope_gate=self.watch_gate=None
        await expect(answer).to_have_count(0)
        # An ordinary roster refresh should neither recheck an unchanged
        # grant nor leave Send enabled while a different grant is read.
        await page.wait_for_function("()=>!refreshing&&!scopeRequest")
        reads=self.scope_reads
        await page.evaluate("refresh()")
        assert self.scope_reads==reads
        self.scope_offline=True
        try:
            assert await page.evaluate("""async()=>{
              const original=rpc;
              let paused;
              try{
                rpc=(op,args,...rest)=>{
                  if(op==="list")return Promise.resolve([{...current,grant_revision:"rotated"}]);
                  if(op==="catalog"&&args?.scope_only)paused=$("send").disabled&&!$("text").disabled;
                  return original(op,args,...rest);
                };
                await refresh({writerCheck:true});
                return paused&&!online;
              }finally{rpc=original;}
            }""")
        finally:
            self.scope_offline=False
        await page.evaluate("refresh()")
        await expect(send).to_be_enabled()
        await expect(draft).to_have_value("回到手机继续输入")
        await draft.fill("")

    async def failed_switch(self):
        page=self.page
        # Reuse the authorized session for the post-create first watch.
        # A save timeout must neither send the draft nor hide the active PC.
        self.save_gate,self.watch_gate=asyncio.Event(),asyncio.Event()
        self.save_error="OFFLINE"
        self.lost_send="armed"
        try:
            await page.evaluate("""()=>select(current,{
              initialText:"等待首屏的草稿",createdAtRevision:observationRevision})""")
            await self.device_menu()
            name=await page.locator(".deviceSelect b").first.inner_text()
            await page.locator(".deviceSelect").last.click()
            await expect(page.locator("#dialogBody [role=status]")).to_have_text("正在切换电脑…")
            await expect(page.locator(".deviceSelect,.addComputer")).to_have_count(0)
            await page.locator("#close").click()
            await expect(page.locator("#deviceStatus")).to_be_visible()
            self.watch_gate.set()
            await expect(page.locator("#text")).to_have_value("等待首屏的草稿")
            self.save_gate.set()
            await expect(page.locator("#banner")).to_contain_text("保存电脑列表")
            await expect(page.locator("#banner")).to_contain_text(name)
            await expect(page.locator("#deviceStatus")).to_be_hidden()
            await expect(page.locator("#shell")).to_have_js_property("inert",False)
            await expect(page.locator("#send")).to_be_enabled()
            assert self.lost_send=="armed"
        finally:
            self.watch_gate.set()
            self.save_gate.set()
            self.watch_gate=self.save_gate=self.save_error=self.lost_send=None
        # An unanswered question belongs only to this conversation. Neither
        # selecting the current computer nor cancelling a switch discards it.
        await page.evaluate("""()=>decisions([{kind:"question",request:"switch-test",
          title:"提问",questions:[{question:"备注"}]}])""")
        answer=page.locator("#decisions textarea")
        await answer.fill("本次回答")
        await self.device_menu()
        await page.locator(".deviceSelect").first.click()
        await expect(answer).to_have_value("本次回答")
        await page.locator("#switcher").click()
        await page.locator("#drawerComputer").tap()
        await page.locator("#choicePanel").get_by_text("工作电脑二 · 默认",exact=True).tap()
        await page.get_by_text("返回继续回答",exact=True).click()
        await expect(answer).to_have_value("本次回答")
        await self.device_menu()
        await page.locator(".addComputer").click()
        await expect(page.locator("#choicePanel")).to_contain_text("放弃回答并添加电脑")
        await page.keyboard.press("Escape")
        await page.locator("#close").click()
        await expect(answer).to_have_value("本次回答")
        await page.evaluate("draw(snapshot)")

    async def computers(self, other, invitation, store, capture):
        page=self.page
        first=store["target"]["to"]["id"]
        async def pick():
            await page.locator("#attach").click()
            async with page.expect_file_chooser() as chooser:
                await page.get_by_text("添加图片或文件",exact=True).click()
            return await chooser.value
        # Neither kind of local file handle belongs in a saved receipt.
        await page.locator("#attach").click()
        await page.get_by_text("浏览项目文件",exact=True).click()
        await page.get_by_text("worker.md",exact=True).click()
        await page.get_by_text("作为附件添加",exact=True).click()
        await (await pick()).set_files({"name":"local.txt","mimeType":"text/plain","buffer":b"local"})
        await expect(page.locator("#attachments .chip")).to_have_count(2)
        self.lost_send="armed"
        await page.locator("#text").fill("第一台的待核对消息")
        await page.locator("#send").click()
        await expect(page.locator("#receipt")).to_contain_text("查询状态")
        await expect(page.locator("#outgoing .fileCard")).to_have_count(2)
        await page.locator("#text").fill("留在第一台的草稿")
        old_picker=await pick()
        await page.evaluate("window.prior=agentClient.session(current.session)")
        # A pending PC grant read must not block the local stop action.
        await page.wait_for_function("()=>!scopeRequest&&!catalogRequest")
        store["enabled"]=True
        self.scope_gate=asyncio.Event()
        async def settings_positions():
            return await page.locator("#computerPicker,.settingsItem:has-text('系统权限')").evaluate_all(
                "items=>items.map(n=>Math.round(n.getBoundingClientRect().top+$('dialogBody').scrollTop))")
        try:
            await page.locator("#switcher").click()
            await page.locator("#disconnect").click()
            positions=await settings_positions()
            await page.get_by_role("switch",name="后台审批提醒",checked=True).click()
            await expect(page.locator(".noticeSettings .settingsAccess")).to_have_text("后台审批提醒已关闭。")
            assert not store["enabled"]
            # The host has not answered yet. Don't tell the user to change permissions.
            await expect(page.locator(".noticeHelp")).to_be_hidden()
        finally:
            self.scope_gate.set()
            self.scope_gate=None
        await page.get_by_text("新任务默认设置",exact=True).wait_for()
        assert len(positions)==2 and positions==await settings_positions()
        await capture(page,"phone-settings")
        await touch_targets(page,".settingsRows button:visible")
        # Returning to settings keeps the transfer alive. This same row must
        # stop reporting an active download after completion without reopening.
        update=page.locator(".settingsItem",has_text="检查更新")
        self.download_gate=asyncio.Event()
        try:
            await update.click()
            await page.get_by_text("下载更新",exact=True).click()
            await page.locator("#dialogBack").click()
            await expect(update).to_contain_text("正在下载")
            await update.click()
            pause=page.get_by_role("button",name="暂停下载")
            status=page.locator(".releaseCard [role=status]")
            await expect(pause).to_be_enabled()
            await pause.focus()
            self.verifying=True
            await expect(status).to_be_focused()
            await page.locator("#dialogBack").click()
            await expect(update).to_contain_text("正在校验")
            # A missing sample on re-entry must not bring back Pause.
            self.unsupported.add("updateProgress")
            await update.click()
            await expect(status).to_contain_text("正在校验")
            await expect(pause).to_be_hidden()
            await page.locator("#dialogBack").click()
        finally:
            self.verifying=False
            self.unsupported.discard("updateProgress")
            self.download_gate.set()
        await expect(update).to_contain_text("v0.1.0-beta.2")
        await expect(update).not_to_contain_text("正在下载")
        await page.get_by_text("连接详情",exact=True).click()
        await expect(page.locator(".connectionInfo")).to_contain_text("本次连接")
        await expect(page.get_by_text("切换为仅 P2P 直连",exact=True)).to_have_count(0)
        await page.locator("#dialogBack").click()
        await page.emulate_media(color_scheme="dark")
        await page.get_by_text("系统权限",exact=True).click()
        camera=page.locator(".systemPermission").filter(has_text="相机")
        await expect(camera).to_contain_text("未允许")
        await capture(page,"phone-system-permissions")
        self.settings_failure=True
        launch=page.get_by_role("button",name="打开应用设置",exact=True)
        await launch.press("Enter")
        await expect(page.locator("#dialogError")).to_contain_text("没有可用的系统应用")
        await expect(launch).to_be_focused()
        await page.keyboard.press("Enter")
        await expect(page.locator("#dialogError")).to_be_empty()
        self.camera_granted=True
        await page.evaluate("window.dispatchEvent(new Event('blur'));window.dispatchEvent(new Event('focus'))")
        await expect(camera).to_contain_text("已允许")
        await page.locator("#dialogBack").tap()
        await page.get_by_text("新任务默认设置",exact=True).wait_for()
        await capture(page,"phone-settings-dark")
        await self.rotate_settings()
        await page.emulate_media(color_scheme="light")
        await page.locator("#dialogBack").click()
        await expect(page.locator("#modal.navDrawer #disconnect")).to_be_visible()
        await page.locator("#disconnect").click()
        await page.locator(".computers").click()
        # A full WebView store leaves the last persisted version readable.
        # The newer dot must stay with this computer across both switches.
        await page.evaluate("""()=>{
          const put=Storage.prototype.setItem;
          try{
            Storage.prototype.setItem=()=>{throw new DOMException("full","QuotaExceededError");};
            taskReplies.observe([{session:"unsaved-dot",reply_at:Date.now(),reply_ref:"new"}]);
          }finally{Storage.prototype.setItem=put;}
        }""")
        await page.get_by_text("添加电脑",exact=True).click()
        # Back can reopen the saved list before the camera callback arrives.
        # The second host must not receive a claim until we choose to connect.
        self.scan_reply=asyncio.get_running_loop().create_future()
        try:
            await page.locator("#scan").click()
            await expect(page.locator("#scan")).to_be_disabled()
            assert await page.evaluate("bridgeBack()")
            await expect(page.locator(".deviceSelect")).to_be_visible()
        finally:
            self.scan_reply.set_result(invitation)
        await page.wait_for_function("()=>!pending.size")
        self.scan_reply=None
        assert await page.evaluate("()=>!pairingRequest&&!target")
        await page.get_by_text("添加电脑",exact=True).click()
        await expect(page.locator("#scan")).to_be_enabled()
        await page.locator("#paste").click()
        await page.locator("#modal textarea").fill(invitation)
        await page.get_by_text("连接",exact=True).click()
        await page.locator("#digits").wait_for()
        await expect(other.locator(".digits")).to_have_text(await page.locator("#digits").inner_text())
        # A full catalog can arrive before the first roster's grant check.
        self.scope_gate=asyncio.Event()
        try:
            self.save_gate=asyncio.Event()
            try:
                await other.get_by_text("确认连接",exact=True).click()
                await expect(page.locator("#welcomeText [role=status]")).to_contain_text("正在保存配对信息")
                await expect(page.locator("#paste")).to_be_hidden()
                await expect(page.locator("#digits")).to_be_hidden()
                assert await page.evaluate("bridgeBack()&&bridgeBack()")
            finally:
                self.save_gate.set()
                self.save_gate=None
            await page.locator("#switcher").wait_for()
            await page.wait_for_function("()=>catalog&&!catalogRequest")
            await expect(page.locator("#live")).to_have_text("同步中")
            assert not await page.evaluate("online")
        finally:
            self.scope_gate.set()
            self.scope_gate=None
        second=store["target"]["active"]
        assert first!=second and store["target"]["preferred"]==first
        # The menu shows the active host before the first list arrives.
        hint=page.locator("#switcher small")
        await expect(hint).to_have_text(second[:6])
        await touch_targets(page,"#switcher")
        assert not await page.evaluate("taskReplies.unread('unsaved-dot')")
        assert len(store["target"]["entries"])==2 and "token" not in str(store["target"])
        await expect(page.locator("#text")).to_have_value("")
        await expect(page.locator("#messages")).to_be_empty()
        await expect(page.locator("#receipt")).to_be_empty()
        await expect(page.locator("#outgoing")).to_be_hidden()
        await page.locator("#switcher").click()
        await page.locator("#disconnect").click()
        await page.get_by_text("连接详情",exact=True).click()
        await expect(page.locator(".connectionInfo")).to_contain_text("仅查看")
        await expect(page.locator(".connectionInfo")).not_to_contain_text("审批和回答问题")
        await page.locator("#dialogBack").click()
        await expect(page.locator(".noticeHelp")).to_contain_text("允许发送消息和处理审批",use_inner_text=True)
        await expect(page.locator(".noticeHelp")).not_to_contain_text("需重新开启")
        await page.locator(".computers").click()
        await page.locator(".deviceEdit").last.click()
        await page.emulate_media(color_scheme="dark")
        await page.get_by_label("电脑名称").fill("工作电脑")
        await page.get_by_text("忘记这台电脑",exact=True).click()
        await page.get_by_text("取消",exact=True).click()
        await expect(page.get_by_label("电脑名称")).to_have_value("工作电脑")
        await capture(page,"phone-rename-dark")
        # Closing the editor does not cancel an OS save or let it reopen the page.
        self.save_gate=asyncio.Event()
        try:
            await page.get_by_text("保存",exact=True).click()
            await expect(page.get_by_text("保存并设为默认电脑",exact=True)).to_be_disabled()
            await expect(page.get_by_label("电脑名称")).not_to_be_editable()
            await page.locator("#dialogBack").click()
            # A second editor must not load the address book before the save commits.
            await expect(page.locator("#dialogTitle")).to_have_text("我的电脑")
            await expect(page.locator(".deviceEdit")).to_have_count(0)
            await page.locator("#close").click()
            await page.locator("#switcher").click()
        finally:
            self.save_gate.set()
        await expect(page.locator("#dialogTitle")).to_have_text("工作电脑")
        await expect(hint).to_have_text("工作电脑")
        await expect(page.locator("#modal.navDrawer")).to_be_visible()
        await page.locator("#disconnect").click()
        await page.locator(".computers").click()
        await expect(page.locator(".deviceRow").last).to_contain_text("工作电脑")
        await page.locator(".deviceEdit").last.click()
        await expect(page.get_by_text("保存",exact=True)).to_be_disabled()
        # Leaving both the editor and the waiting list must not hide a failed write.
        self.save_gate,self.save_error=asyncio.Event(),"DEVICE_STORAGE"
        try:
            await page.get_by_text("设为默认电脑",exact=True).click()
            await page.locator("#dialogBack").click()
            await page.locator("#dialogBack").click()
            await page.locator("#computerPicker").focus()
            self.save_gate.set()
            await expect(page.locator("#dialogError")).to_contain_text("电脑列表")
            await expect(page.locator("#computerPicker")).to_be_focused()
            assert store["target"]["preferred"]==first
        finally:
            self.save_gate.set()
            self.save_gate=self.save_error=None
        await page.locator("#computerPicker").click()
        await page.locator(".deviceEdit").last.click()
        await page.get_by_label("电脑名称").fill("工作电脑二")
        self.save_gate=asyncio.Event()
        try:
            await page.get_by_text("保存并设为默认电脑",exact=True).click()
            await page.locator("#dialogBack").click()
            await page.locator("#dialogBack").click()
            await page.get_by_text("连接详情",exact=True).click()
            await expect(page.locator(".settingsGroup h3")).to_have_text("工作电脑")
        finally:
            self.save_gate.set()
        await expect(page.locator(".settingsGroup h3")).to_have_text("工作电脑二")
        await page.locator("#dialogBack").click()
        await page.locator(".computers").click()
        await expect(page.locator(".deviceRow").last).to_contain_text("工作电脑二")
        await expect(page.locator(".deviceRow").last).to_contain_text("默认电脑")
        await capture(page,"phone-computers")
        # The drawer uses the same switch as Settings. Reselecting the
        # current PC dismisses only the dropdown, never the task list.
        await page.locator("#close").click()
        await page.locator("#switcher").tap()
        switch=page.locator("#drawerComputer")
        await expect(switch).to_have_text("工作电脑二")
        await switch.tap()
        choices=page.get_by_role("dialog",name="切换电脑",exact=True)
        here=choices.locator('[aria-current="true"]')
        await expect(here).to_contain_text("工作电脑二 · 默认")
        await capture(page,"phone-quick-switch")
        await touch_targets(page,"#drawerComputer,#choicePanel button")
        await here.tap()
        await expect(choices).to_be_hidden()
        await expect(switch).to_be_focused()
        assert store["target"]["active"]==second
        await switch.tap()
        self.save_gate=asyncio.Event()
        self.disconnect_gate=asyncio.Event()
        try:
            await choices.get_by_text("电脑 · "+first[:6],exact=True).tap()
            # A slow drawer switch still needs a dismissible status. The
            # outgoing task must stay locked even after dismissing it.
            await expect(page.locator("#deviceSaving")).to_have_text("正在切换电脑…")
            await page.locator("#close").click()
            await expect(page.locator("#shell")).to_have_js_property("inert",True)
            self.save_gate.set()
            await expect(page.locator("#deviceStatus")).to_be_visible()
            await expect(page.locator("#shell:visible,#welcome:visible")).to_have_count(0)
        finally:
            self.save_gate.set()
            self.disconnect_gate.set()
            self.disconnect_gate=None
        await expect(page.locator("#shell")).to_have_js_property("inert",False)
        await page.emulate_media(color_scheme="light")
        await expect(page.locator("#text")).to_have_value("留在第一台的草稿")
        assert await page.evaluate("taskReplies.unread('unsaved-dot')")
        # A late result belongs to the old picker even after returning to the same PC.
        fresh_picker=await pick()
        await old_picker.element.evaluate("""input=>{
            const data=new DataTransfer();
            data.items.add(new File(["old"],"old.txt"));
            input.files=data.files;
            input.dispatchEvent(new Event("change"));
        }""")
        await fresh_picker.set_files([])
        await expect(page.locator("#outgoing .fileCard,#attachments .chip")).to_have_count(0)
        await expect(page.locator("#outgoing .bubble")).to_contain_text("[2 个附件] 第一台的待核对消息")
        assert not await page.evaluate("[...unconfirmed].some(r=>r.outgoing?.local?.length)")
        await page.locator("#receipt").get_by_text("查询状态").click()
        await expect(page.locator("#outgoing")).to_be_hidden()
        await expect(page.locator("#receipt")).to_contain_text("查看未发送的消息")
        await expect(page.locator("#text")).to_have_value("留在第一台的草稿")
        assert await page.evaluate("""async()=>{
            try{await prior.call("history")}catch(e){return e.message==="STALE_BINDING"}
            return false
        }""")
        await self.failed_switch()
        assert store["target"]["active"]==first and store["target"]["preferred"]==second
        await expect(hint).to_have_text(first[:6])
        # Notification relaunch targets its own active device. An ordinary launch follows the preference.
        store["notice"]=first
        self.unsupported.add("load")
        await page.reload()
        await page.get_by_role("button",name="重试读取电脑列表").wait_for()
        await expect(page.locator("#scan")).to_be_disabled()
        await expect(page.locator("#paste")).to_be_disabled()
        self.unsupported.clear()
        await page.get_by_role("button",name="重试读取电脑列表").click()
        await page.get_by_text("used a",exact=True).wait_for()
        assert len(store["target"]["entries"])==2 and store["target"]["preferred"]==second
        del store["notice"]
        # Pre-inbox shells should still open the preferred device.
        prefix="研发中心日常办公工作站 · "
        for entry,number in zip(store["target"]["entries"],["01","02"]):
            entry["name"]=prefix+number
        self.unsupported.add("noticeTarget")
        await page.reload()
        await page.locator("#switcher").wait_for()
        assert store["target"]["active"]==second
        self.unsupported.clear()
        # Opening the drawer hides the compact hint. The computer names
        # share a longer prefix than fits beside the close button.
        await page.locator("#switcher").click()
        await expect(switch).to_have_accessible_name("切换电脑 · "+prefix+"02")
        for label in (hint,switch.locator(".splitTitle")):
            suffix=label.locator(":scope>span:last-child")
            await expect(suffix).to_have_text("02")
            assert await suffix.evaluate("n=>n.clientWidth>0&&n.scrollWidth<=n.clientWidth")
        await page.locator("#close").click()
        # A stale preference must neither choose a host nor hide valid entries.
        # Explicitly choosing the last active computer repairs the default too.
        for entry in store["target"]["entries"]:
            entry["name"]=self.duplicate_name
        store["target"]["preferred"]="removed"
        await page.reload()
        await page.locator("#savedDevices").click()
        await expect(page.locator("#shell")).to_be_hidden()
        await expect(page.locator(".deviceSelect")).to_have_count(2)
        labels=await page.locator(".deviceSelect b").all_inner_texts()
        assert len(set(labels))==2 and all(x.startswith(self.duplicate_name+" · ") for x in labels)
        await expect(page.locator(".deviceSelect").last).to_contain_text("设为默认并连接")
        self.save_gate=asyncio.Event()
        try:
            await page.locator(".deviceSelect").last.click()
            await page.locator("#close").click()
            await expect(page.locator("#welcomeTitle")).to_contain_text("正在保存")
            await expect(page.locator("#scan")).to_be_disabled()
            await expect(page.locator("#paste")).to_be_disabled()
            await expect(page.locator("#welcomeSettings")).to_be_enabled()
        finally:
            self.save_gate.set()
        await page.locator("#switcher").wait_for()
        assert store["target"]["active"]==store["target"]["preferred"]==second
        await expect(hint).to_have_text(second[:6])
        await expect(page.locator("#switcher")).to_have_accessible_name(re.compile(re.escape(self.duplicate_name)+" · "+second[:6]))
        await page.locator("#switcher").click()
        await expect(page.locator("#dialogTitle")).to_have_text(re.compile("^"+re.escape(second[:6])+".*工作电脑"))
        await page.locator("#drawerComputer").tap()
        menu=page.locator("#choicePanel")
        for peer in [first,second]:
            await expect(menu.get_by_text(re.compile("^"+re.escape(peer[:6])+" · 工作电脑"))).to_be_visible()
        await page.keyboard.press("Escape")
        await expect(page.locator("#drawerComputer")).to_be_focused()
        await page.locator("#close").click()
        await self.retry_pairing(other)

    async def rotate_settings(self):
        # Returning by touch still leaves Enter bound to the original row.
        page=self.page
        viewport=page.viewport_size
        row=page.get_by_role("button",name="系统权限",exact=True)
        await expect(row).to_be_focused()
        try:
            await page.set_viewport_size({"width":720,"height":296})
            await expect(row).to_be_in_viewport(ratio=.99)
            await expect(row).to_be_focused()
            # A deliberate scroll away from that row must survive the next resize.
            await page.mouse.move(360,180)
            await page.mouse.wheel(0,-1600)
            await page.wait_for_function('()=>$("dialogBody").scrollTop===0')
            await page.set_viewport_size({"width":720,"height":250})
            await expect(page.locator("#replayTour")).to_be_in_viewport(ratio=.99)
            await expect(row).to_be_focused()
        finally:
            await page.set_viewport_size(viewport)

    async def retry_pairing(self,other):
        page=self.page
        await self.device_menu()
        await page.get_by_text("添加电脑",exact=True).click()
        await page.locator("#paste").click()
        field=page.locator("#pairInput")
        submit=page.get_by_text("连接",exact=True)
        ticket=await other.evaluate("async()=>(await rpc('pair_start',{workspace:true})).ticket")
        # Keep the original text when only the native address parser detects
        # the error. The corrected ticket should still be usable.
        bad=json.dumps(dict(ticket,to=dict(ticket["to"],addrs=[None])))
        await field.fill(bad)
        await submit.click()
        await expect(page.locator("#dialogError")).to_contain_text("复制配对信息")
        await expect(field).to_be_focused()
        assert await field.input_value()==bad
        await field.fill(json.dumps(ticket))
        await expect(page.locator("#dialogError")).to_be_empty()
        self.pair_poll_offline=True
        try:
            await submit.click()
            await page.locator("#digits").wait_for()
            await expect(field).to_have_count(0)
            await expect(page.locator("#welcomeText [role=status]")).to_contain_text("正在重新查询")
            await expect(page.locator("#welcomeText")).to_contain_text("重新配对会清除")
            await expect(page.locator("#digits")).to_have_accessible_description(re.compile("重新配对会清除"))
            await page.keyboard.press("Escape")
            await page.locator("#scan").wait_for()
        finally:
            self.pair_poll_offline=False
        await page.locator("#savedDevices").click()
        await page.locator(".deviceSelect").last.click()
        await page.locator("#switcher").wait_for()

    async def offline_switch(self, store):
        page=self.page
        await self.device_menu()
        name=await page.locator(".deviceSelect b").last.inner_text()
        await page.get_by_role("button",name="管理 "+name,exact=True).click()
        await expect(page.get_by_label("电脑名称")).to_have_value(self.duplicate_name)
        await page.get_by_text("忘记这台电脑",exact=True).click()
        # A full-length duplicate name must leave space for an entire touch target.
        viewport=page.viewport_size
        await page.set_viewport_size({"width":320,"height":235})
        await expect(page.locator("#dialogBody")).to_contain_text(name)
        confirm=page.get_by_text("确认忘记",exact=True)
        await confirm.scroll_into_view_if_needed()
        await expect(confirm).to_be_in_viewport(ratio=1)
        # A failed local deletion must not drop the route or strand the
        # user on a transition screen. Retry without rescanning.
        selected=store["target"]["active"]
        self.unsupported.add("fileCache")
        try:
            await confirm.click()
            await page.set_viewport_size(viewport)
            await expect(page.locator("#dialogError")).to_contain_text("已保留这台电脑")
            assert store["target"]["active"]==selected and len(store["target"]["entries"])==2
        finally:
            self.unsupported.remove("fileCache")
        await page.get_by_role("button",name="管理 "+name,exact=True).click()
        await page.get_by_text("忘记这台电脑",exact=True).click()
        # A failed grant check can send the phone back to pairing before
        # the OS acknowledges the switch. Do not accept a new ticket yet.
        self.save_gate,self.save_error=asyncio.Event(),"DEVICE_STORAGE"
        self.scope_offline=True
        try:
            await confirm.click()
            await expect(page.locator("#deviceSaving")).to_be_visible()
            await page.evaluate("void recheckGrant()")
            await expect(page.locator("#welcomeTitle")).to_have_text("正在保存电脑列表…")
            for selector in ("#scan","#paste","#savedDevices"):
                await expect(page.locator(selector)).to_be_disabled()
        finally:
            self.save_gate.set()
            self.scope_offline=False
        await expect(page.locator("#welcomeError")).to_contain_text("应用存储")
        await expect(page.locator("#welcomeError")).to_contain_text("无法确认当前权限")
        await expect(page.locator("#scan")).to_be_enabled()
        await expect(page.locator("#paste")).to_be_enabled()
        self.save_gate=self.save_error=None
        assert store["target"]["active"]==selected and len(store["target"]["entries"])==2
        await page.locator("#savedDevices").click()
        await page.get_by_role("button",name="管理 "+name,exact=True).click()
        await page.get_by_text("忘记这台电脑",exact=True).click()
        await confirm.click()
        await expect(page.locator("#modal")).to_be_hidden()
        assert len(store["target"]["entries"])==1
        assert store["target"]["active"]==store["target"]["preferred"]

    async def interrupted_grant(self):
        page=self.page
        draft="网络恢复后核对"
        computer=await page.evaluate("computers.title()")
        await page.locator("#text").fill(draft)
        await page.wait_for_function("()=>!scopeRequest&&!catalogRequest")
        self.scope_offline=True
        try:
            # The external reply had opened the history reader. Only the original
            # managed task will be in the verified list after reconnecting.
            await page.evaluate("""()=>{
                // This turn will finish and disconnect while the phone is away.
                roster=[...roster,{...current,session:"task-away",thread_ref:"thread-away",
                  title:"临时任务",managed:true,state:"active"}];
                saveDraft("task-away","断开前的草稿");
                current={...current,state:"history",session:"log-external"};
                return recheckGrant();
            }""")
            await expect(page.locator("#shell")).to_be_hidden()
            await expect(page.locator("#text")).to_have_value("")
        finally:
            self.scope_offline=False
        # Retrying a local change must not replace the outstanding grant warning.
        note=page.locator("#welcomeError")
        await expect(note).to_contain_text("无法确认当前权限")
        await expect(note).to_contain_text(computer)
        warning=await note.inner_text()
        await page.locator("#savedDevices").click()
        await page.locator(".deviceEdit").click()
        await page.get_by_label("电脑名称").fill("工作电脑")
        save=page.get_by_text("保存",exact=True)
        self.unsupported.add("save")
        try:
            await save.click()
            await expect(page.locator("#dialogError")).to_contain_text("不支持")
        finally:
            self.unsupported.remove("save")
        await save.click()
        await expect(page.locator(".deviceSelect b")).to_have_text("工作电脑")
        await page.locator("#close").click()
        await expect(note).to_have_text(warning)
        await page.locator("#savedDevices").click()
        # Only the first scope check can finish. The waiting drawer must use
        # the same verified grant that unlocks this computer's draft.
        self.list_offline=True
        self.scope_gate=asyncio.Barrier(2)
        try:
            await page.locator(".deviceSelect").click()
            await page.locator("#switcher").click()
            await expect(page.locator("#dialogBody")).to_contain_text("连接中断")
            await expect(page.locator("#text")).to_have_value("")
            self.list_offline=False
            await page.evaluate("void refresh()")
            await asyncio.wait_for(self.scope_gate.wait(),5)
            await page.wait_for_function("()=>online&&!computers.sealed()&&!drawer?.local")
            await expect(page.locator("#dialogBody .entry").first).to_be_visible()
        finally:
            self.list_offline=False
            await self.scope_gate.abort()
            self.scope_gate=None
        await page.locator("#close").click()
        await expect(page.locator("#text")).to_have_value(draft)
        await page.get_by_role("button",name="查看已断开任务的草稿").click()
        await expect(page.locator("#dialogBody .bubble")).to_have_text("断开前的草稿")
        await page.get_by_role("button",name="丢弃草稿").click()
        await page.get_by_role("button",name="确认丢弃").click()
        await expect(page.locator("#taskCheck")).to_be_hidden()
        await expect(page.locator("#text")).to_have_value(draft)
        await page.locator("#text").fill("")

    async def offline_settings(self):
        page=self.page
        defaults=page.get_by_text("新任务默认设置",exact=True)
        enable=page.get_by_role("switch",name="后台审批提醒",checked=False)
        await expect(defaults).to_be_visible()
        await expect(enable).to_be_visible()
        self.list_offline=True
        self.notice_read_failure=True
        try:
            await page.wait_for_function("()=>!refreshing")
            await page.evaluate("refresh()")
            # A separate grant read cannot revive stale host actions.
            await page.evaluate("queryScope()")
            await expect(defaults).to_have_count(0)
            await expect(enable).to_have_count(0)
            # An offline host must not hide a failed local read or its retry.
            retry=page.get_by_role("button",name="重试读取后台提醒")
            await expect(retry).to_be_visible()
            # At large text sizes the status can wrap when the retry still fits.
            size=page.viewport_size
            await page.set_viewport_size({**size,"width":300})
            await page.locator(".noticeSettings :is(button,.settingsAccess,p)").evaluate_all(
                "rows=>rows.forEach(r=>r.style.fontSize=parseFloat(getComputedStyle(r).fontSize)*1.5+'px')")
            quota=page.locator("#quotaSettings")
            position=await quota.evaluate("row=>row.offsetTop")
            self.notice_read_failure=False
            await retry.click()
            await expect(page.locator(".noticeSettings .settingsAccess")).to_have_text("后台审批提醒已关闭。")
            await expect(page.locator(".noticeHelp [role=status]")).to_contain_text("连接电脑")
            assert abs(await quota.evaluate("row=>row.offsetTop")-position)<=1
            await page.set_viewport_size(size)
            # An offline settings read must not delay the next roster check.
            reads=self.scope_reads
            await page.get_by_text("连接详情",exact=True).click()
            await expect(page.locator(".connectionGrant")).to_contain_text("连接中断")
            await page.locator("#dialogBack").click()
            await expect(page.locator(".connectionPath")).to_have_text("暂未确认连接路径")
            # Opening the detail page may consume one already queued shared
            # grant read while the roster is changing state. It must not start
            # a polling loop or duplicate the read.
            assert self.scope_reads<=reads+1
        finally:
            self.notice_read_failure=False
            self.list_offline=False
        await page.wait_for_function("()=>!refreshing")
        await page.evaluate("refresh()")
        await expect(defaults).to_be_visible()
        await expect(enable).to_be_visible()

    async def settings_conflict(self):
        page=self.page
        # An open form must follow the connection without losing edits.
        await page.get_by_text("新任务默认设置",exact=True).click()
        original=await page.locator("#harness").input_value()
        await choose_field(page,"#harness","claude")
        self.list_offline=True
        try:
            await page.evaluate("refresh()")
            await expect(page.locator("#startTask")).to_be_disabled()
        finally:
            self.list_offline=False
        await page.evaluate("refresh()")
        await expect(page.locator("#startTask")).to_be_enabled()
        await expect(page.locator("#harness")).to_have_value("claude")
        await page.locator("#dialogBack").click()
        await page.get_by_role("button",name="继续编辑").click()
        self.stale_defaults=True
        try:
            await page.locator("#startTask").press("Enter")
            retry=page.locator(".taskReceipt button")
            await expect(retry).to_have_text("重新读取")
            await expect(retry).to_be_focused()
            size=page.viewport_size
            try:
                await touch_targets(page,".taskReceipt button")
                await page.set_viewport_size({**size,"width":320})
                await touch_targets(page,".taskReceipt button")
                await expect(retry).to_be_focused()
                await expect(retry).to_be_in_viewport()
                await expect(page.locator("#harness")).to_have_value("claude")
                await retry.tap()
                await expect(retry).to_have_count(0)
                await expect(page.locator("#harness")).to_have_value(original)
                await expect(page.locator("#startTask")).to_be_disabled()
            finally:
                await page.set_viewport_size(size)
        finally:
            self.stale_defaults=False
        await choose_field(page,"#harness","claude")
        await page.locator("#dialogBack").click()
        await page.get_by_role("button",name="放弃修改并退出").click()

    async def settings_grants(self,change_scope,visibility,phone_tag):
        page=self.page
        await self.settings_conflict()
        await self.offline_settings()
        # These pages use local state. A narrower project grant shouldn't
        # dismiss them or redirect navigation back to the top of settings.
        for item,title in [("系统权限","系统权限"),("切换或添加电脑","我的电脑"),("检查更新","应用更新")]:
            await page.locator("#dialogBody").get_by_text(item,exact=True).click()
            await change_scope(False,files=False)
            await page.evaluate("queryScope()")
            await expect(page.locator("#modal[open] #dialogTitle")).to_have_text(title)
            await change_scope(True)
            await page.evaluate("queryScope()")
            await page.locator("#dialogBack").click()
        await page.get_by_text("连接详情",exact=True).click()
        details=page.locator(".connectionInfo")
        await expect(details.locator(".phoneLabel")).to_have_text(phone_tag)
        await expect(details).to_contain_text("可发送消息")
        await expect(details).to_contain_text("审批和回答问题")
        await expect(details).to_contain_text("文件范围 · 任务目录")
        await change_scope(True,files=False)
        await page.evaluate("queryScope()")
        await expect(details).to_contain_text("文件范围 · 未授权")
        await expect(details).to_contain_text("审批和回答问题")
        # Without file revisions, an idle ACP list cannot announce a change
        # to approval rights while this page is in the background.
        await visibility(page,True)
        try:await change_scope(False,files=False)
        finally:await visibility(page,False)
        await expect(details).not_to_contain_text("审批和回答问题")
        self.list_offline=True
        try:
            await page.wait_for_function("()=>!refreshing")
            await page.evaluate("refresh()")
            await expect(details).to_contain_text("连接中断")
            await expect(page.locator("#live")).to_have_text("离线")
            # A separate grant read may finish after the roster failed.
            await change_scope(True,files=False)
            await page.evaluate("queryScope()")
            await expect(details).not_to_contain_text("可发送消息")
            await expect(details).to_contain_text("暂未确认连接路径")
        finally:
            self.list_offline=False
        await page.evaluate("refresh()")
        await expect(details).to_contain_text("审批和回答问题")
        await change_scope(False)
        await page.evaluate("queryScope()")
        await expect(details).not_to_contain_text("审批和回答问题")
        await expect(details).to_contain_text("文件范围 · 任务目录")
        await change_scope(True)
        await page.evaluate("queryScope()")
        await expect(details).to_contain_text("审批和回答问题")
        # Older v1 pairings can see an optional direct route. The first
        # connection advertised one but the live test host no longer does.
        await page.evaluate("""async()=>{
          const prior=online,offered=()=>!!$("dialogBody").querySelector(".routeChoice button");
          try{
            const direct_target={v:2,relay:false,to:target.to,rendezvous:"192.0.2.1:1234"};
            await phone.settings({...catalog,direct_target},true);
            if(!offered())throw Error("missing direct route");
            online=false;phone.syncConnection();
            if(offered())throw Error("offline route retained");
            online=true;phone.syncConnection(catalog);
            if(offered())throw Error("old route restored");
          }finally{online=prior;}
        }""")
        await page.locator("#dialogBack").click()

    async def check_sheet(self,selector):
        # WKWebView may still be panned while a keyboard is dismissing.
        assert await self.page.locator(selector).evaluate("""async sheet=>{
            const view=visualViewport;
            const settle=async()=>{
                view.dispatchEvent(new Event("resize"));
                await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
            };
            try{
                Object.defineProperty(view,"height",{configurable:true,value:292});
                Object.defineProperty(view,"offsetTop",{configurable:true,value:40});
                await settle();
                const r=sheet.getBoundingClientRect();
                const bar=sheet.querySelector(".dialogTop");
                const handle=bar.getBoundingClientRect().top+parseFloat(getComputedStyle(bar,"::before").top);
                const buttons=sheet.querySelectorAll(".dialogTop button:not([hidden]),.fileActions button:not([hidden])");
                return r.top>=view.offsetTop&&r.bottom<=view.height+view.offsetTop&&handle>r.top&&
                    buttons.length>0&&Array.from(buttons).every(button=>{
                        const b=button.getBoundingClientRect();
                        return b.bottom<=r.bottom&&button.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2));
                    });
            }finally{
                delete view.height;delete view.offsetTop;
                await settle();
            }
        }"""),selector

    async def keyboard(self,capture):
        page=self.page
        box=page.locator("#text")
        # A draft wraps onto more lines after rotation, before the next edit.
        viewport=page.viewport_size
        await page.set_viewport_size({"width":844,"height":390})
        await page.wait_for_function("()=>innerWidth===844")
        await box.fill("0123456789 Test "*7+"END")
        await page.set_viewport_size(viewport)
        await page.wait_for_function("""()=>{
          const box=$("text");
          return innerWidth<500&&box.clientHeight>=Math.min(box.scrollHeight,parseFloat(getComputedStyle(box).maxHeight))-1&&
            box.scrollTop+box.clientHeight>=box.scrollHeight-1;
        }""")
        # Some WebViews resize only the visible rectangle. Exercises the
        # same composer with a taller draft and a panned visual viewport.
        for lines,height,offset in [(1,360,0),(6,268,20)]:
            draft="\n".join(["键盘打开时的草稿"]*lines)
            await box.fill(draft)
            # While the IME moves, the draft must not shrink faster than
            # the viewport and jump back down across a layout breakpoint.
            assert await box.evaluate("""async (field,[height,offset])=>{
              const resize=async (h,top=0)=>{
                Object.defineProperty(visualViewport,"height",{configurable:true,value:h});
                Object.defineProperty(visualViewport,"offsetTop",{configurable:true,value:top});
                visualViewport.dispatchEvent(new Event("resize"));
                await new Promise(requestAnimationFrame);
                return field.clientHeight;
              };
              const delta=await resize(510)-await resize(490);
              await resize(height,offset);
              return delta>=0&&delta<=20;
            }""",[height,offset])
            await page.wait_for_function("""()=>{
              const field=document.querySelector("#text"),send=document.querySelector("#send");
              const r=send.getBoundingClientRect(),v=visualViewport;
              return field===document.activeElement&&field.getBoundingClientRect().top>=v.offsetTop&&
                field.scrollTop+field.clientHeight>=field.scrollHeight-1&&
                r.bottom<=v.height+v.offsetTop&&!send.disabled&&
                send.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
            }""")
            if lines==1:await capture(page,"phone-keyboard")
            await page.evaluate("""()=>{
              delete visualViewport.height;
              delete visualViewport.offsetTop;
              visualViewport.dispatchEvent(new Event("resize"));
            }""")
            await page.wait_for_function("()=>document.querySelector('#footer').getBoundingClientRect().bottom>=innerHeight-2")
            await expect(box).to_have_value(draft)
        # The middle line stays in sight until the reader scrolls away.
        await box.fill("\n".join(["核对📌"]*20+["目标"]+["核对📌"]*20))
        await box.evaluate("""async e=>{
          const at=e.value.indexOf("目标");
          e.setSelectionRange(at,at+2,"backward");
          e.scrollTop=(e.scrollHeight-e.clientHeight)/2;
          await new Promise(requestAnimationFrame);
        }""")
        await page.set_viewport_size({"width":640,"height":230})
        await page.wait_for_function("""()=>{
          const e=$("text"),y=e.scrollHeight/2-e.scrollTop;
          return innerWidth===640&&e===document.activeElement&&e.selectionDirection==="backward"&&
            y>0&&y<e.clientHeight;
        }""")
        await box.evaluate("async e=>{e.scrollTop=0;await new Promise(requestAnimationFrame);}")
        await page.set_viewport_size(viewport)
        await page.wait_for_function("()=>innerWidth<500")
        assert await box.evaluate("e=>e.scrollTop===0")
        await box.fill("")
        # An approval can move an unfinished reply above the composer while
        # the keyboard is still opening. Keep the field clear of the jump button.
        assert await page.evaluate("""async()=>{
          const view=visualViewport;
          const resize=()=>{
            view.dispatchEvent(new Event("resize"));
            return new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
          };
          ++observationRevision;refreshing={client:agentClient,version};
          try{
            const followup={id:"edit",questions:[{question:"目录"},{question:"文件名"}]};
            const page={...snapshot,events:[...snapshot.events,{role:"assistant",kind:"text",followup}]};
            draw(page);
            const field=$("decisions").querySelector("textarea");
            field.value="开发环境";field.focus();field.setSelectionRange(0,2);
            draw({...page,pending:[{request:"read",kind:"approval",title:"允许读取？"}]});
            await resize();
            Object.defineProperty(view,"height",{configurable:true,value:310});
            Object.defineProperty(view,"offsetTop",{configurable:true,value:24});
            await resize();
            const r=field.getBoundingClientRect(),s=$("scroll").getBoundingClientRect();
            const visible=$("messages").contains(field)&&field===document.activeElement&&field.selectionEnd===2&&
              r.top>=s.top-1&&r.bottom<=s.bottom+1&&s.bottom<=view.height+view.offsetTop&&
              field===document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
            // Do not leave this synthetic answer in the real task's outbox.
            field.value="";
            draw({...snapshot,pending:[{kind:"question",request:"amount",title:"数量",
              questions:[{question:"份数",answerType:"integer",minimum:1}]}]});
            const panel=$("decisions"),amount=panel.querySelector("textarea");
            amount.value="0";panel.querySelector(".primary").click();
            Object.defineProperty(view,"height",{configurable:true,value:210});
            await resize();
            const box=panel.getBoundingClientRect(),error=panel.querySelector(".answerError");
            return visible&&amount===document.activeElement&&amount.getBoundingClientRect().top>=box.top-1&&
              error.getBoundingClientRect().bottom<=box.bottom+1;
          }finally{
            delete view.height;delete view.offsetTop;await resize();
            draw(snapshot);controls();refreshing=false;observeSession(current);
          }
        }""")

    async def speech(self,capture):
        page = self.page
        box = page.locator("#text")
        await box.fill("草稿")
        await page.locator("#mic").click()
        await expect(page.locator("#hearing")).to_have_text("请核对")
        await expect(page.locator("#voiceTime")).to_have_text(re.compile(r"^\d{2}:\d{2}$"))
        await page.evaluate("""token=>{
          for(let i=0;i<48;i++)voiceLevel(token,(i%8)*(i%5)/28);
        }""",next(iter(self.voice)))
        await expect(page.locator("#send")).to_be_disabled()
        await capture(page,"phone-voice")
        # The second tap can fall on Attach at idle, or select the draft during a turn.
        async def cancel_twice():
            rect=await page.locator("#cancelVoice").bounding_box()
            point=rect["x"]+rect["width"]/2,rect["y"]+rect["height"]/2
            await page.touchscreen.tap(*point)
            await page.touchscreen.tap(*point)
            await expect(page.locator("#dictation")).to_be_hidden()
            await expect(page.locator("#modal")).to_be_hidden()
            await expect(box).not_to_be_focused()
        await cancel_twice()
        await expect(box).to_have_value("草稿")
        await expect(page.locator("#voiceMeter")).to_be_hidden()
        # The transcript still belongs to this draft when insertion exceeds
        # the UTF-8 limit. It can be recovered without replacing the selection.
        draft="中"*10922
        await box.fill(draft)
        await box.evaluate("e=>e.setSelectionRange(2,3)")
        await page.locator("#mic").press("Enter")
        await expect(page.locator("#finishVoice")).to_be_enabled()
        await page.locator("#finishVoice").press("Enter")
        await expect(page.locator(".voiceTranscript")).to_have_text("请核对手机端。")
        await expect(page.get_by_role("button",name="复制转写")).to_be_enabled()
        await page.get_by_role("button",name="返回草稿").press("Enter")
        await expect(box).to_have_value(draft)
        assert await box.evaluate("e=>e.selectionStart===2&&e.selectionEnd===3")
        # While the engine works, dictation remains independent of both
        # interrupt and steer. Finishing it is still just a draft edit.
        draft="草稿\n"*8
        await box.fill(draft)
        await page.evaluate("""()=>{
          // The live fixture is idle. Retire its pending reads while presenting
          // the independent steering controls, then resume normal observation.
          ++observationRevision;refreshing={client:agentClient,version};
          window.testTurn=[current,snapshot];
          current={...current,managed:true,state:"active",actions:["history","steer","interrupt"]};
          snapshot={...snapshot,active_turn:"test-turn"};controls();
        }""")
        await expect(page.locator("#stop")).to_be_in_viewport(ratio=1)
        await expect(page.locator("#send")).to_be_enabled()
        await page.locator("#mic").tap()
        await expect(page.locator("#hearing")).to_have_text("请核对")
        await cancel_twice()
        await expect(box).to_have_value(draft)
        # While the previous steer awaits its receipt, an empty editor can
        # already belong to a new dictation. A rejection must keep both.
        await page.evaluate("""()=>{
          const session=current.session;
          window.voiceSend={session,rpc,attempt:attempts.get(session)};
          rpc=(op,args)=>op==="steer"?new Promise(resolve=>{voiceSend.resolve=resolve}):voiceSend.rpc(op,args);
          voiceSend.sent=submit("steer");
        }""")
        try:
            await expect(page.locator("#mic")).to_be_enabled()
            await page.locator("#mic").tap()
            await expect(page.locator("#hearing")).to_have_text("请核对")
            await page.evaluate("""()=>{
              voiceSend.resolve({state:"rejected",detail:"BUSY"});return voiceSend.sent;
            }""")
            await expect(box).to_have_value("")
            await expect(page.locator("#receipt")).to_contain_text("查看未发送的消息")
            await page.locator("#finishVoice").tap()
            await expect(box).to_have_value("请核对手机端。")
        finally:
            await page.evaluate("""async()=>{
              const {session,attempt,resolve,sent}=voiceSend;
              resolve?.({state:"rejected",detail:"BUSY"});await sent;
              rpc=voiceSend.rpc;delete window.voiceSend;phone.cancel();
              if(attempt)attempts.set(session,attempt);else attempts.delete(session);
              controls();
            }""")
            await box.fill(draft)
        # A keyboard can leave Stop immediately below an approval. Its upper
        # edge and the lower edge of Send must both stay in the scrolling footer.
        viewport=page.viewport_size
        try:
            await box.focus()
            await page.evaluate("""()=>{
              selected=[new File(["x"],"note.txt",{type:"text/plain"})];renderFiles();
              decisions([{kind:"approval",request:"near-stop",title:"检查文件"}]);
            }""")
            for height in (150,210):
                await page.set_viewport_size({"width":568,"height":height})
                await page.wait_for_function("""()=>{
                  const stop=$("stop"),send=$("send"),box=$("footer").getBoundingClientRect();
                  const a=stop.getBoundingClientRect(),b=send.getBoundingClientRect();
                  return a.top>=box.top-1&&b.bottom<=Math.min(innerHeight,box.bottom)+1&&
                    stop.contains(document.elementFromPoint(a.left+a.width/2,a.top+2))&&
                    send.contains(document.elementFromPoint(b.left+b.width/2,b.bottom-2));
                }""")
            # A late receipt can grow above the next draft without resizing
            # the capped footer. Stop must not land on the old Send target.
            assert await page.evaluate("""async()=>{
              const send=$("send"),before=send.getBoundingClientRect();
              const result={op:"steer"};
              record(result,{state:"unknown",detail:"TIMEOUT"});
              showReceipt($("receipt"),result);
              await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
              const after=send.getBoundingClientRect();
              return document.activeElement===$("text")&&after.bottom<=innerHeight+1&&
                send.contains(document.elementFromPoint(before.left+before.width/2,before.top+before.height/2));
            }""")
        finally:
            await page.evaluate("()=>{receiptKey=null;decisions([]);resetFiles();controls();}")
            await page.set_viewport_size(viewport)
        await self.touch_during_speech()
        # The actions can change while typing. Each must remain independently tappable.
        assert await page.locator(".composerActions button:visible").evaluate_all("""buttons=>{
            const boxes=buttons.map(b=>b.getBoundingClientRect());
            return boxes.length===3 && boxes.every((r,i)=>r.width>=48 && r.height>=48 &&
              buttons[i].contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)) &&
              boxes.every((o,j)=>i===j || r.right<=o.left || o.right<=r.left || r.bottom<=o.top || o.bottom<=r.top));
        }""")
        # A second tap can land on Mic after sending, or on Stop after starting dictation.
        assert await page.evaluate("""()=>{
          const mic=$("mic"),stop=$("stop"),send=$("send");
          const {x,y,height}=mic.getBoundingClientRect();
          const tap=(button,dx=0)=>button.dispatchEvent(new MouseEvent("click",{
            detail:1,cancelable:true,clientX:x+8+dx,clientY:y+height/2}));
          const before=[send.onclick,stop.onclick],hits=[];
          send.onclick=()=>hits.push("send");stop.onclick=()=>hits.push("stop");
          try{
            tap(send,54);
            if(tap(mic,54)||phone.recording())return false;
            tap(mic);tap(stop);return hits.join()==="send";
          }finally{[send.onclick,stop.onclick]=before;}
        }""")
        await expect(page.locator("#hearing")).to_have_text("请核对")
        viewport=page.viewport_size
        await page.evaluate("token=>voicePreview(token,'测试很长的转写。'.repeat(20))",next(reversed(self.voice)))
        try:
            for height in (260,160):
                await page.set_viewport_size({"width":568,"height":height})
                for control in ("#stop","#finishVoice","#cancelVoice","#hearing"):
                    await expect(page.locator(control)).to_be_in_viewport(ratio=1)
            # Simulate a larger system text size without scaling touch targets.
            await page.evaluate("""()=>{
              $("sessionTitle").style.fontSize="23px";$("sessionMeta").style.fontSize="17px";
            }""")
            for control in ("#stop","#finishVoice","#cancelVoice"):
                await expect(page.locator(control)).to_be_in_viewport(ratio=1)
            await page.set_viewport_size({"width":568,"height":144})
            assert await page.evaluate("""()=>{
              const notice=$("banner"),main=notice.parentElement;
              banner("暂时连不上电脑，正在重试…".repeat(8),"test");
              try{
                const r=notice.getBoundingClientRect();
                if(r.height<parseFloat(getComputedStyle(notice).lineHeight)-1||r.top<0||r.bottom>innerHeight)return false;
                notice.scrollTop=notice.scrollHeight;
                main.scrollTop=main.scrollHeight;
                return notice.scrollTop>0&&$("stop").getBoundingClientRect().bottom<=innerHeight+1;
              }finally{recovered("test");main.scrollTop=0;}
            }""")
        finally:
            await page.evaluate("""()=>{$("sessionTitle").style.fontSize=$("sessionMeta").style.fontSize="";}""")
            await page.set_viewport_size(viewport)
        await page.evaluate("""()=>{
          [current,snapshot]=testTurn;delete window.testTurn;
          refreshing=false;controls();observeSession(current);
        }""")
        # A fast final transcript can put Send under the second tap.
        await page.locator("#finishVoice").dblclick(delay=40)
        await expect(box).to_have_value(draft+"请核对手机端。")
        assert await box.evaluate("""e=>e.selectionStart===e.value.length &&
          e.scrollTop+e.clientHeight>=e.scrollHeight-1""")
        await box.evaluate("el=>el.select()")
        await page.locator("#mic").click()
        await expect(page.locator("#hearing")).to_have_text("请核对")
        # The phone can finish dictation and retry input while its computer
        # is unreachable. Repeated list failures must keep the selection.
        self.list_offline=True
        try:
            await page.evaluate("refresh({writerCheck:true})")
            await expect(page.locator("#live")).to_have_text("离线")
            await page.locator("#finishVoice").click()
            await expect(box).to_have_value("请核对手机端。")
            await expect(page.locator("#send")).to_be_disabled()
            await box.evaluate('e=>e.setSelectionRange(1,3,"backward")')
            self.speech_error="SPEECH_PERMISSION"
            await page.locator("#mic").click()
            again=page.get_by_text("重新听写",exact=True)
            await expect(again).to_be_visible()
            self.speech_error=None
            await page.evaluate("refresh({writerCheck:true})")
            await again.click()
            await expect(page.locator("#hearing")).to_have_text("请核对")
            assert await page.evaluate("bridgeBack()")
            assert await box.evaluate('e=>e.selectionStart===1&&e.selectionEnd===3&&e.selectionDirection==="backward"')
            await expect(page.locator("#send")).to_be_disabled()
        finally:
            self.list_offline=False
            self.speech_error=None
            await page.evaluate("refresh({writerCheck:true})")
        await expect(box).to_have_value("请核对手机端。")
        await expect(page.locator("#send")).to_be_enabled()
        for code, button, action in [
            ("SPEECH_PERMISSION","打开应用权限设置","microphoneSettings"),
            ("SPEECH_SERVICE_PERMISSION","打开系统语音设置","recognitionSettings")
        ]:
            self.speech_error = code
            await page.locator("#mic").click()
            await expect(page.locator("#dialogBody")).to_contain_text("麦克风")
            await page.get_by_text(button,exact=True).click()
            await expect(page.get_by_text(button,exact=True)).to_be_enabled()
            assert self.steps[-1] == action
            await expect(box).to_have_value("请核对手机端。")
            if code=="SPEECH_PERMISSION":
                self.speech_error=None
                await page.get_by_text("重新听写",exact=True).click()
                await expect(page.locator("#hearing")).to_have_text("请核对")
                await page.keyboard.press("Escape")
                await expect(page.locator("#dictation")).to_be_hidden()
        await page.get_by_text("使用系统识别重试",exact=True).click()
        await expect(page.locator("#hearing")).to_have_text("请核对")
        assert await page.evaluate("bridgeBack()")
        await expect(page.locator("#dictation")).to_be_hidden()
        self.speech_error = None
        self.unsupported.add("finishVoice")
        await page.locator("#mic").click()
        await page.locator("#finishVoice").click()
        await expect(page.locator("#dialogBody")).to_contain_text("请先更新应用")
        await expect(box).to_have_value("请核对手机端。")
        await page.locator("#close").click()
        self.unsupported.remove("finishVoice")
        self.voice_failure=asyncio.Event()
        try:
            await page.locator("#mic").click()
            await expect(page.locator("#hearing")).to_have_text("请核对")
            await page.locator("#switcher").click()
            await page.locator("#dialogBody").get_by_text("新建任务",exact=True).click()
            await page.locator("#prompt").fill("独立任务草稿")
            assert next(reversed(self.voice.values())).is_set()
        finally:
            self.voice_failure.set()
        await expect(page.locator("#dictation")).to_be_hidden()
        await expect(page.locator("#prompt")).to_have_value("独立任务草稿")
        await page.locator("#close").click()
        await page.get_by_role("button",name="放弃修改并退出").click()
        await expect(box).to_have_value("请核对手机端。")
        self.voice_failure=None
        # A question arriving does not end dictation. Moving to the answer
        # does, and a late transcription error must not take the keyboard.
        await page.evaluate("()=>{++observationRevision;refreshing={client:agentClient,version};}")
        try:
            await box.fill("/new 独立任务")
            await box.evaluate("el=>el.select()")
            await page.locator("#mic").click()
            await expect(page.locator("#hearing")).to_have_text("请核对")
            # A delayed creation receipt must not remove the selected text
            # before the recognizer has replaced it.
            await page.evaluate('consumeCommandDraft(current.session,"/new 独立任务")')
            await page.evaluate("""()=>decisions([{kind:"question",request:"during-voice",
              title:"补充说明",questions:[{question:"文件名",options:[{label:"初稿"}]}]}])""")
            await expect(page.locator("#finishVoice")).to_be_enabled()
            answer=page.locator("#decisions textarea")
            await page.locator("#decisions .choice").click()
            await expect(box).to_have_value("请核对手机端。")
            await expect(answer).to_have_value("初稿")
            self.voice_failure=asyncio.Event()
            await page.locator("#mic").click()
            await expect(page.locator("#hearing")).to_have_text("请核对")
            await answer.fill("项目说明")
            await answer.evaluate("e=>e.setSelectionRange(0,2)")
            await expect(page.locator("#voiceState")).to_have_text("正在转写…")
            self.voice_failure.set()
            await expect(page.locator("#banner")).to_contain_text("语音服务")
            await expect(answer).to_be_focused()
            await page.keyboard.insert_text("接口")
            await expect(answer).to_have_value("接口说明")
            await expect(box).to_have_value("请核对手机端。")
        finally:
            if self.voice_failure:self.voice_failure.set()
            self.voice_failure=None
            await page.evaluate("""()=>{
              phone.cancel();draw(snapshot);controls();refreshing=false;observeSession(current);
            }""")
        # An idle binding can share a thread with a running desktop task.
        await page.locator("#mic").click()
        await expect(page.locator("#hearing")).to_have_text("请核对")
        assert await page.evaluate("""()=>{
          const row=current,grant=catalog;
          try{
            current={...row,session:"task-voice",engine:"codex",state:"idle",thread_ref:"voice-ref"};
            desktopRefs.set("voice-ref","log-voice");
            applyScope({...grant,write:false});
            return !phone.recording()&&$("mic").hidden&&$("text").disabled;
          }finally{desktopRefs.delete("voice-ref");current=row;applyScope(grant,true);}
        }""")
        await expect(box).to_have_value("请核对手机端。")
        await box.fill("")

    async def touch_during_speech(self):
        # A real tap delivers a compatibility click after touchend. Resolve the
        # native result during contact, before the browser picks that target.
        page=self.page
        await page.evaluate("""()=>{
          const row=messageRow({role:"assistant",text:"[plan.md](plan.md)"},current);
          row.id="touchMessage";$("messages").append(row);end();
          window.touchTest={row,current,snapshot,submit,post:BridgeNative.post,draft:$("text").value,writes:[]};
          submit=op=>touchTest.writes.push(op);
          BridgeNative.post=raw=>{
            const {action,id,token}=JSON.parse(raw);
            if(action==="dictate"){
              touchTest.answer=data=>bridgeResult(id,{ok:true,data});
              touchTest.finish=()=>touchTest.answer("转写");
              voicePreview(token,"转写");
            }else if(action==="finishVoice")bridgeResult(id,{ok:true,data:true});
            else return touchTest.post(raw);
          };
        }""")
        mic,finish=page.locator("#mic"),page.locator("#finishVoice")
        menu=page.locator("#choicePanel")
        trigger=page.locator("#touchMessage .messageMore")
        try:
            # Hiding a focused microphone must not put Stop next in Tab order.
            await mic.press("Enter")
            await expect(page.locator("#cancelVoice")).to_be_focused()
            await page.keyboard.press("Tab")
            await expect(finish).to_be_focused()
            await page.keyboard.press("Enter")
            await page.evaluate("touchTest.finish()")
            await expect(mic).to_be_focused()
            await page.locator("#text").fill("草稿")
            for running in (True,False):
                # A final transcript can arrive just before contact, either
                # automatically or long after the first tap on Finish.
                draft=await page.locator("#text").input_value()
                await mic.tap()
                await expect(page.locator("#cancelVoice")).not_to_be_focused()
                rect=await finish.bounding_box()
                point=rect["x"]+rect["width"]/2,rect["y"]+rect["height"]/2
                if running:
                    await page.locator("#stop").focus()
                else:
                    await finish.tap()
                    await page.wait_for_timeout(550)
                await page.evaluate("touchTest.finish()")
                await expect(page.locator("#text")).to_have_value(draft+"转写")
                target=page.locator("#stop" if running else "#send")
                if running:await expect(target).to_be_focused()
                assert await target.evaluate("(b,p)=>b.contains(document.elementFromPoint(...p))",point)
                await page.touchscreen.tap(*point)
                assert await page.evaluate("touchTest.writes")==[]
                await page.locator("#text").fill(draft)
                await mic.tap()
                await finish.evaluate("b=>b.addEventListener('touchstart',touchTest.finish,{once:true})")
                await finish.tap()
                await expect(page.locator("#text")).to_have_value("草稿转写" if running else "草稿转写转写")
                if running:
                    # The same button changes from Steer to Send.
                    await page.evaluate("""()=>$("send").addEventListener("touchstart",()=>{
                      [current,snapshot]=testTurn;controls();
                    },{once:true})""")
                    await page.locator("#send").tap()
            assert await page.evaluate("touchTest.writes")==[]
            # Keyboard activation has no ambiguous touch coordinates.
            await page.locator("#send").press("Enter")
            assert await page.evaluate("touchTest.writes")==["send"]
            await mic.tap()
            await trigger.tap()
            await expect(menu.get_by_text("朗读（转写中）")).to_be_disabled()
            await page.evaluate("touchTest.finish()")
            await menu.get_by_text("朗读",exact=True).tap()
            await trigger.tap()
            request=self.steps[-1]
            assert request["action"]=="readMessage"
            stop=menu.get_by_text("停止朗读",exact=True)
            await stop.evaluate("""(b,token)=>b.addEventListener("touchstart",()=>messageReadEnded(token),
              {once:true})""",request["token"])
            await stop.tap()
            await expect(menu.get_by_text("朗读",exact=True)).to_be_enabled()
            assert self.steps[-1]==request
            await page.keyboard.press("Escape")
            await mic.tap()
            await page.locator("#touchMessage .fileLink").dispatch_event("contextmenu")
            await expect(menu.get_by_text("引用路径（转写中）")).to_be_disabled()
            await page.evaluate("touchTest.finish()")
            await menu.get_by_text("引用路径",exact=True).tap()
            await expect(page.locator("#text")).to_have_value("草稿转写转写转写转写 @plan.md ")
            # Finishing a local edit does not need a live connection. Preserve
            # the words at the new insertion point and never dispatch on recovery.
            await self.local_voice_edit()
        finally:
            await page.evaluate("""()=>{
              pickers.close();phone.cancel();touchTest.row.remove();
              ({current,snapshot,submit,post:BridgeNative.post,draft:$("text").value}=touchTest);
              delete window.touchTest;
              $("text").dispatchEvent(new Event("input",{bubbles:true}));
            }""")

    async def local_voice_edit(self):
        page=self.page
        box=page.locator("#text")
        viewport=page.viewport_size
        draft="原文\n"*54+"旋转时后面的长段落会重新换行。"*30
        await box.fill(draft)
        start=draft.index("原文",90)
        old=await box.evaluate(r"""(e,start)=>{
          e.focus();e.setSelectionRange(start,start+2);
          const line=e.value.slice(0,start).split("\n").length;
          e.scrollTop=parseFloat(getComputedStyle(e).lineHeight)*(line-2);
          return e.scrollTop;
        }""",start)
        await page.locator("#mic").tap()
        await page.locator("#finishVoice").press("Enter")
        try:
            await page.evaluate("()=>{failedWatch(Error('OFFLINE'));controls();}")
            await expect(page.locator("#dictation")).to_be_visible()
            await page.set_viewport_size({"width":640,"height":360})
            result="分段转写\n"*9+"结尾"
            await page.evaluate("text=>touchTest.answer(text)",result)
            await expect(box).to_have_value(draft[:start]+result+draft[start+2:])
            assert await box.evaluate(r"""(e,old)=>{
              const line=parseFloat(getComputedStyle(e).lineHeight);
              const bottom=e.value.slice(0,e.selectionEnd).split("\n").length*line-e.scrollTop;
              return e.scrollTop>old+100&&bottom>=line-1&&bottom<e.clientHeight+line;
            }""",old)
            await expect(page.locator("#send")).to_be_disabled()
        finally:
            await page.set_viewport_size(viewport)
            await page.evaluate("()=>{watchError='';recovered('watch');controls();}")
        assert await page.evaluate("touchTest.writes")==["send"]

    async def message_actions(self,capture):
        page=self.page
        text="请继续检查手机端。"
        row=page.locator("#messages .msg").filter(has_text=text).first
        trigger=row.locator(".messageMore")
        panel=page.locator("#choicePanel")
        await page.locator("#text").fill("未发送的草稿\n"*6)
        bubble=row.locator(".bubble")
        touch=dict(pointerType="touch",isPrimary=True,pointerId=1,clientX=180,clientY=300)
        # Following a streamed reply can scroll without moving the finger.
        await bubble.dispatch_event("pointerdown",touch)
        await page.locator("#scroll").dispatch_event("scroll")
        await page.wait_for_timeout(550)
        await expect(panel).to_be_hidden()
        await bubble.dispatch_event("pointerdown",touch)
        # A permission error can cover the held row before the timer fires.
        await page.evaluate("sessionModal('语音输入',el('p','麦克风权限未开启'))")
        await page.wait_for_timeout(550)
        await expect(panel).to_be_hidden()
        await page.locator("#close").click()
        await bubble.dispatch_event("pointerdown",touch)
        # A compatibility mouse event may reuse the touch ID in a WebView.
        await bubble.dispatch_event("pointermove",dict(pointerType="mouse",isPrimary=True,pointerId=1,clientX=10,clientY=50))
        await expect(panel.locator(".actionRow")).to_have_text(["复制","选择文本","朗读","分享"])
        await capture(page,"message-actions")
        async def choose(label):
            await panel.get_by_text(label,exact=True).click()
        # Feedback from the context menu must appear above a multiline
        # draft, even on compact phones. A second notice replaces it.
        viewport=page.viewport_size
        try:
            await page.set_viewport_size({"width":320,"height":580})
            await choose("复制")
            await expect(row.locator(".toast")).to_have_text("已复制")
            await expect(page.locator("#text")).to_have_value("未发送的草稿\n"*6)
            assert await row.evaluate("""row=>{
              const tip=row.querySelector(".toast");
              if(tip.getBoundingClientRect().bottom>$("footer").getBoundingClientRect().top)return false;
              const next=flash("已复制其他文字");
              try{return !tip.isConnected;}finally{next.remove();}
            }""")
        finally:
            await page.set_viewport_size(viewport)
        await page.locator("#text").fill("另一条草稿")
        await trigger.press("Enter")
        await choose("选择文本")
        field=page.locator(".messageEdit")
        await expect(field).to_have_value(text)
        viewport=page.viewport_size
        # Keep a selection in view as the keyboard shortens the viewport
        # and a rotation changes the amount of wrapping above it.
        await page.set_viewport_size({"width":680,"height":420})
        await field.fill("需要换行的内容每一行都有足够多的字来填满窄屏\n"*60+"最后一行")
        await field.press("Control+End")
        await field.press("Shift+Home")
        await page.set_viewport_size({"width":320,"height":320})
        await page.wait_for_function("""()=>{
          const field=document.querySelector(".messageEdit");
          return field.value.slice(field.selectionStart,field.selectionEnd)==="最后一行"&&
            field.scrollTop+field.clientHeight>=field.scrollHeight-parseFloat(getComputedStyle(field).lineHeight);
        }""")
        await page.set_viewport_size({"width":568,"height":230})
        await field.fill("只编辑这份副本"*24)
        await field.evaluate("e=>e.setSelectionRange(1,3)")
        copy=page.get_by_text("复制所选",exact=True)
        await expect(copy).to_be_in_viewport(ratio=1)
        for height in (185,180):
            await page.set_viewport_size({"width":568,"height":height})
            for control in (field,copy,page.locator("#close")):
                await expect(control).to_be_in_viewport(ratio=1)
        # A clipboard refusal adds a footer under the still-open selection.
        await page.evaluate("""()=>{
          navigator.clipboard.writeText=async()=>{throw Error("denied");};
          document.execCommand=()=>false;
        }""")
        try:
            await copy.press("Enter")
            await expect(page.locator("#dialogError")).to_contain_text("剪贴板")
            await expect(copy).to_be_focused()
            for control in (field,copy,page.locator("#close")):
                await expect(control).to_be_in_viewport(ratio=.97)
        finally:
            await page.evaluate("delete navigator.clipboard.writeText;delete document.execCommand")
        await page.set_viewport_size({"width":320,"height":250})
        await page.evaluate("document.documentElement.style.webkitTextSizeAdjust='150%'")
        try:
            await expect(copy).to_be_in_viewport(ratio=1)
            await expect(field).to_be_in_viewport(ratio=1)
        finally:
            await page.evaluate("document.documentElement.style.webkitTextSizeAdjust=''")
        await copy.click()
        await page.set_viewport_size(viewport)
        assert await page.evaluate("navigator.clipboard.readText()")=="编辑"
        # A permission denial can arrive after a second copy or after opening
        # an editor. Neither the old fallback nor its feedback belongs there.
        await page.evaluate("""()=>{
          window.copies=[];
          navigator.clipboard.writeText=text=>new Promise((ok,no)=>copies.push({text,ok,no}));
          document.execCommand=()=>{copies.fallback=true;return true;};
        }""")
        try:
            direct=row.locator(".copyAnswer")
            await direct.click()
            await page.locator("#messages .msg:not(.me) .copyAnswer").last.click()
            await page.evaluate("copies[1].ok();copies[0].no()")
            await direct.click()
            await trigger.click()
            await choose("选择文本")
            await expect(field).to_have_value(text)
            await capture(page,"message-selection")
            await field.select_text()
            await page.evaluate("copies[2].no()")
            assert await page.evaluate("copies.length===3&&!copies.fallback")
            await copy.click()
            await field.fill("等待复制时继续编辑")
            await page.evaluate("copies[3].ok()")
            await expect(field).to_have_value("等待复制时继续编辑")
            copied=page.locator(".messageEditActions .toast")
            await expect(copied).to_have_text("已复制点击时的内容")
            # A newer system copy also supersedes the old button's fallback.
            await field.evaluate("e=>e.setSelectionRange(0,2)")
            await copy.click()
            assert not await copied.count()
            await field.evaluate("""e=>{
              e.focus();e.setSelectionRange(3,5);
              e.addEventListener("copy",event=>event.preventDefault(),{once:true});
            }""")
            await page.keyboard.press("Control+c")
            await page.evaluate("copies[4].no()")
            assert await page.evaluate("copies.length===5&&!copies.fallback")
        finally:
            await page.evaluate("delete navigator.clipboard.writeText;delete document.execCommand;delete window.copies")
        await page.locator("#close").click()
        await trigger.click()
        await choose("朗读")
        request=self.steps[-1]
        assert request==dict(action="readMessage",token=request["token"],text=text)
        # A subscription and child tasks must still leave the session title
        # and separate touch targets while speech is in progress.
        await page.set_viewport_size({"width":320,"height":680})
        await touch_targets(page,"header .readStop")
        await page.evaluate("document.documentElement.style.webkitTextSizeAdjust='200%'")
        try:
            # The 48px touch target can exceed two lines at desktop font sizes.
            # Check the line box budget independently from the touch minimum.
            assert await page.locator("header .readStop").evaluate("""el=>{
              const style=getComputedStyle(el);
              const limit=Math.max(parseFloat(style.minHeight),2*parseFloat(style.lineHeight));
              return el.clientHeight<=limit+1&&
                el.scrollWidth<=el.clientWidth+1&&el.scrollHeight<=el.clientHeight+1;
            }""")
        finally:
            await page.evaluate("document.documentElement.style.webkitTextSizeAdjust=''")
        assert await page.evaluate("""()=>{
          const live=$("live"),agents=$("agentToggle"),before=[live.hidden,live.textContent,agents.hidden];
          try{
            agents.hidden=live.hidden=false;live.textContent="处理中 · 已订阅";
            const controls=[...document.querySelectorAll("header button,#live")]
              .filter(n=>n.offsetWidth).map(n=>n.getBoundingClientRect());
            const title=$("sessionTitle");
            return title.clientWidth>=Math.min(32,title.scrollWidth)&&controls.every((a,i)=>a.right<=innerWidth&&
              controls.slice(i+1).every(b=>a.right<=b.left||b.right<=a.left||a.bottom<=b.top||b.bottom<=a.top));
          }finally{[live.hidden,live.textContent,agents.hidden]=before;}
        }""")
        await page.set_viewport_size(viewport)
        # Completing naturally while the menu is open keeps the same message
        # and presents a working replay action in place of Stop.
        await trigger.click()
        await panel.get_by_role("button",name="停止朗读",exact=True).focus()
        await page.keyboard.down("Space")
        await page.evaluate("token=>messageReadEnded(token)",request["token"])
        await page.keyboard.up("Space")
        await expect(panel.get_by_role("button",name="朗读",exact=True)).to_be_focused()
        assert self.steps[-1]==request
        await choose("朗读")
        replay=self.steps[-1]
        assert replay["text"]==text and replay["token"]!=request["token"]
        await page.locator(".readStop").click()
        assert self.steps[-1]==dict(action="stopReading",token=replay["token"])
        for label,kind in [("文本","text"),("图片","image"),("PDF","pdf")]:
            await trigger.click()
            await choose("分享")
            await expect(page.locator(".sharePreview")).to_have_text(text)
            action=page.locator(".shareChoices").get_by_text(label)
            if kind=="text":
                self.unsupported.add("shareMessage")
                await action.press("Enter")
                await expect(page.locator("#dialogError")).not_to_be_empty()
                await expect(action).to_be_focused()
                self.unsupported.remove("shareMessage")
                await page.keyboard.press("Enter")
            else:
                if kind=="pdf":
                    # The last format should be visible without scrolling.
                    await page.set_viewport_size({"width":568,"height":320})
                    await expect(action).to_be_in_viewport(ratio=1)
                await action.click()
            await expect(page.locator("#modal")).to_be_hidden()
            assert self.steps[-1]==dict(action="shareMessage",format=kind,text=text)
        await page.set_viewport_size(viewport)
        # A long Unicode reply can still leave the phone as a single PDF,
        # without placing the reply or adjacent messages in an intent extra.
        await trigger.click()
        await choose("朗读")
        prior=self.steps[-1]
        long_text="第一段\r\n"+"单条消息"*9000
        await page.evaluate("""text=>{
          const host=document.createElement("div");host.id="longReply";
          const body=document.createElement("div"),bar=document.createElement("div");
          bar.className="messageFooter";
          host.append(body,bar);document.body.prepend(host);
          messageActions.bind(body,bar,()=>text,false);
          bar.querySelector(".messageMore").click();
        }""",long_text)
        await choose("朗读")
        await expect(page.locator("#banner")).to_contain_text("无法朗读全文")
        assert prior["action"]=="readMessage" and self.steps[-1]==prior
        await page.locator(".readStop").click()
        long_trigger=page.locator("#longReply .messageMore")
        await long_trigger.click()
        await choose("选择文本")
        await expect(page.locator("#banner")).to_be_hidden()
        await expect(page.get_by_text("还原",exact=True)).to_be_disabled()
        await page.locator("#close").click()
        await long_trigger.click()
        await choose("分享")
        await expect(page.locator(".shareChoices button")).to_have_text(["分享 PDF"])
        preview=page.locator(".sharePreview")
        await expect(preview).to_have_attribute("tabindex","0")
        await page.locator("#close").press("Tab")
        await expect(preview).to_be_focused()
        pdf=page.get_by_text("分享 PDF",exact=True)
        # The only action for a large reply must still fit above the failure.
        self.unsupported.add("shareMessage")
        try:
            await page.set_viewport_size({"width":568,"height":185})
            await page.evaluate("document.documentElement.style.webkitTextSizeAdjust='200%'")
            await pdf.press("Enter")
            await expect(page.locator("#dialogError")).to_contain_text("更新应用")
            await expect(pdf).to_be_focused()
            await expect(pdf).to_be_in_viewport(ratio=.97)
            await expect(page.locator("#close")).to_be_in_viewport(ratio=1)
        finally:
            self.unsupported.remove("shareMessage")
            await page.evaluate("document.documentElement.style.webkitTextSizeAdjust=''")
            await page.set_viewport_size(viewport)
        await page.keyboard.press("Enter")
        await expect(page.locator("#modal")).to_be_hidden()
        assert self.steps[-1]==dict(action="shareMessage",format="pdf",text=long_text)
        # The system has not taken the PDF yet. Closing its preview must
        # retire just that request, even if its reply arrives during a retry.
        await page.evaluate("""()=>{
          const test=window.shareTest={post:BridgeNative.post,requests:[],cancelled:[]};
          BridgeNative.post=raw=>{
            const req=JSON.parse(raw);
            if(req.action==="shareMessage"){test.requests.push(req.id);return;}
            if(req.action==="cancelShare"){
              test.cancelled.push(req.request);
              bridgeResult(req.id,{ok:true,data:true});return;
            }
            return test.post(raw);
          };
        }""")
        try:
            await long_trigger.click()
            await choose("分享")
            await page.get_by_text("分享 PDF",exact=True).click()
            await expect(page.locator(".shareChoices button")).to_have_text("正在准备…")
            await page.locator("#close").click()
            await expect(page.locator("#modal")).to_be_hidden()
            # A second pointer click can land at the just-dismissed close
            # button's coordinates. Explicitly activate the other message.
            await trigger.press("Enter")
            await choose("分享")
            await page.get_by_text("分享文本",exact=True).click()
            assert await page.evaluate("""()=>{
              const {requests:[old,next],cancelled}=shareTest;
              if(cancelled.length!==1||cancelled[0]!==old||pending.has(old)||!pending.has(next))return false;
              bridgeResult(old,{ok:true,data:true});return true;
            }""")
            await expect(page.locator(".sharePreview")).to_have_text(text)
            await page.evaluate("bridgeResult(shareTest.requests[1],{ok:true,data:true})")
            await expect(page.locator("#modal")).to_be_hidden()
            assert await page.evaluate("shareTest.cancelled.length===1")
        finally:
            await page.evaluate("BridgeNative.post=shareTest.post;delete window.shareTest")
        await page.locator("#longReply").evaluate("node=>node.remove()")
        await expect(page.locator("#text")).to_have_value("另一条草稿")
        await page.locator("#text").fill("")

    async def tools(self,capture):
        page = self.page
        await page.emulate_media(color_scheme="dark")
        await page.evaluate("""() => {
            window.sampleCommand={kind:"tool",id:"demo",name:"commandExecution",status:"running",
              input:JSON.stringify({command:"head -55 docs/guide.md",cwd:"/project"})};
            const log=toolGroup([
              sampleCommand,
              {name:"webSearch",status:"done",input:JSON.stringify({action:{url:"https://developer.android.com/reference/android/speech/SpeechRecognizer"}})},
              {name:"web_search_call",status:"running",input:JSON.stringify({query:"javascript:alert(1)"})}
            ],new Set(),true);
            log.id="sample";$("messages").append(log);
        }""")
        buttons = page.locator("#sample .activity")
        await buttons.first.click()
        command=page.get_by_label("复制命令",exact=True)
        await command.focus()
        await page.evaluate("""()=>{
          phone.syncToolSheet([{...sampleCommand,output:"# Guide"}],current);
        }""")
        await expect(command).to_be_focused()
        meta=page.locator(".callMeta summary")
        await meta.press("Enter")
        await page.evaluate("""()=>{
          getSelection().selectAllChildren(document.querySelector(".callBox .part:last-child pre"));
          phone.syncToolSheet([{...sampleCommand,status:"done",meta:"exitCode: 0",
            output:"# Guide\\nPlease review the changes.\\n<img src=x>"}],current);
          delete window.sampleCommand;
        }""")
        assert await page.evaluate("getSelection().toString()")=="# Guide"
        await expect(meta).to_be_focused()
        await expect(page.locator(".callMeta[open]")).to_contain_text("exitCode: 0")
        await meta.press("Enter")
        await expect(page.locator("#dialogTitle")).to_have_text("执行一次命令")
        await expect(page.locator(".callBox .copyPart")).to_have_count(2)
        await expect(page.locator(".callBox .part").first).to_contain_text("head -55 docs/guide.md")
        assert not await page.locator(".callBox img").count()
        await capture(page,"phone-command")
        await self.check_sheet("#modal")
        await touch_targets(page,".callMeta summary, .callBox button")
        await page.context.grant_permissions(["clipboard-read","clipboard-write"])
        await page.bring_to_front()
        await page.get_by_label("复制命令",exact=True).click()
        await expect(page.get_by_label("复制命令",exact=True)).to_be_enabled()
        assert await page.evaluate("navigator.clipboard.readText()")=="head -55 docs/guide.md"
        await page.get_by_label("复制输出",exact=True).click()
        await expect(page.get_by_label("复制输出",exact=True)).to_be_enabled()
        assert await page.evaluate("navigator.clipboard.readText()")=="# Guide\nPlease review the changes.\n<img src=x>"
        # A real long output must scroll without taking the drag handle and
        # the only visible close action with it. Check before Playwright clicks.
        await page.locator(".callBox .part pre").last.evaluate("el=>el.textContent+='\\nline'.repeat(120)")
        title=await page.locator("#dialogTitle").bounding_box()
        await page.locator(".callMeta").scroll_into_view_if_needed()
        await expect(page.locator("#modal #close")).to_be_in_viewport(ratio=1)
        assert (await page.locator("#dialogTitle").bounding_box())["y"]==title["y"]
        await page.locator("#close").click()
        await buttons.nth(1).click()
        await expect(page.locator("#dialogTitle")).to_have_text("网页搜索")
        await expect(page.locator(".queryLink")).to_have_count(1)
        await expect(page.get_by_label("复制查询",exact=True)).to_have_count(1)
        await expect(page.locator(".queryLink")).to_contain_text("developer.android.com/")
        assert (await page.locator("#dialogBody").inner_text()).count("developer.android.com")==1
        await capture(page,"phone-search")
        await page.locator(".queryLink").click()
        await expect(page.locator(".queryLink")).to_be_enabled()
        assert self.steps[-1][0]=="openLink" and self.steps[-1][1].startswith("https://developer.android.com/")
        await page.locator("#close").click()
        await buttons.last.click()
        assert not await page.locator(".queryLink").count()
        await page.locator("#close").click()
        # A saved search can be read and copied, even if it originally had
        # a live record. Neither the external link nor the lookup is available.
        await buttons.nth(1).evaluate("""row=>{
          const saved=phone.savedTool({...row.toolEvent,record:true});
          $("sample").append(saved);saved.open=true;
        }""")
        saved=page.locator("#sample .savedTool")
        await expect(saved.locator(".callBox")).to_contain_text("developer.android.com/")
        await expect(saved.get_by_label("复制查询",exact=True)).to_have_count(1)
        await expect(saved.locator(".queryLink,.toolRecord")).to_have_count(0)
        await page.evaluate("$('sample').remove()")
        await page.emulate_media(color_scheme="light")


async def agent_contract(page):
    await page.evaluate("""async() => {
        const seen=[];
        for(const endpoint of ["local","device"]){
          const client=createAgentClient(msg=>{seen.push(msg);throw Error("OFFLINE")});
          const agent=client.session("one");
          if(!Object.isFrozen(agent))throw Error("mutable binding");
          for(const args of [{op:"close"},{session:"other"},{id:"once",text:"test"}]){
            try{await agent.call("send",args);throw Error("expected failure")}
            catch(err){if(!(err instanceof TypeError)&&err.message!=="OFFLINE")throw err}
          }
        }
        if(seen.length!==2||JSON.stringify(seen[0])!==JSON.stringify(seen[1])||
           seen[0].id!=="once"||seen[0].session!=="one"||seen[0].op!=="send")throw Error("bad dispatch");
        const post=BridgeNative.post,calls=[];
        try{
          BridgeNative.post=raw=>calls.push(JSON.parse(raw));
          const peer={v:2,to:{id:"owner"}};
          bindDevice({...peer,fallback:"forward"});
          const result=rpc("create",{id:"original"});
          const revision=observationRevision;
          refreshing={client:agentClient,version};
          changeRoute(peer);
          if(refreshing||observationRevision===revision)throw Error("stale route observation");
          bridgeResult(calls[0].id,{ok:true,data:"created"});
          if(await result!=="created")throw Error("lost route receipt");
          try{changeRoute({to:{id:"other"}});throw Error("changed owner")}
          catch(e){if(e.message!=="STALE_BINDING")throw e;}
          const read=rpc("list");
          bridgeResult(calls[1].id,{ok:true,data:[]});
          await read;
          if(calls.length!==2||!calls[0].target.fallback||calls[1].target.fallback||
            calls[1].target.to.id!=="owner")throw Error("route ownership");
        }finally{BridgeNative.post=post;bindDevice(null);}
    }""")
