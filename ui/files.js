"use strict";
// One renderer and reader for drafts, immutable message parts and mutable host files.
// A path in assistant output is a hint, never a permission or a URL to navigate to.
const messageFiles=(()=>{
  const MiB=1024*1024, imageType=/^image\/(png|jpeg|webp|gif)$/;
  const size=n=>n>=MiB?(n/MiB).toFixed(1)+" MiB":n>=1024?Math.ceil(n/1024)+" KiB":n+" B";
  const type=f=>f.name.match(/\.([\da-z]{1,9})$/i)?.[1].toUpperCase()||"文件";
  const info=f=>[type(f),Number.isInteger(f.size)?size(f.size):null,f.line?"第 "+f.line+" 行":null].filter(Boolean).join(" · ");
  let generation=0,cacheVersion=0,activeURL,lineObserver,pendingExport;
  const thumbs=new Map(), pendingThumbs=new Map();
  function cancelExport(){
    const token=pendingExport;
    pendingExport=null;
    if(token)native({action:"cancelSave",token}).catch(()=>{});
  }
  function close(){
    generation++;
    cancelExport();
    lineObserver?.disconnect();lineObserver=null;
    const dialog=$("fileViewer");
    if(dialog.open)dialog.close();
    $("fileBody").replaceChildren();
    $("fileTitle").textContent="";
    if(activeURL)URL.revokeObjectURL(activeURL);
    activeURL=null;
  }
  function reset(){
    close();
    cacheVersion++;thumbs.clear();pendingThumbs.clear();queued.clear();
    visible?.disconnect();
  }
  function projectRef(raw,thread,cwd,kind="path"){
    const root=thread?.project;
    if(!raw||!root||typeof raw!=="string"||raw.length>2048)return;
    const windows=/^[A-Za-z]:[\\/]/.test(root.replace(/^\\\\\?\\/,""));
    const normalize=s=>s.replace(/^\\\\\?\\/,"").replaceAll("\\","/").replace(/\/+$/,"");
    const base=normalize(root);
    const fold=s=>windows?s.toLowerCase():s;
    const inside=s=>fold(s)===fold(base)||fold(s).startsWith(fold(base)+"/");
    let path=kind==="path"?raw:raw.trim();
    const uri=kind!=="path"&&/^file:\/\/\//i.test(path);
    if(uri)path=path.slice(windows?8:7);
    const suffix=kind!=="path"&&path.match(/(?:#L|:)([1-9]\d{0,7})(?:(?:C|:)\d+)?(?:-L?\d+(?:C\d+)?)?$/i);
    if(suffix)path=path.slice(0,-suffix[0].length);
    // Decode link destinations only. A native filename like "a%20b" is literal.
    if(kind==="link"||uri){
      if(/[?#]/.test(path))return;
      try{path=decodeURIComponent(path);}catch{return;}
    }
    path=normalize(path);
    if(!path||path.startsWith("//")||uri&&windows&&!/^[a-z]:\//i.test(path))return;
    if(/^(\/|[a-z]:\/)/i.test(path)){
      if(!inside(path))return;
      path=path.slice(base.length+1);
    }else{
      const dir=cwd?normalize(cwd):base;
      if(!inside(dir))return;
      path=(fold(dir)===fold(base)?"":dir.slice(base.length+1)+"/")+path.replace(/^(\.\/)+/,"");
    }
    const parts=path.split("/");
    if(parts.some(p=>!p||p.startsWith(".")||/[:\x00-\x1f]/.test(p)))return;
    return {project:root,path,name:parts.at(-1),line:suffix?Number(suffix[1]):null};
  }

  // Preserve the destination even when a Markdown label contains inline code.
  const markdown=/(!?)\[([^\]\n]{0,256})\]\((<[^>\n]{1,2048}>|(?:[^()\n]|\([^()\n]*\)){1,2048})\)/;
  const token=new RegExp(markdown.source+"|"+/`[^`\n]+`|\*\*[^*\n]+\*\*/.source,"g");
  function* inlineParts(text){
    let pos=0;
    for(const match of text.matchAll(token)){
      if(pos<match.index)yield text.slice(pos,match.index);
      yield match[0];
      pos=match.index+match[0].length;
    }
    if(pos<text.length)yield text.slice(pos);
  }
  const standalone=/(?:^|[\s，。；：])((?:[a-zA-Z]:[\\/]|\/|(?:\.|[\w-]+)[\\/])[\w\u3400-\u9fff./\\-]{1,512}\.[\w-]{1,12}(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)?)(?=$|[\s,，。；：)]|\.$)/;
  const paths=new RegExp(markdown.source+"|"+standalone.source,"g");
  const codePath=/^((?:[a-z]:)?[^\n<>:]{1,2048}\.[a-z][\w-]{0,11}(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)?)$/ig;
  // Recognize Markdown links and standalone file paths with a directory component.
  // Never rewrite fenced examples, remote links, URL fragments or ordinary prose.
  function links(node,thread,cwd){
    const walker=document.createTreeWalker(node,NodeFilter.SHOW_TEXT),nodes=[];
    while(walker.nextNode())nodes.push(walker.currentNode);
    for(const text of nodes){
      if(text.parentElement.closest("pre,.snippet,button"))continue;
      const code=text.parentElement.tagName==="CODE";
      const rule=code?codePath:paths;
      const source=text.data,fragment=document.createDocumentFragment();
      let pos=0;
      for(const match of source.matchAll(rule)){
        const raw=code?match[1]:match[4]||match[3].replace(/^<|>$/g,"");
        const f=projectRef(raw,thread,cwd,code||match[4]?"reference":"link");
        if(!f)continue;
        if(code&&!/[\\/]/.test(raw)&&!/^[-\w.]+\.(md|py|rs|toml|tsx?|jsx?|json|go|java|cpp|c|h|css|html|yaml|yml|sh|txt|csv|pdf|png|jpe?g)$/i.test(f.name))continue;
        fragment.append(source.slice(pos,match.index+(match[4]?match[0].length-match[4].length:0)));
        if(!code&&match[1])fragment.append(card(f));
        else{
          const label=code||match[4]?raw:match[2].replace(/^(`|\*\*)(.+)\1$/,"$2")||f.name;
          const b=button(label,"fileLink",()=>open(f));
          b.title=f.path+(f.line?" · 第 "+f.line+" 行":"");b.prepend(icon("document"));
          fragment.append(b);
        }
        pos=match.index+match[0].length;
      }
      if(pos){fragment.append(source.slice(pos));text.replaceWith(fragment);}
    }
  }

  async function read(f,live,progress=()=>{}){
    if(f.local)return f.local;
    const parts=[];
    let offset=0,total,stamp;
    do{
      if(!live())throw Error("CANCELLED");
      if(f.path&&(!catalog?.files||!catalog.machine&&catalog.project!==f.project))throw Error("DENIED");
      const p=f.path?await rpc("file_chunk",{project:f.project,path:f.path,offset,version:stamp}):
        await rpc("attachment",{session:f.session,id:f.id,offset});
      if(!live())throw Error("CANCELLED");
      const bytes=Uint8Array.from(atob(p.data),c=>c.charCodeAt(0));
      stamp??=p.version;total??=p.size;
      if(!stamp||p.version!==stamp||p.offset!==offset||p.size!==total||!Number.isSafeInteger(total)||
        total<0||total>32*MiB||offset+bytes.length>total||(!bytes.length&&total)||
        (f.id&&(stamp!==f.id||total!==f.size)))throw Error("FILE_CHANGED");
      parts.push(bytes);offset+=bytes.length;
      progress(offset,total);
      if(p.next!==(offset<total?offset:null))throw Error("BAD_FRAME");
    }while(offset<total);
    return new Blob(parts);
  }

  // Four concurrent reads. Keep later cards eligible while they are visible.
  const jobs=new WeakMap(),queued=new Set();
  let loading=0;
  function pump(){
    while(loading<4&&queued.size){
      const box=queued.values().next().value;
      queued.delete(box);
      visible?.unobserve(box);
      const start=jobs.get(box);
      if(!box.isConnected||!start)continue;
      jobs.delete(box);
      loading++;
      start().finally(()=>{loading--;pump();});
    }
  }
  const visible=typeof IntersectionObserver==="undefined"?null:new IntersectionObserver(entries=>{
    for(const entry of entries){
      if(entry.isIntersecting)queued.add(entry.target);
      else queued.delete(entry.target);
      if(!entry.target.isConnected)visible.unobserve(entry.target);
    }
    pump();
  });
  function thumbnail(box,f){
    if(!imageType.test(f.mime)||(!f.local&&f.size>512*1024))return;
    const epoch=cacheVersion;
    const live=()=>epoch===cacheVersion;
    const show=src=>{
      if(!live()||!box.isConnected)return;
      const img=el("img");img.alt="";img.onload=()=>{if(live()&&box.isConnected)box.replaceChildren(img);};img.src=src;
    };
    const start=async()=>{
      if(!live()||!box.isConnected)return;
      if(f.local){const reader=new FileReader();reader.onload=()=>show(reader.result);reader.readAsDataURL(f.local);return;}
      if(thumbs.has(f.id))return show(thumbs.get(f.id));
      let job=pendingThumbs.get(f.id);
      if(!job){
        job=read(f,live).then(blob=>new Promise((ok,fail)=>{
          const r=new FileReader();r.onload=()=>ok(r.result);r.onerror=fail;r.readAsDataURL(blob.slice(0,blob.size,f.mime));
        }));
        pendingThumbs.set(f.id,job);
      }
      try{
        const src=await job;
        if(live()&&pendingThumbs.get(f.id)===job){
          thumbs.set(f.id,src);
          if(thumbs.size>12)thumbs.delete(thumbs.keys().next().value);
        }
        show(src);
      }catch{/* The card stays usable for an explicit retry. */}
      finally{if(pendingThumbs.get(f.id)===job)pendingThumbs.delete(f.id);}
    };
    jobs.set(box,start);
    if(visible)visible.observe(box);else{queued.add(box);queueMicrotask(pump);}
  }
  function card(f,draft=false){
    const box=el("span",null,draft?"fileCard chip":"fileCard"),mark=el("span",null,"fileMark");
    mark.append(icon("document"));thumbnail(mark,f);
    const b=button("","fileOpen",()=>open(f)),label=el("span",null,"fileLabel");
    label.append(el("b",f.name),el("small",info(f)));
    b.title=f.path||f.name;b.setAttribute("aria-label","预览 "+f.name);b.append(mark,label);box.append(b);
    if(!draft){
      const save=button("","fileSave",()=>open(f,true));
      save.title="下载 "+f.name;save.setAttribute("aria-label",save.title);
      save.append(icon("download"));box.append(save);
    }
    return box;
  }
  function cards(e,thread){
    const list=el("div",null,"fileCards");
    for(const part of e.attachments||[]){
      const f=part.unavailable?null:part.path?projectRef(part.path,thread,e.cwd):{...part,session:thread?.session};
      if(f)list.append(card(f));
      else list.append(el("small",part.path||"附件不可用"));
    }
    return list.childElementCount?list:null;
  }
  function tool(e,thread){
    const files=[...(e.attachments||[])];
    let input;
    try{input=JSON.parse(e.input);}catch{}
    const paths=[];
    if(e.name==="fileChange"&&Array.isArray(input?.changes))paths.push(...input.changes.map(c=>c.path));
    if(["imageView","imageGeneration"].includes(e.name))paths.push(input?.savedPath||input?.path);
    if(["Read","Write","Edit","MultiEdit"].includes(e.name))paths.push(input?.file_path);
    for(const path of new Set(paths.filter(Boolean).slice(0,12)))files.push({path});
    const cwd=e.cwd||input?.cwd;
    return cards({attachments:files,cwd:typeof cwd==="string"?cwd:null},thread);
  }

  // Detect content from bytes. Never give a file URL, HTML, SVG or PDF an
  // executable context inside the privileged console or its WebView.
  async function inspect(blob){
    const head=Array.from(new Uint8Array(await blob.slice(0,12).arrayBuffer()));
    const starts=(...sig)=>sig.every((b,i)=>head[i]===b);
    if(starts(137,80,78,71,13,10,26,10))return {mime:"image/png"};
    if(starts(255,216,255))return {mime:"image/jpeg"};
    if(starts(71,73,70,56,55,97)||starts(71,73,70,56,57,97))return {mime:"image/gif"};
    if(starts(82,73,70,70)&&String.fromCharCode(...head.slice(8))==="WEBP")return {mime:"image/webp"};
    if(starts(37,80,68,70,45))return {mime:"application/pdf"};
    if(blob.size<=MiB){
      try{
        const text=new TextDecoder("utf-8",{fatal:true}).decode(await blob.arrayBuffer());
        if(!text.includes("\0"))return {mime:"text/plain",text};
      }catch{}
    }
    return {mime:"application/octet-stream"};
  }
  function textPreview(text,line){
    const pre=el("pre",null,"filePreview");
    const lines=line?text.split("\n"):[];
    if(line&&line<=lines.length){
      const focus=el("mark",lines[line-1]||" ");
      pre.append(line>1?lines.slice(0,line-1).join("\n")+"\n":"",focus,"\n"+lines.slice(line).join("\n"));
      // Keep the requested line in view on rotation, until the reader takes over.
      const center=()=>{if(focus.isConnected)focus.scrollIntoView({block:"center",inline:"nearest"});};
      if(window.ResizeObserver){
        const observer=lineObserver=new ResizeObserver(center);
        observer.observe(pre);
        for(const event of ["wheel","pointerdown","keydown"])
          pre.addEventListener(event,()=>observer.disconnect(),{once:true,passive:true});
      }else requestAnimationFrame(center);
    }else pre.textContent=text||"空文件";
    return pre;
  }
  function picture(blob,mime){
    const frame=el("div",null,"fileCanvas"),img=el("img",null,"filePreview");
    img.alt="图片预览";img.draggable=false;
    activeURL=URL.createObjectURL(blob.slice(0,blob.size,mime));
    img.src=activeURL;
    img.onerror=()=>frame.replaceChildren(el("p","无法显示此图片，可以下载原文件。"));
    let zoom=1,initial=1;
    const scale=z=>{
      zoom=Math.max(1,Math.min(5,z));
      img.style.width=zoom*100+"%";img.style.height=zoom*100+"%";
    };
    const distance=e=>Math.hypot(e.touches[0].clientX-e.touches[1].clientX,e.touches[0].clientY-e.touches[1].clientY);
    frame.addEventListener("touchstart",e=>{if(e.touches.length===2)initial=distance(e)/zoom;},{passive:true});
    frame.addEventListener("touchmove",e=>{
      if(e.touches.length===2&&initial>0){e.preventDefault();scale(distance(e)/initial);}
    },{passive:false});
    img.onclick=()=>scale(zoom>1?1:2);
    frame.append(img);return frame;
  }
  function downloadName(name){
    name=name.replace(/[\/\\:\x00-\x1f\u202a-\u202e\u2066-\u2069]/g,"_");
    if(!name||/^\.+$/.test(name))return "附件";
    // A filename component is limited by bytes on both native save paths.
    const utf8=new TextEncoder();
    if(utf8.encode(name).length<=255)return name;
    const ext=name.match(/\.[a-z0-9]{1,16}$/i)?.[0]||"";
    let base="",left=255-ext.length;
    for(const ch of name){
      left-=utf8.encode(ch).length;
      if(left<0)break;
      base+=ch;
    }
    return base+ext;
  }
  async function save(blob,name,live){
    name=downloadName(name);
    if(!mobile){
      const a=el("a"),url=URL.createObjectURL(blob.slice(0,blob.size,"application/octet-stream"));
      a.href=url;a.download=name;document.body.append(a);a.click();a.remove();
      setTimeout(()=>URL.revokeObjectURL(url),30000);return;
    }
    const token=nonce();
    let offset=0;
    try{
      do{
        const end=Math.min(offset+32768,blob.size),finish=end===blob.size;
        const bytes=new Uint8Array(await blob.slice(offset,end).arrayBuffer());
        if(!live())throw Error("CANCELLED");
        // The final part hands ownership to the OS document picker.
        pendingExport=finish?null:token;
        await native({action:"savePart",token,name,offset,data:btoa(String.fromCharCode(...bytes)),finish});
        offset=end;
      }while(offset<blob.size);
    }finally{
      if(pendingExport===token)cancelExport();
    }
  }
  // Opening the modal is synchronous. Its read must never disable the
  // trigger that the browser restores focus to when the user presses Esc.
  function open(f,download=false){
    close();
    const guard=generation,id=version,viewer=$("fileViewer"),body=$("fileBody");
    const live=()=>guard===generation&&id===version&&viewer.open;
    const status=el("p","正在读取…","fileInfo"),actions=el("div",null,"fileActions");
    status.setAttribute("role","status");
    $("fileTitle").textContent=f.name;body.append(status);presentDialog(viewer);
    render().catch(e=>{
      if(!live())return;
      status.textContent=e.message==="DENIED"?"无法读取文件，请检查项目范围和文件权限。":failure(e);
      if(!["DENIED","FILE_TOO_LARGE","FILE_EXPIRED"].includes(e.message))
        body.append(button("重试","border",()=>{if(live())open(f,download);}));
    });
    async function render(){
      const blob=await read(f,live,(n,total)=>{status.textContent="正在读取 "+size(n)+" / "+size(total);});
      if(!live())return;
      const {mime,text}=await inspect(blob);
      if(!live())return;
      status.textContent=info({...f,size:blob.size})+(f.path&&f.path!==f.name?" · "+f.path:"");
      if(imageType.test(mime))body.append(picture(blob,mime));
      else if(text!==undefined)body.append(textPreview(text,f.line));
      else body.append(el("p","此文件可下载后用系统应用打开。","unavailable"));
      const result=el("div",null,"problem");
      result.setAttribute("role","alert");
      const exportFile=async()=>{
        result.textContent="";
        try{await save(blob,f.name,live);if(download&&live())close();}
        catch(e){if(live()&&e.message!=="CANCELLED")result.textContent=failure(e);}
      };
      const downloadButton=button(mobile?"保存到设备":"下载","primary",exportFile);
      downloadButton.prepend(icon("download"));
      const canReference=()=>live()&&f.path&&f.project===current?.project&&projectFiles()&&!$("text").disabled;
      const returnToChat=()=>{
        close();
        if($("modal").open)dismiss();
        if($("agentDialog").open)closeChild();
        resize();$("text").focus();
      };
      if(canReference()){
        actions.append(button("引用路径","border",()=>{
          if(!canReference()){result.textContent="当前无法引用项目文件。";return;}
          $("text").value+=($("text").value?" ":"")+"@"+f.path+" ";returnToChat();
        }));
        if(has("upload")&&blob.size&&blob.size<=8*MiB&&(imageType.test(mime)||text!==undefined&&blob.size<=262144)){
          actions.append(button("作为附件添加","border",()=>{
            if(!canReference()||!has("upload")){result.textContent="当前无法添加附件。";return;}
            const file=new File([blob],f.name,{type:mime});
            fromProject.add(file);
            try{addFiles([file]);returnToChat();}catch(e){result.textContent=failure(e);}
          }));
        }
      }
      actions.append(downloadButton);body.append(actions,result);
      if(download)downloadButton.click();
    }
  }
  return {card,cards,open,close,reset,inlineParts,links,tool};
})();
