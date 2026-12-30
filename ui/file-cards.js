//! Guide: docs/components/files.md
"use strict";
// Message-only projection. The original file actions, authority, byte source
// and full reader stay in files.js. No model requests and no workspace writes.
function createFileCards({source,inspect,schedule,unschedule,size,type}){
  const images=filePreview.imageName;
  const documentFile=name=>/\.pdf$/i.test(name)||filePreview.officeName.test(name);
  const code=filePreview.codeNames;
  const text=/\.(?:txt|log|md|markdown|mdown|mkd|htm[l]?|[ct]sv)$/i;
  const pending=new Set();
  // A message has no authoritative file size. Remember an observed limit
  // only in this view. Opening the file again always asks the host.
  const oversized=new Map();
  const limitNotice=f=>oversized.size&&f.path?oversized.get(fileSnapshots.key(f)):undefined;
  const limited=f=>!!limitNotice(f);
  function syncLimits(){
    for(const save of document.querySelectorAll(".projectSave")){
      const open=save.previousElementSibling;
      if(!open?.fileReference)continue;
      const hidden=limited(open.fileReference);
      if(hidden&&document.activeElement===save)open.focus({preventScroll:true});
      save.hidden=hidden;
    }
    pickers.check();
  }
  function symbol(mark,f){
    const name=f.name;
    let kind="plain",sign="document";
    if(images.test(name)||f.mime?.startsWith("image/")){kind="image";sign="picture";}
    else if(/\.pdf$/i.test(name)){kind="pdf";sign="PDF";}
    else if(/\.(?:[ct]sv|xlsx?|ods)$/i.test(name)){kind="sheet";sign="grid";}
    else if(code.test(name)||/\.html?$/i.test(name)){kind="code";sign="code";}
    else if(/\.(?:md|markdown|mdown|mkd)$/i.test(name)){kind="markdown";sign="M↓";}
    else if(/\.(zip|7z)$/i.test(name)||archivePreview.streamName.test(name))sign="layers";
    mark.dataset.kind=kind;
    mark.setAttribute("aria-hidden","true");
    mark.replaceChildren(["PDF","M↓"].includes(sign)?el("span",sign):icon(sign));
  }
  // Only park a decoded image once its card truly leaves the document.
  // A synchronous move (e.g. joining two tool groups) keeps the original.
  customElements.define("bridge-card-image",class extends HTMLElement{
    connectedCallback(){
      // A detached reader can itself be restored later. Verify it again.
      if(!this.firstElementChild)this.closest(".replyFile")?.syncFile?.();
    }
    disconnectedCallback(){
      if(this.cache)queueMicrotask(()=>{
        if(this.isConnected||!this.firstElementChild)return;
        const img=this.firstElementChild;
        img.remove();
        fileSnapshots.keepPicture(this.cache,img);
      });
    }
  });
  function imageCard(img,cache){
    const node=el("bridge-card-image",null,"fileExcerpt excerptImage");
    node.cache=cache;
    node.append(img);
    return {kind:"image",node,detail:img.naturalWidth+" × "+img.naturalHeight};
  }
  // Avoid assigning a project path to an image, including SVG and HTML.
  async function picture(blob,signal,cache){
    const {mime}=await inspect(blob);
    if(signal.aborted||!mime.startsWith("image/"))return;
    const img=el("img");
    img.alt="";
    const url=URL.createObjectURL(blob.slice(0,blob.size,mime));
    try{
      img.src=url;
      await img.decode();
      if(signal.aborted||!img.naturalWidth)return;
      if(cache&&img.naturalHeight)cache.ratio=img.naturalWidth/img.naturalHeight;
      return imageCard(img,mime==="image/jpeg"||mime==="image/png"?cache:null);
    }finally{URL.revokeObjectURL(url);}
  }
  // The caller has just verified the prefix. Reuse only the passive excerpt,
  // never a button, a path action or the previous reader's authorization.
  async function excerpt(f,reader,blob,{photo,binary,limit,live,signal}){
    const total=reader.size,cache=fileSnapshots.card(f,reader);
    const variant=json([f.name,f.line]);
    if(cache){
      if(photo){
        const img=fileSnapshots.takePicture(cache);
        if(img)return imageCard(img,cache);
      }else{
        const saved=cache.variants.get(variant);
        if(saved)return {...saved,node:saved.node.cloneNode(true)};
      }
    }
    // Don't queue a complete illustrated Office file ahead of a click.
    if(!mobile&&f.path&&catalog?.file_policy?.ranges&&reader.group&&total>768*1024&&
       total<=limit&&/\.(docx|pptx)$/i.test(f.name)){
      blob=reader.group();
    }else if(binary&&total>blob.size&&total<=limit){
      const tail=await reader.read(blob.size,total-blob.size,live);
      blob=new Blob([blob,tail]);
    }
    const partial=total>blob.size;
    if(!live()||binary&&partial)return;
    if(photo)return picture(blob,signal,cache);
    const result=await filePreview.excerpt({blob,name:f.name,line:f.line,partial,signal});
    if(cache&&result&&live()){
      // Different source lines can have different highlights in two replies.
      const {variants}=cache;
      if(variants.size>=4)variants.delete(variants.keys().next().value);
      variants.set(variant,{...result,node:result.node.cloneNode(true)});
    }
    return result;
  }
  // Don't move a target under a finger. Bytes can finish loading, but
  // commit this reader's layout changes together after native activation.
  let press;
  function release(){
    const changes=press?.changes;
    const follow=press?.timer&&press.top===press.view.scrollTop&&press.follow;
    clearTimeout(press?.timer);
    press=null;
    if(changes?.length)batch(()=>{for(const apply of changes)apply();});
    if(follow)follow();
  }
  function pressedAnchor(follow){
    if(!press?.target||press.view!==$("scroll"))return;
    const restore=readingAnchor([press.target],press.view);
    if(!restore)return;
    const held=press,live=held.target.closest(".liveSteps");
    // A tool opens in the reader. Following a long reply on release would
    // immediately scroll it away. Also respect a wheel or PageUp during contact.
    if(held.target.closest(".activityLog")||held.top!==undefined&&held.top!==held.view.scrollTop)held.follow=false;
    else if(follow&&held.follow!==false)held.follow=follow;
    return ()=>{
      // A short transcript cannot scroll far enough to offset a new group title.
      if(live?.matches(".steps")){
        const title=live.firstElementChild;
        title.hidden=true;
        held.changes.push(()=>{title.hidden=false;});
      }
      restore();held.top=held.view.scrollTop;
      if(live)rememberReading(held.view,pages,false);
    };
  }
  document.addEventListener("pointerdown",e=>{
    if(!e.isPrimary)return;
    const view=e.target.closest?.("#scroll,#agentMessages");
    if(view!==press?.view)release();
    clearTimeout(press?.timer);
    if(view)press={view,id:e.pointerId,changes:press?.changes||[],
      target:e.target.closest(".fileOpen,.fileSave,.fileLink,.record>.tool,.activityLog .activity")};
  },true);
  document.addEventListener("pointerup",e=>{
    // A busy WebView may paint between pointerup and the native click.
    // A drag or text selection may not produce a click at all.
    if(press&&press.id===e.pointerId)press.timer=setTimeout(release,350);
  },true);
  window.addEventListener("click",e=>{
    if(press?.timer&&e.isTrusted&&e.detail)release();
  },true);
  document.addEventListener("pointercancel",e=>{if(press?.id===e.pointerId)release();},true);
  window.addEventListener("blur",release);
  document.addEventListener("visibilitychange",()=>{if(document.hidden)release();});
  // Do not move a reader who is inspecting earlier messages. If they were
  // following the reply, let its bottom edge follow the new card height.
  function update(box,live,change){
    if(!live())return;
    if(press?.view.contains(box)){
      press.changes.push(()=>{if(live())change();});
      return;
    }
    const view=box.closest("#scroll,#agentMessages");
    const restore=focusedFile(view);
    if(restore){change();restore();return;}
    const follow=view&&view.clientHeight&&atTail(view);
    if(box.hidden){
      // Don't push the reply off a phone as examples turn into real files.
      // A new message should still follow unless the user scrolls away.
      const last=$("messages").lastElementChild;
      if(mobile&&follow&&view===$("scroll")&&$("flow").hidden&&$("outgoing").hidden&&
         !snapshot?.active_turn&&!snapshot?.desktop_running&&current&&!executing(current)&&!desktopBusy(current)&&
         last?.contains(box)&&visibleWithin(last.querySelector(".bubble"),view)){
        change();
        if(!atTail(view)){pages.previewTop=view.scrollTop;trackTranscript();}
      }else batch(change); // Hidden cards have no position to measure yet.
      return;
    }
    // Hold the first full message below a partly clipped group. A grid
    // can grow one row at a time while its top stays outside the view.
    const above=view&&!follow&&(box.closest(".fileCards")||box).getBoundingClientRect().top<view.getBoundingClientRect().top&&
      box.getBoundingClientRect().top<view.getBoundingClientRect().top+view.clientHeight/2;
    const before=above?view.scrollHeight-view.scrollTop:0;
    change();
    if(follow)view.scrollTop=view.scrollHeight;
    else if(above)view.scrollTop=view.scrollHeight-before;
  }
  function attach(box,f,folder,hint){
    const open=box.querySelector(".fileOpen"),label=box.querySelector(".fileLabel");
    const ext=type(f),mark=box.querySelector(".fileMark");
    symbol(mark,f);
    box.classList.add("replyFile");
    const origin=el("small"),extra=el("span");
    if(folder){
      const path=el("span",null,"fileFolder"),dir=el("bdi",folder,"fileDirectory");
      dir.dir="ltr";
      path.append(dir);
      origin.append(path);
    }
    origin.append(extra);
    label.append(origin);
    function info(detail,bytes,warning=false){
      origin.classList.toggle("fileWarning",warning);
      if(warning)open.setAttribute("aria-description",detail);
      else open.removeAttribute("aria-description");
      const tail=[!folder&&ext,!warning&&f.line?"第 "+f.line+" 行":detail,bytes!=null&&!f.line?size(bytes):null].filter(Boolean);
      extra.textContent=tail.join(" · ");
    }
    let operation,target=box,space;
    function clearSpace(){
      if(!space)return;
      space.remove();space=null;
      delete box.dataset.preview;
    }
    function cancel(){
      clearSpace();
      operation?.abort();
      operation=null;
      unschedule(target);
      target=box;
    }
    // Once the user has focused a suggested file, its card can be the
    // return target of a preview or menu. Keep an explicit retry there.
    let referenced=!f.implicit;
    if(!referenced)box.addEventListener("focusin",()=>{referenced=true;},{once:true});
    let version,sampled=false;
    function sync(snapshot,retryChange=true){
      cancel();
      version=undefined;
      sampled=!!snapshot;
      box.hidden=false;
      open.querySelector(".fileExcerpt")?.remove();
      delete box.dataset.preview;
      const compact=fileDisplay.compact();
      box.classList.toggle("compactFile",compact);
      info(null,snapshot?.size??f.size);
      if(open.disabled){
        if(!referenced)box.hidden=true;
        info("未获文件权限",null,true);
        return;
      }
      const warning=snapshot?.unavailable||limitNotice(f);
      if(warning){
        if(!referenced&&snapshot?.unavailable)box.hidden=true;
        info(warning,null,true);
        return;
      }
      if(compact||f.local||snapshot&&!snapshot.blob)return;
      const photo=images.test(f.name)||f.mime?.startsWith("image/");
      const binary=photo||documentFile(f.name);
      const metadataOnly=!binary&&!text.test(f.name)&&!code.test(f.name)&&!f.line&&f.mime!=="text/plain";
      // A ZIP or build artifact has no automatic excerpt. Check a path
      // inferred from prose without downloading any of the file itself.
      if(metadataOnly&&(!hint||snapshot||!catalog?.file_policy?.ranges))return;
      const limit=binary?filePreview.cardLimit:32768;
      if(binary&&f.size>limit)return;
      // A literal path in prose can be an example. Keep its inline link
      // available while verifying it, without reserving a speculative row.
      if(!referenced&&hint&&!snapshot&&catalog?.file_policy?.ranges){
        target=hint;box.hidden=true;
      }
      const ratio=photo&&!box.hidden&&fileSnapshots.pictureRatio(f);
      if(ratio){
        space=el("span",null,"excerptImage");
        space.setAttribute("aria-hidden","true");
        space.style.setProperty("--preview-ratio",ratio);
        box.dataset.preview="image";
        open.append(space);
      }
      schedule(target,async started=>{
        sampled=true;
        const task=operation=new AbortController(),signal=task.signal;
        pending.add(task);
        // WebKit can invalidate Blobs before pagehide. A late prefix reply
        // must not start a new read while this document is navigating away.
        const leave=()=>task.abort();
        window.addEventListener("beforeunload",leave);
        const live=()=>!signal.aborted&&box.isConnected&&!open.disabled&&!fileDisplay.compact();
        try{
          if(!live())return;
          const reader=snapshot||source(f);
          const blob=snapshot?snapshot.blob:metadataOnly?await reader.read(0,0,live):await reader.prefix(32768,live);
          if(!live())return;
          if(!blob){if(space)update(box,live,clearSpace);return;}
          const total=reader.size;
          version=reader.version;
          const result=!metadataOnly&&await excerpt(f,reader,blob,{photo,binary,limit,live,signal});
          update(box,live,()=>{
            clearSpace();box.hidden=false;
            info(result?.detail,total);
            if(result){
              box.dataset.preview=result.kind;
              open.append(result.node);
            }
          });
        }catch(e){
          if(!live())return;
          if(space)update(box,live,clearSpace);
          version=undefined;
          // A build can replace an image between its header and body.
          // Re-enter the visibility queue once with a fresh version.
          if(e.message==="FILE_CHANGED"&&f.path&&!snapshot){
            if(retryChange)return sync(null,false);
            if(referenced)update(box,live,()=>info(failure(e),null,true));
          }
          if(connectionInterrupted(e))target.dataset.retryPreview=started;
          if(e.message==="FILE_TOO_LARGE")update(box,live,()=>{
            if(f.path)refresh(f,{tooLarge:true});
            else info("超出预览上限",null,true);
          });
          if(e.message==="DENIED"&&!box.hidden)update(box,live,()=>{
            // A path in prose may be an example or a file yet to be created.
            // Its original link remains the retry target.
            if(!referenced)box.hidden=true;
            else info("暂时无法读取",null,true);
          });
          // A hint can precede a write or outlive the file. Keep an explicit retry.
        }finally{
          window.removeEventListener("beforeunload",leave);
          pending.delete(task);
        }
      });
    }
    box.syncFile=sync;
    if(hint)box.updateHint=link=>{
      if(hint===link)return;
      hint=link;
      if(box.hidden)sync();
    };
    if(f.path)box.planRefresh=(ref,snapshot,limitChanged)=>{
      if(!sampled&&!limitChanged||ref.path!==f.path||ref.project!==f.project||ref.fileSession!==f.fileSession||
        ref.root!==f.root||version&&version===snapshot.version)return;
      const rect=(box.hidden?target:box).getBoundingClientRect();
      const shown=rect.width&&rect.bottom>0&&rect.top<innerHeight;
      return ()=>sync(shown||snapshot.unavailable?snapshot:null);
    };
    sync();
  }
  function refresh(f,snapshot){
    // The full viewer has already authorized and fetched this version. Do
    // not transfer it again, or keep the full file pinned to a hidden row.
    if(!f.path)return;
    // After a failed recheck, show the newer error but wait for a
    // successful read before offering export again.
    const prior=limitNotice(f);
    const notice=snapshot.tooLarge?"超出预览上限":prior&&snapshot.unavailable;
    const limitChanged=prior!==notice;
    if(limitChanged){
      const key=fileSnapshots.key(f);
      if(notice)oversized.set(key,notice);else oversized.delete(key);
      syncLimits();
    }
    if(fileDisplay.compact()&&!limitChanged)return;
    const {blob,size}=snapshot;
    if(blob&&size>32768)snapshot.blob=blob.slice(0,documentFile(f.name)||images.test(f.name)?
      (size<=filePreview.cardLimit?size:32768):32768);
    const changes=[];
    for(const box of document.querySelectorAll(".replyFile")){
      const change=box.planRefresh?.(f,snapshot,limitChanged);
      if(change)changes.push(change);
    }
    if(changes.length)batch(()=>{for(const change of changes)change();});
  }
  function batch(change){
    // Measure each reader once. Interleaving height reads with card writes
    // would force layout after every message in a long conversation.
    const restore=[];
    for(const view of document.querySelectorAll("#scroll,#agentMessages")){
      if(!view.clientHeight)continue;
      restore.push(focusedFile(view)||(atTail(view)?()=>{view.scrollTop=view.scrollHeight;}:
        readingAnchor(view.querySelectorAll(".bubble,.replyFile,.steps>summary,.record,.note"),view)));
    }
    change();
    for(const apply of restore)apply?.();
    // Revoking access can remove every card without a scroll event.
    if(pages.previewTop!==undefined&&atTail($("scroll")))trackTranscript();
  }
  function syncDisplay({onlyPaths=false,rebuildCitations=false}={}){
    if(onlyPaths&&oversized.size){oversized.clear();syncLimits();}
    batch(()=>{
      for(const card of document.querySelectorAll(".replyFile")){
        if(!onlyPaths||card.querySelector(".projectSave"))card.syncFile();
      }
      if(rebuildCitations)for(const bubble of document.querySelectorAll(".bubble[data-file-refs]"))
        bubble.syncCitations?.();
    });
  }
  function reset(){
    oversized.clear();
    clearTimeout(press?.timer);
    press=null;
    for(const task of pending)task.abort();
    pending.clear();
  }
  return {attach,syncDisplay,refresh,reset,pressedAnchor,limited};
}
