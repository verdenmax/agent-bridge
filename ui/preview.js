"use strict";
// An opened snapshot owns all UI and workers. Renderers never read paths or call the host.
const filePreview=(()=>{
  const fileLimit=64*1024*1024,textLimit=16*1024*1024,cardLimit=2*1024*1024;
  const saveLabel=()=>mobile?"保存到设备":"下载";
  const scripts=new Map(),retries=new Map();
  function load(name,signal){
    // An inline card and the full viewer can wait on the same local parser.
    // Cancelling either one must not interrupt the other.
    if(signal.aborted)return Promise.reject(Error("CANCELLED"));
    if(!scripts.has(name)){
      const script=el("script"),retry=retries.get(name)||0;
      const job={waiting:new Set(),cancel:()=>finish(false)},timer=setTimeout(job.cancel,15000);
      scripts.set(name,job);
      function finish(ok){
        clearTimeout(timer);
        script.onload=script.onerror=null;
        script.remove();
        if(ok)job.ready=true;
        else{scripts.delete(name);retries.set(name,retry+1);}
        for(const done of job.waiting)done(ok);
        job.waiting.clear();
      }
      // A loopback browser may otherwise join the stalled request. Native
      // asset handlers require the exact bundled filename.
      script.src=retry&&location.protocol==="http:"?name+"?retry="+retry:name;
      script.onload=()=>finish(true);
      script.onerror=job.cancel;
      document.head.append(script);
    }
    const job=scripts.get(name);
    if(job.ready)return Promise.resolve();
    return new Promise((resolve,reject)=>{
      function abort(){
        job.waiting.delete(done);
        reject(Error("CANCELLED"));
        if(!job.waiting.size)job.cancel();
      }
      function done(ok){
        signal.removeEventListener("abort",abort);
        if(ok)resolve();else reject(Error("UNAVAILABLE"));
      }
      job.waiting.add(done);
      signal.addEventListener("abort",abort,{once:true});
    });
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
  async function markdown(text,signal,brief=false){
    await load("markdown-parser.js",signal);
    if(signal.aborted)return;
    const {worker:parser,stop:shutdown}=workerFor(window.bridgeMarkdownParser+
      "\nself.onmessage=e=>{try{self.postMessage(marked.lexer(e.data))}catch{self.postMessage(null)}}");
    let timer,stop;
    const tokens=await new Promise((resolve,reject)=>{
      stop=()=>reject(Error("MARKDOWN"));
      signal.addEventListener("abort",stop,{once:true});
      parser.onmessage=e=>e.data?resolve(e.data):stop();
      parser.onerror=stop;
      timer=setTimeout(stop,4000);
      parser.postMessage(text);
    }).finally(()=>{signal.removeEventListener("abort",stop);clearTimeout(timer);shutdown();});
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
          case "br":parent.append(brief?" ":el("br"));break;
          case "blockquote":case "em":case "strong":case "del":case "hr":
            nest(item.type);break;
          case "heading":nest("h"+item.depth);break;
          case "code":{
            const pre=el("pre");
            pre.append(el("code",item.text));parent.append(pre);break;
          }
          case "codespan":parent.append(el("code",item.text));break;
          case "list":{
            if(brief&&parent.localName==="li")break;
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
            for(const [i,row] of [item.header,...(brief?item.rows.slice(0,2):item.rows)].entries()){
              const tr=table.insertRow();
              for(const cell of brief?row.slice(0,3):row){
                if(--remaining<0)throw Error("COMPLEX");
                const td=el(i?"td":"th");
                if(cell.align)td.style.textAlign=cell.align;
                render(td,cell.tokens,depth+1);tr.append(td);
              }
            }
            wrap.append(table);parent.append(wrap);break;
          }
          case "link":case "image":{
            if(brief&&item.type==="image")break;
            const label=nest("span");
            if(item.type==="image")label.prepend("▧ ");
            if(!brief&&label.textContent!==item.href)label.append(el("small"," ("+item.href+")"));
            break;
          }
          case "text":
            if(!item.tokens)parent.append(item.text);
            else if(loose)nest("p");
            else render(parent,item.tokens,depth+1);
            break;
          default:if(!brief||item.type!=="html")parent.append(item.text??item.raw??"");
        }
      }
    }
    // Whitespace and comments between badges should not use the card's block budget.
    render(root,brief?tokens.filter(t=>!["space","def","html"].includes(t.type)).slice(0,12):tokens);
    if(brief)return root;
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

  function tableRows(rows,brief){
    const wrap=el(brief?"span":"div",null,brief?"fileExcerpt excerptTable":"fileTable markdownTable filePreview");
    const table=el("table");
    for(const [i,fields] of rows.entries()){
      const row=table.insertRow();
      for(const field of fields){
        if(!i&&/[\r\n]/.test(field))wrap.classList.add("multilineHeader");
        row.append(el(i?"td":"th",brief?truncate(field,80):field));
      }
    }
    wrap.append(table);return wrap;
  }
  function tableExcerpt(rows,detail){
    return rows.length?{kind:"table",node:tableRows(rows,true),detail}:null;
  }
  // Explicit multi-line headers already scroll with the table. Wrapping
  // or a shorter viewport can also make a sticky first row hide the data.
  function fitTableHeader(table,signal){
    const first=table.querySelector("tr");
    if(!first||table.classList.contains("multilineHeader"))return;
    const resize=new ResizeObserver(()=>{
      if(table.clientHeight)table.classList.toggle("multilineHeader",first.offsetHeight*2>table.clientHeight);
    });
    resize.observe(table);resize.observe(first);
    signal.addEventListener("abort",()=>resize.disconnect(),{once:true});
  }
  // Flattening a revision such as <del>210</del>180 to "210180" changes
  // its meaning. Keep deletion marks in excerpts and plain-text copies.
  function markDeletions(root){
    const marks=[];
    const edits=[...root.querySelectorAll("del,s")].filter(edit=>root.isConnected?
      edit.getClientRects().length&&edit.innerText.trim():edit.textContent.trim());
    for(const edit of edits){
      const left=document.createTextNode("~~"),right=document.createTextNode("~~");
      edit.prepend(left);edit.append(right);
      marks.push(left,right);
    }
    return ()=>{for(const mark of marks)mark.remove();};
  }
  async function markdownExcerpt(text,signal){
    // Skip complete front matter only in the card. A leading horizontal
    // rule or an unfinished block is not enough to discard the first section.
    const front=text.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/);
    if(front&&/^[^\s#:-][^:\r\n]*:(?:[ \t]|$)/m.test(front[1]))text=text.slice(front[0].length);
    const doc=await markdown(text,signal,true);
    if(signal.aborted)return null;
    markDeletions(doc);
    const labels=Array.from(doc.querySelectorAll("h1,h2,h3,h4,h5,h6"),h=>h.textContent.trim()).filter(Boolean);
    const [title,...sections]=labels;
    const body=Array.from(doc.querySelectorAll("p,li,pre")).find(p=>p.textContent.trim());
    const table=doc.querySelector("table");
    if(!body&&table){
      const rows=Array.from(table.rows,row=>Array.from(row.cells,cell=>cell.textContent));
      return tableExcerpt(rows,title&&truncate(title,32));
    }
    return paragraph("markdown",title,body?.textContent||sections.join(" · "));
  }
  // Delimited values stay literal, including formula-like cells. Cap DOM size and
  // keep the complete source available even when a table is too large or malformed.
  function tableView(text,delimiter,brief=false,partial=false){
    const rows=[];
    let row=[],field="",quoted=false,closed=false,cells=0,count=0;
    for(let i=0;i<=text.length;i++){
      const c=text[i];
      if(partial&&c===undefined)break; // Do not show a truncated last record.
      if(quoted){
        if(c===undefined)throw Error("QUOTE");
        if(c==='"'){
          if(text[i+1]==='"'){field+=c;i++;}
          else{quoted=false;closed=true;}
        }else field+=c;
      }else if(c===delimiter||c==="\n"||c==="\r"||c===undefined){
        if(c===undefined&&!row.length&&!field&&!closed)break;
        if(++cells>12000){
          if(brief)return tableExcerpt(rows);
          throw Error("COMPLEX");
        }
        if(!brief||row.length<3)row.push(field);
        field="";closed=false;
        if(c!==delimiter){
          if(!brief||count<3)rows.push(row);
          count++;row=[];
        }
        if(c==="\r"&&text[i+1]==="\n")i++;
      }else if(closed)throw Error("QUOTE");
      else if(!field&&c==='"')quoted=true;
      else field+=c;
    }
    return brief?tableExcerpt(rows,!partial&&count>1?(count-1)+" 行":undefined):tableRows(rows,false);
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

  // Thumbnail and reader own separate workers. Only their local parser assets are shared.
  function pdfSource(blob,signal,live,failure,brief=false){
    let thread,worker,loading;
    function close(){
      const stop=()=>{worker?.destroy();thread?.stop();worker=thread=null;};
      if(!loading)return stop();
      const deadline=setTimeout(stop,1000);
      loading.destroy().catch(()=>{}).finally(()=>{clearTimeout(deadline);stop();});
    }
    // PDF.js can silently drop text when a requested local font or CMap is missing.
    class PdfAssets{
      async fetch({kind,filename}){
        if(!live()||kind!=="cMapUrl"&&kind!=="standardFontDataUrl")throw Error("ASSET");
        try{
          await load("pdf-fonts.js",signal);
          const encoded=window.bridgePdfFonts?.[filename];
          if(typeof encoded!=="string")throw Error("FONT");
          return Uint8Array.from(atob(encoded),c=>c.charCodeAt(0));
        }catch(e){
          failure(Error("UNAVAILABLE"));
          throw e;
        }
      }
    }
    async function open(){
      await load("pdf-reader.js",signal);
      if(!live())return;
      thread=workerFor(window.bridgePdfWorker);
      const port=thread.worker;
      port.onerror=failure;
      // PDF.js can resolve render() even after a stream error or a failed
      // image decode. Reject the incomplete page before it can be copied.
      port.addEventListener("message",event=>{
        const {stream,reason,action,data:args}=event.data;
        if(stream&&reason)failure(reason);
        if((action==="obj"||action==="commonobj")&&args.at(-2)==="Image"&&args.at(-1)===null)failure();
      });
      const lib=window.pdfjsLib;
      worker=new lib.PDFWorker({port});
      const data=await blob.arrayBuffer();
      if(!live())return;
      // WebKit can transfer a transparent bitmap for a large scan. Where
      // worker resizing is unreliable, bound the unscaled RGBA buffer instead.
      const offscreen=typeof OffscreenCanvas!=="undefined"&&typeof ImageDecoder!=="undefined";
      const canvasMaxAreaInBytes=brief?16777216:33554432;
      loading=lib.getDocument({data,worker,BinaryDataFactory:PdfAssets,useWorkerFetch:false,
        useWasm:false,enableXfa:false,disableWorkerRendering:true,stopAtErrors:true,
        isOffscreenCanvasSupported:offscreen,canvasMaxAreaInBytes,
        maxImageSize:offscreen&&!brief?24000000:canvasMaxAreaInBytes/4,verbosity:0});
      return loading.promise;
    }
    return {open,close};
  }

  async function pdf(view,blob,signal,copy,openHint,preview){
    const frame=el("div",null,"pdfPage"),bar=el("div",null,"pdfBar");
    const note=el("div","正在打开 PDF…","previewNote");
    frame.tabIndex=0;frame.setAttribute("role","region");frame.setAttribute("aria-label","PDF 页面");
    note.setAttribute("role","status");
    view.append(bar,frame);frame.append(note);
    let doc,rendering,page,resize,index=1,zoom=1,timeout,resizeTimer,failed=false;
    const live=()=>!signal.aborted&&!failed;
    const source=pdfSource(blob,signal,live,failure);
    function dispose(){
      signal.removeEventListener("abort",dispose);
      preview.cancelEdit=null;
      resize?.disconnect();frame.onscroll=frame.onkeydown=null;
      clearTimeout(timeout);clearTimeout(resizeTimer);
      rendering?.cancel();
      source.close();
    }
    function failure(reason){
      if(!live())return;
      failed=true;dispose();copy();bar.hidden=true;bar.replaceChildren();
      const issue=reason?.name==="PasswordException"?"此 PDF 需要密码。":
        reason?.message==="UNAVAILABLE"?"PDF 预览资源加载失败，可重新打开文件再试。":
        "无法预览此 PDF。";
      note.textContent=issue+openHint;
      frame.removeAttribute("aria-busy");frame.replaceChildren(note);
    }
    function beginRender(){
      // Keep the title and toolbar stable while the worker prepares each page.
      copy("复制本页");
      clearTimeout(timeout);
      timeout=setTimeout(failure,30000);
    }
    signal.addEventListener("abort",dispose,{once:true});
    beginRender();
    try{
      doc=await source.open();
      const lib=window.pdfjsLib;
      if(!live())return;
      const control=(label,glyph,change)=>{
        const b=button(glyph,"quiet",()=>{change();draw();});
        b.title=label;b.setAttribute("aria-label",label);return b;
      };
      const prev=control("上一页","‹",()=>index--),next=control("下一页","›",()=>index++);
      const minus=control("缩小","−",()=>zoom-=.5),plus=control("放大","+",()=>zoom+=.5);
      const count=button("","pdfCount",editPage),ratio=el("span");
      const controls=[prev,next,minus,plus,count];
      const toolbar=[prev,count,next,el("i"),minus,ratio,plus];
      count.setAttribute("aria-live","polite");
      if(doc.numPages>1)count.title="跳转页码";
      bar.append(...toolbar);
      function editPage(){
        const editor=el("div",null,"pdfJump"),field=el("input");
        field.inputMode="numeric";field.enterKeyHint="go";field.autocomplete="off";
        field.setAttribute("aria-label","页码");field.value=index;
        const target=()=>{
          const value=field.value.normalize("NFKC").trim(),n=Number(value);
          return /^\d+$/.test(value)&&n>=1&&n<=doc.numPages?n:0;
        };
        // Losing the software keyboard or tapping outside does not submit a page.
        function finish(number){
          if(!number||!live()||!editor.isConnected)return;
          preview.cancelEdit=null;
          bar.replaceChildren(...toolbar);
          count.focus({preventScroll:true});
          if(number!==index){index=number;draw();}
        }
        const go=button("跳转","primary",()=>finish(target()));
        preview.cancelEdit=()=>finish(index);
        const cancel=button("取消","",preview.cancelEdit);
        field.oninput=()=>{
          go.disabled=!target();
          field.setAttribute("aria-invalid",go.disabled);
        };
        editor.onkeydown=e=>{
          if(consumedKey(e))return;
          if(e.key==="Enter"&&e.target===field){e.preventDefault();go.click();}
        };
        editor.append(field,el("span","/ "+doc.numPages),go,cancel);
        bar.replaceChildren(editor);
        field.focus({preventScroll:true});field.select();
      }
      frame.onkeydown=e=>{
        if(preview.cancelEdit||e.altKey||e.metaKey||e.ctrlKey||e.shiftKey||consumedKey(e))return;
        if(e.key==="PageDown"&&frame.scrollTop+frame.clientHeight>=frame.scrollHeight-1){
          e.preventDefault();next.click();
        }else if(e.key==="PageUp"&&frame.scrollTop<=1){
          e.preventDefault();prev.click();
        }
      };
      let text,anchor;
      function position(pin){
        function fraction(offset,size,total){
          if(pin&&offset<=0)return 0;
          if(pin&&offset+size>=total-1)return 1;
          return (offset+size/2)/total;
        }
        const {clientWidth:w,clientHeight:h}=frame;
        return {w,h,x:fraction(frame.scrollLeft,w,frame.scrollWidth),y:fraction(frame.scrollTop,h,frame.scrollHeight)};
      }
      function place({x=0,y=0}={}){
        frame.scrollLeft=Math.round(x*frame.scrollWidth-frame.clientWidth/2);
        frame.scrollTop=Math.round(y*frame.scrollHeight-frame.clientHeight/2);
        anchor=position(true);
      }
      // Rotation may clamp scroll offsets before ResizeObserver runs. Keep
      // the old reading position until the new viewport has settled.
      const resized=()=>anchor.w!==frame.clientWidth||anchor.h!==frame.clientHeight;
      frame.onscroll=()=>{if(anchor&&!resized())anchor=position(true);};
      // Keep the readable page and its controls live while a wider viewport
      // settles. A turn or zoom always takes priority over this repaint.
      function queueRepaint(){
        clearTimeout(resizeTimer);
        resizeTimer=setTimeout(()=>{
          if(live()&&!rendering&&!frame.hasAttribute("aria-busy"))paint(true);
        },160);
      }
      resize=new ResizeObserver(()=>{
        if(anchor&&resized()&&frame.clientWidth&&frame.clientHeight){
          if(frame.clientWidth>anchor.w)queueRepaint();
          place(anchor);
        }
      });
      resize.observe(frame);
      function draw(){
        if(!live())return;
        clearTimeout(resizeTimer);
        rendering?.cancel();rendering=null;
        beginRender();
        // Keep keyboard focus on the active control while the worker paints.
        for(const b of controls)b.setAttribute("aria-disabled","true");
        // Figure spaces keep the controls still when the page number gains a digit.
        count.textContent=String(index).padStart(String(doc.numPages).length,"\u2007")+" / "+doc.numPages;
        count.setAttribute("aria-label",doc.numPages>1?"跳转页码，当前第 "+index+" 页，共 "+doc.numPages+" 页":"共 1 页");
        ratio.textContent=Math.round(zoom*100)+"%";
        frame.setAttribute("aria-busy","true");
        return paint(false);
      }
      async function paint(repaint){
        let task;
        try{
          const same=page?.pageNumber===index;
          if(!same){
            page?.cleanup();
            page=await doc.getPage(index);
          }
          if(!live())return;
          const base=page.getViewport({scale:1});
          const width=Math.max(240,frame.clientWidth)*zoom;
          const scale=Math.min(width*Math.min(3,Math.max(2,devicePixelRatio))/base.width,
            Math.sqrt(6000000/(base.width*base.height)),8192/Math.max(base.width,base.height));
          if(!(scale>0)||!Number.isFinite(scale))throw Error("BOX");
          // Fit the whole page inside the integer pixel budget. At the limit,
          // another zoom changes only the display size of the same bitmap.
          const w=Math.max(1,Math.floor(base.width*scale)),h=Math.max(1,Math.floor(base.height*scale));
          let canvas=same&&frame.querySelector("canvas");
          if(repaint&&(!canvas||canvas.width>=w))return;
          if(!canvas||canvas.width!==w||canvas.height!==h){
            const viewport=page.getViewport({scale:Math.min(w/base.width,h/base.height)});
            canvas=el("canvas");canvas.width=w;canvas.height=h;
            canvas.setAttribute("aria-label","PDF 第 "+index+" 页");
            task=rendering=page.render({canvas,viewport,annotationMode:lib.AnnotationMode.DISABLE});
            if(repaint)timeout=setTimeout(()=>task.cancel(),30000);
            const [content]=await Promise.all([same?null:page.getTextContent().catch(()=>null),task.promise]);
            if(!live()||rendering!==task)return;
            rendering=null;
            if(!same)text=content?.items.map(t=>(t.str||"")+(t.hasEOL?"\n":"")).join("").trim();
            if(text)canvas.setAttribute("aria-description",text);
          }
          clearTimeout(timeout);
          // A second rotation can clamp the scroll offsets before its observer runs.
          const center=repaint&&resized()?anchor:same?position(repaint):undefined;
          canvas.style.width=zoom*100+"%";
          if(canvas.parentNode!==frame)frame.replaceChildren(canvas);
          place(center);
          // The frame may have grown while the worker painted this page.
          if(frame.clientWidth*zoom>width)queueRepaint();
          if(repaint)return;
          frame.removeAttribute("aria-busy");
          if(text)copy("复制本页文字",()=>text);
          else copy("复制本页图片",()=>png(frame.querySelector("canvas")),true);
          const disabled=[index<=1,index>=doc.numPages,zoom<=1,zoom>=3,doc.numPages<=1];
          for(const [i,b] of controls.entries()){
            if(disabled[i]&&document.activeElement===b)frame.focus({preventScroll:true});
            b.disabled=disabled[i];b.removeAttribute("aria-disabled");
          }
        }catch(e){
          if(!repaint)failure(e);
          // A failed upgrade leaves the already rendered page usable.
          else if(task===rendering){clearTimeout(timeout);rendering=null;}
        }
      }
      await draw();
    }catch(e){failure(e);}
  }

  // Decode at most a visible prefix. The bytes are supplied by the caller using
  // the same authorization and snapshot checks as an explicit file open.
  const truncate=(text,n)=>text.length>n?text.slice(0,n).replace(/[\ud800-\udbff]$/,"")+"…":text;
  function paragraph(kind,title,body){
    const clean=s=>(s||"").replace(/\s+/g," ").trim();
    const heading=clean(title),content=clean(body);
    if(!heading&&!content)return null;
    const node=el("span",null,"fileExcerpt excerpt"+kind[0].toUpperCase()+kind.slice(1));
    if(heading)node.append(el("b",truncate(heading,96)));
    if(content)node.append(el("span",truncate(content,240)));
    return {kind,node};
  }

  function htmlExcerpt(text){
    // Measure only our sanitized tree. A detached node's innerText would
    // include display:none descendants and ignore the document's styles.
    const {reader,attached}=htmlPreview.render(text);
    reader.inert=true;
    Object.assign(reader.style,{position:"fixed",left:"0",top:"0",width:"540px",height:"1px",
      overflow:"hidden",opacity:"0",pointerEvents:"none",contain:"strict"});
    document.body.append(reader);
    try{
      attached();
      const body=reader.shadowRoot.querySelector("body");
      if(!body.getClientRects().length)return null;
      markDeletions(body);
      const visible=body.innerText.trim();
      const heading=body.querySelector("h1,h2,h3")?.innerText.trim();
      return heading&&visible.startsWith(heading)?paragraph("html",heading,visible.slice(heading.length)):
        paragraph("html","",visible);
    }finally{reader.remove();}
  }

  function linesExcerpt(text,line,partial){
    const lines=text.split(/\r\n?|\n/);
    if(partial||!lines.at(-1))lines.pop();
    if(!lines.length||line>lines.length)return null;
    const node=el("span",null,"fileExcerpt excerptCode");
    const start=line?Math.max(0,Math.min(lines.length-5,line-3)):lines.findIndex(s=>s.trim());
    if(start<0)return null;
    for(let i=start;i<Math.min(start+5,lines.length);i++){
      const row=el("span",null,"excerptLine"+(i+1===line?" excerptHit":""));
      row.append(el("span",i+1,"excerptNumber"),el("code",truncate(lines[i],180)));
      node.append(row);
    }
    return {kind:"code",node};
  }

  // Keep at most one passive PDF worker. Opening the full reader never waits
  // for this queue. Aborted cards release their caller even while queued.
  let covers=Promise.resolve();
  function pdfExcerpt(blob,signal){
    const controller=new AbortController(),live=()=>!controller.signal.aborted;
    const stop=()=>controller.abort();
    const cancelled=new Promise(resolve=>controller.signal.addEventListener("abort",()=>resolve(null),{once:true}));
    signal.addEventListener("abort",stop,{once:true});
    const job=covers.then(async()=>{
      if(!live())return null;
      const source=pdfSource(blob,controller.signal,live,stop,true);
      let rendering;
      async function draw(){
        const doc=await source.open();
        if(!live())return null;
        const page=await doc.getPage(1);
        if(!live())return null;
        const base=page.getViewport({scale:1}),scale=256/Math.max(base.width,base.height);
        if(!(scale>0)||!Number.isFinite(scale))return null;
        const viewport=page.getViewport({scale}),canvas=el("canvas");
        canvas.width=Math.ceil(viewport.width);canvas.height=Math.ceil(viewport.height);
        rendering=page.render({canvas,viewport,annotationMode:window.pdfjsLib.AnnotationMode.DISABLE});
        await rendering.promise;
        if(!live())return null;
        const node=el("span",null,"fileExcerpt excerptPdf"),img=el("img");
        img.alt="PDF 首页";img.src=canvas.toDataURL();node.append(img);
        // At most the first chunk of the same page's text layer. A scan
        // remains an image, and a stalled text layer must not delay the card.
        try{
          const reader=page.streamTextContent().getReader();
          const first=await Promise.race([reader.read(),cancelled,new Promise(r=>setTimeout(r,150))]);
          const text=first?.value?.items?.slice(0,80).map(t=>t.str||"").join(" ").replace(/\s+/g," ").trim();
          if(text)node.append(el("span",truncate(text,180)));
        }catch{/* The cover is usable without text. */}
        return {kind:"pdf",node,detail:doc.numPages+" 页"};
      }
      const timeout=setTimeout(stop,6000);
      try{return await Promise.race([draw(),cancelled]);}
      finally{clearTimeout(timeout);rendering?.cancel();source.close();}
    }).catch(()=>null);
    covers=job.then(()=>{});
    return Promise.race([job,cancelled]).finally(()=>{signal.removeEventListener("abort",stop);stop();});
  }

  const imageName=/\.(?:png|jpe?g|webp|gif)$/i;
  const officeName=/\.(?:docx?|pptx?|xlsx)$/i;
  const codeNames=/\.(?:[cm]?[jt]sx?|py|rs|go|java|kts?|swift|c|cpp|cc|cxx|h|hpp|cs|jsonl?|css|scss|vue|sql|rb|php|sh|ps1|toml|ya?ml|xml|svg|ini)$/i;
  async function excerpt({blob,name,line,partial,signal}){
    try{
      if(signal.aborted||!blob?.size||blob.size>cardLimit)return null;
      if(officePreview.supported.test(name)){
        if(partial)return null;
        const text=await officePreview.excerpt(blob,name,signal);
        return signal.aborted?null:paragraph("text","",text);
      }
      if(/\.xlsx$/i.test(name)){
        if(partial)return null;
        const sheet=await archivePreview.worksheet(blob,signal);
        if(signal.aborted||!sheet)return null;
        return tableExcerpt(sheet.rows,(sheet.name?truncate(sheet.name,32)+" · ":"")+"原始值");
      }
      const raw=await blob.slice(0,32768).arrayBuffer();
      if(signal.aborted)return null;
      if(new TextDecoder().decode(raw.slice(0,5))==="%PDF-")return partial?null:pdfExcerpt(blob,signal);
      if(/\.pdf$/i.test(name))return null;
      partial=!!partial||blob.size>raw.byteLength;
      const text=new TextDecoder("utf-8",{fatal:true}).decode(raw,{stream:partial});
      if(!text.trim()||/[\x00-\x08\x0b\x0e-\x1f\x7f-\x9f]/.test(text))return null;
      if(line)return linesExcerpt(text,line,partial);
      if(/\.[ct]sv$/i.test(name))return tableView(text,/\.tsv$/i.test(name)?"\t":",",true,partial);
      if(/\.html?$/i.test(name))return htmlExcerpt(text);
      if(/\.(md|mdown|markdown|mkd)$/i.test(name))return await markdownExcerpt(text,signal);
      if(codeNames.test(name))
        return linesExcerpt(text,null,partial);
      return paragraph("text","",text);
    }catch(e){
      if(!(blob instanceof Blob)&&(connectionInterrupted(e)||["DENIED","FILE_CHANGED","FILE_TOO_LARGE"].includes(e.message)))throw e;
      return null;
    }
  }

  async function archiveView(options,blob,name,tools){
    const {view,signal,archive,copy}=options;
    // An extracted workbook has its own bytes but no nested directory.
    // Back belongs to its containing archive.
    const returning=!!archive?.index;
    if(!/\.xlsx$/i.test(name)||returning&&!archive.worksheet)return archivePreview.mount(options);
    const size=blob?.size??archive.source.size;
    if(size===0){
      view.append(el("p","工作簿内容为空。","unavailable"));return;
    }
    // Keep member Back on the exact folder and entry. The saved worksheet
    // contains only bounded display data from the same pinned ZIP snapshot.
    let sheet=archive?.worksheet;
    if(!returning&&blob&&blob.size<=cardLimit){
      const wait=el("p","正在读取工作表…","previewWait");
      wait.setAttribute("role","status");view.append(wait);
      try{sheet=await archivePreview.worksheet(blob,signal,false);}
      catch{/* Unsupported workbooks can still be browsed as archives. */}
      wait.remove();
      if(signal.aborted)return;
    }
    if(sheet&&archive)archive.index=sheet.index;
    if(!sheet?.rows.length){
      const reason=size>cardLimit?"工作簿超过 2 MiB":
        sheet?"工作表预览范围内没有已保存的值":"无法预览此工作表";
      if(!archive){
        view.append(el("p",reason+"。"+options.openHint,"unavailable"));return;
      }
      // Only offer internal files after the archive has a readable directory.
      const intro=el("small",reason+"，已显示内部文件。","workbookHint");
      return archivePreview.mount({...options,intro});
    }
    if(archive)archive.worksheet=sheet;
    const header=el("div",null,"workbookHeader"),title=sheet.name||"工作表";
    const {rows,columns,chars}=archivePreview.sheetLimit;
    const hint="首张可见表的原始值，不计算公式。"+
      (sheet.clipped?"最多 "+rows+" 行、"+columns+" 列，每格 "+chars+" 字。":"");
    header.append(el("b",title,"workbookTitle"),el("small",hint,"workbookHint"));
    let directory,table,position,toggle;
    if(archive){
      toggle=button("","quiet previewToggle",()=>directory?showSheet():showDirectory(),{keepFocus:true});
      toggle.setAttribute("aria-controls","fileBody");tools.prepend(toggle);
    }
    function showDirectory(){
      if(table)position={top:table.scrollTop,left:table.scrollLeft};
      toggle.textContent="工作表";
      directory=new AbortController();
      view.replaceChildren();
      archivePreview.mount({...options,signal:directory.signal});
    }
    function showSheet(){
      directory?.abort();directory=null;
      if(!table){
        table=tableRows(sheet.rows,false);
        table.classList.add("workbookTable");
        table.tabIndex=0;table.setAttribute("role","region");table.setAttribute("aria-label",title+" 表格预览");
        fitTableHeader(table,signal);
      }
      if(toggle)toggle.textContent="压缩目录";
      view.replaceChildren(header,table);
      if(position)table.scrollTo(position);
      // innerText can add a trailing record in WebKit and cannot distinguish
      // a line break inside a cell from the start of another row.
      copy("复制表格",()=>{
        const field=s=>/[\t\r\n"]/.test(s)?'"'+s.replaceAll('"','""')+'"':s;
        return sheet.rows.map(row=>row.map(field).join("\t")).join("\n");
      });
    }
    signal.addEventListener("abort",()=>directory?.abort(),{once:true});
    if(returning)showDirectory();else showSheet();
  }

  function mount({view,blob,size=blob?.size,name,line,text,mime,archive,canExport,source,picture,sendImage,live,report,copyError,loadImage}){
    const controller=new AbortController(),signal=controller.signal;
    const tools=$("previewTools"),viewer=$("fileViewer");
    const original=archive&&!officeName.test(name)?"压缩包":"原件";
    const openHint=canExport?"点「"+saveLabel()+"」后用系统应用打开"+original+"。":"请在电脑上查看原件。";
    let read,isImage,attempt,timer,transfer=false;
    // Native image decoding can still be in flight after the last part.
    const cancel=()=>attempt?.abort();
    document.addEventListener("visibilitychange",()=>{if(document.hidden)cancel();},{signal});
    window.addEventListener("pagehide",cancel,{signal});
    function clearCopy(){
      cancel();attempt=null;clearTimeout(timer);
      viewer.querySelector(".toast")?.remove();
      copyButton.removeAttribute("aria-busy");
      copyButton.replaceChildren(icon("copy"));
    }
    function reset(){clearCopy();copyError();}
    const copyButton=button("","quiet",async()=>{
      if(!read||!live()||document.hidden)return;
      reset();
      // Images bypass copyText. Retire a pending path fallback before conversion.
      if(isImage)beginCopy();
      attempt=new AbortController();
      const original=read,attemptSignal=attempt.signal;
      const active=()=>live()&&attempt?.signal===attemptSignal;
      const valid=()=>active()&&!attemptSignal.aborted&&!document.hidden;
      const cancellable=async task=>{
        // Conversion and clipboard callbacks may outlive the selected view.
        // Release the button immediately when that copy is abandoned.
        let stop;
        const cancelled=new Promise((_,reject)=>{
          stop=()=>reject(Error("CANCELLED"));
          attemptSignal.addEventListener("abort",stop,{once:true});
        });
        try{
          const data=await Promise.race([task(),cancelled]);
          if(!valid())throw Error("CANCELLED");
          return data;
        }finally{attemptSignal.removeEventListener("abort",stop);}
      };
      copyButton.setAttribute("aria-busy","true");
      const progress=setTimeout(()=>{
        if(valid())copyButton.replaceChildren(el("span","复制中","copyProgress"));
      },450);
      try{
        if(!isImage){
          // A delayed fallback must not create a selection in a reopened toolbar.
          const host=el("span");host.style.display="contents";tools.append(host);
          attemptSignal.addEventListener("abort",()=>host.remove(),{once:true});
          try{await cancellable(()=>copyText(original(),host));}finally{host.remove();}
        }else if(mobile)await sendImage(await cancellable(original),attemptSignal);
        else{
          // WebKit requires starting write() in the original click, before conversion.
          if(!navigator.clipboard?.write||!window.ClipboardItem)throw Error("COPY_FAILED");
          const data=cancellable(original);
          data.catch(()=>{}); // A denied write may never consume the conversion promise.
          // WebKit can turn the conversion error into a generic permission failure.
          const write=navigator.clipboard.write([new ClipboardItem({"image/png":data})]);
          await cancellable(()=>Promise.all([data,write]));
        }
        if(!valid())throw Error("CANCELLED");
        copyButton.replaceChildren(icon("check"));
        flash("已复制",viewer);
        timer=setTimeout(()=>copyButton.replaceChildren(icon("copy")),1400);
      }catch(e){
        if(active()){
          copyButton.replaceChildren(icon("copy"));
          if(e===staleCopy&&valid())return;
          copyError(!valid()||e.message==="CANCELLED"?"复制已取消。":
            e.message==="BUSY"?"请等待上一次传输完成后再复制。":
            e.message==="IMAGE_SIZE"?"图片过大，无法复制。"+openHint:
            e.message==="IMAGE"?"无法生成可复制的图片。":
            canExport?"复制失败，请检查剪贴板权限或保存原件。":"复制失败，请检查剪贴板权限。");
        }
      }finally{
        clearTimeout(progress);
        if(attempt?.signal===attemptSignal){
          attempt=null;copyButton.removeAttribute("aria-busy");
        }
      }
    },{keepFocus:true});
    function copy(label,get,image=false){
      reset();read=get;isImage=image;
      if(!get&&document.activeElement===copyButton)$("fileClose").focus({preventScroll:true});
      // Leave a disabled icon in place when an empty view can switch to a
      // copyable one. A second tap on the toggle must not copy source code.
      copyButton.hidden=!label||image&&!handset.imageCopy;
      copyButton.disabled=!get||image&&transfer;
      copyButton.title=label||"";
      copyButton.setAttribute("aria-label",label||"复制");
    }
    copy();tools.append(copyButton);
    // A shorter viewport can also shrink every code block without rewrapping text.
    function followParagraph(reader){
      // The document hit test sees only the host of an HTML preview.
      const root=reader.shadowRoot||document,content=reader.shadowRoot||reader;
      const blocks="p,h1,h2,h3,h4,h5,h6,pre,li,tr,blockquote"+(reader.shadowRoot?",div,section,article,dd,dt":"");
      let width,height,anchor;
      const resized=()=>reader.clientWidth!==width||reader.clientHeight!==height;
      function remember(){
        if(resized())return;
        anchor=null;
        if(reader.scrollTop<=0)return;
        if(reader.scrollHeight-reader.clientHeight-reader.scrollTop<=1){anchor={end:true};return;}
        const box=reader.getBoundingClientRect(),x=box.left+box.width/2;
        // Try the adjoining lines if the first point falls in a block margin.
        for(const y of [36,12,60]){
          const row=root.elementFromPoint?.(x,box.top+y)?.closest(blocks);
          if(!row||!content.contains(row))continue;
          const rect=row.getBoundingClientRect();
          if(!rect.height)continue;
          anchor={row,y,ratio:(box.top+y-rect.top)/rect.height};return;
        }
      }
      const observer=new ResizeObserver(()=>{
        if(!reader.clientWidth)return;
        if(anchor&&resized()){
          if(anchor.end)reader.scrollTop=reader.scrollHeight;
          else{
            const rect=anchor.row.getBoundingClientRect();
            reader.scrollTop+=rect.top+rect.height*anchor.ratio-reader.getBoundingClientRect().top-anchor.y;
          }
        }
        width=reader.clientWidth;height=reader.clientHeight;
        remember();
      });
      reader.addEventListener("scroll",remember,{passive:true,signal});
      observer.observe(reader);
      signal.addEventListener("abort",()=>observer.disconnect(),{once:true});
    }
    // A decoded snapshot has already fired its load event.
    function onImage(img,ready,failed){
      if(img.complete&&img.naturalWidth)return ready();
      img.addEventListener("load",ready,{once:true,signal});
      img.addEventListener("error",failed,{once:true,signal});
    }
    const preview={clearCopy,onImage,transferring(value){
      transfer=value;
      if(isImage)copyButton.disabled=!read||transfer;
    },dispose(){controller.abort();reset();tools.replaceChildren();}};
    if(officePreview.supported.test(name)){
      officePreview.mount({view,signal,copy,report,openHint,name,archive,followParagraph,source:blob||archive?.source,
        showPages:bytes=>{
          view.classList.add("pdfView");
          if(/\.pptx?$/i.test(name))view.classList.add("presentationView");
          return pdf(view,bytes,signal,copy,openHint,preview);
        }});
    }else if(archive||blob&&mime==="application/zip"&&/\.xlsx$/i.test(name)){
      archiveView({view,signal,copy,report,archive,openHint},blob,name,tools);
    }else if(blob&&/^(audio|video)\//.test(mime)){
      const player=el(mime.startsWith("audio/")?"audio":"video",null,"mediaPreview");
      const url=URL.createObjectURL(blob.slice(0,blob.size,mime));
      player.controls=true;player.preload="metadata";player.setAttribute("playsinline","");
      player.setAttribute("aria-label",name);
      if(!canExport)player.setAttribute("controlslist","nodownload");
      player.addEventListener("error",()=>{
        player.replaceWith(el("p","此设备无法播放该媒体。"+openHint,"unavailable"));
      },{once:true,signal});
      signal.addEventListener("abort",()=>{
        player.pause();player.removeAttribute("src");player.load();URL.revokeObjectURL(url);
      },{once:true});
      player.src=url;
      view.append(player);
    }else if(mime==="application/pdf"){
      view.classList.add("pdfView");
      pdf(view,blob,signal,copy,openHint,preview);
    }else if(text!==undefined){
      const html=/\.html?$/i.test(name),md=/\.(md|mdown|markdown|mkd)$/i.test(name),sheet=/\.[ct]sv$/i.test(name);
      const raw=source();
      if(text){
        raw.tabIndex=0;raw.setAttribute("role","region");raw.setAttribute("aria-label","文件原文");
      }
      if(text&&(md||sheet||html)){
        if(md||html)view.classList.add("textView");
        let preparing=false;
        const toggle=button("","quiet previewToggle",()=>{
          if(!preparing)return switchMode(!rendered);
          // Source is available immediately, even when the worker is slow.
          toggle.setAttribute("aria-disabled","true");
          switchMode(false);
        },{keepFocus:true});
        toggle.setAttribute("aria-controls","fileBody");tools.prepend(toggle);
        // Detaching a scroller resets its offsets in both WebKit and Chromium.
        const positions=new Map();
        let restoreColumn;
        signal.addEventListener("abort",()=>restoreColumn?.disconnect(),{once:true});
        let formatted,attached,rendered=false,pending=false;
        // Folded details and image placeholders can supply the last visible
        // words on the page. Measure once per frame as the content changes.
        function queueBodyCopy(){
          if(pending)return;
          pending=true;
          requestAnimationFrame(()=>{pending=false;if(rendered&&live())bodyCopy(true);});
        }
        function bodyCopy(changed=false){
          const article=html?formatted.shadowRoot.firstElementChild:formatted;
          // innerText on a hidden body can return its entire textContent.
          const visibleText=()=>article.getClientRects().length?article.innerText:"";
          const available=!!visibleText().trim();
          if(changed&&available===!!read)return;
          view.querySelector(".previewHint")?.remove();
          copy("复制正文",available?()=>{
            const restore=markDeletions(article);
            try{
              const body=visibleText();
              if(!body.trim())throw staleCopy;
              return body;
            }finally{restore();}
          }:null);
          if(available||html&&article.querySelector('[data-tag="img"] img'))return;
          if(!article.offsetHeight||!article.childElementCount)formatted.hidden=true;
          const folded=html&&article.querySelector("details:not([open])")?.offsetHeight;
          const hint=el("p",folded?"展开详情后可复制正文。":
            html?"没有可预览的静态正文。这里不运行脚本，可点「源码」查看原文。":
            "没有可复制的正文，可点「源码」查看原文。","previewHint");
          hint.setAttribute("role","status");view.append(hint);
        }
        async function switchMode(preview){
          if(preview&&!formatted){
            if(md&&!line){
              const note=el("p","正在排版…","previewWait");
              note.setAttribute("role","status");
              if(text.length>512)view.style.height="62dvh";
              view.append(note);preparing=true;
              toggle.textContent="源码";copy("复制正文");
            }else toggle.setAttribute("aria-disabled","true");
            try{
              if(html)({reader:formatted,attached}=htmlPreview.render(text,loadImage,signal));
              else formatted=md?await markdown(text,signal):tableView(text,/\.tsv$/i.test(name)?"\t":",");
              if(!live())return;
              if(md||html)followParagraph(formatted);
              if(html)formatted.shadowRoot.addEventListener("toggle",queueBodyCopy,{capture:true,signal});
              formatted.tabIndex=0;
              if(sheet){formatted.setAttribute("role","region");fitTableHeader(formatted,signal);}
              formatted.setAttribute("aria-label",html?"HTML 静态预览":sheet?"表格预览":"Markdown 预览");
            }catch{
              if(!live())return;
              if(document.activeElement===toggle)raw.focus({preventScroll:true});
              toggle.hidden=true;
              report("此文件无法排版，已显示原文。");preview=false;
            }finally{preparing=false;toggle.removeAttribute("aria-disabled");}
            if(md&&!line&&view.firstElementChild===raw)return;
          }
          const previous=view.firstElementChild,next=preview?formatted:raw;
          if(previous===next)return;
          // Preserve the reading area when a long article fits on one source
          // line. Let genuinely short documents keep their compact layout.
          if((md||html)&&previous&&!view.style.height&&!previous.matches(".previewWait"))
            view.style.height=previous.scrollHeight>previous.clientHeight?"62dvh":view.getBoundingClientRect().height+"px";
          if(previous){
            const remember=node=>{
              // A second toggle before layout must keep the original column.
              if(node===raw&&restoreColumn){
                restoreColumn.disconnect();restoreColumn=null;return;
              }
              const {scrollTop:top,scrollLeft:left}=node;
              if(top||left)positions.set(node,{top,left});
              else positions.delete(node);
            };
            remember(previous);
            if(md&&previous===formatted)previous.querySelectorAll("pre,.markdownTable").forEach(remember);
          }
          rendered=preview;
          view.replaceChildren(next);
          if(preview&&attached){
            try{
              const reconnect=attached(queueBodyCopy);
              if(reconnect)viewer.addEventListener("reconnect",reconnect,{signal});
            }catch{
              toggle.hidden=true;
              report("此文件无法排版，已显示原文。");
              return switchMode(false);
            }finally{attached=null;}
          }
          toggle.textContent=preview?"源码":"预览";
          if(preview&&(md||html))bodyCopy();
          else copy("复制原文",()=>text);
          for(const [node,position] of positions)if(node.isConnected){
            node.scrollTo(position);
            // The widest line may not be laid out until the vertical scroll
            // reveals its block. Retry once before paint, without measuring every block.
            if(node===raw&&position.left>0&&raw.scrollLeft+1<position.left){
              restoreColumn=new ResizeObserver(()=>{
                restoreColumn.disconnect();restoreColumn=null;
                raw.scrollLeft=position.left;
              });
              restoreColumn.observe(raw);
            }
          }
        }
        switchMode(!line);
      }else{
        view.append(raw);
        if(text)copy("复制全文",()=>text);
      }
    }else if(mime.startsWith("image/")){
      const frame=picture(openHint,signal),img=frame.querySelector("img");
      copy("复制图片");
      onImage(img,()=>copy("复制图片",()=>raster(img),true),()=>copy());
      view.append(frame);
    }else{
      // Unsupported binary data can also exceed the text limit. Don't
      // guess the file format from its extension.
      const limit=size>textLimit?"文件大小已超过文本预览上限（16 MiB）。":"";
      view.append(el("p","此文件无法预览。"+limit+openHint,"unavailable"));
    }
    return preview;
  }
  return {mount,excerpt,codeNames,imageName,officeName,saveLabel,fileLimit,textLimit,cardLimit};
})();
