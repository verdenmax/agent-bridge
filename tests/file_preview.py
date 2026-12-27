"""UI26: the same snapshot and toolbar on desktop and the paired WebView."""
import asyncio
import base64
from playwright.async_api import expect


async def preview_contract(pc,app,device,capture):
    # Print a real PDF locally. The second page deliberately has no text layer.
    printer=await pc.context.browser.new_page()
    try:
        await printer.set_content('<style>@page{size:340px 420px}section{break-before:page}</style>'
                                  '<h1>Document 26</h1><section><canvas width="160" height="120"></canvas></section>')
        await printer.evaluate("""()=>{
          const ctx=document.querySelector('canvas').getContext('2d');
          ctx.fillStyle='#19785f';ctx.fillRect(0,0,160,120);
        }""")
        pdf=await printer.pdf(prefer_css_page_size=True,print_background=True)
    finally:
        await printer.close()
    for page,kind in [(pc,"desktop"),(app,"phone")]:
        await page.bring_to_front()
        popup=page.locator("#fileViewer")
        close=page.locator("#fileClose")
        async def show(name,data):
            await page.evaluate("""([name,data])=>{
              const local=new File([Uint8Array.from(atob(data),c=>c.charCodeAt(0))],name);
              messageFiles.open({name,local});
            }""",[name,base64.b64encode(data).decode()])
        async def copy(label):
            target=popup.get_by_role("button",name=label,exact=True)
            await target.click()
            await expect(popup.locator(".toast").last).to_have_text("已复制")
            await expect(target).to_be_enabled()
        async def copied():
            return await page.evaluate("navigator.clipboard.readText()")
        async def image(label):
            device.clip_image=None
            await copy(label)
            if page is app:
                assert device.clip_image and device.clip_image.startswith(b"\x89PNG\r\n\x1a\n")
            else:
                assert await page.evaluate("""async()=>{
                  const [item]=await navigator.clipboard.read();
                  return item.types.includes("image/png")&&(await item.getType("image/png")).size>0;
                }""")
        await page.context.grant_permissions(["clipboard-write","clipboard-read"])
        await show("demo.py","print('原样复制')".encode())
        await copy("复制全文")
        assert await copied()=="print('原样复制')"
        await close.click()
        md="# 工作计划\n\n**检查** `a    b\tc`\n\n|编号|状态|\n|---|---|\n|26|通过|\n\n<script>window.unsafe=true</script>\n\n![图](https://example.invalid/test.jpg)"
        await show("计划.md",md.encode())
        await expect(popup.locator("article h1")).to_have_text("工作计划")
        await expect(popup.locator("article strong")).to_have_text("检查")
        await expect(popup.locator("article td")).to_have_text(["26","通过"])
        assert await popup.locator("article script, article img, article a, article iframe").count()==0
        await capture(page,kind+"-markdown")
        if page is app:await device.check_sheet("#fileViewer")
        await copy("复制正文")
        text=await copied()
        assert "工作计划" in text and "**检查**" not in text and "a    b\tc" in text
        await popup.get_by_text("源码",exact=True).click()
        await copy("复制原文")
        assert await copied()==md
        await close.click()
        csv='标题,内容\n"含,逗号","双""引号"\n记录,"第一行\n第二行"\n""'
        await show("数据.csv",csv.encode())
        await expect(popup.locator("td")).to_have_text(["含,逗号",'双"引号',"记录","第一行\n第二行",""])
        await copy("复制原文")
        assert await copied()==csv
        await close.click()
        await page.evaluate("""()=>{
          const c=document.createElement('canvas');c.width=640;c.height=320;
          c.getContext('2d').fillRect(0,0,300,210);
          c.toBlob(local=>messageFiles.open({name:'例子.jpg',local}),'image/jpeg');
        }""")
        await image("复制图片")
        await close.click()
        if page is app:
            # The system picker may return a PDF. Do not add it to an existing draft.
            await app.locator("#text").fill("草稿")
            await app.locator("#attach").click()
            async with app.expect_file_chooser() as choice:
                await app.get_by_text("添加图片或文件",exact=True).click()
            await (await choice.value).set_files(dict(name="测试.pdf",mimeType="application/pdf",buffer=pdf))
            await expect(popup).to_contain_text("未添加到消息")
        else:await show("测试.pdf",pdf)
        canvas=popup.locator(".pdfPage canvas")
        await expect(canvas).to_have_attribute("aria-label","PDF 第 1 页")
        await capture(page,kind+"-pdf")
        if page is app:await device.check_sheet("#fileViewer")
        await copy("复制本页文字")
        assert "Document 26" in await copied()
        await popup.get_by_role("button",name="放大",exact=True).click()
        await expect(canvas).to_have_css("display","block")
        await expect(popup.locator(".pdfBar")).to_contain_text("150%")
        await popup.get_by_role("button",name="下一页",exact=True).click()
        await expect(canvas).to_have_attribute("aria-label","PDF 第 2 页")
        # An image-only page can finish rendering with a blank canvas if a decoder failed.
        assert await canvas.evaluate("""c=>{
          const [r,g,b]=c.getContext("2d").getImageData(c.width*.2,c.height*.15,1,1).data;
          return g>r+50 && b>r+30;
        }""")
        await image("复制本页图片")
        if page is app:
            device.export_started.clear()
            device.export_cancelled.clear()
            device.clip_image=None
            device.hold_export=True
            await popup.get_by_role("button",name="复制本页图片").click()
            await asyncio.wait_for(device.export_started.wait(),5)
        await popup.get_by_role("button",name="跳转页码").click()
        await popup.get_by_role("textbox",name="页码").fill("1")
        await popup.get_by_role("button",name="跳转",exact=True).click()
        await expect(canvas).to_have_attribute("aria-label","PDF 第 1 页")
        await expect(popup.locator(".pdfBar")).to_contain_text("150%")
        if page is app:
            await asyncio.wait_for(device.export_cancelled.wait(),5)
            assert not device.transfers and device.clip_image is None
            await copy("复制本页文字")
            assert "Document 26" in await copied()
        await close.click()
        if page is app:
            await expect(app.locator("#text")).to_have_value("草稿")
            await expect(app.locator("#attachments .chip")).to_have_count(0)
            await app.locator("#text").fill("")
        # A pasted PDF can have no extension and still look like valid UTF-8.
        await page.evaluate(r"""()=>{
          const clipboardData=new DataTransfer();
          clipboardData.items.add(new File(["%PDF-1.7\ninvalid"],"损坏",{type:"application/pdf"}));
          pasteMessage({currentTarget:$("text"),clipboardData,preventDefault(){}});
        }""")
        await expect(popup).to_contain_text("未添加到消息")
        save="保存到设备" if page is app else "下载"
        await expect(popup.locator(".previewNote")).to_contain_text(save)
        await expect(popup.get_by_role("button",name=save,exact=True)).to_be_enabled()
        await close.click()
