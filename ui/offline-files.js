//! Guide: docs/components/files.md
"use strict";
// A received copy contains bytes and display metadata, never a live file handle.
// Native storage authenticates each part, including the computer and generation.
const offlineFiles=(()=>{
  const chunk=192*1024,capacity=512*1024*1024,maxItems=128;
  const disk=(peer,op,args={})=>native({action:"fileCache",peer,op,slot:-1,...args});
  let currentStore,queue=Promise.resolve();
  function serial(fn){
    const job=queue.then(fn);
    queue=job.catch(()=>{});
    return job;
  }
  function refresh(){
    const have=!!(currentStore?.enabled&&!currentStore.clearing&&(currentStore.rows.length||currentStore.failed));
    for(const b of document.querySelectorAll(".offlineCopies"))b.hidden=!have;
    const home=$("savedFileList");
    home.hidden=!(have&&!current&&!online&&!$("shell").hidden);
    home.onclick=()=>list(currentStore,dismiss);
    return have&&currentStore.failed;
  }
  function changed(){
    historyCache.refresh();
    $("copyList")?.sync();
    for(const el of document.querySelectorAll(".savedFileReference"))el.sync?.();
  }
  // Replacing a file must not remove the remaining parts beneath a viewer.
  const readers=new Set();
  function prune(s){
    const keep=new Set(s.rows.map(r=>r.token));
    for(const r of readers)if(r.peer===s.peer&&!keep.has(r.token)){
      r.retired=true;keep.add(r.token);
    }
    return disk(s.peer,"prune",{keep:[...keep]});
  }
  async function load(s){
    const raw=await disk(s.peer,"read");
    const rows=raw?JSON.parse(raw):[];
    if(!Array.isArray(rows)||rows.length>maxItems||rows.some(r=>
      !/^[0-9a-f]{32}$/.test(r.token)||!Number.isInteger(r.size)||r.size<0||
      r.size>filePreview.fileLimit||typeof r.name!=="string"||typeof r.key!=="string"||
      typeof r.path!=="string"||!Number.isFinite(r.time)))
      throw Error("DEVICE_STORAGE");
    for(const row of rows)if(row.path&&!row.project&&!row.rootLabel)
      row.project=fileSnapshots.projectOf(row.key);
    return rows;
  }
  function detach(){
    currentStore?.rows.forEach(fileSnapshots.discard);
    currentStore=null;
    refresh();
  }
  function mount(peer){
    const s=currentStore={peer,rows:[],epoch:0,enabled:computers.offlineReading(peer)};
    if(s.enabled)s.ready=restore(s);
  }
  async function restore(s){
    const epoch=s.epoch;
    // Wait outside the file queue. A pending clear in the history queue can
    // itself need this queue to finish deleting files.
    if(!await historyCache.allowFiles(s.peer)||s.epoch!==epoch)return;
    return serial(async()=>{
      let rows;
      try{rows=await load(s);}
      catch{rows=null;}
      if(epoch!==s.epoch||!s.enabled||!s.detached&&s!==currentStore)return;
      s.failed=!rows;
      s.rows=rows||[];
      if(s===currentStore){
        changed();
        // Only a successfully opened index can identify abandoned generations.
        if(rows)await prune(s).catch(()=>{});
      }
    });
  }
  async function erase(peer,retire=false){
    const s=currentStore?.peer===peer?currentStore:null;
    if(s){
      s.epoch++;s.clearing=true;
      s.rows.forEach(fileSnapshots.discard);
      refresh();
    }
    try{
      await serial(async()=>{
        // Forget and opt-out also invalidate the index if the OS can only
        // remove part of the directory. Manual file cleanup stays retryable.
        if(retire){
          if(s)s.rows=[];
          await disk(peer,"write",{data:"[]"}).catch(()=>{});
        }
        await disk(peer,"clear");
      });
      if(s){s.rows=[];s.failed=false;}
    }catch{
      throw Error("未能清空离线文件，请检查手机存储后重试。");
    }finally{
      if(s){s.clearing=false;changed();}
    }
  }
  function enabled(value){
    if(currentStore){
      if(!value)currentStore.rows.forEach(fileSnapshots.discard);
      currentStore.enabled=value;
      changed();
    }
  }
  const total=rows=>rows.reduce((n,r)=>n+r.size,0);
  function lookup(key){
    const s=currentStore;
    return s?.enabled&&!s.clearing?s.rows.find(r=>r.key===key):undefined;
  }
  async function saved(key){
    const s=currentStore;
    if(!s?.enabled||s.clearing)return;
    await s.ready;
    if(s===currentStore)return lookup(key);
  }
  function encode(bytes){
    if(bytes.toBase64)return bytes.toBase64();
    let text="";
    for(let i=0;i<bytes.length;i+=16384)text+=String.fromCharCode(...bytes.subarray(i,i+16384));
    return btoa(text);
  }
  async function commit(s,rows){
    const epoch=s.epoch;
    await disk(s.peer,"write",{data:json(rows)});
    if(epoch===s.epoch){
      const keep=new Set(rows);
      for(const previous of s.rows)if(!keep.has(previous))fileSnapshots.discard(previous);
      s.rows=rows;
    }
  }
  async function touch(s,row){
    if(!s.enabled||s.clearing||!s.rows.includes(row)||Date.now()-row.used<60000)return;
    const previous=row.used;
    row.used=Date.now();
    try{await commit(s,[row,...s.rows.filter(r=>r!==row)]);}
    catch(err){row.used=previous;throw err;}
  }
  // The device manager can open a received copy without switching the active
  // computer. A detached list is only a view, never an authoritative index.
  async function accessed(peer,row){
    if(Date.now()-row.used<60000||!computers.offlineReading(peer))return;
    const s=currentStore?.peer===peer?currentStore:{peer,enabled:true,rows:await load({peer})};
    const item=s.rows.find(r=>r.token===row.token&&r.key===row.key);
    if(!item)return;
    await touch(s,item);
    row.used=item.used;
  }
  // Do not stall the preview on the phone's key store or filesystem.
  function writer(f,key){
    const s=currentStore;
    if(!s?.enabled||s.failed||s.clearing||!computers.offlineReading(s.peer)||target?.to.id!==s.peer||!f.name||(!f.path&&!f.id))return;
    const epoch=s.epoch,limited=!!(f.path&&catalog?.file_policy?.preview_only);
    const live=()=>s===currentStore&&s.epoch===epoch&&s.enabled&&!s.failed&&!s.clearing;
    return (stamp,blob)=>{
      if(stamp&&blob.size<=filePreview.fileLimit&&live())
        Promise.resolve(s.ready).then(()=>{if(live())received(s,f,key,stamp,blob,limited,live);});
    };
  }
  function received(s,f,key,stamp,blob,limited,live){
    serial(async()=>{
      if(!live())return;
      const prior=lookup(key),now=Date.now();
      if(prior?.stamp===stamp&&prior.limited===limited&&prior.size===blob.size){
        if(f.root&&f.rootLabel&&(prior.rootLabel!==f.rootLabel||prior.displayRoot!==f.displayRoot)){
          // A matching version can predate named custom roots. Keep the
          // generation and original receipt time, updating only the index.
          const next={...prior,rootLabel:f.rootLabel,displayRoot:f.displayRoot,used:now};
          await commit(s,[next,...s.rows.filter(r=>r!==prior)]);
          if(live())changed();
          return;
        }
        return touch(s,prior);
      }
      const row={token:nonce(),key,stamp,name:f.name,size:blob.size,time:now,used:now,limited,
        path:f.path||"",rootLabel:f.rootLabel||"",displayRoot:f.displayRoot,
        project:f.path&&!f.root?f.project:undefined,mime:f.mime||""};
      const rows=[row,...s.rows.filter(r=>r.key!==key)];
      while(rows.length>maxItems||total(rows)>capacity)rows.pop();
      // Long project paths can hit the native index limit before the count limit.
      const bytes=new TextEncoder();
      while(rows.length>1&&bytes.encode(json(rows)).length>300*1024)rows.pop();
      for(let i=0;i<blob.size;i+=chunk){
        const data=encode(new Uint8Array(await blob.slice(i,i+chunk).arrayBuffer()));
        if(!live())return;
        await disk(s.peer,"write",{token:row.token,slot:i/chunk,data});
      }
      if(!live())return;
      const evicted=rows.length<=s.rows.length;
      await commit(s,rows);
      if(!live())return;
      changed();
      if(evicted)await prune(s).catch(()=>{});
    }).catch(()=>{
      if(live()){
        flash("未能保存离线文件，请检查手机存储空间");
      }
    });
  }
  async function read(peer,row,live,progress,range){
    const {start=0,end=row.size}=range||{};
    const handle={peer,token:row.token};
    readers.add(handle);
    try{
      if(!live())throw Error("CANCELLED");
      const load=()=>partsOf(peer,row,live,start,end,progress);
      const s=currentStore,epoch=s?.epoch;
      const valid=()=>live()&&row.stamp&&s?.peer===peer&&s===currentStore&&
        s.epoch===epoch&&lookup(row.key)===row;
      const blob=!range&&valid()?await fileSnapshots.localCopy(row,valid,load):await load();
      serial(()=>accessed(peer,row)).catch(()=>{});
      return blob;
    }catch(e){
      // A warm memory hit on the next online read must repair this copy.
      if(live()&&e.message!=="CANCELLED"){
        fileSnapshots.discard(row);row.stamp=null;
      }
      throw e;
    }finally{
      readers.delete(handle);
      const s=currentStore;
      if(handle.retired&&s?.peer===peer)serial(()=>s===currentStore&&s.enabled&&!s.failed&&prune(s));
    }
  }
  async function partsOf(peer,row,live,start,end,progress){
    const parts=[];
    const first=start-start%chunk;
    for(let i=first;i<end;i+=chunk){
      if(!live())throw Error("CANCELLED");
      const data=await disk(peer,"read",{token:row.token,slot:i/chunk});
      if(!data)throw Error("FILE_EXPIRED");
      const bytes=fileSnapshots.decode(data);
      if(bytes.byteLength!==Math.min(chunk,row.size-i))throw Error("FILE_EXPIRED");
      parts.push(bytes);
      if(progress&&live())progress(Math.min(end,i+bytes.length)-start,end-start);
    }
    if(!live())throw Error("CANCELLED");
    return new Blob(parts).slice(start-first,end-first,row.mime);
  }
  // Only a successful metadata read may reuse a copy as the current host file.
  async function verified(row,live,start,end,align=false){
    const s=currentStore;
    if(!s||lookup(row.key)!==row)return;
    // Native storage reads complete authenticated chunks. A grouped reader
    // can retain those exact chunks without touching additional slots.
    const at=align?start-start%chunk:start;
    const until=align?Math.min(row.size,Math.ceil(end/chunk)*chunk):end;
    try{return {at,blob:await read(s.peer,row,()=>live()&&lookup(row.key)===row,null,{start:at,end:until})};}
    catch{return undefined;}
  }
  function show(peer,row,f={}){
    // Equal bytes can be named differently, e.g. a Markdown file and its
    // plain text copy. The tapped message owns the name and viewer hint.
    messageFiles.open({name:f.name||row.name,mime:f.mime||row.mime,line:f.line,nameOrder:f.nameOrder,
      rootLabel:f.rootLabel||row.rootLabel,saved:{peer,row}});
  }
  function openIfSaved(f){
    const row=lookup(fileSnapshots.key(f));
    if(!row)return false;
    show(currentStore.peer,row,f);
    return true;
  }
  // Display labels never participate in the lookup of a stored file.
  // Resolve the project first, then distinguish tasks sharing the same path.
  function copyOrigins(rows){
    // Custom roots may have been granted in separate visits. Disambiguate
    // across this computer's received copies without reviving a file grant.
    const pathOf=row=>row.displayRoot||row.project;
    const projects=projectLabels(new Set(rows.map(pathOf).filter(Boolean)));
    const groups=new Map(),origins=new Map();
    const origin=row=>projects.get(pathOf(row))||row.rootLabel||"";
    for(const row of rows){
      const path=(row.path||"/"+row.name).normalize("NFC");
      if(!groups.has(path))groups.set(path,[]);
      groups.get(path).push(row);
    }
    for(const group of groups.values()){
      if(group.length===1){origins.set(group[0],origin(group[0]));continue;}
      // Reading a copy moves it to the top. Number ambiguous attachments
      // by receipt time, so opening one does not exchange their labels.
      group.sort((a,b)=>a.time-b.time||a.key.localeCompare(b.key));
      const ids=group.map(r=>short(fileSnapshots.copySession(r.key)||""));
      // A directory may carry a label saved before another project was
      // opened. Recompute project names once and compare the visible labels.
      group.forEach((row,i)=>{
        const label=origin(row);
        const duplicate=group.some(r=>r!==row&&origin(r).normalize("NFC")===label.normalize("NFC"));
        const id=ids[i],unique=id&&ids.indexOf(id)===ids.lastIndexOf(id);
        const hint=duplicate&&(unique?"任务 #"+id:"副本 "+(i+1));
        origins.set(row,[label,hint].filter(Boolean).join(" · "));
      });
    }
    return origins;
  }
  function syncList(body,s){
    const caption=el("p","","drawerHint");
    body.id="copyList";body.append(caption);
    // A background preview can publish a replacement while this list is open.
    // Keep the button in place and resolve its current version at activation.
    let shown;
    body.sync=()=>{
      if(shown===s.rows)return;
      shown=s.rows;
      const focused=body.contains(document.activeElement)&&document.activeElement.matches(".settingsItem:focus-visible")?
        document.activeElement:null;
      const visible=visibleWithin(focused);
      caption.textContent=shown.length+" 个文件 · "+messageFiles.size(total(shown))+" / 512 MiB · 本机副本";
      const existing=new Map([...body.querySelectorAll("button")].map(b=>[b.row.key,b]));
      const origins=copyOrigins(shown);
      let after=caption;
      for(const row of shown){
        let b=existing.get(row.key);
        if(!b){
          b=button("","settingsItem",()=>{
            const latest=s.rows.find(item=>item.key===row.key);
            if(!latest||s.removing||s.clearing||!computers.offlineReading(s.peer))
              throw Error("此副本已移除，请重新打开离线文件。");
            show(s.peer,latest,{rootLabel:b.origin});
          });
          b.append(icon("document"),el("span"),icon("chevron"));
        }
        existing.delete(row.key);
        const origin=origins.get(row);
        if(b.row!==row||b.origin!==origin){
          b.row=row;b.origin=origin;
          const label=b.querySelector("span");
          label.replaceChildren(el("b",row.name));
          const directory=[origin||row.rootLabel,row.path.slice(0,-row.name.length)].filter(Boolean).join(" / ");
          if(directory)label.append(el("small",directory,"copyFolder"));
          const stamp=new Date(row.time).toLocaleString("zh-CN",{month:"short",day:"numeric",hour:"2-digit",minute:"2-digit"});
          label.append(el("small",[row.path?"项目文件":"消息附件",messageFiles.size(row.size),stamp].join(" · ")));
        }
        if(after.nextElementSibling!==b)after.after(b);
        after=b;
      }
      for(const b of existing.values())b.remove();
      // Publishing a new version can move its existing button. Inserting
      // that node in an earlier position can drop keyboard focus.
      if(focused&&inDialog(focused)&&document.activeElement!==focused){
        if(visible)restoreSetting(focused,$("dialogBody").scrollTop);
        else focused.focus({preventScroll:true});
      }
    };
    body.sync();
  }
  function list(s,back,top){
    if(!s?.enabled||!computers.offlineReading(s.peer))return;
    if(s.removing){
      settingsModal("离线文件",s.removing);
      s.removing.back=back;parentPage(back);
      return;
    }
    const body=el("div",null,"cacheRows copyList");
    body.append(computers.caption(s.peer,name=>name,"drawerHint"));

    if(s.failed){
      const retry=button("重新读取","border wide",async()=>{
        await restore(s);
        if(inDialog(retry))list(s,back);
      });
      body.append(el("p","暂时无法读取离线文件。请先重试，清空会删除本机副本。"),retry);
    }else syncList(body,s);
    const clear=button("清空离线文件","quiet danger wide",()=>{
      const position=$("dialogBody").scrollTop;
      const cancel=()=>list(s,back,position);
      const cancelButton=button("取消","quiet wide",cancel);
      const ok=button("确认清空","border danger wide",async()=>{
        const owner=cycle,computer=computers.title(false,s.peer);
        const waiting=s.removing=computers.caption(s.peer,name=>"正在清空「"+name+"」的文件副本…");
        waiting.setAttribute("role","status");
        cancelButton.disabled=true;ok.textContent="正在清空…";
        try{
          await erase(s.peer);
          if(s.detached){s.rows=[];s.failed=false;}
          if(inDialog(ok))back();
          else if(inDialog(waiting))waiting.back();
        }catch(e){
          if(inDialog(ok))throw e;
          if(inDialog(waiting)){
            s.removing=null;list(s,waiting.back);
            $("dialogError").textContent=failure(e);
          }else if(owner===cycle)flash("「"+computer+"」"+failure(e));
        }finally{
          s.removing=null;cancelButton.disabled=false;ok.textContent="确认清空";
        }
      });
      const detail=computers.caption(s.peer,name=>"仅移除「"+name+"」在手机上的文件副本。电脑原件和对话记录都会保留。");
      detail.id="clearCopyDetails";ok.setAttribute("aria-describedby",detail.id);
      settingsModal("清空离线文件？",detail,guardRepeat(ok),cancelButton);
      parentPage(cancel);
    });
    settingsModal("离线文件",body,...(s.rows.length||s.failed?[clear]:[]));
    parentPage(back);
    if(top!=null&&!s.removing)restoreSetting(clear,top);
  }
  function shortcut(back,peer){
    const s=peer&&currentStore?.peer!==peer?
      {peer,rows:[],epoch:0,detached:true,enabled:computers.offlineReading(peer)}:currentStore;
    const b=button("离线文件","sideButton",()=>list(s,back));
    b.prepend(icon("folder"));b.hidden=!s?.enabled||s.clearing||!(s.rows.length||s.failed);
    if(!peer||s===currentStore)b.classList.add("offlineCopies");
    else if(s.enabled)restore(s).then(()=>{b.hidden=!computers.offlineReading(peer)||!(s.rows.length||s.failed);});
    return b;
  }
  function reference(f,label){
    const inline=label!==undefined,key=fileSnapshots.key(f),holder=el("span",null,"savedFileReference");
    holder.sync=()=>{
      const row=lookup(key);
      const status=row?"本机副本":currentStore?.failed?"暂时无法读取离线文件":"未保存到本机";
      if(holder.firstChild&&status===holder.status)return;
      holder.status=status;
      const name=label||f.path||(f.name||"附件")+(f.nameOrder?"（"+f.nameOrder+"）":"");
      if(!row){
        holder.replaceChildren(inline?name:el("small",name+" · "+status));
        return;
      }
      const b=button(inline?name:name+" · 本机副本",inline?"fileLink":"sideButton",()=>openIfSaved(f));
      b.title="本机副本 · "+(inline?f.path||f.name:name);
      b.prepend(icon("document"));
      holder.replaceChildren(b);
    };
    holder.sync();
    return holder;
  }
  return {mount,detach,erase,enabled,refresh,lookup,saved,writer,verified,openIfSaved,read,shortcut,reference};
})();
