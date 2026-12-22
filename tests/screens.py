"""Two isolated browser contexts. Only the OS scanner and storage are substituted."""
import asyncio
import io
import json
import os
from pathlib import Path
import shutil

from PIL import Image
from playwright.async_api import async_playwright, expect
import zxingcpp
from clients import Phone, main

async def screens(b, link):
    errors = []
    phone = Phone()
    store = {}
    captures = os.environ.get("CAPTURE_DIR")
    async with async_playwright() as pw:
        browser = await pw.chromium.launch(executable_path=shutil.which("chromium") or shutil.which("google-chrome"))
        async def view(w,h):
            page = await browser.new_page(viewport={"width":w,"height":h})
            page.on("pageerror",lambda e:errors.append(str(e)))
            page.set_default_timeout(14000)
            return page

        async def capture(page, name):
            if captures:
                await page.screenshot(path=Path(captures)/(name+".png"))
            assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")

        pc, app = await view(1250,820), await view(390,844)
        await pc.goto(link)
        await pc.locator("#create").click()
        await pc.locator("#text").wait_for()
        await expect(pc.locator("#text")).to_be_enabled(timeout=12000)
        key=(await b.call("list"))[0]["session"]
        await pc.locator("#text").fill("请检查本次变更，确认测试结果。")
        await pc.locator("#send").click()
        await pc.get_by_text("used a",exact=True).wait_for()
        await pc.locator("#pair").click()
        qr=await pc.locator("canvas").screenshot()
        barcode=zxingcpp.read_barcode(Image.open(io.BytesIO(qr)))
        assert barcode
        async def native(raw):
            v = json.loads(raw)
            action=v["action"]
            if action == "scan": return {"ok":True,"data":barcode.text}
            if action == "load": return {"ok":True,"data":store.get("target")}
            if action == "save":
                store["target"]=v["target"]
                return {"ok":True}
            if action == "forget":
                store.clear()
                return {"ok":True}
            return await asyncio.to_thread(phone.native,v)

        await app.expose_function("osTransport",native)
        await app.add_init_script("""window.BridgeNative={post:async(raw)=>{
            const result=await window.osTransport(raw);
            window.bridgeResult(JSON.parse(raw).id,result);
        }}""")
        await app.goto(link.split("#")[0])
        await app.locator("#scan").wait_for()
        await capture(app,"phone-scan")
        await app.locator("#scan").click()
        await pc.locator(".digits").wait_for()
        await expect(app.locator("#digits")).to_have_text(await pc.locator(".digits").inner_text())
        await capture(pc,"desktop-confirm")
        await pc.locator("#write").check()
        await pc.locator("#canInterrupt").check()
        await pc.get_by_text("确认连接", exact=True).click()
        await pc.get_by_text("完成",exact=True).click()
        await app.get_by_text("used a",exact=True).wait_for()
        assert "token" not in store["target"]
        await app.locator("#model").select_option("b")
        await app.locator("#text").fill("请继续检查手机端。")
        await app.locator("#send").click()
        await pc.get_by_text("used b",exact=True).wait_for()
        await app.get_by_text("used b",exact=True).wait_for()
        await capture(pc,"desktop")
        await capture(app,"phone")
        await app.reload()
        await app.get_by_text("used b",exact=True).wait_for()
        await pc.locator("#text").fill("wait")
        await pc.locator("#send").click()
        await app.locator("#stop").click()
        await b.until(key,lambda s:s["stop_reason"]=="cancelled")
        await b.call("send",key,"<img src=x onerror=alert(1)>","--id","html")
        await app.get_by_text("<img src=x onerror=alert(1)>", exact=True).wait_for()
        assert not await app.locator("#messages img").count()
        await pc.locator("#devices").click()
        await pc.get_by_text("撤销",exact=True).click()
        await app.locator("#scan").wait_for()
        assert not await app.locator("#messages").inner_text()
        assert not errors, errors
        print("PASS UI02 UI03 UI04 UI05")
        await browser.close()


if __name__ == "__main__":
    asyncio.run(main(screens))
