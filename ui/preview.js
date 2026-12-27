"use strict";
// An opened snapshot owns all UI and workers. Renderers never read paths or call the host.
const filePreview=(()=>{
  const scripts=new Map();
  function load(name){
    if(!scripts.has(name)){
      scripts.set(name,new Promise((resolve,reject)=>{
        const script=el("script");
        script.src=name;
        script.onload=()=>{script.remove();resolve();};
        script.onerror=()=>{script.remove();scripts.delete(name);reject(Error("UNAVAILABLE"));};
        document.head.append(script);
      }));
    }
    return scripts.get(name);
  }
  function workerFor(source){
    const url=URL.createObjectURL(new Blob([source],{type:"text/javascript"}));
    // WebKit may resolve a blob URL asynchronously. Keep it until the worker stops.
    try{
      const worker=new Worker(url);
      return {worker,stop(){worker.terminate();URL.revokeObjectURL(url);}};
    }catch(e){URL.revokeObjectURL(url);throw e;}
  }

  // Only local parser code is executable. The document itself enters as a message.
  async function markdown(text,signal){
    await load("markdown-parser.js");
    if(signal.aborted)return;
    const {worker:parser,stop:shutdown}=workerFor(window.bridgeMarkdownParser+
      "\nself.onmessage=e=>{try{self.postMessage(marked.lexer(e.data))}catch{self.postMessage(null)}}");
    let timer;
    const tokens=await new Promise((resolve,reject)=>{
      const stop=()=>reject(Error("MARKDOWN"));
      signal.addEventListener("abort",stop,{once:true});
      parser.onmessage=e=>e.data?resolve(e.data):stop();
      parser.onerror=stop;
      timer=setTimeout(stop,4000);
      parser.postMessage(text);
    }).finally(()=>{clearTimeout(timer);shutdown();});
    if(signal.aborted)return;
    const root=el("article",null,"fileMarkdown filePreview");
    // Build an allowlisted tree, including literal HTML. Do not follow remote images
    // or turn relative addresses inside a document into project file requests.
    let remaining=16000;
    function render(parent,list,depth=0,loose=false){
      if(depth>40)throw Error("DEPTH");
      for(const item of list){
        if(--remaining<0)throw Error("COMPLEX");
        const nest=(tag,tokens=item.tokens)=>{
          const node=el(tag);
          parent.append(node);
          render(node,tokens||[],depth+1,tag==="li"&&item.loose);
          return node;
        };
        switch(item.type){
          case "space":case "def":break;
          case "paragraph":nest("p");break;
          case "blockquote":case "em":case "strong":case "del":case "br":case "hr":
            nest(item.type);break;
          case "heading":nest("h"+item.depth);break;
          case "code":{
            const pre=el("pre");
            pre.append(el("code",item.text));parent.append(pre);break;
          }
          case "codespan":parent.append(el("code",item.text));break;
          case "list":{
            const list=nest(item.ordered?"ol":"ul",item.items);
            if(item.ordered)list.start=item.start;
            break;
          }
          case "list_item":{
            const li=nest("li");
            if(item.task){
              const start=li.firstChild?.tagName==="P"?li.firstChild:li;
              start.prepend(item.checked?"☑ ":"☐ ");
            }
            break;
          }
          case "table":{
            const wrap=el("div",null,"markdownTable"),table=el("table");
            for(const [i,row] of [item.header,...item.rows].entries()){
              const tr=table.insertRow();
              for(const cell of row){
                if(--remaining<0)throw Error("COMPLEX");
                const td=el(i?"td":"th");
                if(cell.align)td.style.textAlign=cell.align;
                render(td,cell.tokens,depth+1);tr.append(td);
              }
            }
            wrap.append(table);parent.append(wrap);break;
          }
          case "link":case "image":{
            const label=nest("span");
            if(item.type==="image")label.prepend("▧ ");
            if(label.textContent!==item.href)label.append(el("small"," ("+item.href+")"));
            break;
          }
          case "text":
            if(!item.tokens)parent.append(item.text);
            else if(loose)nest("p");
            else render(parent,item.tokens,depth+1);
            break;
          default:parent.append(item.text??item.raw??"");
        }
      }
    }
    render(root,tokens);
    // Let keyboard users reach nested scrollers without tabbing through every short example.
    const blocks=root.querySelectorAll("pre,.markdownTable");
    if(blocks.length){
      const observer=new ResizeObserver(entries=>{
        for(const {target} of entries)
          target.tabIndex=target.scrollWidth>target.clientWidth||target.scrollHeight>target.clientHeight?0:-1;
      });
      for(const block of blocks){
        block.setAttribute("role","group");
        block.setAttribute("aria-label",block.tagName==="PRE"?"代码块":"表格");
        observer.observe(block);
      }
      signal.addEventListener("abort",()=>observer.disconnect(),{once:true});
    }
    return root;
  }

  // Delimited values stay literal, including formula-like cells. Cap DOM size and
  // keep the complete source available even when a table is too large or malformed.
  function tableView(text,delimiter){
    const wrap=el("div",null,"fileTable markdownTable filePreview"),table=el("table");
    let row,field="",quoted=false,closed=false,cells=0;
    for(let i=0;i<=text.length;i++){
      const c=text[i];
      if(quoted){
        if(c===undefined)throw Error("QUOTE");
        if(c==='"'){
          if(text[i+1]==='"'){field+=c;i++;}
          else{quoted=false;closed=true;}
        }else field+=c;
      }else if(c===delimiter||c==="\n"||c==="\r"||c===undefined){
        if(c===undefined&&!row&&!field&&!closed)break;
        if(++cells>12000)throw Error("COMPLEX");
        row??=table.insertRow();
        // rowIndex walks earlier rows. We only need to recognize the header.
        const header=!row.previousSibling;
        if(header&&/[\r\n]/.test(field))wrap.classList.add("multilineHeader");
        row.append(el(header?"th":"td",field));
        field="";closed=false;
        if(c!==delimiter)row=null;
        if(c==="\r"&&text[i+1]==="\n")i++;
      }else if(closed)throw Error("QUOTE");
      else if(!field&&c==='"')quoted=true;
      else field+=c;
    }
    wrap.append(table);return wrap;
  }

  const png=canvas=>new Promise((resolve,reject)=>{
    canvas.toBlob(blob=>blob?resolve(blob):reject(Error("IMAGE")),"image/png");
  });
  async function raster(img){
    await img.decode();
    const {naturalWidth:w,naturalHeight:h}=img;
    if(!w||!h||w*h>16777216)throw Error("IMAGE_SIZE");
    const canvas=el("canvas");
    canvas.width=w;canvas.height=h;
    canvas.getContext("2d").drawImage(img,0,0);
    return png(canvas);
  }

  // This factory is the only source for non-embedded fonts and character maps.
  class PdfAssets{
    async fetch({kind,filename}){
      if(kind!=="cMapUrl"&&kind!=="standardFontDataUrl")throw Error("ASSET");
      await load("pdf-fonts.js");
      const encoded=window.bridgePdfFonts[filename];
      if(typeof encoded!=="string")throw Error("FONT");
      return Uint8Array.from(atob(encoded),c=>c.charCodeAt(0));
    }
  }
  async function pdf(view,blob,signal,copy){
    const frame=el("div",null,"pdfPage"),bar=el("div",null,"pdfBar");
    const note=el("div","正在打开 PDF…","previewNote");
    note.setAttribute("role","status");
    view.append(bar,frame);frame.append(note);
    let doc,thread,worker,loading,rendering,page,index=1,zoom=1,timeout,failed=false;
    const live=()=>!signal.aborted&&!failed;
    function dispose(){
      clearTimeout(timeout);
      rendering?.cancel();
      const stop=()=>{worker?.destroy();thread?.stop();};
      if(!loading)return stop();
      const deadline=setTimeout(stop,1000);
      loading.destroy().catch(()=>{}).finally(()=>{clearTimeout(deadline);stop();});
    }
    function failure(reason){
      if(!live())return;
      failed=true;dispose();copy();bar.hidden=true;
      note.textContent=reason?.name==="PasswordException"?"此 PDF 需要密码，请下载后打开。":
        "无法预览此 PDF，请下载后用系统应用打开。";
      frame.replaceChildren(note);
    }
    function limit(){
      clearTimeout(timeout);
      timeout=setTimeout(failure,30000);
    }
    signal.addEventListener("abort",dispose,{once:true});
    limit();
    try{
      await load("pdf-reader.js");
      if(!live())return;
      thread=workerFor(window.bridgePdfWorker);
      const port=thread.worker;
      port.onerror=failure;
      const lib=window.pdfjsLib;
      worker=new lib.PDFWorker({port});
      const data=await blob.arrayBuffer();
      if(!live())return;
      loading=lib.getDocument({data,worker,BinaryDataFactory:PdfAssets,useWorkerFetch:false,
        useWasm:false,enableXfa:false,disableWorkerRendering:true,maxImageSize:24000000,
        canvasMaxAreaInBytes:33554432,verbosity:0});
      doc=await loading.promise;
      if(!live())return;
      const control=(label,glyph,change)=>{
        const b=button(glyph,"quiet",()=>{change();draw();});
        b.title=label;b.setAttribute("aria-label",label);return b;
      };
      const prev=control("上一页","‹",()=>index--),next=control("下一页","›",()=>index++);
      const minus=control("缩小","−",()=>zoom-=.5),plus=control("放大","+",()=>zoom+=.5);
      const count=el("span"),ratio=el("span");
      count.setAttribute("aria-live","polite");
      bar.append(prev,count,next,el("i"),minus,ratio,plus);
      async function draw(){
        if(!live())return;
        limit();copy();
        for(const b of [prev,next,minus,plus])b.disabled=true;
        count.textContent=index+" / "+doc.numPages;
        ratio.textContent=Math.round(zoom*100)+"%";
        frame.setAttribute("aria-busy","true");
        try{
          if(page?.pageNumber!==index){
            page?.cleanup();
            page=await doc.getPage(index);
          }
          if(!live())return;
          const base=page.getViewport({scale:1});
          const width=Math.max(240,frame.clientWidth)*zoom;
          const scale=Math.min(width*Math.min(3,Math.max(2,devicePixelRatio))/base.width,
            Math.sqrt(6000000/(base.width*base.height)),8192/Math.max(base.width,base.height));
          const viewport=page.getViewport({scale});
          if(!(scale>0)||!Number.isFinite(scale))throw Error("BOX");
          const canvas=el("canvas");
          canvas.width=Math.ceil(viewport.width);canvas.height=Math.ceil(viewport.height);
          canvas.style.width=zoom*100+"%";
          canvas.setAttribute("aria-label","PDF 第 "+index+" 页");
          rendering=page.render({canvas,viewport,annotationMode:lib.AnnotationMode.DISABLE});
          const [content]=await Promise.all([page.getTextContent().catch(()=>null),rendering.promise]);
          if(!live())return;
          rendering=null;clearTimeout(timeout);
          const text=content?.items.map(t=>(t.str||"")+(t.hasEOL?"\n":"")).join("").trim();
          frame.replaceChildren(canvas);frame.scrollTop=frame.scrollLeft=0;
          frame.removeAttribute("aria-busy");
          if(text)copy("复制本页文字",()=>text);
          else copy("复制本页图片",()=>png(canvas),true);
          prev.disabled=index<=1;next.disabled=index>=doc.numPages;
          minus.disabled=zoom<=1;plus.disabled=zoom>=3;
        }catch(e){failure(e);}
      }
      await draw();
    }catch(e){failure(e);}
  }

  function mount({view,blob,name,line,text,mime,source,picture,sendImage,live,report}){
    const controller=new AbortController(),signal=controller.signal;
    const tools=$("previewTools"),viewer=$("fileViewer");
    let read,isImage,attempt,toast,timer,clearError;
    // The fallback selection must belong to one click. The toolbar itself
    // survives closing and reopening the viewer on a different file.
    const cancel=()=>attempt?.remove();
    document.addEventListener("visibilitychange",()=>{if(document.hidden)cancel();},{signal});
    window.addEventListener("pagehide",cancel,{signal});
    function reset(){
      cancel();clearTimeout(timer);toast?.remove();clearError?.();clearError=null;
      copyButton.replaceChildren(icon("copy"));
    }
    const copyButton=button("","quiet",async()=>{
      if(!read||!live()||document.hidden)return;
      reset();
      const original=read,host=attempt=el("span");
      host.style.display="contents";
      tools.append(host);
      const valid=()=>live()&&original===read&&host.isConnected&&!document.hidden;
      const image=async()=>{
        const data=await original();
        if(!valid())throw Error("CANCELLED");
        return data;
      };
      copyButton.setAttribute("aria-busy","true");
      const progress=setTimeout(()=>{
        if(valid())copyButton.replaceChildren(el("span","复制中","copyProgress"));
      },450);
      try{
        if(!isImage)await copyText(original(),host);
        else if(mobile)await sendImage(await image(),valid);
        else{
          // WebKit requires starting write() in the original click, before conversion.
          if(!navigator.clipboard?.write||!window.ClipboardItem)throw Error("COPY_FAILED");
          const data=image();
          data.catch(()=>{}); // A denied write may never consume the conversion promise.
          await navigator.clipboard.write([new ClipboardItem({"image/png":data})]);
        }
        if(!valid())throw Error("CANCELLED");
        copyButton.replaceChildren(icon("check"));
        toast=flash("已复制",viewer);
        timer=setTimeout(()=>copyButton.replaceChildren(icon("copy")),1400);
      }catch(e){
        if(live()&&original===read){
          copyButton.replaceChildren(icon("copy"));
          clearError=report(!valid()||e.message==="CANCELLED"?"复制已取消。":
            e.message==="BUSY"?"请等待上一次传输完成后再复制。":
            e.message==="IMAGE_SIZE"?"图片过大，请下载原件。":"复制失败，请检查剪贴板权限或保存原件。");
        }
      }finally{
        clearTimeout(progress);host.remove();attempt=null;
        copyButton.removeAttribute("aria-busy");
      }
    },{keepFocus:true});
    function copy(label,get,image=false){
      reset();read=get;isImage=image;
      if(!get&&document.activeElement===copyButton)$("fileClose").focus({preventScroll:true});
      copyButton.hidden=!get;
      copyButton.title=label||"";
      copyButton.setAttribute("aria-label",label||"复制");
    }
    copy();tools.append(copyButton);
    if(mime==="application/pdf"){
      view.classList.add("pdfView");
      pdf(view,blob,signal,copy);
    }else if(text!==undefined){
      const md=/\.(md|mdown|markdown|mkd)$/i.test(name),sheet=/\.[ct]sv$/i.test(name);
      const raw=source();
      if(text){
        raw.tabIndex=0;raw.setAttribute("role","region");raw.setAttribute("aria-label","文件原文");
      }
      if(text&&(md||sheet)){
        const toggle=button("","quiet previewToggle",()=>switchMode(!rendered),{keepFocus:true});
        toggle.setAttribute("aria-controls","fileBody");tools.prepend(toggle);
        // Detaching a scroller resets its offsets in both WebKit and Chromium.
        const positions=new Map();
        let formatted,rendered=false;
        async function switchMode(preview){
          if(preview&&!formatted){
            toggle.setAttribute("aria-disabled","true");
            try{
              formatted=md?await markdown(text,signal):tableView(text,/\.tsv$/i.test(name)?"\t":",");
              if(!live())return;
              formatted.tabIndex=0;
              if(sheet)formatted.setAttribute("role","region");
              formatted.setAttribute("aria-label",sheet?"表格预览":"Markdown 预览");
            }catch{
              if(!live())return;
              if(document.activeElement===toggle)raw.focus({preventScroll:true});
              toggle.hidden=true;
              report("此文件无法排版，已显示原文。");preview=false;
            }finally{toggle.removeAttribute("aria-disabled");}
          }
          const previous=view.firstElementChild,next=preview?formatted:raw;
          if(previous===next)return;
          if(previous)positions.set(previous,{top:previous.scrollTop,left:previous.scrollLeft});
          rendered=preview;
          view.replaceChildren(next);
          toggle.textContent=preview?"源码":"预览";
          if(preview&&md&&formatted.textContent.trim())copy("复制正文",()=>formatted.innerText);
          else copy("复制原文",()=>text);
          if(positions.has(next))next.scrollTo(positions.get(next));
        }
        switchMode(false);
        if(!line)switchMode(true);
      }else{
        view.append(raw);
        if(text)copy("复制全文",()=>text);
      }
    }else if(mime.startsWith("image/")){
      const frame=picture(),img=frame.querySelector("img");
      img.addEventListener("load",()=>{
        if(live())copy("复制图片",()=>raster(img),true);
      },{once:true});
      view.append(frame);
    }else view.append(el("p","此文件可下载后用系统应用打开。","unavailable"));
    return ()=>{
      controller.abort();reset();tools.replaceChildren();
    };
  }
  return {mount};
})();
