"""OS boundary fixtures only. Existing Host + native transport stay live in screens.py."""
import asyncio
from playwright.async_api import expect


class Device:
    def __init__(self, page):
        self.page = page
        self.voice = {}
        self.steps = []
        self.speech_error = None
        self.fail_download = False

    async def local(self, req):
        action = req["action"]
        if action == "appInfo":
            value = {"name":"Agent Bridge Preview","version":"v0.1.0-beta.2"}
        elif action == "releases":
            value = """<feed xmlns="http://www.w3.org/2005/Atom"><entry>
            <link rel="alternate" href="https://example.org/releases/tag/v9.0.0"/>
            <link rel="alternate" href="https://github.com/verdenmax/agent-bridge/releases/tag/v0.1.0-beta.10"/>
            <link rel="alternate" href="https://github.com/verdenmax/agent-bridge/releases/tag/v0.1.0-beta.3"/>
            </entry></feed>"""
        elif action in ("checkAsset","downloadUpdate","installUpdate"):
            self.steps.append((action,req["tag"]))
            if action=="downloadUpdate" and self.fail_download:
                return {"ok":False,"error":"SIGNATURE"}
            value = True
        elif action in ("microphoneSettings","recognitionSettings"):
            self.steps.append(action)
            value = True
        elif action == "dictate":
            if self.speech_error and not req.get("system"):
                return {"ok":False,"error":self.speech_error}
            event = self.voice[req["token"]] = asyncio.Event()
            await self.page.evaluate("token=>window.voicePreview(token,'请核对')",req["token"])
            await asyncio.wait_for(event.wait(),12)
            value = "请核对手机端。"
        elif action in ("cancelVoice","finishVoice"):
            self.voice[req["token"]].set()
            value = True
        elif action == "openLink":
            self.steps.append((action,req["url"]))
            value = True
        else:
            return None
        return {"ok":True,"data":value}

    async def updates(self,capture):
        page = self.page
        await page.locator("#welcomeSettings").click()
        download = page.get_by_text("下载更新",exact=True)
        await download.wait_for()
        assert self.steps == [("checkAsset","v0.1.0-beta.10")]
        await capture(page,"phone-update")
        self.fail_download = True
        await download.click()
        await expect(page.locator("#dialogBody")).to_contain_text("签名")
        assert not await page.get_by_text("确认安装",exact=True).count()
        self.fail_download = False
        await download.click()
        await page.get_by_text("确认安装",exact=True).click()
        await expect(page.locator("#dialogBody")).to_contain_text("系统安装")
        assert self.steps[-2:] == [("downloadUpdate","v0.1.0-beta.10"),("installUpdate","v0.1.0-beta.10")]
        await page.locator("#close").click()
        await page.evaluate("""() => {
            const feed=tag=>'<feed><entry><link rel="alternate" href="https://github.com/verdenmax/agent-bridge/releases/tag/'+tag+'"/></entry></feed>';
            if(phone.nextTag(feed('v1.0.0-beta.9'),'v1.0.0')||
                phone.nextTag(feed('v1.0.0'),'v1.0.0-beta.99')!=='v1.0.0')throw Error('ordering');
            for(const input of [feed('../v8.0.0'),'<!DOCTYPE feed><feed/>','<html/>']){
              try{phone.nextTag(input,'v1.0.0')}catch{continue}
              throw Error('invalid feed');
            }
        }""")

    async def keyboard(self,capture):
        page=self.page
        box=page.locator("#text")
        await box.fill("键盘打开时的草稿")
        # Some WebViews resize the visible rectangle but keep the layout viewport.
        await page.evaluate("""()=>{
          Object.defineProperty(visualViewport,"height",{configurable:true,value:360});
          visualViewport.dispatchEvent(new Event("resize"));
        }""")
        await page.wait_for_function("""()=>{
          const field=document.querySelector("#text"), send=document.querySelector("#send");
          return field===document.activeElement&&field.getBoundingClientRect().top>=0&&
            send.getBoundingClientRect().bottom<=360&&!send.disabled;
        }""")
        await capture(page,"phone-keyboard")
        await page.evaluate("""()=>{
          delete visualViewport.height;
          visualViewport.dispatchEvent(new Event("resize"));
        }""")
        await page.wait_for_function("()=>document.querySelector('#footer').getBoundingClientRect().bottom>=innerHeight-2")
        await expect(box).to_have_value("键盘打开时的草稿")
        await box.fill("")

    async def speech(self,capture):
        page = self.page
        box = page.locator("#text")
        await box.fill("草稿")
        await page.locator("#mic").click()
        await expect(page.locator("#hearing")).to_have_text("请核对")
        await expect(page.locator("#send")).to_be_disabled()
        await capture(page,"phone-voice")
        await page.locator("#cancelVoice").click()
        await expect(box).to_have_value("草稿")
        await box.evaluate("el=>el.select()")
        await page.locator("#mic").click()
        await page.locator("#finishVoice").click()
        await expect(box).to_have_value("请核对手机端。")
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
                await page.locator("#close").click()
        await page.get_by_text("使用系统识别重试",exact=True).click()
        await expect(page.locator("#hearing")).to_have_text("请核对")
        await page.locator("#cancelVoice").click()
        self.speech_error = None
        await box.fill("")

    async def tools(self,capture):
        page = self.page
        await page.emulate_media(color_scheme="dark")
        await page.evaluate("""() => {
            const log=toolGroup([
              {name:"commandExecution",status:"done",input:JSON.stringify({command:"head -55 docs/guide.md",cwd:"/project"}),output:"# Guide\\nPlease review the changes.\\n<img src=x>",meta:"exitCode: 0"},
              {name:"webSearch",status:"done",input:JSON.stringify({action:{url:"https://developer.android.com/reference/android/speech/SpeechRecognizer"}})},
              {name:"web_search_call",status:"running",input:JSON.stringify({query:"javascript:alert(1)"})}
            ],new Set(),true);
            log.id="sample";$("messages").append(log);
        }""")
        buttons = page.locator("#sample .activity")
        await buttons.first.click()
        await expect(page.locator("#dialogTitle")).to_have_text("执行一次命令")
        await expect(page.locator(".callBox .copyPart")).to_have_count(2)
        await expect(page.locator(".callBox .part").first).to_contain_text("head -55 docs/guide.md")
        assert not await page.locator(".callBox img").count()
        await capture(page,"phone-command")
        await page.context.grant_permissions(["clipboard-read","clipboard-write"])
        await page.bring_to_front()
        await page.get_by_label("复制命令",exact=True).click()
        await expect(page.get_by_label("复制命令",exact=True)).to_be_enabled()
        assert await page.evaluate("navigator.clipboard.readText()")=="head -55 docs/guide.md"
        await page.get_by_label("复制输出",exact=True).click()
        await expect(page.get_by_label("复制输出",exact=True)).to_be_enabled()
        assert await page.evaluate("navigator.clipboard.readText()")=="# Guide\nPlease review the changes.\n<img src=x>"
        await page.locator("#close").click()
        await buttons.nth(1).click()
        await expect(page.locator("#dialogTitle")).to_have_text("网页搜索")
        await expect(page.locator(".queryLink")).to_have_count(1)
        await capture(page,"phone-search")
        await page.locator(".queryLink").click()
        await expect(page.locator(".queryLink")).to_be_enabled()
        assert self.steps[-1][0]=="openLink" and self.steps[-1][1].startswith("https://developer.android.com/")
        await page.locator("#close").click()
        await buttons.last.click()
        assert not await page.locator(".queryLink").count()
        await page.locator("#close").click()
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
    }""")
