"""UI26: the same snapshot and toolbar on desktop and the paired WebView."""
import asyncio
import base64
import io
import zipfile
from pathlib import Path
from tempfile import TemporaryDirectory
from playwright.async_api import expect


async def download_once(page,control,name,data):
    """A mouse double-click should save one original, even from a warm cache."""
    downloads=[]
    def received(item):downloads.append(item)
    page.on("download",received)
    try:
        async with page.expect_download() as pending:
            await control.dblclick(delay=90)
        item=await pending.value
        assert item.suggested_filename==name and (await item.path()).read_bytes()==data
        assert len(downloads)==1
    finally:
        page.remove_listener("download",received)


async def reply_cards(page,client,capture):
    """Exercise the settings a user sees against the same live reply."""
    cards=page.locator("#messages .replyFile")
    hit=cards.locator(".excerptHit code")
    await expect(cards).to_have_count(2)
    await expect(hit).to_have_text("UI preview safe <script>demo</script>")
    image=cards.locator(".excerptImage img")
    await expect(image).to_be_visible()
    original=await image.get_attribute("src")
    if client=="desktop":
        # The console stays light. Follow the app theme for the badge
        # and highlighted line even if the system requests dark controls.
        async def colors(scheme):
            await page.emulate_media(color_scheme=scheme)
            return await cards.locator(".fileMark,.excerptHit").evaluate_all("""nodes=>nodes.map(n=>{
              const s=getComputedStyle(n);return [s.color,s.backgroundColor];
            })""")
        assert await colors("light")==await colors("dark")
    if client=="phone":
        # At any scroll position, Save must stay clear of the full outline hit area.
        await expect(page.locator("#outlineButton")).to_be_visible()
        assert await cards.locator(".fileSave").evaluate_all("""buttons=>buttons.length===2&&buttons.every(b=>
          b.getBoundingClientRect().right<=$("outlineButton").getBoundingClientRect().left)""")
    await capture(page,client+"-large-files")
    for before,after in [("large","compact"),("compact","inline"),("inline","large")]:
        if client=="phone":
            await page.locator("#switcher").click()
            await page.locator("#disconnect").click()
        else:
            await page.locator("#settings").click()
        selected=page.locator(f'[data-file-mode="{before}"]')
        choice=page.locator(f'[data-file-mode="{after}"]')
        await expect(selected).to_have_attribute("aria-pressed","true")
        if after=="compact":
            viewport=page.viewport_size
            await selected.press("Tab")
            await expect(choice).to_be_focused()
            try:
                await page.set_viewport_size({"width":844,"height":390})
                await expect(choice).to_be_in_viewport(ratio=.95)
                await page.keyboard.press("Space")
                await expect(choice).to_have_attribute("aria-pressed","true")
            finally:
                await page.set_viewport_size(viewport)
            await page.locator("#close").click()
            await expect(cards.locator(".fileExcerpt")).to_have_count(0)
            await expect(cards.locator(".fileSave")).to_have_count(2)
            await capture(page,client+"-compact-files")
            # A narrow card with enlarged text must keep the final folder
            # and the line or size. Compact mode needs no fixture file reads.
            await page.evaluate("""()=>{
              const folder="资料/跨部门交接/本季度审批文档/待发布/",name="计算.ts";
              for(const [line,detail] of [[652,"第 652 行"],[null,"12 KiB"]]){
                const card=messageFiles.card({name,path:folder+name,project:current.project,
                  fileSession:current.session,line,size:12288},{preview:true});
                card.style.width="280px";
                const info=card.querySelector("small"),meta=info.lastElementChild;
                info.style.fontSize="18px";
                document.body.append(card);
                try{
                  const path=info.querySelector(".fileDirectory").getBoundingClientRect();
                  const box=info.getBoundingClientRect();
                  if(!meta.textContent.includes(detail)||!meta.clientWidth||meta.scrollWidth>meta.clientWidth+1||
                     path.left>=box.left||Math.abs(path.right-box.right)>1||info.scrollHeight>info.clientHeight+1)
                    throw Error("clipped folder or file detail: "+detail);
                }finally{card.remove();}
              }
            }""")
        elif after=="inline":
            await choice.click()
            await expect(choice).to_have_attribute("aria-pressed","true")
            await page.locator("#close").click()
            await expect(cards).to_have_count(0)
            links=page.locator("#messages .fileLink")
            await expect(links).to_have_text(["查看计划","示例"])
            await expect(links.first).to_be_enabled()
            # Images represented solely by cards still need manual links.
            assert await page.evaluate(r"""()=>{
              const shape={role:"assistant"},first="![原图](target/图.png)";
              let row=assistantRow(null,shape,first,current);
              const body=row.querySelector(".bubble");
              const shown=()=>[...body.querySelectorAll(".fileLink")].filter(b=>!b.closest("[hidden]"));
              if(shown().length!==1||shown()[0].textContent!=="原图")return false;
              const pair=first+" 与 ![](node_modules/@ui/icon@2x.png)";
              row=assistantRow(row,shape,pair,current);
              const link=shown()[1];
              if(link.textContent!=="icon@2x.png")return false;
              row=assistantRow(row,shape,pair+" 与 ![](node_modules/@app/icon@2x.png)",current);
              const links=shown();
              return !row.querySelector(".replyFile")&&links.length===3&&links[0].title==="target/图.png"&&
                links[1]===link&&link.title==="node_modules/@ui/icon@2x.png"&&
                link.textContent==="@ui/icon@2x.png"&&links[2].textContent==="@app/icon@2x.png";
            }""")
            uploads=page.locator("#messages .me .fileCard")
            await expect(uploads.locator(".fileOpen")).to_have_count(2)
            await expect(uploads.locator(".fileSave")).to_have_count(2)
        else:
            # Measure actual work, not a timing threshold. Rebuilding the
            # same cards still checks both files but does not parse again.
            check=await page.evaluate_handle("""()=>{
              const send=rpc,excerpt=filePreview.excerpt,reads=[],parsed=[];
              let pendingHeight;
              rpc=(op,args,...rest)=>{
                if(op==="file_chunk"&&["plan.md","test.png"].includes(args.path))reads.push([args.path,args.length]);
                if(op==="file_chunk"&&args.path==="test.png"){
                  const card=$("messages").querySelector(".replyFile:last-child");
                  if(card.querySelector("img"))throw Error("unverified picture");
                  pendingHeight=card.offsetHeight;
                }
                return send(op,args,...rest);
              };
              filePreview.excerpt=options=>{parsed.push(options.name);return excerpt(options);};
              return ()=>{rpc=send;filePreview.excerpt=excerpt;return [reads.sort(),parsed,pendingHeight];};
            }""")
            try:
                await choice.click()
                await page.locator("#close").click()
                await expect(hit).to_have_text("UI preview safe <script>demo</script>")
                await expect(image).to_have_attribute("src",original)
                await expect(image).to_have_js_property("naturalWidth",32)
            finally:
                reads,parsed,pending=await check.evaluate("finish=>finish()")
            assert reads==[["plan.md",0],["test.png",0]] and not parsed,(reads,parsed)
            assert pending==await image.evaluate("img=>img.closest('.replyFile').offsetHeight")


