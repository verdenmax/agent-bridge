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
  const available=s=>!!(s?.enabled&&!s.clearing&&(s.rows.length||s.failed));
  function refresh(){
    const have=available(currentStore);
    for(const b of document.querySelectorAll(".offlineCopies"))b.hidden=!have;
    const home=$("savedFileList");
    home.hidden=!(have&&!current&&!online&&!$("shell").hidden);
    home.onclick=()=>list(currentStore,dismiss);
  }
  function changed(){
    historyCache.refresh();
    $("dialogBody").querySelector(".copyList")?.sync?.();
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
    // Early file indexes kept the project only inside the identity tuple.
    for(const row of rows)if(row.path&&!row.project)
      row.project=fileSnapshots.projectOf(row.key);
    return rows;
  }
  function detach(){
    currentStore=null;
    refresh();
  }
  function mount(peer){
    const s=currentStore={peer,rows:[],epoch:0,enabled:computers.offlineReading(peer)};
    if(s.enabled)restore(s);
  }
  function restore(s){
    const epoch=s.epoch;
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
  async function erase(peer,store){
    const s=currentStore?.peer===peer?currentStore:store;
    if(s){s.epoch++;s.clearing=true;refresh();}
    try{
      await serial(()=>disk(peer,"clear"));
      if(s){s.rows=[];s.failed=false;}
    }catch{
      throw Error("未能清空离线文件，请检查手机存储后重试。");
    }finally{
      if(s){s.clearing=false;changed();}
    }
  }
  function enabled(value){
    if(currentStore){
      currentStore.enabled=value;
      changed();
    }
  }
  const total=rows=>rows.reduce((n,r)=>n+r.size,0);
  function lookup(key){
    const s=currentStore;
    return s?.enabled&&!s.clearing?s.rows.find(r=>r.key===key):undefined;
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
    if(epoch===s.epoch)s.rows=rows;
  }
  async function touch(s,row){
    if(!s.enabled||s.clearing||!s.rows.includes(row)||Date.now()-row.used<60000)return;
    row.used=Date.now();
    await commit(s,[row,...s.rows.filter(r=>r!==row)]);
  }
  // Do not stall the preview on the phone's key store or filesystem.
  function writer(f,key){
    const s=currentStore;
    if(!s?.enabled||s.failed||s.clearing||target?.to.id!==s.peer||!f.name||(!f.path&&!f.id))return;
    const epoch=s.epoch,limited=!!(f.path&&catalog?.file_policy?.preview_only);
    const live=()=>s===currentStore&&s.epoch===epoch&&s.enabled&&!s.failed&&!s.clearing;
    return (stamp,blob)=>{
      if(stamp&&blob.size<=filePreview.fileLimit&&live())received(s,f,key,stamp,blob,limited,live);
    };
  }
  function received(s,f,key,stamp,blob,limited,live){
    serial(async()=>{
      if(!live())return;
      const prior=lookup(key),now=Date.now();
      if(prior?.stamp===stamp&&prior.limited===limited&&prior.size===blob.size){
        return touch(s,prior);
      }
      const row={token:nonce(),key,stamp,name:f.name,size:blob.size,time:now,used:now,limited,
        path:f.path||"",rootLabel:f.rootLabel||"",project:f.path?f.project:undefined,mime:f.mime||""};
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
  async function read(peer,row,live,start=0,end=row.size,progress){
    const handle={peer,token:row.token};
    readers.add(handle);
    try{
      const blob=await partsOf(peer,row,live,start,end,progress);
      const s=currentStore;
      if(s?.peer===peer)serial(()=>touch(s,row)).catch(()=>{});
      return blob;
    }catch(e){
      // A warm memory hit on the next online read must repair this copy.
      if(live()&&e.message!=="CANCELLED")row.stamp=null;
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
  async function verified(row,live,start,end){
    const s=currentStore;
    if(!s||lookup(row.key)!==row)return;
    try{return await read(s.peer,row,()=>live()&&lookup(row.key)===row,start,end);}
    catch{return undefined;}
  }
  function projects(s){
    return projectLabels(new Set(s.rows.map(row=>row.project).filter(Boolean)));
  }
  function show(s,row,f={}){
    // Equal bytes can be named differently, e.g. a Markdown file and its
    // plain text copy. The tapped message owns the name and viewer hint.
    messageFiles.open({name:f.name||row.name,mime:f.mime||row.mime,line:f.line,
      rootLabel:row.rootLabel||projects(s).get(row.project),saved:{peer:s.peer,row}});
  }
  function openIfSaved(f){
    const row=lookup(fileSnapshots.key(f));
    if(!row)return false;
    show(currentStore,row,f);
    return true;
  }
  function list(s,back){
    if(!available(s)||!computers.offlineReading(s.peer))return;
    const computer=computers.sourceName(s.peer);
    const body=el("div",null,"cacheRows copyList");
    if(s.failed){
      const retry=button("重新读取","border wide",async()=>{
        await restore(s);
        if(inDialog(retry))list(s,back);
      });
      body.append(el("p",computer,"computerName"),el("p","暂时无法读取离线文件。请先重试，清空会删除本机副本。"),retry);
    }else{
      const usage=el("p","","drawerHint"),buttons=new Map();
      body.sync=()=>{
        const labels=projects(s),items=[usage];
        syncPlainText(usage,computer+" · "+s.rows.length+" 个文件 · "+messageFiles.size(total(s.rows))+" / 512 MiB");
        for(const row of s.rows){
          const key=row.key;
          let b=buttons.get(key);
          if(!b){
            b=button("","settingsItem",()=>{
              const latest=s.rows.find(item=>item.key===key);
              if(!latest)throw Error("此副本已移除，请重新打开离线文件。");
              show(s,latest);
            });
            b.label=el("span");
            b.append(icon("document"),b.label,icon("chevron"));
          }
          const directory=[row.rootLabel||labels.get(row.project),row.path.slice(0,-row.name.length)].filter(Boolean).join(" / ");
          if(b.token!==row.token||b.directory!==directory){
            b.token=row.token;b.directory=directory;
            b.label.replaceChildren(el("b",row.name));
            if(directory)b.label.append(el("small",directory,"copyFolder"));
            const stamp=new Date(row.time).toLocaleString("zh-CN",{month:"short",day:"numeric",hour:"2-digit",minute:"2-digit"});
            b.label.append(el("small",[row.path?"项目文件":"消息附件",messageFiles.size(row.size),stamp].join(" · ")));
          }
          buttons.set(key,b);items.push(b);
        }
        updateRows(body,items);
        for(const [key,b] of buttons)if(!b.isConnected&&b.parentNode!==body)buttons.delete(key);
      };
      body.sync();
    }
    const clear=button("清空离线文件","quiet danger wide",()=>{
      const cancel=()=>s.clearing?back():list(s,back);
      const skip=button("取消","quiet wide",cancel);
      const ok=button("确认清空","border danger wide",async()=>{
        skip.disabled=true;ok.textContent="正在清空…";
        try{
          await erase(s.peer,s);
          if(inDialog(ok))back();
        }finally{
          skip.disabled=false;ok.textContent="确认清空";
        }
      });
      settingsModal("清空离线文件？",el("p","仅移除「"+computer+"」在这部手机上的文件副本。电脑原件和对话记录都会保留。"),ok,skip);
      parentPage(cancel);
    });
    settingsModal("离线文件",body,...(s.rows.length||s.failed?[clear]:[]));
    parentPage(back);
  }
  function shortcut(back,peer){
    const s=peer&&currentStore?.peer!==peer?
      {peer,rows:[],epoch:0,detached:true,enabled:computers.offlineReading(peer)}:currentStore;
    const b=button("离线文件","sideButton",()=>list(s,back));
    b.prepend(icon("folder"));b.hidden=!available(s);
    if(!peer||s===currentStore)b.classList.add("offlineCopies");
    else if(s.enabled)restore(s).then(()=>{b.hidden=!computers.offlineReading(peer)||!(s.rows.length||s.failed);});
    return b;
  }
  function reference(f,label){
    const inline=label!==undefined,key=fileSnapshots.key(f),holder=el("span",null,"savedFileReference");
    holder.sync=()=>{
      const row=lookup(key);
      if(holder.firstChild&&!!row===holder.available)return;
      holder.available=!!row;
      const name=label||f.name||"附件";
      if(!row){
        const title=f.path&&name!==f.path?name+"（"+f.path+"）":name;
        holder.replaceChildren(el("small",title+" · 未保存到本机"));
        return;
      }
      const b=button(inline?name:name+" · 本机副本",inline?"fileLink":"sideButton",()=>openIfSaved(f));
      b.title="本机副本 · "+(f.path||f.name);
      b.prepend(icon("document"));
      holder.replaceChildren(b);
    };
    holder.sync();
    return holder;
  }
  return {mount,detach,erase,enabled,refresh,lookup,writer,verified,openIfSaved,read,shortcut,reference};
})();
