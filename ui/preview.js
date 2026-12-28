"use strict";
// An opened snapshot owns all UI and workers. Renderers never read paths or call the host.
const filePreview=(()=>{
  const fileLimit=64*1024*1024,textLimit=16*1024*1024;
  const saveLabel=()=>mobile?"保存到设备":"下载";
  const scripts=new Map(),retries=new Map();
  function load(name,signal){
    if(!scripts.has(name)){
      scripts.set(name,new Promise((resolve,reject)=>{
        const script=el("script"),retry=retries.get(name)||0;
        const fail=()=>finish(false),timer=setTimeout(fail,15000);
        function finish(ok){
          clearTimeout(timer);signal.removeEventListener("abort",fail);
          script.onload=script.onerror=null;
          script.remove();
          if(ok)resolve();
          else{scripts.delete(name);retries.set(name,retry+1);reject(Error("UNAVAILABLE"));}
        }
        // A loopback browser may otherwise join the stalled request. Native
        // asset handlers require the exact bundled filename.
        script.src=retry&&location.protocol==="http:"?name+"?retry="+retry:name;
        script.onload=()=>finish(true);
        script.onerror=fail;
        signal.addEventListener("abort",fail,{once:true});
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

  async function pdf(view,blob,signal,copy,openHint,preview){
    const frame=el("div",null,"pdfPage"),bar=el("div",null,"pdfBar");
    const note=el("div","正在打开 PDF…","previewNote");
    frame.tabIndex=0;frame.setAttribute("role","region");frame.setAttribute("aria-label","PDF 页面");
    note.setAttribute("role","status");
    view.append(bar,frame);frame.append(note);
    let doc,thread,worker,loading,rendering,page,resize,index=1,zoom=1,timeout,failed=false;
    const live=()=>!signal.aborted&&!failed;
    function dispose(){
      signal.removeEventListener("abort",dispose);
      preview.cancelEdit=null;
      resize?.disconnect();frame.onscroll=frame.onkeydown=null;
      clearTimeout(timeout);
      rendering?.cancel();
      const stop=()=>{worker?.destroy();thread?.stop();worker=thread=null;};
      if(!loading)return stop();
      const deadline=setTimeout(stop,1000);
      loading.destroy().catch(()=>{}).finally(()=>{clearTimeout(deadline);stop();});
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
    signal.addEventListener("abort",dispose,{once:true});
    beginRender();
    try{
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
      const canvasMaxAreaInBytes=33554432;
      loading=lib.getDocument({data,worker,BinaryDataFactory:PdfAssets,useWorkerFetch:false,
        useWasm:false,enableXfa:false,disableWorkerRendering:true,stopAtErrors:true,
        isOffscreenCanvasSupported:offscreen,canvasMaxAreaInBytes,
        maxImageSize:offscreen?24000000:canvasMaxAreaInBytes/4,verbosity:0});
      doc=await loading.promise;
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
          if(e.isComposing)return;
          if(e.key==="Enter"&&e.target===field){e.preventDefault();go.click();}
        };
        editor.append(field,el("span","/ "+doc.numPages),go,cancel);
        bar.replaceChildren(editor);
        field.focus({preventScroll:true});field.select();
      }
      frame.onkeydown=e=>{
        if(preview.cancelEdit||e.altKey||e.metaKey||e.ctrlKey||e.shiftKey||e.isComposing)return;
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
      resize=new ResizeObserver(()=>{
        if(anchor&&resized()&&frame.clientWidth&&frame.clientHeight)place(anchor);
      });
      resize.observe(frame);
      async function draw(){
        if(!live())return;
        beginRender();
        // Keep keyboard focus on the active control while the worker paints.
        for(const b of controls)b.setAttribute("aria-disabled","true");
        // Figure spaces keep the controls still when the page number gains a digit.
        count.textContent=String(index).padStart(String(doc.numPages).length,"\u2007")+" / "+doc.numPages;
        count.setAttribute("aria-label",doc.numPages>1?"跳转页码，当前第 "+index+" 页，共 "+doc.numPages+" 页":"共 1 页");
        ratio.textContent=Math.round(zoom*100)+"%";
        frame.setAttribute("aria-busy","true");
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
          if(!canvas||canvas.width!==w||canvas.height!==h){
            const viewport=page.getViewport({scale:Math.min(w/base.width,h/base.height)});
            canvas=el("canvas");canvas.width=w;canvas.height=h;
            canvas.setAttribute("aria-label","PDF 第 "+index+" 页");
            rendering=page.render({canvas,viewport,annotationMode:lib.AnnotationMode.DISABLE});
            const [content]=await Promise.all([same?null:page.getTextContent().catch(()=>null),rendering.promise]);
            if(!live())return;
            rendering=null;
            if(!same)text=content?.items.map(t=>(t.str||"")+(t.hasEOL?"\n":"")).join("").trim();
            if(text)canvas.setAttribute("aria-description",text);
          }
          clearTimeout(timeout);
          const center=same?position(false):undefined;
          canvas.style.width=zoom*100+"%";
          if(canvas.parentNode!==frame)frame.replaceChildren(canvas);
          place(center);
          frame.removeAttribute("aria-busy");
          if(text)copy("复制本页文字",()=>text);
          else copy("复制本页图片",()=>png(canvas),true);
          const disabled=[index<=1,index>=doc.numPages,zoom<=1,zoom>=3,doc.numPages<=1];
          for(const [i,b] of controls.entries()){
            if(disabled[i]&&document.activeElement===b)frame.focus({preventScroll:true});
            b.disabled=disabled[i];b.removeAttribute("aria-disabled");
          }
        }catch(e){failure(e);}
      }
      await draw();
    }catch(e){failure(e);}
  }

  function mount({view,blob,name,line,text,mime,archive,canExport,source,picture,sendImage,live,report}){
    const controller=new AbortController(),signal=controller.signal;
    const tools=$("previewTools"),viewer=$("fileViewer");
    const openHint=canExport?"点「"+saveLabel()+"」后用系统应用打开"+(archive?"压缩包":"原件")+"。":"请在电脑上查看原件。";
    let read,isImage,attempt,timer,clearError;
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
    function reset(){clearCopy();clearError?.();clearError=null;}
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
          clearError=report(!valid()||e.message==="CANCELLED"?"复制已取消。":
            e.message==="BUSY"?"请等待上一次传输完成后再复制。":
            e.message==="IMAGE_SIZE"?"图片过大，无法复制。"+openHint:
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
      copyButton.hidden=!label;
      copyButton.disabled=!get;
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
    const preview={clearCopy,dispose(){controller.abort();reset();tools.replaceChildren();}};
    if(archive){
      archivePreview.mount({view,signal,copy,report,archive,openHint});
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
        let formatted,attached,rendered=false;
        function bodyCopy(changed=false){
          const article=html?formatted.shadowRoot.firstElementChild:formatted;
          // innerText on a hidden body can return its entire textContent.
          const visibleText=()=>article.getClientRects().length?article.innerText:"";
          const available=!!visibleText().trim();
          if(changed&&available===!!read)return;
          view.querySelector(".previewHint")?.remove();
          copy("复制正文",available?visibleText:null);
          if(available)return;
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
              if(html)({reader:formatted,attached}=htmlPreview.render(text));
              else formatted=md?await markdown(text,signal):tableView(text,/\.tsv$/i.test(name)?"\t":",");
              if(!live())return;
              if(md||html)followParagraph(formatted);
              if(html){
                // Opening several details at once should measure the text once.
                let pending=false;
                formatted.shadowRoot.addEventListener("toggle",()=>{
                  if(pending)return;
                  pending=true;
                  requestAnimationFrame(()=>{pending=false;if(rendered&&live())bodyCopy(true);});
                },{capture:true,signal});
              }
              formatted.tabIndex=0;
              if(sheet)formatted.setAttribute("role","region");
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
            try{attached();}
            catch{
              toggle.hidden=true;
              report("此文件无法排版，已显示原文。");
              return switchMode(false);
            }finally{attached=null;}
          }
          toggle.textContent=preview?"源码":"预览";
          if(preview&&(md||html))bodyCopy();
          else copy("复制原文",()=>text);
          for(const [node,position] of positions)if(node.isConnected)node.scrollTo(position);
        }
        switchMode(!line);
      }else{
        view.append(raw);
        if(text)copy("复制全文",()=>text);
      }
    }else if(mime.startsWith("image/")){
      const frame=picture(openHint,signal),img=frame.querySelector("img");
      copy("复制图片");
      img.addEventListener("error",()=>{if(live())copy();},{once:true});
      img.addEventListener("load",()=>{
        if(live())copy("复制图片",()=>raster(img),true);
      },{once:true});
      view.append(frame);
    }else{
      // Unsupported binary data can also exceed the text limit. Don't
      // guess the file format from its extension.
      const limit=blob.size>textLimit?"文件大小已超过文本预览上限（16 MiB）。":"";
      view.append(el("p","此文件无法预览。"+limit+openHint,"unavailable"));
    }
    return preview;
  }
  return {mount,saveLabel,fileLimit,textLimit};
})();