async def reply_references(page):
    """One reference grammar for streamed replies, independent of the engine."""
    assert await page.evaluate("""()=>{
      const thread={project:"/work"};
      const shown=e=>messageFiles.tool(e,thread)?.querySelector(".fileOpen")?.title;
      const edit={name:"NotebookEdit",input:JSON.stringify({notebook_path:"/work/book.ipynb"})};
      return shown(edit)==="book.ipynb"&&!shown({...edit,status:"denied"})&&
        shown({name:"view_image",input:'{"path":"image.png"}'})==="image.png"&&
        shown({name:"inspect",attachments:[{path:"/work/src/main.rs",line:3}]})==="src/main.rs · 第 3 行";
    }""")
    actual=await page.evaluate(r"""()=>{
      const cards=(text,project="/work",role="assistant")=>{
        const row=messageRow({text,role},{session:"test",engine:"codex",project});
        return [...row.querySelectorAll(".replyFiles .fileOpen")].map(b=>b.title);
      };
      const cite=':codex-file-citation{path="/work/验收 清单.docx" purpose="output"}';
      const outside=messageRow({role:"assistant",text:cite},{project:"/other",engine:"codex"});
      const links='[修复前](sandbox:/work/图%201.png) · [修复后](sandbox:/work/after.png)';
      const source=':codex-file-citation[来源]{line_range_start=8 purpose="source" path="src/a%20b.rs"}';
      const inert=["person@example.md","https://cdn.example.org/@pkg/icon@2x.png",
        cite.slice(0,-1),cite.replace('purpose','path'),"`"+cite+"`","~~~\n"+links+"\n~~~",
        "\\"+cite,"["+cite+"](https://example.org)",":codex-file-citation{path='/other/file.docx'}",
        "[越界](sandbox:/work/%2e%2e/key.txt) [伪装](sandbox://work/a.png) [网络](file://host/work/a.png)",
        "[损坏](sandbox:/work/%ff.txt) [查询](sandbox:/work/file.pdf?q=x) [外部](sandbox:/work2/x.docx)",
        "https://example.org/path/sandbox:/work/a.png","`cat 报告.docx`","[坏路径](file:///work/%7f.txt)"];
      return [
        cards("node_modules/@pkg/logo.png ./target/test/a@2x.png sandbox:/work/lib/@scope/b.svg"),
        cards(':codex-file-citation{path="a.txt#L2"} :codex-file-citation{path="out/18:16:30.log"}'),
        cards(links+" "+cite+"\n"+cite),cards(source),
        cards("file://localhost/work/docs/a%2520b.pdf `sandbox:/work/src/lib.rs#L9`"),
        cards(":codex-file-citation{path=\"C:\\\\work\\\\文件.pptx\"} [报告](sandbox:/C:/work/a.pdf)","C:\\work"),
        cards("报告.docx"),cards("`分析.ipynb` 和 `Dockerfile`"),cards(cite,"/work","user"),
        cards("说明.md\n`打包.7z`"),outside.querySelector(".bubble").textContent,inert.filter(s=>cards(s).length)
      ];
    }""")
    assert actual==[["node_modules/@pkg/logo.png","target/test/a@2x.png","lib/@scope/b.svg"],
        ["a.txt#L2","out/18:16:30.log"],
        ["图 1.png","after.png","验收 清单.docx"],["src/a%20b.rs · 第 8 行"],
        ["docs/a%20b.pdf","src/lib.rs · 第 9 行"],["文件.pptx","a.pdf"],["报告.docx"],
        ["分析.ipynb","Dockerfile"],[],["说明.md","打包.7z"],"验收 清单.docx（不在当前任务目录）",[]],actual

    # Prose can mention nonexistent examples. Measure the initial layout
    # before the visibility observer has a chance to check the files.
    first=await page.evaluate("""()=>{
      const text="`old/missing.md` `plan.md` [原件](old/explicit.md) `old/build.zip` `./原始数据.bin`";
      const row=messageRow({role:"assistant",text},current);
      row.id="referenceProbe";
      row.style.cssText="position:fixed;inset:0;z-index:100;background:var(--surface)";
      document.body.append(row);
      return [...row.querySelectorAll(".replyFile")].map(card=>!!card.offsetHeight);
    }""")
    row=page.locator("#referenceProbe")
    try:
        assert first==[False,False,True,False,False],first
        await expect(row.locator(".fileLink")).to_have_count(5)
        cards=row.locator(".replyFile")
        await expect(cards.nth(1).locator(".fileExcerpt")).to_be_visible()
        await expect(cards.nth(2)).to_contain_text("暂时无法读取")
        await expect(cards.last).to_contain_text("196 KiB")
        await expect(cards.first).to_be_hidden()
        await expect(cards.nth(3)).to_be_hidden()
    finally:
        await row.evaluate("row=>row.remove()")


async def reply_file_limits(page,project):
    """A limit learned from a reply must follow its path, never a basename."""
    with TemporaryDirectory(dir=project) as directory:
        other=Path(directory)/"plan.md"
        path=other.relative_to(project).as_posix()
        with other.open("wb") as stream:stream.truncate(64*1024*1024+1)
        await page.evaluate("""path=>{
          const row=messageRow({role:"assistant",text:'[原稿](sandbox:'+current.project+'/plan.md) 和 :codex-file-citation{path="'+path+'" purpose="output"}'},current);
          row.id="limitProbe";
          row.style.cssText="position:fixed;inset:0;z-index:100;background:var(--surface)";
          document.body.append(row);
          row.querySelector(".replyFile:last-child .fileSave").focus();
        }""",path)
        row=page.locator("#limitProbe")
        cards=row.locator(".replyFile")
        menu=page.locator("#choicePanel")
        viewer=page.locator("#fileViewer")
        try:
            await expect(cards.last).to_contain_text("超出预览上限")
            await expect(cards.last.locator(".fileSave")).to_be_hidden()
            await expect(cards.last.locator(".fileOpen")).to_be_focused()
            await expect(cards.first.locator(".fileSave")).to_be_visible()
            await row.locator(".fileLink").last.press("Shift+F10")
            phone=await page.evaluate("mobile")
            label="打开所在文件夹"
            await expect(menu.locator("button")).to_have_text(
                ["文件信息","复制路径","引用路径"]+([] if phone else [label]))
            await menu.get_by_text("文件信息",exact=True).click()
            await expect(viewer).to_contain_text("超过 64 MiB")
            reveal=viewer.get_by_role("button",name=label)
            if phone:
                await expect(reveal).to_have_count(0)
                await page.locator("#fileClose").click()
            else:
                # A fast desktop dispatch can finish before the second click.
                # An intentional keyboard retry still receives its own result.
                trace=await page.evaluate_handle("""()=>{
                  const send=rpc,calls=[];
                  rpc=async(op,args)=>{
                    if(op!=="reveal_file")return send(op,args);
                    calls.push(args);
                    if(calls.length===1||calls.length===4)return {requested:true};
                    throw Error("FILE_MANAGER_UNAVAILABLE");
                  };
                  return ()=>{rpc=send;return calls;};
                }""")
                try:
                    await reveal.dblclick(delay=90)
                    await expect(viewer.locator(".toast")).to_have_text("已请求电脑打开所在文件夹")
                    await expect(viewer).not_to_contain_text("无法打开文件管理器")
                    await reveal.press("Enter")
                    await expect(viewer).to_contain_text("无法打开文件管理器")
                    await expect(viewer.locator(".toast")).to_have_count(0)
                    await page.locator("#fileClose").click()
                    async def locate():
                        await row.locator(".fileLink").last.press("Shift+F10")
                        await menu.get_by_role("button",name=label).press("Enter")
                    await locate()
                    await expect(page.locator("#banner")).to_contain_text("无法打开文件管理器")
                    await locate()
                    await expect(page.locator("body>.toast")).to_have_text("已请求电脑打开所在文件夹")
                    await expect(page.locator("#banner")).not_to_contain_text("无法打开文件管理器")
                finally:
                    calls=await trace.evaluate("finish=>finish()")
                    await trace.dispose()
                assert calls==[dict(path=path,session=await page.evaluate("current.session"))]*4,calls
            other.unlink()
            await row.locator(".fileLink").last.click()
            await expect(viewer).to_contain_text("无法读取文件")
            await expect(viewer).to_contain_text(path)
            await expect(viewer).not_to_contain_text(str(project))
            await page.locator("#fileClose").click()
            await expect(cards.last).to_contain_text("暂时无法预览")
            await expect(cards.last.locator(".fileSave")).to_be_hidden()
            other.write_text("# 新版说明")
            await cards.last.locator(".fileOpen").click()
            await expect(viewer).to_contain_text("新版说明")
            await expect(viewer.locator(".fileActions .primary")).to_be_visible()
            await page.locator("#fileClose").click()
            await expect(cards.last.locator(".fileSave")).to_be_visible()
            await expect(cards.last.locator(".fileExcerpt")).to_contain_text("新版说明")
            # A keyboard quote must show the inserted path even when it
            # fits on the last blank line without growing the textarea.
            editor=page.locator("#text")
            prior=await editor.input_value()
            draft="核对记录\n"*40
            await editor.fill(draft)
            await editor.press("Control+Home")
            await row.locator(".fileLink").first.press("Shift+F10")
            await menu.get_by_role("button",name="引用路径",exact=True).press("Enter")
            await expect(editor).to_have_value(draft+"@plan.md ")
            await expect(editor).to_be_focused()
            assert await editor.evaluate("e=>e.scrollHeight-e.scrollTop-e.clientHeight<8")
            await editor.fill(prior)
        finally:
            await row.evaluate("row=>row.remove()")


