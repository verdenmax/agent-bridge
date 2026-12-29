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
  function mount(peer,changed){
    const s=currentStore={peer,changed,rows:[],epoch:0,enabled:computers.offlineReading(peer)};
    if(!s.enabled)return;
    s.ready=serial(async()=>{
      const rows=await load(s);
      if(currentStore!==s||s.epoch)return;
      s.rows=rows;s.changed();
      // Collect an interrupted replacement only after reading the published index.
      await prune(s).catch(()=>{});
    }).catch(()=>{s.failed=true;});
  }
  function erase(peer){
    const s=currentStore;
    if(s?.peer===peer){
      s.epoch++;s.rows=[];s.failed=false;s.changed();
    }
    return serial(async()=>{
      // Invalidate the index even if the OS can only delete some chunks.
      await disk(peer,"write",{data:"[]"}).catch(()=>{});
      await disk(peer,"clear");
    });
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
  // Do not stall the preview on the phone's key store or filesystem.
  function received(f,key,stamp,blob){
    const s=currentStore;
    if(!s?.enabled||s.failed||!computers.offlineReading(s.peer)||target?.to.id!==s.peer||!stamp||!f.name||
      blob.size>filePreview.fileLimit||(!f.path&&!f.id))return;
    const epoch=s.epoch,limited=!!(f.path&&catalog?.file_policy?.preview_only);
    const live=()=>s===currentStore&&s.epoch===epoch&&s.enabled&&!s.failed;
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
      s.changed();
      if(evicted)await prune(s);
    }).catch(()=>{
      if(live()){
        s.failed=true;
        flash("未能保存离线文件，请检查手机存储空间");
      }
    });
  }
  async function read(peer,row,live){
    const parts=[];
    for(let i=0;i<row.size;i+=chunk){
      if(!live())throw Error("CANCELLED");
      const data=await disk(peer,"read",{token:row.token,slot:i/chunk});
      if(!data)throw Error("FILE_EXPIRED");
      const bytes=Uint8Array.fromBase64?Uint8Array.fromBase64(data):Uint8Array.from(atob(data),c=>c.charCodeAt(0));
      if(bytes.byteLength!==Math.min(chunk,row.size-i))throw Error("FILE_EXPIRED");
      parts.push(bytes);
    }
    if(!live())throw Error("CANCELLED");
    const s=currentStore;
    if(s?.peer===peer)serial(()=>touch(s,row)).catch(()=>{});
    return new Blob(parts,{type:row.mime});
  }
  // Only a successful metadata read may reuse a copy as the current host file.
  async function verified(row,live){
    const s=currentStore;
    if(!s||lookup(row.key)!==row)return;
    try{return await read(s.peer,row,()=>live()&&lookup(row.key)===row);}
    catch{
      if(live()&&lookup(row.key)===row){
        // A failed local read must not suppress a subsequent repair.
        row.stamp=null;
      }
    }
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
    else if(computers.offlineReading(peer)){
      serial(()=>load(s)).then(rows=>{s.rows=rows;b.hidden=!rows.length;}).catch(()=>{});
    }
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
  return {mount,detach,erase,enabled,refresh,lookup,received,verified,openIfSaved,read,shortcut,attachment};
})();
