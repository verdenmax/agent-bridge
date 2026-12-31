"use strict";
// One renderer and reader for drafts, immutable message parts and mutable host files.
// A path in assistant output is a hint, never a permission or a URL to navigate to.
// Resolve duplicate names on entry, never for every path in a long transcript.
function distinctFileRoot(path,paths){
  if(!path||!paths&&!catalog?.machine)return;
  const leaf=folderName(path);
  const peers=(paths||knownProjects(catalog,path)).filter(p=>folderName(p)===leaf);
  if(peers.length>1)return projectLabels(peers).get(path);
}
// An interrupted read can finish after the roster has already reconnected.
let fileConnection=0;
const uploadLimits=Object.freeze({count:8,file:4*1024*1024,total:32*1024*1024});
// Keep the distinguishing suffix when labels share a long prefix.
function splitFileName(title,name,extension=0){
  const stem=Array.from(name.slice(0,name.length-extension));
  if(stem.length<=10){title.textContent=name;return;}
  const start=stem.slice(0,-4).join("");
  title.classList.add("splitName");
  title.replaceChildren(el("bdi",start),el("bdi",name.slice(start.length)));
}
const messageFiles=(()=>{
  const MiB=1024*1024, fileLimit=filePreview.fileLimit, imageType=/^image\/(png|jpeg|webp|gif)$/;
  const overLimit=n=>Number.isInteger(n)&&n>fileLimit;
  const size=n=>n>=MiB?(n/MiB).toFixed(1)+" MiB":n>=1024?Math.ceil(n/1024)+" KiB":n+" B";
  function listedSize(n){
    const label=size(n);
    if(!overLimit(n))return label;
    return label===size(fileLimit)?"超过 64 MiB":label+" · 超出上限";
  }
  const type=f=>f.name.match(/\.([\da-z]{1,9})$/i)?.[1].toUpperCase()||"文件";
  const info=f=>[type(f),Number.isInteger(f.size)?size(f.size):null,f.line?"第 "+f.line+" 行":null].filter(Boolean);
  let generation=0,cacheVersion=0,lineObserver,titleObserver,pendingExport,syncActions,preview,projectPreview=false;
  const thumbs=new Map(),pendingThumbs=new Map(),readsByPage=new Map();
  function cancelExport(){
    const token=pendingExport;
    pendingExport=null;
    if(token)native({action:"cancelSave",token}).catch(()=>{});
  }
  let archiveBack,covered=[];
  function back(){
    if(preview?.cancelEdit)return preview.cancelEdit();
    if(!archiveBack?.())close();
  }
  function close(){
    archiveBack=null;$("fileParent").hidden=true;
    generation++;syncActions=null;projectPreview=false;
    cancelExport();
    preview?.dispose();preview=null;
    lineObserver?.disconnect();lineObserver=null;
    titleObserver?.disconnect();titleObserver=null;
    const dialog=$("fileViewer");
    if(dialog.querySelector('.fieldPicker[aria-expanded="true"]'))pickers.close();
    for(const lower of covered)lower.inert=false;
    covered=[];
    if(dialog.open)closeReaderDialog(dialog);
    dialog.querySelectorAll(".toast").forEach(tip=>tip.remove());
    $("fileBody").replaceChildren();
    $("fileTitle").textContent="";
  }
  function reset({keepFiles=false}={}){
    close();
    displays.reset();
    if(!keepFiles)fileSnapshots.clear();
    cacheVersion++;thumbs.clear();pendingThumbs.clear();readsByPage.clear();queued.clear();active.clear();
    visible?.disconnect();removals.disconnect();
  }
  function closeProject(){
    if(!projectPreview)return false;
    close();return true;
  }
  const locator=/(?:#L|:)([1-9]\d{0,7})(?:(?:C|:)\d+)?(?:-L?\d+(?:[C:]\d+)?)?/i;
  const lineSuffix=new RegExp(locator.source+"$","i");
  const validHint=s=>typeof s==="string"&&s!==""&&!/[\x00-\x1f\x7f-\x9f]/.test(s)&&!s.includes("[已隐藏]");
  // A local URI names a host path, never an alternate project root or a network share.
  const localScheme=/^(?:sandbox:|file:(?:\/\/(?:localhost)?)?)(?=\/(?![\\/]))/i;
  // Callers strip Markdown delimiters. Trimming the path itself can select a different file.
  function projectRef(path,thread,cwd,kind="path"){
    const root=thread?.project;
    if(!path||!root||typeof path!=="string")return;
    const windows=/^[A-Za-z]:[\\/]/.test(root.replace(/^\\\\\?\\/,""));
    const normalize=s=>s.replace(/^\\\\\?\\/,"").replaceAll("\\","/").replace(/\/+$/,"");
    const base=normalize(root);
    const fold=s=>windows?s.toLowerCase():s;
    const inside=s=>fold(s)===fold(base)||fold(s).startsWith(fold(base)+"/");
    const uri=kind!=="path"&&path.match(localScheme);
    if(uri)path=path.slice(uri[0].length);
    // A native citation carries its line separately. A literal #L2 may
    // distinguish two files in the same directory.
    const native=kind==="path"||kind==="citation"&&!uri;
    const suffix=!native&&path.match(lineSuffix);
    if(suffix)path=path.slice(0,-suffix[0].length);
    // Decode link destinations only. A native filename like "a%20b" is literal.
    if(kind==="link"||uri){
      if(windows)path=path.replace(/^\\\\\?\\/,"");
      if(/[?#]/.test(path))return;
      try{path=decodeURIComponent(path);}catch{return;}
    }
    if(!validHint(path)||/[\\/]$/.test(path))return;
    path=normalize(path);
    if(windows&&(kind==="link"||uri)&&/^\/[a-z]:\//i.test(path))path=path.slice(1);
    if(!path||path.startsWith("//")||uri&&windows&&!/^[a-z]:\//i.test(path))return;
    if(/^(\/|[a-z]:\/)/i.test(path)){
      if(!inside(path)){
        // Keep a structured citation readable without manufacturing a file handle.
        if(kind==="citation"&&!path.split("/").includes(".."))return {outside:true,name:path.split("/").at(-1)};
        return;
      }
      path=path.slice(base.length+1);
    }else{
      if(cwd!=null&&!validHint(cwd))return;
      const dir=cwd?normalize(cwd):base;
      if(!inside(dir))return;
      path=(fold(dir)===fold(base)?"":dir.slice(base.length+1)+"/")+path.replace(/^(\.\/)+/,"");
    }
    // The wire limit is on the decoded, project-relative UTF-8 path.
    if(!fitsBytes(path,2048))return;
    const parts=path.split("/");
    // A colon may be part of a POSIX timestamp in a structured path.
    if(path.includes(":")&&(windows||!native&&!uri||/^[a-z][\w+.-]*:/i.test(path)))return;
    if(parts.some(p=>!p||p==="."||p===".."||/[\x00-\x1f]/.test(p)))return;
    return {project:root,fileSession:thread.session,path,name:parts.at(-1),line:suffix?Number(suffix[1]):null};
  }

  // Parse the whole destination before formatting the label. In particular
  // an external link must not turn inline code in its label into a local path.
  const title=/[ \t]+(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\([^()]*\))/;
  const titleEnd=new RegExp(title.source+"$");
  const drive=/^[a-z]:\\/i;
  // Preserve native directory segments such as \(admin)\ and \[id]\.
  // Escaped parentheses in a Markdown filename still use normal link rules.
  const word=String.raw`\p{L}\p{M}\p{N}\p{So}_+%`;
  const segment=String.raw`(?:\([${word}.-]+\)|\[[${word}.-]+\])(?=\\)`;
  const groupPath=new RegExp(String.raw`\\${segment}`,"uy");
  function groupAt(text,i){
    groupPath.lastIndex=i;
    return groupPath.test(text);
  }
  function closing(text,start,extend){
    const open=text[start],label=open==="[",close=label?"]":")";
    // Quoted titles, code spans and <destinations> can themselves contain
    // unpaired brackets. Windows drive paths use backslashes as separators.
    const literal=label?/`[^`\n]*`/y:new RegExp("<[^>\\n]*>|"+title.source,"y");
    const windows=!label&&drive.test(text.slice(start+1,start+4));
    let depth=1;
    for(let i=start+1;!label||i-start<=2049;i++){
      if(i>=text.length){
        // Bound lookahead across lines even for an unclosed destination.
        if(i-start>2049)return -1;
        const next=extend?.();
        if(!next)break;
        text=next;
      }
      literal.lastIndex=i;
      if(literal.test(text)){i=literal.lastIndex-1;continue;}
      if(text[i]==="\\"&&!windows&&(label||!groupAt(text,i))){i++;continue;}
      if(text[i]===open)depth++;
      if(text[i]===close&&--depth===0)return i;
    }
    // A complete Markdown label wins. Otherwise keep the opening bracket
    // of a half-open interval literal and continue with the next token.
    if(label&&/^\[\s*[-+−\w.π∞]+\s*[,，]\s*[-+−\w.π∞]+\s*\)/.test(text.slice(start,start+2049)))return start;
    return -1;
  }
  // Block and table delimiters inside a complete Markdown reference are literal.
  function referenceEnd(text,start){
    const end=closing(text,start);
    return end>=0&&text[end+1]==="("?closing(text,end+1):end;
  }
  function destination(raw){
    const target=raw.trim().replace(titleEnd,"");
    const path=target.startsWith("<")&&target.endsWith(">")?target.slice(1,-1):target;
    return drive.test(path)?path:path.replace(/\\([()])/g,(raw,c,i)=>groupAt(path,i)?raw:c);
  }
  // Message nodes can outlive an individual file grant. Update only their
  // host-path controls, leaving embedded files, text selections and tool state alone.
  const inScope=f=>catalog?.files&&(f.root||withinFileScope(f.project)&&
    (catalog.machine||!f.project||catalog.project===f.project))&&
    (catalog.file_policy?.hidden||!f.path.split("/").some(p=>p.startsWith(".")));
  function syncReference(control,f=control.fileReference){
    if(!control.fileReference)bindMenu(control,f,()=>!control.disabled&&!control.closest("dialog:not([open])"));
    control.fileReference=f;
    control.disabled=!inScope(f);
  }
  function syncReferences(){
    fileSnapshots.clear();
    for(const control of document.querySelectorAll(".fileLink,.fileOpen")){
      if(control.fileReference)syncReference(control);
    }
    displays.syncDisplay({onlyPaths:true});
  }
  function onlineLink(f,label){
    const b=button(label||f.name,"fileLink",()=>{if(!$("choicePanel").open)open(f);});
    if(!label)b.dataset.fileName=f.name;
    syncReference(b,f);
    b.title=f.path+(f.line?" · 第 "+f.line+" 行":"");b.prepend(icon("document"));
    return b;
  }
  // External Markdown links stay web links and never enter the project file resolver.
  function externalTarget(raw){
    let url=raw.replace(/[.,，。；：、!?！？]+$/u,"");
    for(const [close,open] of [[")","("],["]","["],["}","{"]])
      while(url.endsWith(close)&&[...url].filter(c=>c===close).length>[...url].filter(c=>c===open).length)
        url=url.slice(0,-1);
    return url;
  }
  function externalLink(raw,label){
    let url;
    try{
      const parsed=new URL(externalTarget(raw));
      if(!["http:","https:"].includes(parsed.protocol)||!parsed.host||parsed.username||parsed.password)return;
      url=parsed.href;
    }catch{return;}
    const a=el("a",label||url,"webLink");
    a.href=url;a.target="_blank";a.rel="noopener noreferrer";a.title=url;
    if(mobile)a.onclick=event=>{
      event.preventDefault();
      native({action:"openLink",url}).catch(()=>{});
    };
    return a;
  }
  // Keep absolute and explicitly relative paths together across spaces:
  // the tail of "./初稿 A/file.txt" could name another file. Stop at the first filename.
  // Scoped packages and image scale suffixes are common after a path
  // separator. Keep bare addresses and URL authorities out of this grammar.
  const prefixed=String.raw`(?:(?:[a-z]:|\.)[\\/]|/)(?:[${word}@./\\ -]|${segment})+?`;
  const relative=String.raw`[${word}-]+[\\/](?:[${word}@./\\-]|${segment})+`;
  const local=localScheme.source.slice(1)+String.raw`/(?:[a-z]:/)?[${word}@./-]+`;
  const standalone=String.raw`(?:${local}|${prefixed}|${relative})\.[\w-]{1,12}(?:${locator.source})?`;
  const paths=new RegExp(String.raw`(?:^|[\s,，。；：、(（“‘「<])(${standalone})(?=$|[\s,，。；：、)）”’」>]|\.(?:$|\s))|(\b[a-z][\w+.-]*://\S+)`,"giu");
  const documentName=/\.(?:md|mdown|markdown|mkd|txt|[ct]sv|jsonl?|docx?|pptx?|xlsx?|od[pts]|rtf|pdf|ipynb|epub|zip|7z|rar|tar|gz|tgz|bz2|tbz2?|xz|txz|zst|zstd|tzst|png|jpe?g|gif|webp|heic|avif|bmp|tiff?|mp[34]|mov|m4[av]|webm|wav|ogg|flac)$/i;
  // Inline code may contain an entire command or a glob. Offer ambiguous
  // paths with spaces through explicit ./ paths or Markdown destinations.
  function codePath(raw){
    // Common prose in coding conversations. An explicit ./ path, a line
    // locator or a Markdown link can still name a file with this spelling.
    if(/^(?:console\.log|(?:node|next|nuxt|vue|react|express)\.js)$/i.test(raw))return false;
    if(localScheme.test(raw))return true;
    const path=raw.replace(lineSuffix,"");
    if(/^(?:Dockerfile|Makefile|CMakeLists\.txt|Jenkinsfile|Containerfile)$/.test(path))return true;
    if(!/^(?:[a-z]:)?[^\n<>:*?{}|]+\.(?:7z|[a-z][\w-]{0,11})$/i.test(path))return false;
    if(/[\\/]/.test(path)){
      const args=path.match(/^(\S+)\s+(\S+)/);
      if(!args)return true;
      // A script, interpreter or flag before another filename is a
      // command. Keep ordinary spaces in paths such as ./初稿 A/文件.md.
      const program=args[1].split(/[\\/]/).at(-1);
      return !/^[a-z][\w.+-]*$/i.test(args[1])&&!/^(?:--?\S|\.{1,2}[\\/])/.test(args[2])&&
        !/^(?:python[\d.]*|node|bash|sh|pwsh|.+\.(?:[cm]?[jt]s|py|sh|ps1|exe|bat|cmd))$/i.test(program);
    }
    return !/\s/.test(path)&&(filePreview.codeNames.test(path)||
      documentName.test(path)||/\.(?:html?|log)$/i.test(path));
  }
  // Parse attributes in order without evaluating escapes such as \t in Windows
  // paths. Incomplete or conflicting citations must never expose a partial path.
  function citation(text,start){
    const attr=/[ \t]*([a-zA-Z_][\w-]*)[ \t]*=[ \t]*(?:"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|([^\s{}"'=]+))(?=[ \t}])/y;
    const close=/[ \t]*}/y,fields=new Map();
    let valid=true;
    for(let i=start;i-start<=8192;){
      close.lastIndex=i;
      if(close.test(text)){
        const path=valid&&fields.get("path");
        const line=fields.get("line_range_start");
        return {end:close.lastIndex,path,line:/^[1-9]\d{0,7}$/.test(line)?Number(line):null};
      }
      attr.lastIndex=i;
      const pair=attr.exec(text);
      if(!pair)return;
      const [,key,double,single,bare]=pair;
      if(fields.has(key))valid=false;
      fields.set(key,(double??single??bare).replace(/\\(["'\\])/g,"$1"));
      i=attr.lastIndex;
    }
  }
  // A literal star in a formula or code span cannot close bold text.
  // Outside those spans a lone star still stops the match, e.g. **/*.md.
  function strongEnd(text,start){
    const parts=/\\[\\$(\[]|\$\$?|``[^\n]*?``|`[^`\n]+`|\*/g;
    parts.lastIndex=start;
    let match;
    while((match=parts.exec(text))){
      if(match[0]==="*")return match.index>start&&text[match.index+1]==="*"?match.index+2:-1;
      const source=replyMath.sourceAt(text,match.index,match[0]);
      if(source)parts.lastIndex=match.index+source.length;
    }
    return -1;
  }
  function inline(node,text,thread,cwd,refs,more){
    const link=thread?.offline?offlineFiles.reference:onlineLink;
    function extend(){
      const line=more?.();
      if(!line)return;
      text+="\n"+line;
      return text;
    }
    function record(f,implicit=false){
      const old=refs?.get(f.path);
      if(refs&&(!old||f.line&&!old.line)){
        if(implicit&&(!old||old.implicit))f.implicit=true;
        refs.set(f.path,f);
      }else if(old&&!implicit)delete old.implicit;
      return f;
    }
    const ref=(raw,kind="reference")=>projectRef(raw,thread?.offline||thread,cwd,kind);
    function plain(s){
      // Only a standalone filename, never an argument or the end of a longer path.
      if(s===text&&documentName.test(s)&&/^[\p{L}\p{M}\p{N}_+%.-]+$/u.test(s)){
        const f=ref(s);
        if(f){node.append(link(record(f,true),s));return;}
      }
      // Bare names are handled above. Every path below needs a directory
      // separator and an extension. Avoid compiling the Unicode matcher for prose.
      if(!s.includes(".")||!/[\\/]/.test(s)){if(s)node.append(s);return;}
      let pos=0;
      for(const match of s.matchAll(paths)){
        // The locator keeps its line number in a capture, so the URL branch
        // is group 3. Do not mistake `:7` in a local path for an URL.
        if(match[3]){
          const raw=externalTarget(match[3]);
          const a=externalLink(raw,raw);
          if(!a)continue;
          node.append(s.slice(pos,match.index),a);
          pos=match.index+raw.length;
          continue;
        }
        if(!match[1])continue;
        const raw=match[1],f=ref(raw);
        if(!f)continue;
        node.append(s.slice(pos,match.index+match[0].length-raw.length),link(record(f,true),raw));
        pos=match.index+match[0].length;
      }
      if(pos<s.length)node.append(s.slice(pos));
    }
    const parts=/\\[\\$(\[]|\$\$?|:codex-file-citation(?:\[[^\]\n]{0,256}\])?\{|!?\[|``[^\n]*?``|`[^`\n]+`|`+|\*\*(?!\*)/g;
    let pos=0,match,pathsInLine,path;
    while((match=parts.exec(text))){
      let [token]=match;
      if(token==="**"){
        const end=strongEnd(text,parts.lastIndex);
        if(end<0)continue;
        token=text.slice(match.index,end);
        parts.lastIndex=end;
      }
      if(token.startsWith("\\")||token.startsWith("$")){
        // Only suppress a math delimiter inside a complete standalone
        // filename. Scan lazily and in order, including app\[id]\page.tsx.
        if(groupAt(text,match.index)){
          pathsInLine??=text.matchAll(paths);
          while(!path||path.index+path[0].length<=match.index){
            path=pathsInLine.next().value;
            if(!path)break;
          }
          if(path?.[1]&&path.index<match.index)continue;
        }
        const math=replyMath.inline(text,match.index,token);
        // A partial TeX span may contain a Markdown-looking path. Keep it
        // literal until its closing delimiter arrives, just like a link label.
        if(!math&&replyMath.unfinished(text,match.index,token)){
          plain(text.slice(pos,match.index));node.append(text.slice(match.index));return;
        }
        if(!math)continue;
        plain(text.slice(pos,match.index));
        node.append(math);
        parts.lastIndex=match.index+math.source.length;
      }else if(token.startsWith(":codex-file-citation")){
        plain(text.slice(pos,match.index));
        const item=citation(text,parts.lastIndex);
        if(!item){node.append(text.slice(match.index));return;}
        const f=text[match.index-1]!=="\\"&&item.path&&ref(item.path,"citation");
        if(f?.outside){
          const label=el("span",f.name+"（不在当前任务目录）");
          label.title=item.path;
          node.append(label);
        }else if(f){
          f.line??=item.line;
          node.append(link(record(f),f.name));
        }else node.append(text.slice(match.index,item.end));
        parts.lastIndex=item.end;
      }else if(token.endsWith("[")){
        // A literal backslash before a bracket cannot introduce a link
        // on the following line. Leave that line to the block renderer.
        const escaped=text[match.index-1]==="\\";
        const end=closing(text,parts.lastIndex-1,escaped?undefined:extend);
        // During append, a label may still acquire an external destination.
        // Leave it literal until the next character resolves the ambiguity.
        if(end<0||end===text.length-1){
          plain(text.slice(pos,match.index));node.append(text.slice(match.index));return;
        }
        // Reference links and definitions are literal. A filename inside
        // either label says nothing about the actual destination.
        if(text[end+1]===":"&&!text.slice(0,match.index).trim()){
          node.append(text.slice(pos));return;
        }
        if(text[end+1]!=="("){
          const reference=/^[ \t]*\[/.exec(text.slice(end+1));
          if(!reference)continue;
          const tail=closing(text,end+reference[0].length,extend);
          // In "[1][file](path)" the second label owns its own destination.
          const stop=tail<0?text.length:text[tail+1]==="("?end+1:tail+1;
          plain(text.slice(pos,match.index));node.append(text.slice(match.index,stop));
          pos=parts.lastIndex=stop;continue;
        }
        const through=closing(text,end+1,extend);
        plain(text.slice(pos,match.index));
        if(through<0){node.append(text.slice(match.index));return;}
        const singleLine=!text.slice(match.index,through).includes("\n");
        const target=destination(text.slice(end+2,through));
        const caption=text.slice(parts.lastIndex,end).replace(/^(`|\*\*)(.+)\1$/,"$2");
        const label=caption.trim()?caption:"";
        const external=singleLine&&!escaped&&externalLink(target,label);
        const f=external?null:singleLine&&!escaped&&ref(target,"link");
        if(external&&token!=="![")node.append(external);
        else if(!f)node.append(text.slice(match.index,through+1));
        else if(thread?.offline||token!=="!["||label&&(match.index||through+1<text.length||node.matches?.("li,td,th")))
          node.append(link(record(f),label));
        else if(refs){
          // A standalone picture or one without a caption may have no
          // other link when the user hides reply cards. Keep its position.
          const fallback=el("span",null,"imageReference");
          fallback.hidden=!fileDisplay.inline();
          fallback.append(link(record(f),label));
          node.append(fallback);
        }else node.append(card(f));
        parts.lastIndex=through+1;
      }else{
        plain(text.slice(pos,match.index));
        if(token.startsWith("`")){
          if(/^`+$/.test(token)){node.append(text.slice(match.index));return;}
          const code=el("code"),ticks=token.startsWith("``")?2:1,raw=token.slice(ticks,-ticks);
          const f=ticks===1&&codePath(raw)&&ref(raw);
          code.append(f?link(record(f,true),raw):raw);
          node.append(code);
        }else{
          const strong=el("strong");
          inline(strong,token.slice(2,-2),thread,cwd,refs);node.append(strong);
        }
      }
      pos=parts.lastIndex;
    }
    plain(text.slice(pos));
  }

  // A grant revision invalidates issued IDs even when the conversation remains
  // readable. Share the page check across concurrent reads. Allow one check
  // to open the file and at most one more if a revision interrupts a transfer.
  async function attachment(f,offset,live,recovery,length){
    const {session,id,before}=f;
    const get=()=>rpc("attachment",{session,id,offset,length});
    if(offset&&recovery.resumed)return get();
    const key=json([session,before]);
    const batch=readsByPage.get(key)||{count:0};
    readsByPage.set(key,batch);batch.count++;
    try{return await get();}
    catch(e){
      // Archives and attached terminals can reconstruct bytes from native history.
      // A managed in-memory timeline alone has only the expired reference.
      const recoverable=e.message==="FILE_EXPIRED"&&/^(log|codex|claude)-/.test(session);
      if(!live()||!session||!id||e.message!=="DENIED"&&!recoverable)throw e;
      if(offset)recovery.resumed=true;
      // Bind recovery to the grant at the time of the page read. An old
      // thumbnail can fail after a newer preview has started its recovery.
      const revision=catalog?.grant_revision;
      if(!batch.page||batch.revision!==revision){
        batch.revision=revision;
        batch.page=rpc("transcript",{session,before});
      }
      const page=await batch.page;
      if(!live())throw Error("CANCELLED");
      if(!page.events.some(e=>e.attachments?.some(p=>p.id===id&&p.size===f.size)))throw Error("FILE_EXPIRED");
      return get();
    }finally{
      if(!--batch.count&&readsByPage.get(key)===batch)readsByPage.delete(key);
    }
  }
  const zipHeader=b=>b[0]===80&&b[1]===75&&(b[2]===3&&b[3]===4||b[2]===5&&b[3]===6);
  function fileTarget(f){
    const selector=f.root?{root:f.root}:f.fileSession&&catalog.file_policy?{session:f.fileSession}:{project:f.project};
    return {...selector,path:f.path};
  }
  const revealLabel="打开所在文件夹",revealing=new Map(),revealFeedback=new WeakMap();
  const canReveal=f=>!mobile&&catalog?.file_policy?.reveal&&f.path&&!f.local&&inScope(f);
  const locationError=host=>host===document.body?$("banner"):host===$("modal")?$("dialogError"):
    host===$("agentDialog")?$("agentError"):host.querySelector(".problem");
  function clearLocation(host,key){
    const prior=revealFeedback.get(host);
    if(!prior||key&&key!==prior.key)return;
    revealFeedback.delete(host);
    prior.tip?.remove();
    const notice=locationError(host);
    if(!prior.error||notice?.textContent!==prior.error)return;
    if(host===document.body)recovered("action");
    else notice.replaceChildren();
  }
  async function reveal(f,live,host){
    if(!canReveal(f))return;
    // A menu can close long before the file manager answers. Share the
    // dispatch with a preview retry, but let only the latest caller report.
    const args=fileTarget(f),key=json(args),page=sheetPage,turn=version;
    clearLocation(host);
    const result={key},notice=locationError(host),before=notice?.firstChild;
    revealFeedback.set(host,result);
    const current=()=>page===sheetPage&&turn===version&&live()&&revealFeedback.get(host)===result;
    if(!revealing.has(key))revealing.set(key,rpc("reveal_file",args).finally(()=>revealing.delete(key)));
    try{
      await revealing.get(key);
      if(!current())return;
      // A successful preview retry also resolves this file's menu error.
      if(host===$("fileViewer"))clearLocation(covered.at(-1)||document.body,key);
      result.tip=flash("已请求电脑打开所在文件夹",host);
    }catch(e){
      if(!current()||notice?.firstChild!==before)return;
      const error=e.message==="DENIED"?Error("无法定位文件，请确认文件仍在原位置且有访问权限。"):e;
      result.error=failure(error);
      throw error;
    }
  }
  // One version for the entire preview, including member reads after Back.
  // A source outlives a particular view. Each read supplies its own liveness check.
  function byteSource(f){
    if(!f.local){
      function request(offset,length,version,live,recovery,representation){
        if(!f.path)return attachment(f,offset,live,recovery,length);
        if(!catalog?.files||!f.root&&!catalog.machine&&catalog.project!==f.project&&!!f.project)throw Error("DENIED");
        return rpc("file_chunk",{...fileTarget(f),offset,version,length,...representation});
      }
      const source=fileSnapshots.source(f,request);
      async function derived(entry,signal){
        const pdf=entry==="office";
        if(!pdf&&!catalog?.file_policy?.archive_entries)throw Error("请更新电脑端后再按需浏览此压缩包。");
        const pinned=source.version;
        const reader=fileSnapshots.source(f,async(offset,length)=>{
          const reply=await request(offset,length,pinned,null,null,pdf?{office_pdf:true}:{archive_entry:entry});
          if(!pinned||(pdf?reply.source_version:reply.version)!==pinned)throw Error("FILE_CHANGED");
          return reply;
        },[pinned,entry]);
        return reader.read(0,undefined,()=>!signal.aborted);
      }
      if(f.path){
        source.member=derived;
        if(catalog?.file_policy?.office_pdf)source.pages=signal=>derived("office",signal);
      }
      return source;
    }
    const total=f.local.size,ranges=new Map();
    let changed=false;
    function expectRange(start,view){
      ranges.set(start,new Uint8Array(view.buffer,view.byteOffset,view.byteLength));
    }
    async function read(start,length,live,progress,probe){
      if(!live())throw Error("CANCELLED");
      if(changed)throw Error("FILE_CHANGED");
      if(overLimit(total))throw Error("FILE_TOO_LARGE");
      if(probe){
        const head=await localBytes(f.local.slice(0,12),f.name);
        if(probe(new Uint8Array(head),total))return null;
      }
      if(length===undefined){
        const copy=await localCopy(f.local,f.name,fileLimit);
        // Compare the immutable copy being exported, not a new disk read.
        for(const [offset,expected] of ranges){
          if(!live())throw Error("CANCELLED");
          const bytes=new Uint8Array(await copy.slice(offset,offset+expected.length).arrayBuffer());
          if(expected.some((value,i)=>bytes[i]!==value)){
            changed=true;throw Error("FILE_CHANGED");
          }
        }
        return copy;
      }
      if(start+length>total)throw Error("FILE_CHANGED");
      return f.local.slice(start,start+length);
    }
    return {read,size:total,expectRange:copies.has(f.local)?undefined:expectRange};
  }
  // Four concurrent reads. Keep later cards eligible while they are visible.
  const jobs=new WeakMap(),queued=new Set(),active=new Map();
  // A row that already scrolled off screen may be replaced without another
  // intersection event. Watch for this only while a visible card is waiting.
  const removals=new MutationObserver(changes=>{
    if(changes.some(change=>change.removedNodes.length))pump();
  });
  function pump(){
    // Only live projections own slots. A cancelled RPC can complete much
    // later, including after a new job has taken ownership of the same row.
    for(const box of active.keys())if(!box.isConnected)active.delete(box);
    while(active.size<4&&queued.size){
      const box=queued.values().next().value;
      queued.delete(box);
      visible?.unobserve(box);
      const start=jobs.get(box);
      if(!box.isConnected||!start)continue;
      jobs.delete(box);
      active.set(box,start);
      start(fileConnection).finally(()=>{
        if(active.get(box)===start){
          active.delete(box);
          const interrupted=box.dataset.retryPreview;
          if(box.isConnected&&interrupted!==undefined){
            if(online&&Number(interrupted)!==fileConnection)schedule(box,start);
            else jobs.set(box,start);
          }
        }
        pump();
      });
    }
    if(queued.size)removals.observe(document.body,{childList:true,subtree:true});
    else removals.disconnect();
  }
  const visible=typeof IntersectionObserver==="undefined"?null:new IntersectionObserver(entries=>{
    for(const entry of entries){
      if(entry.isIntersecting&&jobs.has(entry.target))queued.add(entry.target);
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
      const img=el("img");img.alt="";img.decoding="async";
      // Keep large local images out of JS strings. Revoke even if the chip
      // was removed or the file became unavailable during decoding.
      const local=src instanceof Blob;
      const url=local?URL.createObjectURL(src):src;
      img.onload=img.onerror=event=>{
        img.onload=img.onerror=null;
        if(local)URL.revokeObjectURL(url);
        if(event.type==="load"&&live()&&box.isConnected)box.replaceChildren(img);
      };
      img.src=url;
    };
    const start=async started=>{
      if(!live()||!box.isConnected)return;
      if(f.local)return show(f.local);
      const key=json([f.session,f.id]);
      if(thumbs.has(key))return show(thumbs.get(key));
      let job=pendingThumbs.get(key);
      if(job?.needed())job.boxes.add(box);
      else{
        // Keep a shared thumbnail only while at least one consumer remains
        // in the timeline. A detached row must not stall an explicit open.
        const boxes=new Set([box]);
        const needed=()=>live()&&Array.from(boxes).some(b=>b.isConnected);
        const result=byteSource(f).read(0,undefined,needed).then(blob=>new Promise((ok,fail)=>{
          const r=new FileReader();r.onload=()=>ok(r.result);r.onerror=fail;r.readAsDataURL(blob.slice(0,blob.size,f.mime));
        }));
        // A second mention can join this same request after reconnect.
        job={boxes,needed,result,started};
        pendingThumbs.set(key,job);
      }
      try{
        const src=await job.result;
        if(job.needed()&&pendingThumbs.get(key)===job){
          thumbs.set(key,src);
          if(thumbs.size>12)thumbs.delete(thumbs.keys().next().value);
        }
        show(src);
      }catch(e){
        if(live()&&connectionInterrupted(e))box.dataset.retryPreview=job.started;
      }finally{if(pendingThumbs.get(key)===job)pendingThumbs.delete(key);}
    };
    schedule(box,start);
  }
  function schedule(box,start){
    delete box.dataset.retryPreview;
    jobs.set(box,start);
    if(visible)visible.observe(box);else{queued.add(box);queueMicrotask(pump);}
  }
  function reconnect(){
    ++fileConnection;
    $("fileViewer").dispatchEvent(new Event("reconnect"));
    // Both thumbnails and excerpts rejoin the normal visibility queue.
    for(const box of document.querySelectorAll("[data-retry-preview]")){
      const start=jobs.get(box);
      if(start)schedule(box,start);
    }
  }
  function unschedule(box){
    delete box.dataset.retryPreview;
    visible?.unobserve(box);jobs.delete(box);queued.delete(box);
    if(!queued.size)removals.disconnect();
    if(active.delete(box)&&queued.size)queueMicrotask(pump);
  }
  const displays=createFileCards({source:byteSource,inspect,schedule,unschedule,size:listedSize,type});
  const directorySize=f=>f.size!=null?listedSize(f.size):displays.limited(f)?"超过 64 MiB":"";
  // An empty relative folder is a project copy at the root. An absent
  // folder belongs to a local file, even if the name and size are identical.
  function localAttachments(files){
    return files.map(file=>{
      const path=fromProject.get(file)?.normalize("NFC"),name=file.name.normalize("NFC");
      const copies=files.filter(other=>fromProject.get(other)?.normalize("NFC")===path&&other.name.normalize("NFC")===name);
      const copyNumber=copies.length>1?copies.indexOf(file)+1:0;
      return {local:file,name:file.name,mime:file.type,size:file.size,copyNumber};
    });
  }
  function copyLabel({local:file,copyNumber},shortFolder){
    const path=fromProject.get(file);
    if(path===undefined&&!copyNumber)return;
    const folder=path===undefined?"本机 "+copyNumber:path||"项目根目录";
    const prefix=path!==undefined&&copyNumber?"副本 "+copyNumber+" · ":"";
    return {folder:prefix+(shortFolder||folder),title:prefix+(path?path+file.name:file.name+"（"+folder+"）")};
  }
  // Ellipses can hide more than one difference, e.g. both the region
  // and the quarter. Let only similar names use an extra line if needed.
  function similarNames(files){
    const prefixes=new Map(),similar=new Set();
    for(const {name} of files){
      if(!name)continue;
      const key=Array.from(name).slice(0,4).join("");
      const prior=prefixes.get(key);
      if(prior){similar.add(name);similar.add(prior);}
      else prefixes.set(key,name);
    }
    return similar;
  }
  function folderHints(paths){
    const labels=projectLabels(paths);
    return path=>{
      const suffix=labels.get(path);
      if(suffix?.includes("/"))return (suffix===path?"":"…/")+suffix.slice(0,suffix.lastIndexOf("/")+1);
    };
  }
  function fileName(f,similar){
    if(similar)return el("b",f.name,"similarName");
    const title=el("b"),ext=type(f),name=f.name;
    splitFileName(title,name,ext==="文件"?0:ext.length+1);
    return title;
  }
  // A download or folder request can finish before the second click.
  // Keep the guard local to this control and allow keyboard activation.
  function guardFileAction(control){
    if(mobile)return;
    let last;
    control.addEventListener("click",event=>{
      if(!event.detail){last=null;return;}
      if(repeatTap(last,event)){event.stopImmediatePropagation();return;}
      last={x:event.clientX,y:event.clientY,time:event.timeStamp};
    },true);
  }
  function card(f,{draft=false,preview=false,folder:shortFolder,similar,hint,previous}={}){
    const box=el("span",null,draft?"fileCard chip":"fileCard");
    // A new sibling can change a draft label without changing the image.
    const mark=previous?.querySelector(".fileMark")||el("span",null,"fileMark");
    if(!preview&&!previous){mark.append(icon("document"));thumbnail(mark,f);}
    const b=button("","fileOpen",()=>{if(!$("choicePanel").open)open(f);}),label=el("span",null,"fileLabel");
    // The adjacent save button can bypass preview. Identify its source on touch screens too.
    const copy=copyLabel(f,shortFolder);
    const folder=copy?.folder||f.path?.slice(0,-f.name.length);
    const target=copy?.title||(folder||"")+f.name+(f.nameOrder?"（"+f.nameOrder+"）":"");
    const metadata=preview?[]:info(f);
    if(f.nameOrder&&!preview)metadata[0]=f.nameOrder;
    label.append(fileName(f,similar));
    if(folder&&!preview){
      const origin=el("small",null,"fileFolder"),path=el("bdi",folder);
      if(shortFolder||f.copyNumber)origin.classList.add("shortFolder");
      path.dir="ltr";origin.append(path);label.append(origin);
      metadata.shift(); // Use the type's space for the folder. Keep sizes and line numbers.
    }
    if(metadata.length){
      const detail=el("small",null,f.nameOrder?"nameOrder":"");
      metadata.forEach((part,i,all)=>detail.append(el("span",part+(i+1<all.length?" · ":""))));
      label.append(detail);
    }
    b.title=target+(f.line?" · 第 "+f.line+" 行":"");b.setAttribute("aria-label","预览 "+target);b.append(mark,label);box.append(b);
    if(f.path)syncReference(b,f);
    if(!draft){
      const save=button("","fileSave",()=>open(f,"save"));
      guardFileAction(save);
      save.title=filePreview.saveLabel()+" "+target;save.setAttribute("aria-label",save.title);
      if(f.path){
        save.classList.add("projectSave");
        save.hidden=displays.limited(f);
      }
      save.append(icon("download"));box.append(save);
      if(preview)displays.attach(box,f,shortFolder||folder,hint);
    }
    return box;
  }
  function cards(e,thread,refs,bubble,prior){
    // Keep inline actions independent of the optional cards beneath a reply.
    // Reuse the parsed references on mode changes, without reparsing Markdown.
    if(bubble&&refs&&!thread?.offline){
      bubble.toggleAttribute("data-file-refs",refs.size>0);
      bubble.syncCitations=null;
      if(refs.size){
        // A second uncaptioned link can arrive later. Update the generated
        // labels in place, never the author's text or the original targets.
        const unnamed=bubble.querySelectorAll(".fileLink[data-file-name]");
        if(unnamed.length){
          const labels=projectLabels(refs.keys());
          for(const link of unnamed){
            const label=labels.get(link.fileReference.path);
            if(link.lastChild.data!==label)link.lastChild.data=label;
          }
        }
        const {attachments,cwd,pageEnd}=e;
        bubble.syncCitations=()=>{
          for(const fallback of bubble.querySelectorAll(".imageReference"))fallback.hidden=!fileDisplay.inline();
          const previous=bubble.parentNode.querySelector(":scope > .replyFiles");
          const list=renderCards({attachments,cwd,pageEnd},thread,refs,bubble,previous);
          if(list&&!list.parentNode)bubble.after(list);
        };
      }
    }
    return renderCards(e,thread,refs,bubble,prior);
  }
  // The host preserves file order but never receives the draft's folders.
  // Label only same-name embedded items within this message, including offline.
  function orderedFiles(parts){
    if(!parts||parts.length<2)return parts;
    const groups=new Map();
    parts.forEach((part,index)=>{
      if(!part?.id||part.local||part.path||typeof part.name!=="string")return;
      const key=part.name.normalize("NFC");
      if(!groups.has(key))groups.set(key,[]);
      groups.get(key).push(index);
    });
    let labeled;
    for(const group of groups.values())if(group.length>1){
      labeled??=parts.slice();
      group.forEach((index,i)=>labeled[index]={...parts[index],nameOrder:"同名 "+(i+1)+"/"+group.length});
    }
    return labeled||parts;
  }
  function renderCards(e,thread,refs,bubble,prior){
    const attachments=orderedFiles(e.attachments);
    if(thread?.offline){
      if(!attachments?.length)return null;
      const list=el("div",null,"fileCards");
      for(const part of attachments){
        const f=part?.path?projectRef(part.path,thread.offline,e.cwd):{...part,session:thread.offline.session};
        list.append(f&&!part?.unavailable?offlineFiles.reference(f):el("small","附件未保存到本机"));
      }
      return list;
    }
    const preview=!!refs;
    const files=[],seen=new Set();
    for(const part of attachments||[]){
      // Older hosts can send an empty image path next to a usable attachment.
      const path=typeof part?.path==="string"?part.path:"";
      let f;
      if(!part?.unavailable){
        if(path){
          f=projectRef(path,thread,e.cwd);
          if(f&&Number.isInteger(part.line)&&part.line>0&&part.line<=99999999)f.line=part.line;
        }else if((part?.local||part?.id)&&typeof part.name==="string"&&part.name)
          f={...part,session:thread?.session,before:e.pageEnd};
      }
      if(f?.path){
        if(seen.has(f.path))continue;
        seen.add(f.path);f=refs?.get(f.path)||f;
        delete f.implicit;
      }
      files.push(f||path||"附件不可用");
    }
    if(refs&&!fileDisplay.inline())for(const [path,f] of refs)if(!seen.has(path))files.push(f);
    if(!files.length){prior?.remove();return null;}
    const list=prior||el("div",null,preview?"fileCards replyFiles":"fileCards");
    // Keep the distinguishing segment visible when basenames collide.
    // Full paths remain on the open and save targets.
    const folderFor=preview&&files.length>1?folderHints(files.filter(f=>f.path).map(f=>f.path)):null;
    const names=files.length>1?similarNames(files):null;
    // An append can reuse the original inline controls. Observe the actual
    // link in this bubble, never a discarded node or a same-named file.
    const hints=bubble&&files.some(f=>f.implicit)?
      new Map(Array.from(bubble.querySelectorAll(".fileLink"),link=>[link.fileReference?.path,link])):null;
    // Streaming Markdown is reparsed, but stable cards keep their preview,
    // menu target and pending reads. A changed destination owns a new card.
    let i=0;
    for(const f of files){
      const folder=folderFor?.(f.path),similar=!!folder||!!names?.has(f.name);
      const hint=f.implicit&&hints?.get(f.path);
      const key=json(f),old=list.children[i++];
      const reuse=old?.cardKey===key&&!f.local;
      const node=reuse?old:typeof f==="string"?el("small",f):card(f,{preview,folder,similar,hint});
      if(reuse){
        node.updateHint?.(hint);
        // A second similar filename can arrive while this one's menu is
        // open. Only its label changes, never the action or loaded preview.
        if(node.similar!==similar)node.querySelector(".fileLabel b").replaceWith(fileName(f,similar));
        if(node.folderHint!==folder)
          node.querySelector(".fileDirectory").textContent=folder||f.path.slice(0,-f.name.length);
      }else if(old)old.replaceWith(node);else list.append(node);
      if(node.folderHint!==folder)node.classList.toggle("sameName",!!folder);
      node.cardKey=key;node.similar=similar;node.folderHint=folder;
    }
    while(list.childElementCount>i)list.lastChild.remove();
    return list;
  }
  function tool(e,thread,parent){
    let input;
    try{input=JSON.parse(e.input);}catch{}
    // A clipped input may carry separate path hints. Invalid work directories
    // must never retarget relative paths to a same-named file at project root.
    const files=[],paths=new Map(),cwd=e.cwd??input?.cwd;
    for(const part of e.attachments||[]){
      if(part?.unavailable||part?.id||part?.local)files.push(part);
      else paths.set(part?.path,part?.line);
    }
    const include=path=>{if(!paths.has(path))paths.set(path,null);};
    // A rejected invocation isn't evidence that it opened or produced a file.
    if(e.status!=="denied"&&(cwd==null||validHint(cwd))){
      if(e.name==="fileChange"&&Array.isArray(input?.changes)){
        for(const change of input.changes.slice(0,12))include(change?.path);
      }
      if(["imageView","imageGeneration"].includes(e.name)){
        const saved=input?.savedPath;
        include(saved==null||saved===""?input?.path:saved);
      }
      if(e.name==="view_image")include(input?.path);
      if(e.name==="NotebookEdit")include(input?.notebook_path);
      if(["Read","Write","Edit","MultiEdit"].includes(e.name))include(input?.file_path);
      for(const [path,line] of paths)if(validHint(path))files.push({path,line});
    }
    if(!files.length)return null;
    // Output can grow while a preview covers this tool. Restore focus to the
    // same button only while its file, binding and history cursor still match.
    const key=!files.some(f=>f?.local)&&json([thread.session,thread.project,e.pageEnd,cwd,files]);
    const prior=parent?.querySelector(":scope > .fileCards");
    if(key&&prior?.toolFiles===key)return prior;
    const list=cards({attachments:files,pageEnd:e.pageEnd,cwd},thread,new Map());
    list.toolFiles=key;
    return list;
  }

  // Detect content from bytes. Never give a file URL, HTML, SVG or PDF an
  // executable context inside the privileged console or its WebView.
  function signature(head,upload=false){
    const starts=(...sig)=>sig.every((b,i)=>head[i]===b);
    if(starts(137,80,78,71,13,10,26,10))return {mime:"image/png"};
    if(starts(255,216,255))return {mime:"image/jpeg"};
    if(starts(71,73,70,56,55,97)||starts(71,73,70,56,57,97))return {mime:"image/gif"};
    if(starts(82,73,70,70)&&String.fromCharCode(...head.slice(8))==="WEBP")return {mime:"image/webp"};
    if(starts(37,80,68,70,45))return {mime:"application/pdf"};
    if(zipHeader(head))return {mime:"application/zip"};
    // Media detection is for playback only. A text upload may begin with ID3.
    if(upload)return;
    if(starts(82,73,70,70)&&String.fromCharCode(...head.slice(8,12))==="WAVE")return {mime:"audio/wav"};
    if(starts(79,103,103,83))return {mime:"audio/ogg"};
    if(starts(73,68,51))return {mime:"audio/mpeg"};
    if(String.fromCharCode(...head.slice(4,8))==="ftyp")return {mime:"video/mp4"};
    if(starts(26,69,223,163))return {mime:"video/webm"};
  }
  async function inspect(blob,upload=false){
    const kind=signature(new Uint8Array(await blob.slice(0,12).arrayBuffer()),upload);
    if(kind)return kind;
    if(blob.size<=(upload?uploadLimits.file:filePreview.textLimit)){
      const bytes=await blob.arrayBuffer();
      try{
        const text=new TextDecoder("utf-8",{fatal:true}).decode(bytes);
        if(!text.includes("\0"))return {mime:"text/plain",text};
      }catch{}
    }
    return {mime:"application/octet-stream"};
  }
  // WebKit can reopen an on-disk File for each slice. Keep preview and
  // export on the same bytes, and reuse project and pending-message copies.
  const copies=new WeakSet();
  function memoryFile(bytes,name,type){
    const copy=new File([bytes],name,{type});
    copies.add(copy);
    return copy;
  }
  async function localBytes(file,name){
    try{
      const bytes=await file.arrayBuffer();
      if(bytes.byteLength!==file.size)throw Error("FILE_CHANGED");
      return bytes;
    }catch{throw Error("无法读取附件「"+name+"」，请重新选择");}
  }
  async function localCopy(file,name=file.name,max=uploadLimits.file){
    if(file.size>max)throw Error("文件大小不能超过 "+max/MiB+" MiB");
    if(copies.has(file))return file;
    return memoryFile(await localBytes(file,name),name,file.type);
  }
  async function checkUpload(file){
    if(!file.size||file.size>uploadLimits.file)throw Error("附件不能为空，单个不能超过 4 MiB");
    const kind=await inspect(file,true);
    // Small uncompressed PDFs can also be valid UTF-8. Never enqueue their object stream as text.
    if(kind.mime==="application/pdf")throw Error("PDF 仅支持预览，请单独选择 PDF 文件");
    if(!imageType.test(kind.mime)&&kind.text===undefined)
      throw Error("请检查附件「"+file.name+"」。支持 PNG、JPEG、WebP、GIF 和不含 NUL 的 UTF-8 文本");
  }
  async function prepareUpload(file){
    const copy=await localCopy(file);
    await checkUpload(copy);
    return copy;
  }
  function sourceLines(text){
    if(!text.includes("\r"))return text;
    // Compact UTF-8 in place. A global string replacement can create
    // millions of fragments on newline-heavy files.
    const bytes=new TextEncoder().encode(text);
    let end=0;
    for(let i=0;i<bytes.length;i++){
      if(bytes[i]===13){
        if(bytes[i+1]===10)i++;
        bytes[end++]=10;
      }else bytes[end++]=bytes[i];
    }
    return new TextDecoder("utf-8",{ignoreBOM:true}).decode(bytes.subarray(0,end));
  }
  function textPreview(text,line,detail){
    const pre=el("pre",null,"filePreview");
    // Match the card's CR, LF and CRLF boundaries. Only normalize the view,
    // keeping the original text and bytes for copying and saving.
    text=sourceLines(text);
    // A 16 MiB source can have millions of short lines. Keep just two offsets.
    let start=0,number=text?1:0;
    while(number&&number<line){
      const next=text.indexOf("\n",start);
      if(next<0)break;
      start=next+1;number++;
    }
    const found=line&&number===line;
    const next=found?text.indexOf("\n",start):-1,end=next<0?text.length:next;
    // A minified file may be one giant glyph run. Adjacent text nodes
    // keep native find and selection across boundaries. Split only at
    // adjacent ASCII characters, even in a file with mixed languages.
    function write(node,from,to){
      if(from===to)return;
      const value=text.slice(from,to),boundary=/[ -~\n][ -~\n]/g;
      let start=0;
      for(let i=4096;i<value.length;i+=4096){
        boundary.lastIndex=i-1;
        if(!boundary.test(value))break;
        i=boundary.lastIndex-1;
        node.append(value.slice(start,i));start=i;
      }
      node.append(value.slice(start));
    }
    const focus=found&&el("mark");
    if(focus)write(focus,start,end);
    function append(node,from,to){
      if(focus&&from<=start&&(start<to||start===text.length&&to===start)){
        write(node,from,start);node.append(focus);write(node,end,to);
      }else write(node,from,to);
    }
    // Keep complete, selectable source text, but only lay out nearby lines.
    // Group only on line boundaries, retaining blank lines and the target mark.
    if(text.length>65536&&text.includes("\n")&&CSS.supports("contain-intrinsic-block-size","auto 1lh")){
      const group=Math.max(128,Math.ceil(text.length/4096));
      for(let from=0,to=0;from<text.length;from=to){
        let lines=0;
        while(to<text.length&&lines<group){
          const newline=text.indexOf("\n",to);
          to=newline<0?text.length:newline+1;
          lines++;
        }
        const block=el("span",null,"sourceLines");
        block.style.containIntrinsicBlockSize="auto "+lines+"lh";
        append(block,from,to);
        pre.append(block);
      }
      if(focus&&!focus.parentNode)pre.append(focus);
    }else append(pre,0,text.length);
    if(focus){
      // Keep the requested line in view on rotation, until the reader takes over.
      const center=()=>{
        if(!focus.isConnected)return;
        // Find can reveal another line and add a horizontal scrollbar.
        // That resize belongs to the reader, not the original line link.
        const selection=getSelection();
        if(selection&&!selection.isCollapsed&&pre.contains(selection.focusNode)){
          lineObserver?.disconnect();
          return;
        }
        focus.scrollIntoView({block:"center",inline:"nearest"});
      };
      if(window.ResizeObserver){
        const observer=lineObserver=new ResizeObserver(center);
        observer.observe(pre);
        for(const event of ["wheel","pointerdown","keydown"])
          pre.addEventListener(event,()=>observer.disconnect(),{once:true,passive:true});
      }else requestAnimationFrame(center);
    }else{
      if(line)detail.push("无法定位，当前文件只有 "+number+" 行");
      if(!text)pre.setAttribute("aria-label","空文件");
    }
    return pre;
  }
  function picture(blob,mime,openHint,signal){
    const frame=el("div",null,"fileCanvas");
    const reusable=mime==="image/jpeg"||mime==="image/png";
    // A new frame owns all gestures and viewport state. A loaded image
    // can survive URL revocation without keeping the old dialog alive.
    const cached=reusable&&fileSnapshots.takePicture(blob);
    const img=cached||el("img",null,"filePreview");
    img.alt="图片预览";img.draggable=false;
    const url=!cached&&URL.createObjectURL(blob.slice(0,blob.size,mime));
    img.addEventListener("error",()=>frame.replaceWith(el("p","无法显示此图片。"+openHint)),{signal});
    if(url)img.src=url;
    let zoom=1,pinch;
    frame.tabIndex=0;frame.setAttribute("role","button");
    const updateLabel=()=>{
      frame.setAttribute("aria-label",zoom>1?"还原图片":"放大图片");
      img.style.cursor=zoom>1?"zoom-out":"zoom-in";
    };
    // The image box includes letterboxing. Track a point on the actual
    // picture so changing the frame's aspect ratio doesn't move it away.
    function content(){
      const fit=Math.min(img.clientWidth/img.naturalWidth,img.clientHeight/img.naturalHeight);
      return {w:img.naturalWidth*fit||img.clientWidth,h:img.naturalHeight*fit||img.clientHeight};
    }
    // A centered scroll offset can be rounded by half a CSS pixel.
    const fraction=(delta,length)=>Math.abs(delta)<=.5?0:delta/length;
    function anchor(x,y){
      const {w,h}=content();
      return {x:fraction(frame.scrollLeft+x-img.clientWidth/2,w),
        y:fraction(frame.scrollTop+y-img.clientHeight/2,h)};
    }
    function place(origin,x=frame.clientWidth/2,y=frame.clientHeight/2){
      const {w,h}=content();
      frame.scrollLeft=img.clientWidth/2+origin.x*w-x;
      frame.scrollTop=img.clientHeight/2+origin.y*h-y;
    }
    let width,height,center;
    const resized=()=>frame.clientWidth!==width||frame.clientHeight!==height;
    function remember(){
      width=frame.clientWidth;height=frame.clientHeight;
      center=zoom>1?anchor(width/2,height/2):null;
    }
    frame.onscroll=()=>{if(!resized())remember();};
    const observer=new ResizeObserver(()=>{
      if(!frame.clientWidth||!frame.clientHeight)return;
      if(center&&resized())place(center);
      remember();
    });
    observer.observe(frame);
    signal.addEventListener("abort",()=>{
      observer.disconnect();
      if(url)URL.revokeObjectURL(url);
      if(reusable){
        img.remove();img.removeAttribute("style");
        fileSnapshots.keepPicture(blob,img);
      }
    },{once:true});
    // Preserve the point under the fingers, including after panning an enlarged image.
    function scale(z,x,y,origin=x==null?{x:0,y:0}:anchor(x,y)){
      zoom=Math.max(1,Math.min(5,z));
      img.style.width=zoom*100+"%";img.style.height=zoom*100+"%";
      place(origin,x,y);remember();updateLabel();
    }
    function gesture([a,b]){
      const rect=frame.getBoundingClientRect();
      return {x:(a.clientX+b.clientX)/2-rect.left,y:(a.clientY+b.clientY)/2-rect.top,
        distance:Math.hypot(a.clientX-b.clientX,a.clientY-b.clientY)};
    }
    frame.addEventListener("touchstart",e=>{
      if(e.touches.length!==2){pinch=null;return;}
      const {x,y,distance}=gesture(e.touches);
      pinch=distance?{start:distance/zoom,origin:anchor(x,y)}:null;
    },{passive:true});
    frame.addEventListener("touchmove",e=>{
      if(e.touches.length!==2||!pinch)return;
      e.preventDefault();
      const {x,y,distance}=gesture(e.touches);
      scale(distance/pinch.start,x,y,pinch.origin);
    },{passive:false});
    frame.onclick=e=>{
      const rect=frame.getBoundingClientRect();
      if(e.detail)scale(zoom>1?1:2,e.clientX-rect.left,e.clientY-rect.top);
      else scale(zoom>1?1:2);
    };
    frame.onkeydown=e=>{
      if(consumedKey(e)||e.key!=="Enter"&&e.key!==" ")return;
      e.preventDefault();if(!e.repeat)frame.click();
    };
    updateLabel();
    frame.append(img);return frame;
  }
  function downloadName(name){
    name=name.replace(/[\/\\:\x00-\x1f\u202a-\u202e\u2066-\u2069]/g,"_");
    if(!name||/^\.+$/.test(name))return "附件";
    return boundedName(name);
  }
  // A project filename can fit on its host but exceed the limit for a copy.
  function boundedName(name){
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
  async function save(blob,name,live,progress,action="savePart",signal){
    if(!live()||signal?.aborted)throw Error("CANCELLED");
    name=downloadName(name);
    if(!mobile){
      const a=el("a"),url=URL.createObjectURL(blob.slice(0,blob.size,"application/octet-stream"));
      a.href=url;a.download=name;document.body.append(a);a.click();a.remove();
      setTimeout(()=>URL.revokeObjectURL(url),30000);return;
    }
    if(pendingExport)throw Error("BUSY");
    const token=nonce();
    pendingExport=token;
    let offset=0,finish=false;
    // Keep quick transfers quiet and avoid redrawing on every 32 KiB part.
    const timer=setInterval(()=>{
      if(!live())return clearInterval(timer);
      progress(finish?"等待系统":"准备 "+Math.floor(offset*100/(blob.size||1))+"%");
    },400);
    try{
      do{
        const end=Math.min(offset+32768,blob.size);
        const bytes=new Uint8Array(await blob.slice(offset,end).arrayBuffer());
        if(!live())throw Error("CANCELLED");
        // The final save belongs to the OS picker. A copy still belongs to the
        // visible page until native decoding finishes, even after its last part.
        finish=end===blob.size;
        if(finish&&action==="savePart")pendingExport=null;
        await native({action,token,name,offset,data:btoa(String.fromCharCode(...bytes)),finish},signal);
        offset=end;
      }while(offset<blob.size);
      if(pendingExport===token)pendingExport=null;
    }finally{
      clearInterval(timer);
      if(pendingExport===token)cancelExport();
    }
  }
  const taskPath=f=>!catalog?.file_policy?.preview_only&&!f.root&&current&&f.path&&f.project===current.project&&projectFiles();
  const quoteAllowed=f=>taskPath(f)&&sessionReady()&&!$("text").disabled;
  const canQuote=f=>quoteAllowed(f)&&!(mobile&&phone.recording());
  // A project attachment copy has no path. Only a task file can add a new
  // reference, even while the first chunk is still being read.
  let viewingTaskPath=false;
  function choosingPath(){
    if($("fileViewer").open&&viewingTaskPath)return true;
    if(!$("choicePanel").open)return false;
    const anchor=document.querySelector('.fileLink[aria-expanded="true"],.fileOpen[aria-expanded="true"]');
    return !!anchor?.fileReference&&taskPath(anchor.fileReference);
  }
  function returnToChat(){
    revealConversation();
    resize();$("text").focus();
  }
  function quote(f){
    if(!canQuote(f))throw Error("当前无法引用项目文件。");
    const box=$("text"),draft=box.value+(/\S$/.test(box.value)?" ":"")+"@"+f.path+" ";
    if(!fitsMessage(draft))throw Error("引用后会超过 32 KiB，请先缩短草稿。");
    box.value=draft;returnToChat();
    // Keyboard focus can restore the old scroll position over the new path.
    revealDraft(box);watchDraft(box);
  }
  // A second copy may target another file before the first notice expires.
  let pathTip;
  async function copyPath(f,parent,live,host){
    pathTip?.remove();
    await copyText(f.path,parent,live);
    if(live())pathTip=flash("已复制相对路径",host);
  }
  function bindMenu(row,f,live){
    const available=()=>live()&&row.isConnected&&!row.closest("[hidden]");
    // Fresh directory metadata supersedes a limit learned from a message.
    const limitedFile=()=>Number.isInteger(f.size)?overLimit(f.size):displays.limited(f);
    messageActions.bindHold(row,at=>{
      if(!available())return;
      // A touch hold opens the menu before the file receives a native click.
      row.focus({preventScroll:true});
      const limited=limitedFile();
      const items=[["document",limited?"文件信息":"预览",()=>open(f)],
        ["copy","复制路径",()=>copyPath(f,row,available)]];
      // The directory may recover before the conversation watch. Keep
      // Copy and Preview stable while the same draft becomes writable.
      const permitted=()=>!!taskPath(f)&&catalog?.write!==false;
      const reference=permitted()&&(!sessionReady()||!$("text").disabled);
      const waiting=mobile&&phone.recording();
      let ready=quoteAllowed(f),refresh;
      if(reference)items.push(()=>["paste",mobile&&phone.recording()?"引用路径（转写中）":"引用路径",
        canQuote(f)?()=>quote(f):null]);
      if(canReveal(f))items.push(["folder",revealLabel,()=>reveal(f,available,row.closest("dialog")||document.body)]);
      if(!limited&&!catalog.file_policy?.preview_only){
        items.push(["download",filePreview.saveLabel(),()=>open(f,"save")]);
        if(mobile&&handset.fileShare)items.push(["share","分享文件",()=>open(f,"share")]);
      }
      const valid=()=>{
        if(!available()||limited!==limitedFile()||reference&&!permitted())return false;
        const next=quoteAllowed(f);
        if(reference&&refresh&&ready!==next){
          ready=next;
          // Refresh only the dynamic action, after the current validity
          // check has finished. The picker ignores an already closed menu.
          queueMicrotask(refresh);
        }
        return true;
      };
      refresh=pickers.actions(row,[items],valid,"文件操作",null,at);
      if(waiting&&reference)phone.afterDictation(refresh);
    });
  }
  // Opening the modal is synchronous. Its read must never disable the
  // trigger that the browser restores focus to when the user presses Esc.
  // Resolve only against the current file binding or its archive directory.
  // A missing archive member must never fall through to a host path.
  function relatedImage(f,parent,live){
    const base=parent?.memberPath||f.path;
    if(!base||f.local&&!parent||f.saved)return;
    function resolve(raw){
      const path=raw.split(/[?#]/,1)[0];
      if(!path||path.length>4096)return;
      let decoded;
      try{decoded=decodeURIComponent(path);}catch{return;}
      if(!validHint(decoded)||/^\/|[:\\]/.test(decoded)||!/\.(?:png|jpe?g|gif|webp)$/i.test(decoded))return;
      const parts=base.split("/").slice(0,-1);
      for(const piece of decoded.split("/")){
        if(piece===".")continue;
        if(!piece)return;
        if(piece===".."){
          if(!parts.length||f.root&&!parent)return;
          parts.pop();
        }else parts.push(piece);
      }
      if(parts.length)return parts;
    }
    async function load(raw,limit,signal){
      const parts=resolve(raw);
      if(!parts||!live()||signal.aborted)return;
      if(parent)return parent.readMember(parts,limit,signal);
      // Reuse the task/global selector, but never a sibling's inline bytes,
      // cached size or implicit permission.
      const {project,fileSession,root}=f;
      const target={project,fileSession,root,path:parts.join("/"),name:parts.at(-1)};
      if(!inScope(target)||!catalog?.file_policy?.ranges||!fitsBytes(target.path,2048))return;
      return byteSource(target).smallFile(limit,()=>live()&&!signal.aborted);
    }
    // Alias only references resolved by this document's path rules.
    load.key=raw=>resolve(raw)?.join("/");
    return load;
  }
  function open(f,intent="preview",parent=null,folder=null){
    // A fallback always opens a labelled preview. Exporting an older version
    // needs another explicit tap, even if the original intent was to share.
    const remote=mobile&&!f.saved&&!f.local&&!parent&&!folder;
    if(remote&&!online&&offlineFiles.openIfSaved(f))return;
    close();
    projectPreview=!!f.path||fromProject.has(f.local)||!!parent?.restricted;
    viewingTaskPath=!!taskPath(f);
    if(parent){
      $("fileParent").hidden=false;
      archiveBack=()=>{parent.restore();return true;};
    }
    const guard=generation,id=version,viewer=$("fileViewer"),body=$("fileBody");
    const originLabel=f.rootLabel||(f.path?distinctFileRoot(f.project):copyLabel(f)?.folder);
    const origin=originLabel&&"来自 "+originLabel;
    const live=()=>guard===generation&&id===version&&viewer.open;
    const status=el("p","正在读取…","fileInfo"),actions=el("div",null,"fileActions");
    // Keep focus for retry without exporting another copy on key repeat.
    actions.onkeydown=e=>{if(e.key==="Enter"&&e.repeat)e.preventDefault();};
    const result=el("div",null,"problem");
    result.setAttribute("role","alert");
    status.setAttribute("role","status");
    // Reserve the canvas before the first frame. A name or MIME hint only
    // affects layout. Rendering still requires an authorized, inspected file.
    const stream=!parent&&archivePreview.streamName.test(f.name);
    const isZip=!parent&&(/\.zip$/i.test(f.name)||/^application\/(zip|x-zip-compressed)$/.test(f.local?.type||f.mime));
    const hint=f.mime||f.local?.type;
    const officePages=f.path&&!f.local&&!f.saved&&catalog?.file_policy?.office_pdf&&officePreview.supported.test(f.name);
    viewer.classList.toggle("pageReader",intent==="preview"&&!overLimit(f.size)&&
      (stream||isZip||officePages||filePreview.imageName.test(f.name)||imageType.test(hint)||/\.pdf$/i.test(f.name)||hint==="application/pdf"));
    status.classList.add("reading");
    $("fileTitle").textContent=f.name;body.append(status);presentDialog(viewer);
    // WebKit's keyboard navigation can still reach a dialog beneath a modal.
    covered=[...document.querySelectorAll("dialog[open]:not([inert]):not(#fileViewer)")];
    for(const lower of covered)lower.inert=true;
    // File information may also overflow when only the path can be shown.
    function observeInfo(describe){
      const update=()=>{
        if(!live())return;
        describe?.();
        status.tabIndex=status.scrollHeight>status.clientHeight?0:-1;
      };
      update();
      titleObserver=new ResizeObserver(()=>requestAnimationFrame(update));
      titleObserver.observe(status);
    }
    const exports=[];
    let source,clearCopyError,invalidated=false;
    render().catch(e=>{
      if(!live())return;
      status.classList.remove("reading");
      viewer.classList.remove("pageReader");
      const offline=connectionInterrupted(e),interrupted=remote&&offline;
      // Do not replace a partially received version with an older copy.
      if(interrupted&&!source?.version&&!online&&offlineFiles.openIfSaved(f))return;
      if(f.saved){
        status.textContent="无法读取本机副本。请在联网后重新打开原文件。";
        return;
      }
      if(f.path&&e.message==="FILE_TOO_LARGE"){
        // A file may have grown since the directory was read. Retire a
        // stale small size until the directory or the file is opened again.
        if(!overLimit(f.size))delete f.size;
        displays.refresh(f,{tooLarge:true});
        f.updateSize?.(f.size);
        status.textContent=[failure(e),origin,f.path].filter(Boolean).join(" · ");
        pathActions();
        body.append(actions,result);
        observeInfo();
        return;
      }
      // An unreachable host tells us nothing about an existing excerpt.
      // Once a newer version is identified, retire only mismatched cards.
      if(f.path&&(!offline||source?.version))
        displays.refresh(f,{unavailable:"暂时无法预览",version:offline?source.version:undefined});
      status.textContent=e.message==="DENIED"?
        (f.path?"无法读取文件，可能已移动、删除或不在授权范围内。":"无法读取附件，请检查会话权限。"):failure(e);
      // Identify same-named files using only the relative path already
      // available to the caller. Never include the host's directory on failure.
      if(f.path&&f.path!==f.name&&inScope(f)){
        status.textContent+="\n"+f.path;
        observeInfo();
      }
      if(f.local&&origin)status.textContent+=" · "+origin;
      if(!overLimit(f.local?.size)&&!["DENIED","FILE_TOO_LARGE","FILE_EXPIRED"].includes(e.message))
        body.append(button("重试","border",()=>{if(live())open(f,intent);}));
      if(interrupted)offerCopy(body);
    });
    function offerCopy(container){
      if(!remote||!offlineFiles.lookup(fileSnapshots.key(f)))return;
      container.append(button("查看本机副本","border",()=>{
        if(live()&&!offlineFiles.openIfSaved(f))throw Error("此副本已移除，请重新打开离线文件。");
      }));
    }
    function invalidate(error){
      // Reopen the root at its current version, never a member or a
      // pending export from the old version.
      if(!live()||!f.path||invalidated||!["FILE_CHANGED","FILE_TOO_LARGE"].includes(error?.message))return;
      invalidated=true;
      const reload=button("重新打开","border",()=>{if(live())open(f);});
      actions.append(reload);
      if(exports.includes(document.activeElement))reload.focus({preventScroll:true});
      for(const control of exports)control.hidden=true;
    }
    function report(message,error){
      lineObserver?.disconnect();
      const line=el("span",message);
      result.replaceChildren(line);
      if(error&&connectionInterrupted(error))offerCopy(result);
      invalidate(error);
      body.scrollTop=body.scrollHeight;
      return ()=>{if(live()&&line.parentNode===result)result.replaceChildren();};
    }
    // Path and content copies share feedback. Only clear their own error.
    function copyError(message){
      clearCopyError?.();
      clearCopyError=message?report(message):null;
    }
    // A path remains useful even if the host cannot transfer the file.
    function pathActions(blob,mime,image){
      const reference=button("引用路径","border",()=>{
        if(!live())return;
        try{quote(f);}catch(e){report(e.message);}
      });
      actions.append(reference);
      let add;
      const canAdd=()=>live()&&canQuote(f)&&has("upload")&&!busy.has(current.session);
      if(blob){
        add=button("作为附件添加","border",()=>{
          if(add.disabled||!canAdd())return report("当前无法添加附件。");
          const file=memoryFile(blob,boundedName(f.name),mime);
          fromProject.set(file,f.path.slice(0,-f.name.length));
          try{addFiles([file]);returnToChat();}catch(e){report(failure(e));}
        });
        actions.append(add);
        // Keep Copy and Share under the same finger while the image decodes.
        if(image){
          add.disabled=true;
          preview.onImage(image,()=>{add.disabled=false;},()=>add.remove());
        }
      }
      // Keep permitted reads open when write access changes independently.
      syncActions=()=>{
        reference.hidden=!live()||!canQuote(f);
        if(add)add.hidden=!canAdd();
      };
      syncActions();
      actions.append(button("复制路径","border",async()=>{
        if(!live()||document.hidden)return;
        // A new path copy supersedes even the last PNG part still being decoded.
        preview?.clearCopy();
        copyError();
        try{await copyPath(f,actions,live,viewer);}
        catch(e){if(live()&&e!==staleCopy)copyError(e.message);}
      },{keepFocus:true}));
      if(canReveal(f)){
        const revealButton=button(revealLabel,"border",async()=>{
          if(!live())return;
          try{await reveal(f,live,viewer);}catch(e){if(live())report(failure(e));}
        },{keepFocus:true});
        guardFileAction(revealButton);
        actions.append(revealButton);
      }
    }
    async function render(){
      if(f.path&&overLimit(f.size))throw Error("FILE_TOO_LARGE");
      if(f.saved&&!f.local){
        status.textContent="正在读取本机副本…";
        const {peer,row}=f.saved;
        const bytes=await offlineFiles.read(peer,row,live,(n,total)=>{
          status.textContent="正在读取本机副本 "+size(n)+" / "+size(total);
        });
        // Already immutable. A new File wrapper would lose snapshot identity.
        copies.add(bytes);
        f={...f,local:bytes};
      }
      source=folder?.source||byteSource(f);
      const office=filePreview.officeName.test(f.name);
      const legacy=officePreview.legacy.test(f.name);
      const parts=office&&(!legacy||source.pages)&&!/\.xlsx$/i.test(f.name);
      const fullExport=f.path&&intent!=="preview"&&!catalog?.file_policy?.preview_only;
      const saved=f.saved||parent?.saved;
      const canExport=!saved?.row.limited&&!(projectPreview&&catalog?.file_policy?.preview_only);
      const direct=!mobile&&canExport&&intent==="save";
      const progress=(n,total)=>{status.textContent="正在读取 "+size(n)+" / "+size(total);};
      let blob,kind,opening;
      if(parent){
        blob=f.local;kind=parent.kind;
      }else if(!folder&&office&&!parts&&!fullExport&&source.smallFile){
        // Size, permission and cached version are checked in a single RPC.
        // Large Office documents must not require a full transfer to open.
        blob=await source.smallFile(legacy?filePreview.textLimit:filePreview.cardLimit,live,progress);
        kind={mime:"application/zip"};
      }else if(folder||(isZip||stream||parts)&&!fullExport){
        // No speculative file payload. Resolve the exact size and version even
        // when a listing supplied an earlier size for this path.
        if(!folder){
          if(f.path&&!stream&&(isZip&&!office||parts&&!source.pages))opening=source.group?.();
          await (opening||source).read(0,0,live);
        }
        kind={mime:"application/zip"};
      }else{
        // Use the same signature as full inspection. A binary prefix
        // or an over-limit text cannot become previewable later. Never
        // offer the prefix itself as an attachment, download or share.
        const probe=!f.id&&intent==="preview"&&((head,size)=>{
          const known=signature(head);
          if(known?.mime==="application/zip")kind=known;
          else if(!known&&!legacy&&(size>filePreview.textLimit||head.includes(0)))
            kind={mime:"application/octet-stream"};
          return !!kind;
        });
        // If the signature reveals a ZIP, this read is already part of
        // opening the directory. It does not authorize subsequent exports.
        if(f.path&&probe)opening=source.group?.();
        blob=await (opening||source).read(0,undefined,live,progress,probe);
        if(!direct&&blob)kind=await inspect(blob);
      }
      if(!folder&&!blob&&office&&f.local&&source.size<=filePreview.cardLimit)
        blob=f.local;
      if(!live())return;
      if(f.path&&!folder){
        displays.refresh(f,{blob,size:source.size,version:source.version});
        f.updateSize?.(source.size);
      }
      // A direct Web download still uses the authorized versioned reader.
      // Do not mount Markdown, images, or a large text layout just to save.
      if(direct){
        await save(blob||await source.read(0,undefined,live,progress),f.name,live);
        if(live())close();
        return;
      }
      const {mime,text}=kind;
      status.classList.remove("reading");
      viewer.classList.toggle("pageReader",officePages||imageType.test(mime)||mime==="application/pdf"||!parent&&mime==="application/zip");
      let archive;
      if(!parent&&mime==="application/zip"){
        const input=blob?byteSource({local:blob,name:f.name}):source;
        archive={...folder,source:input,opening,stream:stream&&f.name,inspect,size:listedSize,offerCopy,invalidate,
          reopen:()=>{if(live())open(f);},show(name,member,kind,position){
          if(!live())return;
          const restricted=projectPreview;
          // Member paths are display-only. Return to the same pinned directory.
          open({name,local:memoryFile(member,name,"")},"preview",{
            restricted,saved:f.saved,kind,memberPath:position.path,
            readMember:(parts,limit,signal)=>archivePreview.related(input,position.index,parts,limit,signal),
            label:[originLabel,f.path||f.saved?.row.path||f.name,position.path].filter(Boolean).join(" / "),
            restore:()=>open(f,"preview",null,{...position,source:input})
          });
        }};
        archiveBack=()=>archive.up?.();
      }
      // A source-line hint is meaningful only for a decoded text view.
      const line=text!==undefined&&!archive?f.line:null;
      const title=$("fileTitle"),path=f.path||f.saved?.row.path||f.name,detail=info({...f,line,size:source.size});
      if(saved)detail.unshift("本机副本",computers.title(false,saved.peer),new Date(saved.row.time).toLocaleString());
      if(!canExport)detail.push("仅预览");
      if(origin)detail.push(origin);
      if(f.nameOrder)detail.push(f.nameOrder);
      if(parent)detail.push("来自 "+parent.label);
      if(f.previewOnly)detail.push("仅在本机预览，未添加到消息");
      const describe=()=>{
        const full=!parent&&(path!==f.name||title.scrollWidth>title.clientWidth);
        const summary=(full?[...detail,path]:detail).join(" · ");
        if(status.textContent!==summary)status.textContent=summary;
      };
      if(saved){
        status.classList.add("peerCaption");
        status.syncName=()=>{
          if(!live())return;
          detail[1]=computers.title(false,saved.peer);
          describe();
        };
      }
      const view=el("div",null,"documentView");
      body.append(view);
      preview=filePreview.mount({view,blob,size:source.size,text,mime,archive,canExport,name:f.name,line,live,report,copyError,loadImage:relatedImage(f,parent,live),
        source:()=>textPreview(text,line,detail),picture:(openHint,signal)=>picture(blob,mime,openHint,signal),
        sendImage:(image,signal)=>{
          if(!image.size||image.size>fileLimit)throw Error("IMAGE_SIZE");
          return save(image,"preview.png",live,()=>{},"copyImagePart",signal);
        }});
      observeInfo(describe);
      // A rotation can expose the full name and resize the observed status.
      if(path===f.name&&!parent)titleObserver.observe(title);
      // Both actions use the same native transfer slot, including the OS picker.
      let clearExportError;
      function exportButton(kind,action,run){
        const label=el("span",action);
        const progress=text=>{if(label.textContent!==text)label.textContent=text;};
        const control=button("",kind==="save"?"primary":"border",async()=>{
          clearExportError?.();
          for(const b of exports)if(b!==control)b.disabled=true;
          if(mobile)preview.transferring(true);
          control.setAttribute("aria-busy","true");
          try{
            await run(progress);
            if(kind==="save"&&intent==="save"&&live())close();
          }catch(e){
            if(live()&&e.name!=="AbortError"&&e.message!=="CANCELLED")clearExportError=report(e.message==="BUSY"?
              "文件仍在传输，请稍后重试。":failure(e),e);
          }finally{
            for(const b of exports)b.disabled=false;
            if(mobile&&live())preview.transferring(false);
            control.removeAttribute("aria-busy");progress(control.getAttribute("aria-label"));
          }
        },{keepFocus:true});
        control.setAttribute("aria-label",action);
        control.append(icon(kind==="save"?"download":"share"),label);
        exports.push(control);return control;
      }
      async function original(progress){
        if(blob)return blob;
        progress("正在读取…");
        return source.read(0,undefined,live,(n,total)=>progress("读取 "+Math.floor(n*100/(total||1))+"%"));
      }
      const downloadButton=exportButton("save",filePreview.saveLabel(),async progress=>
        save(await original(progress),f.name,live,progress));
      guardFileAction(downloadButton);
      let share;
      if(f.path){
        const image=view.querySelector(".fileCanvas img");
        const attachable=!archive&&blob?.size&&blob.size<=uploadLimits.file&&(image||text!==undefined);
        pathActions(attachable?blob:null,mime,image);
      }
      if(f.path||mobile&&saved){
        // The ZIP reader is a transport detail. Share the actual file type.
        const originalType=office?{
          DOC:"application/msword",PPT:"application/vnd.ms-powerpoint",
          DOCX:"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          PPTX:"application/vnd.openxmlformats-officedocument.presentationml.presentation",
          XLSX:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        }[type(f)]:stream?null:mime;
        const webCopy=data=>new File([data],downloadName(f.name),{type:originalType||"application/octet-stream"});
        let webFile=!mobile&&navigator.canShare&&blob&&webCopy(blob);
        if(canExport&&handset.fileShare&&(mobile||navigator.canShare?.({files:[webFile||webCopy(new Blob())]}))){
          // Native Web Share requires a fresh gesture after fetching an archive.
          const prepare=!mobile&&!webFile;
          share=exportButton("share",prepare?"准备分享":"分享文件",async progress=>{
            if(mobile)return save(await original(progress),f.name,live,progress,"shareFilePart");
            if(webFile)return navigator.share({files:[webFile]});
            webFile=webCopy(await original(progress));
            share.setAttribute("aria-label","分享文件");
          });
          actions.append(share);
        }
      }
      if(canExport)actions.append(downloadButton);
      if(actions.childElementCount)body.append(actions);
      body.append(result);
      if(intent==="save"&&canExport)downloadButton.click();
      if(intent==="share"&&mobile)share?.click();
    }
  }
  return {size,directorySize,projectRef,card,cards,localAttachments,copyLabel,folderHints,similarNames,open,bindMenu,back,close,closeProject,reset,referenceEnd,inline,tool,checkUpload,prepareUpload,
    syncReferences,syncDisplay:displays.syncDisplay,reconnect,pressedAnchor:displays.pressedAnchor,choosingPath,sync:()=>syncActions?.()};
})();

// Only carry visible focus through a resize. Scrolling away from a
// previously focused row takes precedence, including in archive folders.
function directoryFocus(scroll,selector,inset=0,signal){
  const area={};
  let pin;
  function remember(){
    if(reflowing(scroll,area))return;
    const row=document.activeElement;
    pin=null;
    if(!scroll.contains(row)||!row.matches(selector))return;
    const box=scroll.getBoundingClientRect(),rect=row.getBoundingClientRect();
    if(rect.bottom>box.top+inset&&rect.top<box.bottom)pin=row;
  }
  scroll.addEventListener("focusin",remember,{signal});
  return {remember,resize(){
    if(pin&&pin===document.activeElement&&reflowing(scroll,area))pin.scrollIntoView({block:"nearest"});
    area.width=scroll.clientWidth;area.height=scroll.clientHeight;remember();
  }};
}

// The host cursor and the DOM window have different lifetimes. Keep measured
// heights for wrapping names, but retain buttons only around the viewport and
// for a live keyboard, menu or preview return target.
function directoryWindow(scroll,list,item,estimate=66){
  let data=[],index=new Map(),buttons=new Map(),offsets=[0],heights=new WeakMap();
  let width=0,first=-1,last=-1,origin;
  list.addEventListener("focusin",e=>{origin=e.target.fileItem?.name;});
  function measure(){
    offsets=[0];
    for(const entry of data)offsets.push(offsets.at(-1)+(heights.get(entry)||estimate));
  }
  function position(y){
    let lo=0,hi=data.length;
    while(lo<hi){
      const mid=(lo+hi)>>1;
      if(offsets[mid+1]<=y)lo=mid+1;else hi=mid;
    }
    return lo;
  }
  function paint(top=scroll.scrollTop,force=false){
    if(list.hidden||!list.isConnected)return;
    const height=scroll.clientHeight;
    const anchor=position(top),delta=top-offsets[anchor];
    if(width!==scroll.clientWidth){
      width=scroll.clientWidth;heights=new WeakMap();
      measure();top=offsets[anchor]+delta;force=true;
    }
    // Small folders need no spacers and keep their full keyboard order.
    const overscan=data.length<=64?data.length:8;
    const start=Math.max(0,position(Math.min(top,offsets.at(-1)-height))-overscan);
    const end=Math.min(data.length,position(top+height)+1+overscan);
    if(!force&&first===start&&last===end)return;
    first=start;last=end;
    // Scrolling straight to the end must still reach "load more" when
    // previously unseen long labels wrap and grow the final rows.
    const atEnd=!force&&top>0&&scroll.scrollHeight-top-height<1.5;
    const focus=list.querySelector(':focus,[aria-expanded="true"]');
    const pinned=focus?.fileItem.name??($("fileViewer").open?origin:null);
    const pin=index.get(pinned);
    const rows=[],gaps=[],mounted=new Map();
    let cursor=0;
    function gap(to){
      if(cursor>=to)return;
      const spacer=el("div");
      spacer.setAttribute("aria-hidden","true");
      // Preserve the scroll extent during measurement, especially on iOS.
      spacer.style.height=offsets[to]-offsets[cursor]+"px";
      gaps.push([spacer,cursor,to]);
      rows.push(spacer);
    }
    function add(i){
      gap(i);
      const entry=data[i],prior=buttons.get(entry.name);
      const button=prior?.record===entry?prior:item(entry,prior);
      button.record=entry;
      mounted.set(entry.name,button);
      rows.push(button);cursor=i+1;
    }
    if(pin<start)add(pin);
    for(let i=start;i<end;i++)add(i);
    if(pin>=end)add(pin);
    gap(data.length);
    buttons=mounted;
    updateRows(list,rows);
    let changed=false;
    for(const button of buttons.values()){
      const h=button.getBoundingClientRect().height;
      if(h&&h!==heights.get(button.record)){heights.set(button.record,h);changed=true;}
    }
    if(changed){
      measure();
      for(const [space,a,b] of gaps)space.style.height=offsets[b]-offsets[a]+"px";
    }
    // Keep the same pixel inside the first visible row as estimates settle.
    const target=atEnd?scroll.scrollHeight-height:offsets[anchor]+delta;
    if(Math.abs(scroll.scrollTop-target)>.5)scroll.scrollTop=target;
    if(focus&&document.activeElement===document.body){
      (buttons.get(pinned)||$("dialogTitle")).focus({preventScroll:true});
    }
    if(force)pickers.check();
  }
  function reveal(name,inset=0,focus=true){
    const i=index.get(name);
    if(i===undefined)return;
    // The window may have shrunk while a child was open. Mount the
    // destination before correcting for padding and measured row heights.
    // An archive list grows from an empty min-height to its reader
    // height only after the first rows (and their spacers) are present.
    paint(offsets[i],true);
    const button=buttons.get(name);
    inset=Math.max(0,Math.min(inset,scroll.clientHeight-estimate));
    scroll.scrollTop+=button.getBoundingClientRect().top-scroll.getBoundingClientRect().top-inset;
    if(focus)button.focus({preventScroll:true});
    button.scrollIntoView({block:"nearest"});
  }
  // A fast Tab sequence can reach the edge before the next scroll event.
  list.addEventListener("keydown",e=>{
    if(e.key!=="Tab"||e.altKey||e.ctrlKey||e.metaKey||e.defaultPrevented)return;
    const i=index.get(e.target.fileItem?.name),entry=data[i+(e.shiftKey?-1:1)];
    if(entry&&!buttons.has(entry.name)){
      e.preventDefault();reveal(entry.name);
    }
  });
  const insetOf=name=>buttons.get(name)?.getBoundingClientRect().top-scroll.getBoundingClientRect().top;
  // A raw scroll offset belongs to the measured heights of this window.
  // Carry the visible row through a directory refresh or a nested preview.
  function location(name){
    const top=scroll.scrollTop;
    if(name==null&&top>0)name=data[position(top+scroll.clientHeight/2)]?.name;
    const inset=name==null?null:insetOf(name);
    return {top,count:data.length,...(Number.isFinite(inset)?{name,inset}:{})};
  }
  return {paint,insetOf,location,set(entries,top=scroll.scrollTop,target,inset,focus=true){
    data=entries;index=new Map();
    data.forEach((entry,i)=>index.set(entry.name,i));
    measure();
    if(index.has(target))reveal(target,inset,focus);
    else paint(top,true);
  }};
}

// A visit can provisionally show its own rows. Reusing a page or cursor
// for reads still requires a positive reply for this exact scope and version.
function directoryCache(){
  const saved=new Map();
  const capacity=5000,prefixLimit=capacity-500; // Reserve one child page.
  const key=(directory,options)=>json([directory,options]);
  const get=(directory,options)=>saved.get(key(directory,options));
  let count=0;
  function drop(id){
    const value=saved.get(id);
    if(value){count-=value.items.length;saved.delete(id);}
  }
  function forget(directory){
    for(const [id,page] of saved)if(page.directory===directory)drop(id);
  }
  function updateSize(directory,name,size){
    for(const page of saved.values()){
      if(page.directory!==directory)continue;
      const entry=page.items.find(item=>item.name===name&&!item.directory);
      if(!entry||entry.size===size)continue;
      // Edited display metadata can no longer validate the original page.
      entry.size=size;page.listing_revision=null;
    }
  }
  // A completed search can be empty. Widen it from the latest compatible
  // listing of this directory, without borrowing its cursor or revision.
  function preview(directory,{sort,query=""},current){
    const term=query.toLowerCase();
    const latest=[...saved.values()].reverse().find(page=>
      page.directory===directory&&term.includes(page.query?.toLowerCase()||""));
    // Prefer the requested sort's loaded pages over a partial prefix.
    // A complete newer result also tells us which names disappeared.
    const source=(latest?.next&&get(directory,{sort,query:latest.query}))||latest;
    // The visible listing may have grown past the retained prefix. Keep
    // exposing its matches while a narrower query is in flight.
    const prefix=source?.next&&current.size>source.items.length&&
      current.get(source.items[0]?.name)===source.items[0];
    const records=!source||prefix?[...current.values()]:source.items;
    const items=records.filter(entry=>entry.name.toLowerCase().includes(term));
    if(sort&&source?.sort!==sort){
      const value=entry=>sort==="name"?0:entry[sort]||0;
      items.sort((a,b)=>Number(b.directory)-Number(a.directory)||value(b)-value(a)||
        (a.name<b.name?-1:a.name>b.name?1:0));
    }
    return items;
  }
  return {get,forget,updateSize,preview,prefixLimit,put(directory,options,page){
    const id=key(directory,options);
    // Leave room for one child page. Keep only a real page boundary with
    // the same revision, never invent a cursor for a sliced array.
    if(page.items.length>(page.next?prefixLimit:capacity)){
      if(!page.listing_revision||saved.get(id)?.listing_revision!==page.listing_revision)drop(id);
      return;
    }
    drop(id);
    saved.set(id,{directory,...options,...page});count+=page.items.length;
    while(count>capacity||saved.size>16)drop(saved.keys().next().value);
  }};
}

// A single read-only navigator for a task, an approved computer location and
// the local owner's folder picker. Retain listing metadata, never file bytes.
function fileBrowser({session,project,back,choose,mount,explainScope=false}={}){
  // The desktop owner's directory chooser is independent of any phone's
  // grant and can open before the first engine catalog returns.
  const choosing=!!choose&&!mobile,policy=catalog?.file_policy;
  const custom=!choosing&&policy?.mode==="custom",filtersAvailable=choosing||!!policy;
  const scope=policy?.revision,owner=cycle,task=version;
  const global=!session&&!project;
  const taskLabel=distinctFileRoot(project);
  const pane=el("div",null,"filePane");
  if(global)pane.dataset.locations="";
  const valid=()=>owner===cycle&&inDialog(pane)&&(global?choosing||scope===catalog?.file_policy?.revision:task===version);
  const title=choose?"选择授权文件夹":global?"电脑文件":"任务文件";
  if(mount)mount(pane);
  else if(global)modal(title,pane);
  else composerModal(title,pane);
  $("modal").classList.add("fileBrowser");
  function row(name,detail,folder,action){
    const b=button("","entry fileEntry",action),label=el("div");
    label.append(el("b",name));
    if(detail)label.append(el("small",detail));
    b.append(icon(folder?"folder":"document"),label);
    if(folder)b.append(icon("chevron"));
    b.title=name;
    return b;
  }
  function error(target,e,retry,checked=false){
    if(!valid())return;
    let message=failure(e);
    if(e.message==="DENIED")message="此位置可能已移动、删除或不在授权范围内，请返回上一级查看。";
    else if(global&&e.message==="PROJECT_UNAVAILABLE")message="此位置已移动或暂时不可用，请返回查看可用位置。";
    target.replaceChildren(el("p",message));
    if(e.message!=="DENIED"){
      const again=button("重试","quiet readRetry",retry,{keepFocus:true});
      if(connectionInterrupted(e))again.addEventListener("reconnect",()=>{
        if(valid()&&again.isConnected&&!again.hasAttribute("aria-disabled"))retry();
      },{once:true});
      target.append(again);
    }
    else if(mobile&&!checked)recheckGrant();
  }
  // Do not announce or resize a cached list during a fast recheck.
  // Child replacement also retires any pending hint from an earlier read.
  function ifStillReading(node,show){
    setTimeout(()=>{if(node.isConnected)show();},180);
  }
  function reading(status,text,debouncing=false){
    const hint=el("p",text);
    hint.hidden=true;
    status.replaceChildren(hint);
    if(!debouncing)ifStillReading(hint,()=>{hint.hidden=false;});
  }
  function start(){
    // A second tap on a folder or location retry can land on its first file.
    ++sheetPage;
    $("dialogBody").scrollTop=0;
    pane.replaceChildren();
    if(!mount)$("dialogError").textContent="";
    $("dialogTitle").focus({preventScroll:true});
  }
  function restore(scroll,visit,entry){
    // A slow read must not take focus back from search or another control.
    if(!visit||scroll.scrollTop!==(visit.restoredTop||0)||document.activeElement!==$("dialogTitle"))return;
    scroll.scrollTop=visit.top;
    if(entry){
      entry.focus({preventScroll:true});
      entry.scrollIntoView({block:"nearest"});
    }
  }
  const cache=directoryCache();
  let locationVisit,lastRoots;
  async function locations(){
    const started=fileConnection;
    start();parentPage(back);
    const box=el("div",null,"results"),status=el("div",null,"fileStatus");
    status.setAttribute("role","status");
    reading(status,"正在读取位置…");pane.append(box,status);
    function show(roots){
      box.replaceChildren();
      let last,focus;
      for(const location of roots){
        const section=location.volume?"存储位置":custom?"授权目录":"常用位置";
        if(last!==section)box.append(el("h3",section,"locationLabel"));
        last=section;
        const entry=row(location.name,location.path===location.name?"":location.path,true,()=>{
          locationVisit={id:location.id,top:box.scrollTop};
          const label=custom&&(distinctFileRoot(location.path,roots.map(r=>r.path))||location.name);
          directory({location:label?{...location,label}:location});
        });
        if(location.id===locationVisit?.id)focus=entry;
        box.append(entry);
      }
      if(!roots.length)box.append(el("p","没有可用的文件夹，请检查电脑上的授权目录。"));
      restore(box,locationVisit,focus);
    }
    if(lastRoots)show(lastRoots);
    try{
      const {roots}=await rpc("file_roots");
      if(!valid()||!box.isConnected)return;
      status.replaceChildren();
      if(!lastRoots||json(lastRoots)!==json(roots))show(roots);
      lastRoots=roots;
    }catch(e){
      if(!valid()||!box.isConnected)return;
      if(connectionInterrupted(e)&&online&&started!==fileConnection)return locations();
      if(!connectionInterrupted(e)){lastRoots=null;box.replaceChildren();}
      error(status,e,locations);
    }
  }
  function directory(state){
    if(!valid())return;
    start();
    const {location,folder="",parent}=state;
    const rootLabel=location?.label||taskLabel;
    const selector=location?{root:location.id}:session&&policy?{session}:{project};
    const top=el("div",null,"fileToolbar"),trail=el("nav",null,"fileTrail"),tools=el("div",null,"fileSearch");
    const list=el("div",null,"results"),foot=el("div",null,"fileStatus");
    const scroll=el("div",null,"fileScroll"),search=el("input"),sort=el("select");
    const live=()=>valid()&&top.isConnected;
    parentPage(parent?()=>directory(parent):location?locations:back);
    trail.setAttribute("aria-label","当前位置");
    const lineage=[];
    for(let p=state;p;p=p.parent)lineage.unshift(p);
    for(const p of lineage){
      if(trail.childNodes.length)trail.append(icon("chevron"));
      const name=p.folder?p.folder.split("/").at(-1):rootLabel||location?.name||folderName(project)||"当前任务";
      const crumb=button(name,"quiet",()=>{
        if(p===state)state.visit={...viewport.location(),refresh:true};
        directory(p);
      });
      // Allow a swipe to reveal the distinguishing part of a long root label.
      if(!p.folder&&rootLabel)crumb.style.maxWidth="none";
      if(p.folder){
        splitFileName(crumb,name);
        crumb.setAttribute("aria-label",name);
      }
      if(p===state)crumb.setAttribute("aria-current","page");
      crumb.title=p.folder||location?.path||project||name;
      trail.append(crumb);
    }
    search.type="search";search.placeholder=mobile&&choose?"搜索":"搜索当前目录";
    search.setAttribute("aria-label","搜索当前目录");
    search.value=state.query||"";search.maxLength=256;
    sort.setAttribute("aria-label","文件排序");
    sort.add(new Option("名称","name"));
    sort.add(new Option("最近修改","modified"));
    if(!choose)sort.add(new Option("大小","size"));
    sort.value=state.sort||"name";
    if(!filtersAvailable){search.hidden=sort.hidden=true;}
    if(explainScope&&!parent&&policy?.mode==="project"){
      const help=el("details",null,"fileScopeHelp");
      help.append(el("summary","仅任务目录 · 如何查看其他文件？"),
        el("p","在电脑上打开「设置 → 已配对设备 → 权限」，把「文件范围」改为「自定义目录」或「整台电脑」，保存后再点电脑名称旁的文件夹。"));
      pane.append(help);
    }
    tools.append(search,pickers.field(sort).node);top.append(trail,tools);scroll.append(list,foot);pane.append(top,scroll);
    let pick;
    if(choose){
      const sep=location.path.includes("\\")?"\\":"/";
      const absolute=folder?location.path.replace(/[\\/]+$/,"")+sep+folder.split("/").join(sep):location.path;
      pick=button("选择此文件夹","primary wide",()=>{
        if(!live())return;
        if(mobile&&!online){flash("请在重新连接电脑后选择文件夹");return;}
        choose(absolute);
      });
      pick.disabled=true;pick.title=absolute;
      top.append(pick);
    }
    function revealCrumb(anchor){
      const bounds=trail.getBoundingClientRect(),rect=anchor.getBoundingClientRect();
      if(rect.width>bounds.width)trail.scrollLeft=0;
      else if(rect.right>bounds.right)trail.scrollLeft+=Math.ceil(rect.right-bounds.right);
      else if(rect.left<bounds.left)trail.scrollLeft-=Math.ceil(bounds.left-rect.left);
    }
    // Reposition for keyboard navigation and rotation, never for horizontal swipes.
    trail.addEventListener("focusin",e=>{
      if(e.target.matches(":focus-visible"))revealCrumb(e.target);
    });
    const follow=directoryFocus(scroll,":focus-visible");
    const layout=new ResizeObserver((changes,observer)=>{
      if(!trail.isConnected){observer.disconnect();return;}
      if(changes.some(change=>change.target===scroll)){
        viewport.paint();
        follow.resize();
      }
      if(changes.some(change=>change.target===trail))
        revealCrumb(trail.querySelector(":focus")||trail.lastElementChild);
    });
    layout.observe(trail);layout.observe(scroll);
    foot.setAttribute("role","status");
    let seq=0,timer,loading=false,next,visit=state.visit;
    const progress="正在读取目录…";
    const viewport=directoryWindow(scroll,list,item);
    let byName=new Map(),revision;
    // On return, first-page rows must not appear under the pointer while
    // the next page containing the original folder is still on its way.
    const filters=()=>filtersAvailable?{sort:sort.value,query:search.value.trim()}:{};
    const directoryKey=()=>json([catalog?.grant_revision,selector,folder]);
    const preview=()=>cache.preview(directoryKey(),filters(),byName);
    // Entering an already visited child can also be a return, even with
    // no saved scroll position. Never take a cursor from provisional rows.
    const prior=preview();
    // A retained prefix may stop well before the original row. Don't put
    // an unrelated folder under the pointer while its page is loading.
    if(prior.length&&(!visit?.name||prior.some(entry=>entry.name===visit.name))){
      byName=new Map(prior.map(entry=>[entry.name,entry]));
      // Return to the same visual anchor even if earlier rows wrapped.
      // Wait for confirmation before moving keyboard focus to the row.
      viewport.set(prior,visit?.top,visit?.name,visit?.inset,false);
      if(visit){
        visit.restoredTop=scroll.scrollTop;
        // Rotation can clamp the requested inset before confirmation.
        visit.restoredInset=viewport.insetOf(visit.name);
      }
    }
    delete state.visit;
    function item(entry,prior){
      const path=(folder?folder+"/":"")+entry.name;
      // Preserve the menu anchor and the preview's return target on a reorder.
      if(prior&&prior.fileItem.directory!==entry.directory)prior=null;
      const file=prior?.fileItem||{path,project,fileSession:session,root:location?.id,rootLabel,
        displayRoot:location?.label?location.path:undefined,name:entry.name,directory:entry.directory};
      file.size=entry.size;
      const detail=[!entry.directory&&messageFiles.directorySize(file),clockLabel(entry.modified,true)].filter(Boolean).join(" · ");
      if(prior){
        const label=prior.querySelector("small");
        if(label)label.textContent=detail;
        else if(detail)prior.querySelector("div").append(el("small",detail));
        return prior;
      }
      const open=row(entry.name,detail,entry.directory,()=>{
        if(!live()||$("choicePanel").open)return;
        if(!entry.directory)return messageFiles.open(file);
        state.visit=viewport.location(entry.name);
        directory({folder:path,location,parent:state,sort:sort.value});
      });
      open.fileItem=file;
      if(!entry.directory){
        // The row can unmount while scrolling. Keep the size learned on
        // open (or the absence of a usable size) on its listing record.
        file.updateSize=size=>{
          if(!open.isConnected||open.record.size===size)return;
          cache.updateSize(directoryKey(),entry.name,size);
          revision=null;
          open.record.size=size;
          item(open.record,open);
        };
        messageFiles.bindMenu(open,file,live);
      }
      return open;
    }
    const nearEnd=()=>scroll.scrollHeight-scroll.scrollTop-scroll.clientHeight<180;
    // A reflow can move scrollTop by a pixel while the original row stays
    // put. Retry and a successful first read must agree on that position.
    const atVisit=()=>visit&&(scroll.scrollTop===(visit.restoredTop||0)||
      Math.abs(viewport.insetOf(visit.name)-(visit.restoredInset??visit.inset))<2);
    async function load(after){
      const request=++seq,started=fileConnection,trigger=foot.querySelector("button");
      // Someone reading a cached list during an outage may have moved on.
      // Anchor a retry to that row rather than the folder originally left.
      if(!after&&trigger&&visit&&!atVisit()){
        visit={...viewport.location(),refresh:true,restoredTop:scroll.scrollTop};
      }
      const atTrigger=()=>trigger&&document.activeElement===trigger&&(visit?atVisit():nearEnd());
      loading=true;next=null;
      // A multi-page return is a single wait. Resetting the delay per
      // cursor either flashes the hint or hides it for the entire visit.
      if(!visit||!after){
        if(trigger){
          ++sheetPage;
          trigger.setAttribute("aria-disabled","true");
          if(after&&!trigger.matches(":focus,.readRetry"))ifStillReading(trigger,()=>{trigger.textContent=progress;});
          else trigger.textContent=progress;
        }else reading(foot,progress);
      }
      const options=filters(),grant=catalog;
      if(visit&&!after){visit.pending=new Map();visit.extended=false;}
      let scopeKey,saved,base;
      const read=()=>{
        scopeKey=directoryKey();
        saved=!after&&cache.get(scopeKey,options);
        // A preview can retire a provisional row's size while we wait.
        // Check this reply against the version actually sent.
        base=saved?.listing_revision;
        return rpc("files",{...selector,folder,after,...options,
          ...(base&&{listing_base:base})});
      };
      let checked=false;
      try{
        let page;
        try{page=await read();}
        catch(e){
          // A grant edit can invalidate a response even when the task's
          // file policy did not change. Verify it before one fresh listing.
          if(!mobile||global||!grant.grant_revision||e.message!=="DENIED")throw e;
          if(!live()||request!==seq)return;
          checked=true;
          await recheckGrant();
          if(!live()||request!==seq)return;
          if(!catalog?.grant_revision||catalog.grant_revision===grant.grant_revision||
             !projectFiles()||fileScopeKey(grant)!==fileScopeKey(catalog))throw e;
          checked=false;
          page=await read();
        }
        if(!live()||request!==seq)return;
        const unchanged=page.unchanged;
        if(unchanged){
          if(!base||base!==page.listing_revision)throw Error("BAD_FRAME");
          page=saved;
        }
        if(page.next&&page.next===after)throw Error("BAD_CURSOR");
        // A parent listing can be stale. Only a successful read confirms this folder.
        if(pick)pick.disabled=!folder&&location.volume;
        // Directories always sort first. Once we see a file the folder picker is done.
        const entries=choose?page.items.filter(entry=>entry.directory):page.items;
        // A retry may have scrolled past earlier pages. Resume the saved
        // visit only if the reader stayed on that retry button.
        if(visit&&atTrigger()){
          $("dialogTitle").focus({preventScroll:true});
          visit.restoredTop=scroll.scrollTop;
        }
        // A size or time change can move a name past the cursor. Keep one
        // row, with the latest metadata and actions in the new sort position.
        // The next cursor still belongs to the unfiltered host page.
        const advance=atTrigger(),anchor=list.querySelector(':focus-visible,[aria-expanded="true"]');
        let firstNew,reveal;
        // Keep the last visible directory intact until all pages needed
        // to return to the original row have arrived.
        const received=visit?visit.pending:byName;
        if(!after)received.clear();
        for(const entry of entries){
          if(received.delete(entry.name)){
            if(anchor?.fileItem.name===entry.name){
              const r=anchor.getBoundingClientRect(),bounds=scroll.getBoundingClientRect();
              if(r.bottom>bounds.top&&r.top<bounds.bottom)reveal=entry.name;
            }
          }else firstNew??=entry.name;
          received.set(entry.name,entry);
        }
        next=entries.length===page.items.length?page.next:null;
        // A cross-page change makes this a mixed listing. Keep it browsable,
        // but do not validate the old prefix with the newest page's revision.
        revision=after&&revision!==page.listing_revision?null:page.listing_revision;
        const found=visit&&(visit.refresh?received.has(visit.name):received.get(visit.name)?.directory);
        if(next&&visit&&(visit.refresh||!found)){
          if(received.size<visit.count){
            // A changed parent can outgrow the cache before its rows are
            // published. Keep the last complete, validated page boundary.
            if(!unchanged&&revision&&received.size===cache.prefixLimit)
              cache.put(scopeKey,options,{items:[...received.values()],next,listing_revision:revision});
            return load(next);
          }
          if(!found&&visit.name&&!visit.extended&&(visit.refresh||entries.at(-1)?.directory)&&document.activeElement===$("dialogTitle")){
            visit.extended=true;return load(next);
          }
        }
        byName=received;
        const items=[...byName.values()];
        // Rechecking the same incomplete prefix adds no rows. Promoting it
        // would hide a later search hit beyond that prefix during an outage.
        if(!unchanged||!next)cache.put(scopeKey,options,{items,next,listing_revision:revision});
        const resume=document.activeElement===$("dialogTitle")&&atVisit();
        // Removing Load More before the new rows mount can clamp scrollTop
        // to the shorter list, moving the current row by a whole button.
        const readingTop=scroll.scrollTop;
        foot.replaceChildren();
        if(next)foot.append(button("加载更多","quiet wide",()=>load(next),{keepFocus:true}));
        else if(page.partial&&!page.next)foot.append(el("p","旧版电脑端仅显示前 500 项，升级电脑端后可加载更多。"));
        else if(!items.length)foot.append(el("p",search.value?"没有匹配的项目":choose?"没有可进入的子文件夹":"此目录没有可显示的文件"));
        if(resume&&found)viewport.set(items,visit.top,visit.name,visit.inset,!visit.refresh);
        else if(advance&&!visit){
          viewport.set(items,readingTop,firstNew);
          if(!firstNew)(foot.querySelector("button")||list.querySelector(".fileEntry:last-of-type"))?.focus();
        }else{
          viewport.set(items,resume?visit.top:readingTop);
          if(reveal)anchor.scrollIntoView({block:"nearest"});
        }
        visit=null;
      }catch(e){
        if(!live()||request!==seq)return;
        const resume=()=>load(visit?undefined:after);
        if(connectionInterrupted(e)&&online&&started!==fileConnection)return resume();
        const unavailable=["DENIED","PROJECT_UNAVAILABLE"].includes(e.message);
        if(!connectionInterrupted(e)&&(!after||visit||unavailable)){
          cache.forget(scopeKey);byName.clear();revision=null;visit=null;after=undefined;
          viewport.set([]);
        }
        if(visit)visit.pending=null;
        if(pick&&unavailable)pick.disabled=true;
        const retry=atTrigger()||(visit&&document.activeElement===$("dialogTitle")&&!scroll.scrollTop);
        error(foot,e,resume,checked);
        if(retry)foot.querySelector("button")?.focus({preventScroll:!!visit});
      }finally{if(request===seq)loading=false;}
    }
    function filter(debounce){
      clearTimeout(timer);++seq;next=null;
      state.sort=sort.value;state.query=search.value;visit=null;
      reading(foot,progress,true);
      viewport.set(preview(),0);
      timer=setTimeout(()=>{if(live())load();},debounce?220:0);
    }
    search.oninput=()=>filter(true);
    search.onkeydown=e=>{
      if(e.key!=="Escape"||consumedKey(e)||!search.value)return;
      e.preventDefault();search.value="";filter(false);
    };
    sort.onchange=()=>filter(false);
    scroll.onscroll=()=>{
      if(!live())return;
      viewport.paint();follow.remember();
      if(next&&!loading&&nearEnd())load(next);
    };
    load();
  }
  if(global)locations();else directory({});
}