PIXEL=base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")
REPORT='<img src="../%E5%9B%BE.png?v=2" alt="图"><img src="https://invalid.example/x.png" alt="远程">'


async def check_picture(viewer):
    image=viewer.locator(".fileHtml img")
    await expect(image).to_have_count(1)
    await expect(image).to_have_js_property("naturalWidth",1)
    assert (await image.get_attribute("src")).startswith("blob:")
    await expect(viewer.locator(".fileHtml body")).to_contain_text("远程")


async def stream_archive(page,project,store):
    """A complete round trip must not send an unselected TAR sibling."""
    import tarfile, os
    with TemporaryDirectory(dir=project) as tmp:
        path=Path(tmp)/"资料.tar.gz"
        chart=path.parent/"图.png"
        chart.write_bytes(PIXEL)
        report=path.parent/"新闻"/"摘要.html"
        report.parent.mkdir()
        report.write_text(REPORT,encoding="utf-8")
        interrupted=asyncio.Event()
        store["offline_picture"]=(chart.relative_to(project).as_posix(),interrupted)
        await page.evaluate("""path=>messageFiles.open({name:"摘要.html",path,
            project:current.project,fileSession:current.session})""",report.relative_to(project).as_posix())
        await asyncio.wait_for(interrupted.wait(),6)
        await page.evaluate("messageFiles.reconnect()")
        await check_picture(page.locator("#fileViewer"))
        await page.locator("#fileClose").click()
        text="读取已选文件".encode()
        with tarfile.open(path,"w:gz") as out:
            for name,data in [("unused.bin",os.urandom(590000)),("目录/说明.txt",text)]:
                item=tarfile.TarInfo(name)
                item.size=len(data)
                out.addfile(item,io.BytesIO(data))
        relative=path.relative_to(project).as_posix()
        reads=store["archive_reads"]=[]
        await page.evaluate("""path=>messageFiles.open({name:"资料.tar.gz",path,
            project:current.project,fileSession:current.session})""",relative)
        viewer=page.locator("#fileViewer")
        # A double click enters a folder once, even when a new row or
        # Download appears at exactly the same coordinates.
        await viewer.get_by_text("目录",exact=True).dblclick(delay=70)
        await expect(viewer.locator(".archiveRow")).to_have_count(1)
        assert not await viewer.locator(".archiveRow:focus,.fileActions button:focus").count()
        assert len(reads)==2 and reads[0]==(None,0) and reads[1][0]==0 and 0<reads[1][1]<512,reads
        member=viewer.get_by_role("button",name="说明.txt")
        for _ in range(2):
            await member.press("Enter")
            await expect(viewer.locator("pre")).to_have_text(text.decode())
            await expect(viewer.get_by_role("button",name="保存到设备")).to_have_count(0)
            await viewer.get_by_label("返回压缩包").click()
        assert reads[2:]==[(2,len(text)),(2,0)],reads
        with tarfile.open(path,"w:gz") as out:
            out.addfile(tarfile.TarInfo("新版本.txt"))
        await member.press("Enter")
        await expect(viewer.locator(".problem")).to_contain_text("文件已更新")
        await expect(viewer.get_by_role("button",name="保存到设备")).to_be_hidden()
        await viewer.get_by_role("button",name="重新打开").click()
        await expect(viewer.locator(".archiveRow")).to_contain_text("新版本.txt")
        await page.locator("#fileClose").click()
        del store["archive_reads"]
        return reads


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
    html="""<!doctype html><html><head><title>Title</title>
<style>body{color:#247152}.report .banner{font-size:22px}#fileViewer{display:none}</style></head>
<body class="report" style="background-color:#f2f8fa">
<h1 class="banner">项目摘要</h1><p style="font-weight:bold">数据已更新</p>
<span hidden>旧数据</span><ol start="4"><li>交付</li></ol>
<a href="https://invalid.example/link">详情</a><img src="https://invalid.example/image" alt="截图">
<iframe src="https://invalid.example/frame"></iframe><script>window.badPreview=true</script>
<form><input autofocus><button>提交</button></form></body></html>"""
    archive=io.BytesIO()
    with zipfile.ZipFile(archive,"w") as out:
        out.comment="说明".encode()
        # bsdtar -acf archive.zip . stores a root record and prefixes member names.
        out.writestr("./文档/摘要.html",html,zipfile.ZIP_DEFLATED)
        out.writestr("./","")
        out.writestr("文档/说明.md","# 本地说明")
        out.writestr("__MACOSX/文档/._说明.md",b"\0")
        out.writestr(".DS_Store",b"\0")
        out.writestr("文档/._说明.md",b"\0")
        out.writestr("文档/._资料.txt","独立文件")
        for i in range(24):
            out.writestr(f"文档/清单/记录{i}.txt",str(i))
            out.writestr(f"文档/分组/第{i}期/","")
        for i in range(128):
            out.writestr(f"文档/批次/清单{i:03d}.txt",str(i))
        out.writestr("../skip.txt","outside")
        out.writestr("corrupt.txt","BAD-CHECKSUM")
    packed=archive.getvalue().replace(b"BAD-CHECKSUM",b"BAD-CHECKSU!")
    document=io.BytesIO()
    with zipfile.ZipFile(document,"w",zipfile.ZIP_DEFLATED) as out:
        out.writestr("word/document.xml",'<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
                     '<w:body><w:p><w:r><w:t>项目清单</w:t></w:r></w:p><w:p>'
                     '<w:del><w:r><w:t>旧版</w:t></w:r></w:del><w:r><w:rPr><w:vanish/></w:rPr><w:t>隐藏</w:t></w:r>'
                     '<w:r><w:t>数量</w:t><w:tab/><w:t>8 &lt;img&gt;</w:t></w:r></w:p></w:body></w:document>')
        out.writestr("word/header1.xml","外部内容")
    slides=io.BytesIO()
    with zipfile.ZipFile(slides,"w",zipfile.ZIP_DEFLATED) as out:
        out.writestr("ppt/presentation.xml",'<presentation xmlns:r="urn:relations"><sldIdLst>'
                     '<sldId id="256" r:id="s2"/><sldId id="257" r:id="s1"/></sldIdLst></presentation>')
        out.writestr("ppt/_rels/presentation.xml.rels",'<Relationships>'
                     '<Relationship Id="s1" Type="urn:office/slide" Target="slides/slide1.xml"/>'
                     '<Relationship Id="s2" Type="urn:office/slide" Target="slides/slide2.xml"/></Relationships>')
        for n in (1,2):
            out.writestr(f"ppt/slides/slide{n}.xml",f"<sld><spTree><sp><p><t>计划 {n}</t></p></sp></spTree></sld>")
    workbook=io.BytesIO()
    with zipfile.ZipFile(workbook,"w") as out:
        out.writestr("xl/workbook.xml",'<workbook xmlns:r="urn:relations"><sheets>'
                     '<sheet name="汇总" r:id="one"/></sheets></workbook>')
        out.writestr("xl/_rels/workbook.xml.rels",'<Relationships>'
                     '<Relationship Id="one" Target="worksheets/sheet1.xml"/></Relationships>')
        out.writestr("xl/worksheets/sheet1.xml",'<worksheet><sheetData>'
                     '<row><c t="inlineStr"><is><t>库存</t></is></c></row>'
                     '<row hidden="1"><c><v>999</v></c></row>'
                     '<row><c><f>3*7</f><v>21</v></c></row></sheetData></worksheet>')
        for i in range(128):
            suffix="产品目录"*18 if 56<=i<64 else ""
            out.writestr(f"xl/media/图{i:03d}{suffix}.png",PIXEL)
    for page,kind in [(pc,"desktop"),(app,"phone")]:
        await page.bring_to_front()
        popup=page.locator("#fileViewer")
        close=page.locator("#fileClose")
        async def show(name,data,project=False):
            await page.evaluate("""([name,data,project])=>{
              const local=new File([Uint8Array.from(atob(data),c=>c.charCodeAt(0))],name);
              messageFiles.open({name,local,...(project?{path:name,project:current.project}:{})});
            }""",[name,base64.b64encode(data).decode(),project])
        async def copy(label):
            target=popup.get_by_role("button",name=label,exact=True)
            await target.click()
            # Wait until copying finishes. Each caller checks the clipboard
            # itself because polling may miss a short success toast.
            await expect(target).to_be_enabled(timeout=14000)
        async def copied():
            return await page.evaluate("navigator.clipboard.readText()")
        path_copy=popup.get_by_role("button",name="复制路径",exact=True)
        async def delay_path():
            await page.evaluate("""()=>{
              navigator.clipboard.writeText=()=>new Promise((_,reject)=>window.denyCopy=reject);
            }""")
            await path_copy.click()
        async def deny_path():
            await page.evaluate("()=>{delete navigator.clipboard.writeText;denyCopy(Error());delete window.denyCopy;}")
        async def hold_image(label):
            device.export_started.clear()
            device.export_cancelled.clear()
            device.clip_image=None
            device.hold_export=True
            await popup.get_by_role("button",name=label).click()
            await asyncio.wait_for(device.export_started.wait(),14)
        async def image(label):
            device.clip_image=None
            await copy(label)
            await expect(popup.locator(".problem:not(:empty)")).to_have_count(0)
            if page is app:
                assert device.clip_image and device.clip_image.startswith(b"\x89PNG\r\n\x1a\n")
            else:
                assert await page.evaluate("""async()=>{
                  const [item]=await navigator.clipboard.read();
                  return item.types.includes("image/png")&&(await item.getType("image/png")).size>0;
                }""")
        await page.context.grant_permissions(["clipboard-write","clipboard-read"])
        requested=[]
        def observe(request):
            if "invalid.example" in request.url:requested.append(request.url)
        page.on("request",observe)
        async def interrupt_directory(name,data,mime=""):
            await page.evaluate("""([name,data,type])=>{
              const local=new File([Uint8Array.from(atob(data),c=>c.charCodeAt(0))],name,{type});
              // Fail just the first directory lookup on this synthetic file.
              local.slice=function(start,end){
                if(start!==this.size-22)return File.prototype.slice.call(this,start,end);
                delete this.slice;throw Error("OFFLINE");
              };
              return addLocalFiles([local]);
            }""",[name,base64.b64encode(data).decode(),mime])
        await interrupt_directory("说明.zip",packed,"application/zip")
        # A second tap at the same point cannot enter the newly visible directory.
        retry=popup.get_by_role("button",name="重试")
        box=await retry.bounding_box()
        top=(await close.bounding_box())["y"]
        point=(box["x"]+box["width"]/2,box["y"]+box["height"]/2)
        tap=page.touchscreen.tap if page is app else page.mouse.click
        await tap(*point)
        # Wait for the first painted hit target, without two assertion
        # round-trips eating the double-tap interval on a busy runner.
        await page.wait_for_function("([x,y])=>!!document.elementFromPoint(x,y)?.closest('.archiveRow')",arg=point)
        await tap(*point)
        assert not await popup.locator(".archiveRow[aria-busy=true],.problem:not(:empty)").count()
        await expect(popup).to_contain_text("未添加到消息")
        await expect(popup).to_contain_text("已略过 1")
        # Check the two groups without relying on locale-specific name ordering.
        async def listing(ordinary,extra):
            await copy("复制目录")
            names=(await copied()).splitlines()
            assert (ordinary|extra)<=set(names),names
            assert all(names.index(file)<names.index(meta) for file in ordinary for meta in extra)
            return names
        root=await listing({"文档/","corrupt.txt"},{"__MACOSX/",".DS_Store"})
        assert "skip.txt" not in root
        await expect(popup.locator(".archiveRow")).to_have_count(len(root))
        await popup.get_by_text("corrupt.txt",exact=True).click()
        await expect(popup.locator(".problem")).to_contain_text("损坏")
        await popup.get_by_text("文档",exact=True).click()
        await expect(popup.locator(".archiveHint")).to_have_count(0)
        await capture(page,kind+"-archive")
        await listing({"说明.md","._资料.txt"},{"._说明.md"})
        # Move back one row when its entire hit area is behind the sticky path.
        await popup.get_by_text("清单",exact=True).click()
        rows=popup.locator(".archiveRow")
        # A retry, short folder and long listing share the same reader.
        assert abs((await close.bounding_box())["y"]-top)<1
        async def focused_row(index):
            await expect(rows.nth(index)).to_be_focused()
            assert await rows.nth(index).evaluate("""row=>{
              const r=row.getBoundingClientRect();
              return row.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
            }""")
        await rows.nth(10).evaluate("""row=>{
          row.focus({preventScroll:true});
          const list=row.closest(".archiveList"),bar=list.querySelector(".archiveBar");
          list.scrollTop+=row.getBoundingClientRect().top-bar.getBoundingClientRect().bottom;
        }""")
        await page.keyboard.press("Shift+Tab")
        await focused_row(9)
        if page is app:
            viewport=page.viewport_size
            await rows.nth(16).click()
            await expect(popup.locator("pre")).to_have_text("16")
            await page.set_viewport_size({"width":820,"height":360})
            await popup.get_by_label("返回压缩包").click()
            await focused_row(16)
            await page.set_viewport_size(viewport)
        async def hold_entry(index):
            await rows.nth(index).evaluate("""row=>{
              const read=Blob.prototype.arrayBuffer;
              try{
                Blob.prototype.arrayBuffer=function(){
                  Blob.prototype.arrayBuffer=read;
                  return new Promise(resolve=>{window.resumeEntry=()=>resolve(read.call(this));});
                };
                row.click();
              }catch(e){Blob.prototype.arrayBuffer=read;throw e;}
            }""")
        # Selecting a different member supersedes the pending local header read.
        await hold_entry(9)
        await rows.nth(10).click()
        await page.evaluate("window.resumeEntry();delete window.resumeEntry")
        await expect(popup.locator("pre")).to_have_text("10")
        await popup.get_by_label("返回压缩包").click()
        await focused_row(10)
        # A cancelled header must release its row before the old read replies.
        await hold_entry(9)
        await page.evaluate("()=>{window.resumeFirst=window.resumeEntry}")
        await hold_entry(10)
        await expect(rows.nth(9)).to_be_enabled()
        await rows.nth(9).click()
        await page.evaluate("()=>{resumeEntry();resumeFirst();delete window.resumeEntry;delete window.resumeFirst;}")
        await expect(popup.locator("pre")).to_have_text("9")
        await popup.get_by_label("返回压缩包").click()
        await focused_row(9)
        if page is app:
            await rows.nth(9).evaluate("""async row=>{
              row.scrollIntoView({block:"center"});
              await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
            }""")
            await page.set_viewport_size({"width":820,"height":360})
            await focused_row(9)
            await page.set_viewport_size(viewport)
        # A delayed local header cannot reopen a member after the reader went up.
        await hold_entry(9)
        if page is app:assert await page.evaluate("bridgeBack()")
        else:await popup.get_by_label("上一级目录").click()
        await expect(rows.filter(has_text="清单")).to_be_focused()
        await page.evaluate("window.resumeEntry();delete window.resumeEntry")
        await expect(popup.locator(".archiveBar b")).to_have_text("文档")
        # Returning from a folder preserves the reader's place in a long parent list.
        await popup.get_by_text("分组",exact=True).click()
        top=await rows.nth(12).evaluate("""row=>{
          const list=row.closest(".archiveList"),bar=list.querySelector(".archiveBar");
          list.scrollTop+=row.getBoundingClientRect().top-bar.getBoundingClientRect().bottom-60;
          return list.scrollTop;
        }""")
        await rows.nth(12).click()
        await expect(popup).to_contain_text("此目录为空")
        await popup.get_by_label("上一级目录").click()
        await focused_row(12)
        assert await popup.locator(".archiveList").evaluate("l=>l.scrollTop")==top
        await popup.get_by_label("上一级目录").click()
        await popup.get_by_text("批次",exact=True).click()
        await copy("复制目录")
        assert len((await copied()).splitlines())==128
        assert 0<await rows.count()<128
        await popup.locator(".archiveList").evaluate("l=>l.scrollTop=l.scrollHeight")
        last=rows.filter(has_text="清单127.txt")
        await last.click()
        await expect(popup.locator("pre")).to_have_text("127")
        await popup.get_by_label("返回压缩包").click()
        await expect(last).to_be_focused()
        await expect(last).to_be_in_viewport()
        await popup.get_by_label("上一级目录").click()
        await popup.get_by_text("说明.md",exact=True).click()
        await expect(popup.locator("article h1")).to_have_text("本地说明")
        await popup.get_by_label("返回压缩包").click()
        await popup.get_by_text("摘要.html",exact=True).click()
        await expect(popup.locator(".fileInfo")).to_contain_text("文档/摘要.html")
        await expect(popup.locator(".fileHtml h1")).to_have_text("项目摘要")
        await expect(popup.locator(".fileHtml body")).to_have_css("background-color","rgb(242, 248, 250)")
        await expect(popup.locator(".fileHtml ol")).to_have_attribute("start","4")
        await expect(popup.locator(".fileHtml h1")).to_have_css("color","rgb(36, 113, 82)")
        await expect(popup.locator(".fileHtml h1")).to_have_css("font-size","22px")
        await expect(popup.locator(".fileHtml p")).to_have_css("font-weight","700")
        assert not await popup.locator(".fileHtml :is(script,iframe,img,a,input,button,form)").count()
        await capture(page,kind+"-html")
        await copy("复制正文")
        body=await copied()
        assert "项目摘要" in body and "badPreview" not in body and "旧数据" not in body
        await popup.get_by_text("源码",exact=True).click()
        await copy("复制原文")
        assert await copied()==html
        await popup.get_by_text("预览",exact=True).click()
        if page is app:
            await popup.get_by_role("button",name="保存到设备",exact=True).click()
            await expect(popup.get_by_role("button",name="保存到设备",exact=True)).to_be_enabled()
            assert device.exports.pop("摘要.html")==html.encode()
        else:
            await download_once(page,popup.get_by_role("button",name="下载",exact=True),"摘要.html",html.encode())
        # Consecutive native dialog cancellations must go up just one level each.
        await page.keyboard.press("Escape")
        await expect(popup.get_by_label("上一级目录")).to_be_visible()
        await page.keyboard.press("Escape")
        await expect(popup).to_be_visible()
        await expect(popup.locator(".archiveRow")).to_have_count(len(root))
        assert not requested and not await page.evaluate("!!window.badPreview")
        page.remove_listener("request",observe)
        await close.click()
        await page.evaluate("""data=>{
          const local=new File([Uint8Array.from(atob(data),c=>c.charCodeAt(0))],"project.zip");
          fromProject.set(local,"");
          messageFiles.open({name:local.name,local});
        }""",base64.b64encode(packed).decode())
        await popup.get_by_text("文档",exact=True).click()
        await popup.get_by_text("说明.md",exact=True).click()
        await expect(popup.locator("article h1")).to_have_text("本地说明")
        await page.evaluate("messageFiles.closeProject()")
        await expect(popup).to_be_hidden()
        # A system picker may reopen a replaced path when saving the archive.
        start=packed.index(b"PK\x01\x02")
        await page.evaluate("""([data,index])=>{
          const bytes=Uint8Array.from(atob(data),c=>c.charCodeAt(0));
          const local=new File([bytes],"changed.zip");
          local.arrayBuffer=async()=>{bytes[index+46]^=1;return bytes.buffer;};
          return messageFiles.open({name:local.name,local});
        }""",[base64.b64encode(packed).decode(),start])
        await expect(popup.locator(".archiveRow").first).to_be_visible()
        await popup.get_by_role("button",name="保存到设备" if page is app else "下载",exact=True).click()
        await expect(popup.locator(".problem")).to_contain_text("文件已更新")
        await close.click()
        # Refuse unsupported and oversized members before allocating their output.
        for offset,value,reason in [(8,b"\x01","加密"),(24,(64*1024*1024+1).to_bytes(4,"little"),"64 MiB")]:
            changed=bytearray(packed)
            changed[start+offset:start+offset+len(value)]=value
            await show("limited.zip",changed)
            await popup.get_by_text("文档",exact=True).click()
            if offset==24:
                await expect(popup.locator(".archiveRow").filter(has_text="摘要.html")).to_contain_text("超过 64 MiB")
            await popup.get_by_text("摘要.html",exact=True).click()
            await expect(popup.locator(".problem")).to_contain_text(reason)
            await close.click()
        # A long path remains keyboard-readable even without a preview.
        await page.evaluate("""()=>messageFiles.open({name:"报告.zip",
            path:"资料/进度/".repeat(90)+"报告.zip",size:64*1024*1024+1})""")
        await expect(popup.locator(".fileInfo")).to_have_attribute("tabindex","0")
        await close.click()
        # Retrying the same File cannot change its declared size.
        await page.evaluate("""()=>{
            const block=new Blob([new Uint8Array(1024*1024)]);
            return addLocalFiles([new File([...Array(64).fill(block),"!"],"超限.zip")]);
        }""")
        await expect(popup).to_contain_text("超过 64 MiB")
        await expect(popup.get_by_role("button",name="重试")).to_have_count(0)
        await close.click()
        # Exercise the exact text ceiling without constructing a huge visible DOM.
        await page.evaluate("""()=>{
          const prefix="<h1>16 MiB</h1><!--",suffix="-->";
          const padding="x".repeat(16*1024*1024-prefix.length-suffix.length);
          return addLocalFiles([new File([prefix,padding,suffix],"large.html")]);
        }""")
        await expect(popup.locator(".fileHtml h1")).to_have_text("16 MiB")
        await expect(popup).to_contain_text("未添加到消息")
        await close.click()
        await show("bad.zip",b"PK\x03\x04invalid")
        await expect(popup.locator(".archiveHint")).to_contain_text("损坏")
        await close.click()
        await show("report.htm",html.encode())
        await expect(popup.locator(".fileHtml h1")).to_have_text("项目摘要")
        # An unacknowledged clipboard request must not lock the new mode.
        release=await page.evaluate_handle("""()=>{
          const saved=navigator.clipboard.writeText;
          let reject;
          navigator.clipboard.writeText=()=>new Promise((_,fail)=>{reject=fail;});
          return ()=>{navigator.clipboard.writeText=saved;reject?.(Error());};
        }""")
        try:
            await popup.get_by_role("button",name="复制正文").click()
            await popup.get_by_text("源码",exact=True).click()
            await expect(popup.get_by_role("button",name="复制原文")).to_be_enabled()
        finally:
            await release.evaluate("finish=>finish()")
            await release.dispose()
        await copy("复制原文")
        assert await copied()==html
        await close.click()
        if page is app:
            # A wide screen reflows text in each paragraph-based reader.
            viewport=page.viewport_size
            paragraphs=[f"第 {i} 段 " + "调整方向后仍能接着阅读。"*6 for i in range(80)]
            report=io.BytesIO()
            with zipfile.ZipFile(report,"w",zipfile.ZIP_DEFLATED) as out:
                out.writestr("word/document.xml",'<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'+
                             "".join(f"<w:p><w:r><w:t>{s}</w:t></w:r></w:p>" for s in paragraphs)+'</w:body></w:document>')
            for name,body,selector in [
                ("report.html","".join(f"<p>{s}</p>" for s in paragraphs).encode(),".fileHtml p"),
                ("report.md","\n\n".join(paragraphs).encode(),".fileMarkdown p"),
                ("report.docx",report.getvalue(),".wordText p"),
            ]:
                await show(name,body)
                row=popup.locator(selector).nth(36)
                await row.evaluate("""async row=>{
                    row.scrollIntoView({block:"start"});
                    await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
                }""")
                await expect(row).to_be_in_viewport()
                await page.set_viewport_size({"width":820,"height":360})
                await expect(row).to_be_in_viewport()
                await page.set_viewport_size(viewport)
                await expect(row).to_be_in_viewport()
                await close.click()
        # The page color and markup must keep revisions and list labels legible.
        await show("计划.html",("""<style>html{background:#15354c}body{color:white}
        .废弃{display:none!important}.草稿{visibility:hidden}.未发布{opacity:0}
        a.old,section img{display:none}span{visibility:hidden}</style>
        <del>周五</del><ins>周四</ins><ol type="A" start="2"><li>交接</li></ol>
        <p class="废弃" style="display:block">旧版</p><p class="草稿">草稿</p>
        <img class="废弃" alt="插图"><p class="未发布">未发布</p>
        <a class="old">过期链接</a><section><img alt="过期图例"></section>
        <span>旧说明</span><a>新链接</a><img alt="新图例">""").encode())
        article=popup.locator(".fileHtml")
        await expect(article).to_have_css("background-color","rgb(21, 53, 76)")
        await expect(article.locator("del")).to_have_css("text-decoration-line","line-through")
        await expect(article.locator("ins")).to_have_css("text-decoration-line","underline")
        await expect(article.locator("ol")).to_have_attribute("type","A")
        await copy("复制正文")
        visible=await copied()
        assert all(s in visible for s in ("~~周五~~周四","交接","新链接","新图例"))
        assert not any(s in visible for s in ("旧版","草稿","插图","未发布","过期链接","过期图例","旧说明"))
        await close.click()
        # The adopted stylesheet must already apply when copy first checks the body.
        await show("未发布.html",b"<style>.draft{display:none}</style><p class=draft>draft</p>")
        await expect(popup.get_by_role("button",name="复制正文")).to_be_disabled()
        await expect(popup.locator(".previewHint")).to_contain_text("静态正文")
        await close.click()
        # A loaded image can replace the last copyable text on the page.
        await show("插图.html",b'<img src="data:image/png;base64,'+base64.b64encode(PIXEL)+b'">')
        await expect(popup.locator(".fileHtml img")).to_have_js_property("naturalWidth",1)
        await expect(popup.get_by_role("button",name="复制正文")).to_be_disabled()
        await close.click()
        # Closing the last section cannot leave a copy action that writes empty text.
        await show("详情.html",b"<details><summary></summary><p>Details</p></details>")
        summary=popup.locator(".fileHtml summary")
        await expect(popup.get_by_role("button",name="复制正文")).to_be_disabled()
        await summary.click()
        await copy("复制正文")
        assert "Details" in await copied()
        await summary.click()
        await expect(popup.get_by_role("button",name="复制正文")).to_be_disabled()
        await close.click()
        empty=b'<div id="app"></div><script>window.badPreview=true</script>'
        await show("blank.html",empty)
        await expect(popup.locator(".previewHint")).to_contain_text("静态正文")
        await expect(popup.get_by_role("button",name="复制正文")).to_be_disabled()
        await popup.get_by_text("源码",exact=True).click()
        await copy("复制原文")
        assert await copied()==empty.decode() and not await page.evaluate("!!window.badPreview")
        await popup.get_by_text("预览",exact=True).click()
        await expect(popup.get_by_role("button",name="复制正文")).to_be_disabled()
        await close.click()
        await show("demo.py","print('原样复制')".encode(),project=True)
        await copy("复制全文")
        assert await copied()=="print('原样复制')"
        if page is pc:
            # A delayed denial cannot trigger fallback copying in the next document.
            await delay_path()
            await close.click()
            await show("other.txt",b"other")
            await deny_path()
            assert await copied()=="print('原样复制')"
        else:
            device.export_started.clear()
            device.export_cancelled.clear()
            device.hold_export=True
            share=popup.get_by_role("button",name="分享文件")
            await share.click()
            await asyncio.wait_for(device.export_started.wait(),5)
            await expect(share).to_have_text("等待系统")
            await expect(popup.get_by_role("button",name="保存到设备")).to_be_disabled()
        await close.click()
        if page is app:await asyncio.wait_for(device.export_cancelled.wait(),5)
        md="# 工作计划\n\n**检查** `a    b\tc`\n\n~~210~~180\n\n|编号|状态|\n|---|---|\n|26|通过|\n\n<script>window.unsafe=true</script>\n\n![图](https://example.invalid/test.jpg)"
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
        assert "~~210~~180" in text
        await expect(popup.locator("article del")).to_have_text("210")
        await popup.get_by_text("源码",exact=True).click()
        await copy("复制原文")
        assert await copied()==md
        await close.click()
        # A deep reference must stay visible without losing the surrounding
        # source text, even when the reader lays out lines in separate blocks.
        lines=[f"{i:05d} 日志内容 / log" for i in range(4500)]
        await page.evaluate("""data=>{
          const local=new File([data],"large.log");
          messageFiles.open({name:local.name,local,line:4097});
        }""","\r\n".join(lines))
        source=popup.locator("pre.filePreview")
        await expect(source.locator("mark")).to_have_text(lines[4096])
        await expect(source.locator("mark")).to_be_in_viewport()
        assert await source.text_content()=="\n".join(lines)
        await close.click()
        # The only wide line lives far below the initially laid-out blocks.
        # Reattaching the source must restore both axes, including on a second visit.
        await show("宽行.html",b"<!--\n"+b"row\n"*1000+b"x"*65536+b"\n"+b"row\n"*1000+b"--><p>end</p>")
        toggle=popup.locator(".previewToggle")
        await toggle.click()
        middle=await source.evaluate("s=>{s.scrollTop=s.scrollHeight/2-s.clientHeight/2;return s.scrollTop}")
        await page.wait_for_function("()=>document.querySelector('pre.filePreview').scrollWidth>30000")
        await source.evaluate("s=>s.scrollLeft=20000")
        for _ in range(2):
            await toggle.press("Enter")
            await expect(popup.locator(".fileHtml")).to_be_visible()
            await toggle.press("Enter")
            await expect(source).to_have_js_property("scrollLeft",20000)
            await expect(source).to_have_js_property("scrollTop",middle)
            await expect(toggle).to_be_focused()
        await close.click()
        # Native selection must cross paint boundaries in minified data.
        compact="中文\t"+"0"*8186+"BridgeFindValue"+"1"*65536
        await show("单行.txt",compact.encode())
        await expect(source).to_be_visible()
        assert await source.text_content()==compact
        assert await source.evaluate("""pre=>{
          const selection=getSelection();
          selection.removeAllRanges();
          selection.collapse(pre,0);
          const found=window.find("BridgeFindValue")&&selection.toString()==="BridgeFindValue";
          selection.removeAllRanges();
          return found;
        }""")
        await close.click()
        # A long preview can be a single unwrapped line in source view.
        for name,body in [("折行.html","<p>"+"内容"*900+"</p>"),("折行.md","内容"*900)]:
            await show(name,body.encode())
            await expect(popup.locator(".fileHtml,.fileMarkdown")).to_be_visible()
            top=await close.evaluate("e=>e.getBoundingClientRect().top")
            for label in ("源码","预览"):
                await popup.get_by_text(label,exact=True).click()
                assert abs(await close.evaluate("e=>e.getBoundingClientRect().top")-top)<1
            await close.click()
        # Switching to source preserves the scroll offsets inside Markdown too.
        table="|栏目"*18+"|\n"+"|---"*18+"|\n"+"|数据"*18+"|"
        await show("代码.md",("```\n"+("x"*240+"\n")*96+"```\n\n"+table).encode())
        code=popup.locator(".fileMarkdown pre")
        grid=popup.locator(".fileMarkdown .markdownTable")
        await code.evaluate("e=>e.scrollTo(120,180)")
        await grid.evaluate("e=>e.scrollTo(90,0)")
        await popup.get_by_text("源码",exact=True).click()
        await popup.get_by_text("预览",exact=True).click()
        await expect(code).to_have_js_property("scrollTop",180)
        await expect(code).to_have_js_property("scrollLeft",120)
        await expect(grid).to_have_js_property("scrollLeft",90)
        await close.click()
        # A local legacy Office attachment contains NULs. The generic binary
        # short read must deliver the whole file to the Office decoder.
        await page.evaluate("""()=>{
          window.originalOfficeRead=binaryOffice.read;
          binaryOffice.read=bytes=>"Office bytes "+bytes.byteLength;
        }""")
        try:
            await show("旧版.doc",bytes(1024))
            await expect(popup.locator(".wordText")).to_have_text("Office bytes 1024")
            await close.click()
        finally:
            await page.evaluate("()=>{binaryOffice.read=window.originalOfficeRead;delete window.originalOfficeRead;}")
        await show("清单.docx",document.getvalue())
        await expect(popup.locator(".wordText")).to_have_text("项目清单 数量 8 <img>")
        assert await popup.locator(".wordText img").count()==0
        await copy("复制正文")
        assert await copied()=="项目清单\n数量\t8 <img>"
        await close.click()
        await interrupt_directory("计划.pptx",slides.getvalue())
        await expect(popup.locator(".unavailable")).to_have_text("暂时连不上电脑")
        await retry.click()
        await expect(popup.locator(".slidePaper")).to_have_text("计划 2")
        await expect(popup.locator(".archiveRow")).to_have_count(0)
        viewport=page.viewport_size
        try:
            await page.set_viewport_size({"width":844,"height":390})
            for item in (".fileInfo",".slidePaper",".fileActions"):
                await expect(popup.locator(item)).to_be_in_viewport(ratio=.99)
        finally:
            await page.set_viewport_size(viewport)
        await popup.get_by_role("button",name="下一页",exact=True).click()
        await expect(popup.locator(".slidePaper")).to_have_text("计划 1")
        await copy("复制本页文字")
        assert await copied()=="计划 1"
        await popup.get_by_role("button",name="上一页",exact=True).press("Enter")
        await expect(popup.locator(".slidePaper")).to_have_text("计划 2")
        number=popup.get_by_label("幻灯片页码")
        await expect(number).to_be_focused()
        if kind=="phone":
            await expect(page.locator("select:visible")).to_have_count(0)
            await number.click()
            await expect(page.get_by_role("radio",checked=True)).to_have_text("1 / 2")
            assert await page.evaluate("bridgeBack()")
            await expect(number).to_be_visible()
            await number.click()
            await page.get_by_role("radio",name="2 / 2").click()
            await expect(popup.locator(".slidePaper")).to_have_text("计划 1")
            await expect(number).to_have_text("2 / 2")
        await close.click()
        site=io.BytesIO()
        with zipfile.ZipFile(site,"w",zipfile.ZIP_DEFLATED) as out:
            out.writestr("图.png",PIXEL)
            out.writestr("摘要/index.html",REPORT)
            out.writestr("库存.xlsx",workbook.getvalue())
        await show("报告.zip",site.getvalue())
        member=popup.get_by_role("button",name="库存.xlsx")
        await member.click()
        await expect(popup.locator(".workbookTable tr")).to_have_text(["库存","21"])
        await expect(popup.get_by_role("button",name="压缩目录")).to_have_count(0)
        await popup.get_by_label("返回压缩包").click()
        await expect(member).to_be_focused()
        await popup.get_by_text("摘要",exact=True).click()
        await popup.get_by_text("index.html",exact=True).click()
        await check_picture(popup)
        await close.click()
        # Enter through the composer. A workbook is a local preview, even
        # when a draft and an uploadable attachment are already present.
        await page.locator("#text").fill("核对库存")
        await page.evaluate("addLocalFiles([new File(['draft'],'草稿.txt')])")
        workbook_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        async def paste_workbook(mixed):
            await page.evaluate("""([data,type,mixed])=>{
              const clipboardData=new DataTransfer();
              const bytes=Uint8Array.from(atob(data),c=>c.charCodeAt(0));
              clipboardData.items.add(new File([bytes],"库存.xlsx",{type}));
              if(mixed)clipboardData.items.add(new File(["other"],"其他.txt"));
              pasteMessage({currentTarget:$("text"),clipboardData,preventDefault(){}});
            }""",[base64.b64encode(workbook.getvalue()).decode(),workbook_type,mixed])
        await paste_workbook(True)
        await expect(page.locator("#dialogBody")).to_contain_text("请单独选择")
        await page.locator("#close").click()
        if page is app:
            await app.locator("#attach").click()
            await expect(app.locator("#dialogBody")).to_contain_text("XLSX")
            async with app.expect_file_chooser() as choice:
                await app.get_by_text("添加图片或文件",exact=True).click()
            await (await choice.value).set_files(dict(name="库存.xlsx",mimeType=workbook_type,buffer=workbook.getvalue()))
        else:await paste_workbook(False)
        await expect(popup).to_contain_text("未添加到消息")
        table=popup.locator(".workbookTable")
        await expect(table.locator("tr")).to_have_text(["库存","21"])
        await copy("复制表格")
        assert await copied()=="库存\n21"
        await popup.get_by_role("button",name="压缩目录",exact=True).click()
        await popup.get_by_text("xl",exact=True).click()
        await popup.get_by_text("media",exact=True).click()
        # Restoring a raw scroll offset loses the wrapped rows above the window.
        media=popup.locator(".archiveList")
        await media.evaluate("l=>l.scrollTop=l.scrollHeight/2")
        await expect(media.locator(".archiveRow").filter(has_text="图062")).to_be_attached()
        image_row=popup.locator(".archiveRow").filter(has_text="图120.png")
        inset="r=>r.getBoundingClientRect().top-r.closest('.archiveList').getBoundingClientRect().top"
        switch=popup.get_by_role("button",name="工作表",exact=True)
        async def switch_sheet(distance):
            await media.evaluate("(l,n)=>l.scrollTop=l.scrollHeight-l.clientHeight-n",distance)
            await expect(image_row).to_be_in_viewport()
            before=await image_row.evaluate(inset)
            await switch.press("Enter")
            await expect(table).to_be_visible()
            await page.keyboard.press("Enter")
            await expect(image_row).to_be_in_viewport()
            assert abs(await image_row.evaluate(inset)-before)<2
            await expect(switch).to_be_focused()
        await switch_sheet(300)
        viewport=page.viewport_size
        try:
            await page.set_viewport_size({"width":775,"height":286})
            # Leave only half of the bottom row visible.
            await switch_sheet(360)
        finally:
            await page.set_viewport_size(viewport)
        await close.click()
        await expect(page.locator("#text")).to_have_value("核对库存")
        await expect(page.locator("#attachments .chip")).to_have_count(1)
        await page.get_by_role("button",name="移除 草稿.txt",exact=True).click()
        await page.locator("#text").fill("")
        csv='标题,内容\n"含,逗号","双""引号"\n记录,"第一行\n第二行"\n""'
        await show("数据.csv",csv.encode())
        await expect(popup.locator("td")).to_have_text(["含,逗号",'双"引号',"记录","第一行\n第二行",""])
        await copy("复制原文")
        assert await copied()==csv
        await close.click()
        # Loading and decoding may take different numbers of frames on each platform.
        initial_top=await page.evaluate("""()=>new Promise(resolve=>{
          const c=document.createElement('canvas');c.width=640;c.height=320;
          c.getContext('2d').fillRect(0,0,300,210);
          c.toBlob(local=>{
            messageFiles.open({name:'例子.jpg',path:'例子.jpg',local});
            resolve($('fileClose').getBoundingClientRect().top);
          },'image/jpeg');
        })""")
        # The later copy wins in either order, including native image decoding.
        if page is pc:await delay_path()
        await image("复制图片")
        assert abs((await close.bounding_box())["y"]-initial_top)<1
        if page is pc:
            await deny_path()
            await expect(path_copy).to_be_enabled()
            assert await page.evaluate("(async()=>(await navigator.clipboard.read())[0].types.includes('image/png'))()")
        else:
            await hold_image("复制图片")
            await path_copy.click()
            await asyncio.wait_for(device.export_cancelled.wait(),5)
            await expect(popup.locator(".toast")).to_have_text("已复制相对路径")
            assert device.clip_image is None and not device.transfers and await copied()=="例子.jpg"
        frame=popup.locator(".fileCanvas")
        await frame.press("Enter")
        viewport=page.viewport_size
        rotated={"width":820,"height":360} if page is app else {"width":390,"height":760}
        for target in (rotated,viewport):
            await page.set_viewport_size(target)
            await page.wait_for_function("""width=>{
              const f=document.querySelector(".fileCanvas");
              return innerWidth===width&&f.scrollWidth>f.clientWidth&&
                Math.abs(2*f.scrollLeft+f.clientWidth-f.scrollWidth)<3&&
                Math.abs(2*f.scrollTop+f.clientHeight-f.scrollHeight)<3;
            }""",arg=target["width"])
        await frame.press("Space")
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
        await popup.get_by_role("button",name="跳转页码").click()
        await popup.get_by_role("textbox",name="页码").fill("2")
        # The keyboard can be dismissed while the jump is still unconfirmed.
        await popup.locator(".pdfPage").evaluate("n=>{n.scrollTop=n.scrollHeight;n.focus()}")
        await page.keyboard.press("PageDown")
        if page is app:assert await page.evaluate("window.bridgeBack()")
        else:await page.keyboard.press("Escape")
        await expect(popup.get_by_role("button",name="跳转页码")).to_be_focused()
        await expect(canvas).to_have_attribute("aria-label","PDF 第 1 页")
        await copy("复制本页文字")
        assert "Document 26" in await copied()
        zoom=popup.get_by_role("button",name="放大",exact=True)
        before=await zoom.bounding_box()
        await zoom.evaluate("""b=>b.addEventListener("click",()=>{
          const copy=$("previewTools").querySelector("button");
          b.copyReserved=copy.disabled&&copy.getClientRects().length>0;
        },{once:true})""")
        await zoom.click()
        assert await zoom.evaluate("b=>b.copyReserved")
        await expect(popup.locator(".pdfPage")).not_to_have_attribute("aria-busy","true")
        assert await zoom.bounding_box()==before
        await expect(canvas).to_have_css("display","block")
        await expect(popup.locator(".pdfBar")).to_contain_text("150%")
        await popup.get_by_role("button",name="下一页",exact=True).click()
        await expect(canvas).to_have_attribute("aria-label","PDF 第 2 页")
        # An image-only page can finish rendering with a blank canvas if a decoder failed.
        assert await canvas.evaluate("""c=>{
          const [r,g,b]=c.getContext("2d").getImageData(c.width*.2,c.height*.15,1,1).data;
          return g>r+50 && b>r+30;
        }""")
        if page is app:
            # Rotation must sharpen the same page, including the bitmap used by Copy.
            portrait=await canvas.evaluate("c=>c.width")
            await page.set_viewport_size(rotated)
            await page.wait_for_function("""width=>{
              const c=document.querySelector(".pdfPage canvas");
              return c?.width>width && c.width*c.height<=6000000;
            }""",arg=portrait)
            await expect(canvas).to_have_attribute("aria-label","PDF 第 2 页")
        await image("复制本页图片")
        if page is app:
            assert int.from_bytes(device.clip_image[16:20],"big")==await canvas.evaluate("c=>c.width")
            await page.set_viewport_size(viewport)
            await hold_image("复制本页图片")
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
            # Project PDFs have two rows of actions while the keyboard dismisses.
            await show("项目.pdf",pdf,project=True)
            await expect(canvas).to_be_visible()
            await expect(popup.get_by_role("button",name="引用路径")).to_be_visible()
            await device.check_sheet("#fileViewer")
            await close.click()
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
