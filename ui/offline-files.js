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
    const have=!!currentStore?.rows.length;
    for(const b of document.querySelectorAll(".offlineCopies"))b.hidden=!have;
    const home=$("savedFileList");
    home.hidden=!(have&&!current&&!online&&!$("shell").hidden);
    home.onclick=()=>list(currentStore,dismiss);
  }
  const prune=s=>disk(s.peer,"prune",{keep:s.rows.map(r=>r.token)});
  async function load(s){
    const raw=await disk(s.peer,"read");
    const rows=raw?JSON.parse(raw):[];
    if(!Array.isArray(rows)||rows.length>maxItems||rows.some(r=>
      !/^[0-9a-f]{32}$/.test(r.token)||!Number.isInteger(r.size)||r.size<0||
      r.size>filePreview.fileLimit||typeof r.name!=="string"||typeof r.key!=="string"))
      throw Error("DEVICE_STORAGE");
    return rows;
  }
  function detach(){
    currentStore=null;
    refresh();
  }
  function mount(peer){
    const s=currentStore={peer,rows:[],epoch:0,enabled:computers.offlineReading(peer)};
    if(!s.enabled)return;
    s.ready=serial(async()=>{
      const rows=await load(s);
      if(currentStore!==s||s.epoch)return;
      s.rows=rows;refresh();
      // Collect an interrupted replacement only after reading the published index.
      await prune(s).catch(()=>{});
    }).catch(()=>{s.failed=true;});
  }
  function erase(peer){
    const s=currentStore;
    if(s?.peer===peer){
      s.epoch++;s.rows=[];s.failed=s.writeFailed=false;refresh();
    }
    return serial(()=>disk(peer,"clear"));
  }
  function enabled(value){
    if(currentStore)currentStore.enabled=value;
  }
  const total=rows=>rows.reduce((n,r)=>n+r.size,0);
  function lookup(key){
    const s=currentStore;
    return s?.enabled?s.rows.find(r=>r.key===key):undefined;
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
    if(!s.rows.includes(row)||Date.now()-row.used<60000)return;
    row.used=Date.now();
    await commit(s,[row,...s.rows.filter(r=>r!==row)]);
  }
  // Bind before waiting for another transfer or the first remote chunk.
  // Clearing copies or leaving a computer retires all its in-flight writers.
  function transfer(){
    const s=currentStore,epoch=s?.epoch;
    if(!s?.enabled||s.failed||target?.to.id!==s.peer)return;
    const live=()=>s===currentStore&&s.epoch===epoch&&s.enabled&&!s.failed;
    return {
      async lookup(key){await s.ready;if(live())return lookup(key);},
      received:(...args)=>received(s,live,...args)
    };
  }
  // Publishing must not stall the preview on the key store or filesystem.
  function received(s,live,f,key,stamp,blob){
    if(!live()||!stamp||!f.name||blob.size>filePreview.fileLimit||(!f.path&&!f.id))return;
    const limited=!!(f.path&&catalog?.file_policy?.preview_only);
    serial(async()=>{
      if(!live())return;
      const prior=lookup(key),now=Date.now();
      if(prior?.stamp===stamp&&prior.limited===limited&&prior.size===blob.size){
        return touch(s,prior);
      }
      const row={token:nonce(),key,stamp,name:f.name,size:blob.size,time:now,used:now,limited,
        path:f.path||"",mime:f.mime||""};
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
      const clean=evicted||s.writeFailed;
      s.writeFailed=false;refresh();
      if(clean)await prune(s);
    }).catch(()=>{
      // A replacement can fail part-way. The old index is still usable.
      if(live()&&!s.writeFailed){
        s.writeFailed=true;
        flash("未能保存离线文件，请检查手机存储空间");
      }
    });
  }
  async function read(peer,row,live,start=0,end=row.size){
    try{return await partsOf(peer,row,live,start,end);}
    catch(e){
      // Reopening a damaged copy online should repair it, including from RAM.
      if(live()&&currentStore?.peer===peer&&lookup(row.key)===row)row.stamp=null;
      throw e;
    }
  }
  async function partsOf(peer,row,live,start,end){
    const parts=[];
    for(let i=start-start%chunk;i<end;i+=chunk){
      if(!live())throw Error("CANCELLED");
      const data=await disk(peer,"read",{token:row.token,slot:i/chunk});
      if(!data)throw Error("FILE_EXPIRED");
      const bytes=Uint8Array.fromBase64?Uint8Array.fromBase64(data):Uint8Array.from(atob(data),c=>c.charCodeAt(0));
      if(bytes.byteLength!==Math.min(chunk,row.size-i))throw Error("FILE_EXPIRED");
      parts.push(bytes.subarray(Math.max(0,start-i),end-i));
    }
    if(!live())throw Error("CANCELLED");
    const s=currentStore;
    if(s?.peer===peer)serial(()=>touch(s,row)).catch(()=>{});
    return new Blob(parts,{type:row.mime});
  }
  // Only a successful metadata read may reuse a copy as the current host file.
  async function verified(row,live,start,end){
    const s=currentStore;
    if(!s||lookup(row.key)!==row)return;
    try{return await read(s.peer,row,()=>live()&&lookup(row.key)===row,start,end);}
    catch{} // A missing chunk can be fetched from the verified host instead.
  }
  function show(peer,row,line){
    messageFiles.open({name:row.name,mime:row.mime,line,saved:{peer,row}});
  }
  function openIfSaved(f){
    const row=lookup(fileSnapshots.key(f));
    if(!row)return false;
    show(currentStore.peer,row,f.line);
    return true;
  }
  function list(s,back){
    if(!s)return;
    const body=el("div",null,"cacheRows");
    const usage=messageFiles.size(total(s.rows));
    body.append(el("p",s.rows.length+" 个文件 · "+usage+" / 512 MiB · 本机副本","drawerHint"));
    for(const row of s.rows){
      const label=el("span");
      label.append(el("b",row.name),el("small",[row.path||"消息附件",messageFiles.listedSize(row.size),
        new Date(row.time).toLocaleString()].join(" · ")));
      const b=button("","settingsItem",()=>show(s.peer,row));
      b.append(icon("document"),label,icon("chevron"));
      body.append(b);
    }
    const clear=button("清空离线文件","quiet danger wide",()=>{
      const cancel=()=>list(s,back);
      const ok=button("确认清空","border danger wide",async()=>{
        await erase(s.peer);
        if(inDialog(ok))back();
      });
      settingsModal("清空离线文件？",el("p","仅移除此电脑在手机上的文件副本。电脑原件和对话记录都会保留。"),ok,button("取消","quiet wide",cancel));
      parentPage(cancel);
    });
    settingsModal("离线文件",body,clear);
    parentPage(back);
  }
  function shortcut(back,peer){
    const s=peer&&currentStore?.peer!==peer?{peer,rows:[]}:currentStore;
    const b=button("离线文件","sideButton",()=>list(s,back));
    b.prepend(icon("folder"));b.hidden=!s?.rows.length;
    if(!peer||s===currentStore)b.classList.add("offlineCopies");
    else serial(()=>load(s)).then(rows=>{s.rows=rows;b.hidden=!rows.length;}).catch(()=>{});
    return b;
  }
  function attachment(f){
    const row=lookup(fileSnapshots.key(f));
    if(!row)return el("small",(f.name||"附件")+" · 未保存到本机");
    const peer=currentStore.peer;
    const control=button(row.name+" · 本机副本","sideButton",()=>show(peer,row));
    control.prepend(icon("document"));
    return control;
  }
  return {mount,detach,erase,enabled,refresh,transfer,verified,openIfSaved,read,shortcut,attachment};
})();
