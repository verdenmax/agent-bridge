//! Guide: docs/components/clients.md
"use strict";
// The native shell owns authenticated, installation-local storage. Only the
// event array crosses this boundary. Never restore a snapshot, grant or RPC.
const historyCache=(()=>{
  const slots=48,days=30,retention=days*86400000,limit=300*1024,hotPages=4;
  const bytes=new TextEncoder();
  const disk=(peer,op,slot=-1,data)=>native({action:"historyCache",peer,op,slot,data});
  const stamp=/^\d+:[a-f0-9]{64}$/;
  const validTime=until=>Number.isFinite(until)&&until>Date.now();
  const fresh=record=>validTime(record.time+retention)&&record.time<=Date.now()+60000;
  let state,expiry,homeKey,queue=Promise.resolve();
  // A failed OS deletion must not reopen that index on a device switch.
  const uncleared=new Set();
  // A clear must run after outstanding writes and before the next mount.
  function serial(fn){
    const job=queue.then(fn);
    queue=job.catch(()=>{});
    return job;
  }
  const index=s=>disk(s.peer,"write",-1,json(s.book));
  function entries(){
    return validTime(state?.book?.until)?state.book.rows.filter(fresh):[];
  }
  function heads(){
    return entries().filter(r=>r.before===null);
  }
  function refresh(){
    const items=heads(),visible=items.length>0,home=$("localHistory");
    for(const b of document.querySelectorAll(".cachedHistory"))b.hidden=!visible;
    const status=$("cacheStatus");
    if(status)status.textContent=state?.busy||state?.error||(!state?.enabled?"已关闭":
      state.grant===null?"电脑端暂不支持":`已用 ${entries().length}/${slots} 页`);
    if($("cacheAction")&&state)syncPolicy(state);
    const showHome=!current&&!online&&visible&&!$("shell").hidden;
    const key=showHome&&json(items.map(r=>[r.session,r.time]));
    if(key!==homeKey){
      homeKey=key;
      home.replaceChildren();
      if(showHome)rows(home,items);
    }
    home.hidden=!showHome;
    if(showHome){
      $("empty").hidden=false;
      $("emptyTitle").textContent="最近查看";
      $("emptyBody").textContent=computers.title()+" · 本机只读";
    }
  }
  function clearView(){
    $("cachePreview")?.remove();
    if($("dialogBody").querySelector(".cacheReader")){
      dismiss();$("dialogBody").replaceChildren();
    }
  }
  function detach(){
    clearTimeout(expiry);state=null;clearView();refresh();
  }
  function erase(peer){
    uncleared.add(peer);
    const s=state?.peer===peer?state:null;
    if(s){
      clearTimeout(expiry);
      s.book=null;s.hot.clear();s.busy="正在清空…";s.error=null;
      const epoch=++s.epoch;
      clearView();refresh();
      return serial(clear).finally(()=>{
        if(state===s&&epoch===s.epoch){
          s.busy=null;
          if(uncleared.has(peer))s.error="清空失败";
          refresh();
        }
      });
    }
    return serial(clear);
    async function clear(){
      await disk(peer,"clear");
      uncleared.delete(peer);
    }
  }
  function retire(s,rows){
    const book=s.book;
    book.rows=book.rows.filter(r=>!rows.includes(r));
    for(const r of rows)s.hot.delete(r.slot);
    serial(async()=>{
      if(s.book!==book)return;
      for(const r of rows)await disk(s.peer,"write",r.slot,"");
      await index(s);
    }).catch(()=>{if(s===state&&s.book===book){s.error="保存失败";refresh();}});
    clearView();refresh();
  }
  function expire(s){
    if(s!==state||!s.book)return;
    clearTimeout(expiry);
    const left=s.book.until-Date.now();
    if(left<=0){erase(s.peer).catch(()=>{});return;}
    const stale=s.book.rows.filter(row=>!fresh(row));
    if(stale.length)retire(s,stale);
    const oldest=Math.min(...s.book.rows.map(r=>r.time+retention-Date.now()));
    expiry=setTimeout(()=>expire(s),Math.min(left,oldest,3600000));
  }
  document.addEventListener("visibilitychange",()=>{if(!document.hidden&&state)expire(state);});
  function scope(data){
    if(!state)return;
    const policy=data?.event_cache;
    const until=policy?.expires===null?Number.MAX_SAFE_INTEGER:policy?.expires*1000;
    const grant=policy?.version===1&&validTime(until)&&data.grant_revision;
    state.grant=grant||null;state.until=until;
    if(state.book&&(state.book.grant!==grant||state.book.until>until))
      erase(state.peer).catch(()=>{});
    else if($("cacheAction"))syncPolicy(state);
  }
  function mount(peer){
    detach();
    const s=state={peer,enabled:computers.offlineReading(peer),hot:new Map(),epoch:0,reads:0,busy:"正在读取…"};
    s.ready=serial(async()=>{
      if(uncleared.has(peer)){erase(peer).catch(()=>{});return;}
      if(!s.enabled)return;
      const raw=await disk(peer,"read");
      if(s!==state||s.epoch||!raw)return;
      const book=JSON.parse(raw);
      if(!book.grant||!validTime(book.until)||!Array.isArray(book.rows)||book.rows.length>slots||
        s.grant!==undefined&&(s.grant!==book.grant||book.until>s.until)){
        erase(peer).catch(()=>{});return;
      }
      for(const item of book.rows)item.seq=0;
      s.book=book;expire(s);
    }).catch(()=>{s.error="读取失败";}).finally(()=>{
      if(s===state&&!s.epoch){s.busy=null;refresh();}
    });
  }
  function syncPolicy(s){
    const action=$("cacheAction"),hint=$("cacheHint");
    const clear=s.enabled||s.error,available=s.grant&&validTime(s.until);
    action.disabled=!!s.busy||(!clear&&!available);
    action.className=clear?"border danger wide":"primary wide";
    action.textContent=s.busy||(s.error==="清空失败"?"重试清空":clear?"关闭并清空":"开启离线阅读");
    hint.textContent=s.busy?"":
      s.error==="清空失败"?"未能清空离线记录，手机上可能仍有副本。请检查应用存储后重试。":
      s.error?"离线记录"+s.error+"，请检查应用存储和可用空间。":
      s.grant===null?"当前电脑端不支持离线阅读，更新后可同步。":
      !clear&&!available?"请先连接电脑，再开启离线阅读。":"";
    hint.hidden=!hint.textContent;
  }
  function policy(back){
    const s=state;
    if(!s)return;
    const intro=el("p",`仅限「${computers.title()}」。加密保存看过的消息和工具记录，各会话共用 ${slots} 页。每页最多 128 条，超过 ${limit/1024} KiB 的页会跳过。不下载附件和项目文件。`);
    const privacy=el("p","离线只能阅读，不能发言或审批。离线期间无法获知电脑撤权，重新连接核实后会清除失效记录。");
    const action=button("","wide",async()=>{
      if(state!==s||s.busy)return;
      const enable=!s.enabled&&!s.error;
      if(enable&&(!s.grant||!validTime(s.until)))throw Error("请先连接已更新的电脑端。");
      s.busy=enable?"正在开启…":"正在关闭…";refresh();
      try{
        await computers.setOfflineReading(s.peer,enable);
        if(state!==s)return;
        s.enabled=enable;
        if(!enable){
          await erase(s.peer).catch(()=>{});
          return;
        }
      }finally{
        if(s===state){s.busy=null;refresh();}
      }
      // Only refresh the visible page. No background transcript crawl.
      if(current&&online){
        restartObservations();
        if(current.state==="history"&&snapshot)readHistory();
      }
    },{keepFocus:true});
    const hint=el("p");
    hint.id="cacheHint";hint.setAttribute("role","status");
    action.id="cacheAction";
    const list=shortcut(()=>policy(back));
    settingsModal("离线阅读",intro,el("p",`最多保留 ${days} 天，授权提前过期时停止显示。`),privacy,list,hint,action);
    syncPolicy(s);
    parentPage(back);
  }
  // Keep only recently used decoded pages, independently of disk capacity.
  function touch(s,row,events){
    s.hot.delete(row.slot);
    s.hot.set(row.slot,{row,events});
    if(s.hot.size>hotPages)s.hot.delete(s.hot.keys().next().value);
    return events;
  }
  async function read(s,row){
    if(!row||!fresh(row)||!s.book||!validTime(s.book.until))return;
    const known=s.hot.get(row.slot);
    if(known?.row===row)return touch(s,row,known.events);
    try{
      const value=JSON.parse(await disk(s.peer,"read",row.slot));
      if(value?.version!==row.version||!Array.isArray(value.events)||
        value.events.length!==Number(row.version.split(":")[0]))return;
      if(s!==state||!s.book?.rows.includes(row))return;
      return touch(s,row,value.events);
    }catch{return;}
  }
  function write(s,book,row,events){
    const body=json({version:row.version,events});
    if(body.length>limit||bytes.encode(body).length>limit){
      const outdated=book.rows.find(item=>item.session===row.session&&item.before===row.before);
      if(outdated)retire(s,[outdated]);
      return;
    }
    const rows=book.rows.filter(item=>item.slot!==row.slot);
    rows.unshift(row);book.rows=rows;
    // The renderer may reconcile a streamed reply in-place.
    touch(s,row,JSON.parse(body).events);
    // Coalesce rapid observations and don't serialize a disk write into a watch.
    serial(async()=>{
      if(s.book!==book||!book.rows.includes(row))return;
      await disk(s.peer,"write",row.slot,body);
      if(s.book===book)await index(s);
    }).catch(()=>{if(s===state&&s.book===book){s.error="保存失败";refresh();}});
    expire(s);refresh();
  }
  function availableSlot(rows,meta){
    if(rows.length<slots)
      return Array.from({length:slots},(_,i)=>i).find(i=>!rows.some(r=>r.slot===i));
    // Older pages are reached through their newer neighbour. Evict only
    // the end of another chain so every remaining page stays reachable.
    return rows.findLast(r=>(meta.before===null||r.session!==meta.session)&&
      (r.next==null||!rows.some(p=>p.session===r.session&&p.before===r.next)))?.slot;
  }
  function remember(s,book,meta,events,version){
    const old=book.rows.find(item=>item.session===meta.session&&item.before===meta.before);
    if(old?.version===version&&fresh(old)&&s.hot.get(old.slot)?.row===old&&old.next===meta.next&&old.title===meta.title){
      old.seq=meta.seq;
      return;
    }
    if(meta.before!==null&&!book.rows.some(r=>r.session===meta.session&&r.next===meta.before))return;
    const slot=old?.slot??availableSlot(book.rows,meta);
    if(slot==null)return;
    write(s,book,{...meta,slot,version,time:Date.now()},events);
  }
  // The server compares an ordered prefix of already projected events.
  // Reassemble it before exposing the response to any live consumer.
  async function request(op,args,call){
    const s=state,row=current,view=version,revision=observationRevision;
    if(!s?.enabled||!s.grant||!row||row.session!==args.session)
      return call(args);
    await s.ready;
    if(s!==state||!s.enabled||s.error||s.busy||!s.grant||!validTime(s.until))return call(args);
    // A fresh pairing needs no setup write. Save the index with the first
    // authorized page, after the local preference and host scope are known.
    const book=s.book??={grant:s.grant,until:s.until,rows:[]};
    if(book.grant!==s.grant||!validTime(book.until))return call(args);
    const before=args.before??null,seq=++s.reads;
    const old=entries().find(item=>item.session===row.session&&item.before===before&&
      item.engine===row.engine&&item.thread===row.thread_ref&&item.project===row.project);
    const saved=await read(s,old);
    const active=()=>s===state&&s.book===book&&view===version&&revision===observationRevision;
    if(!active())return call(args);
    if(saved&&!snapshot&&before===null&&!pages.resuming)
      preview(old,saved);
    const result=await call({...args,event_base:saved?old.version:"0"});
    const page=op==="watch"?result.snapshot:result;
    if(!Array.isArray(page?.events))return result;
    if(page.reused_events){
      if(!saved||page.reused_events!==saved.length||page.grant_revision!==book.grant||
          Number(page.event_version?.split(":")[0])!==saved.length+page.events.length)
        return call(args);
      page.events=JSON.parse(json(saved)).concat(page.events);
    }
    if(active()&&book.grant===page.grant_revision&&validTime(book.until)&&
       current?.session===row.session&&stamp.test(page.event_version)&&
       Number(page.event_version.split(":")[0])===page.events.length&&!page.events.some(e=>e.streaming)){
      const latest=book.rows.find(r=>r.session===row.session&&r.before===before);
      if(!latest||latest.seq<=seq){
        const title=row.title||page.events.find(e=>e.role==="user")?.text||names[row.engine];
        remember(s,book,{session:row.session,before,next:page.before??null,engine:row.engine,
          thread:row.thread_ref,project:row.project,title:title.slice(0,120),seq},page.events,page.event_version);
      }
    }
    return result;
  }
  function shortcut(back){
    const link=button("离线历史","sideButton cachedHistory",()=>list(back));
    link.prepend(icon("document"));link.hidden=!heads().length;
    return link;
  }
  function rows(root,items,back){
    for(const row of items){
      const b=button("","settingsItem",()=>show(row,back));
      const label=el("span");
      label.append(el("b",row.title),el("small",names[row.engine]+" · "+new Date(row.time).toLocaleString("zh-CN",{month:"short",day:"numeric",hour:"2-digit",minute:"2-digit"})));
      b.append(badge(row.engine),label,icon("chevron"));root.append(b);
    }
  }
  function list(back){
    const root=el("div",null,"cacheReader cacheRows");
    const items=heads();
    if(!items.length)return;
    rows(root,items,()=>list(back));
    settingsModal("离线历史",root);
    parentPage(back);
  }
  function render(events,engine){
    const root=el("div",null,"cacheItems");
    for(const event of events){
      if(event.kind==="tool"){
        root.append(el("p",event.name||"工具调用","drawerHint"));continue;
      }
      if(event.role==="assistant"||event.role==="user"||event.role==="peer"){
        // No session, files or controls. Keep Markdown, math, time and copy.
        const {attachments,...message}=event;
        if(attachments?.length)message.text=(message.text?message.text+"\n":"")+"附件需联网查看";
        root.append(messageRow(message,{engine}));
      }else if(event.text)root.append(el("p",event.text,"drawerHint"));
    }
    return root;
  }
  function preview(row,events){
    if($("cachePreview"))return;
    const box=el("div");box.id="cachePreview";
    box.append(el("p","本机记录 · 正在核对最新消息","drawerHint"),render(events,row.engine));
    $("messages").before(box);end();
  }
  async function show(first,back){
    const s=state,root=el("div",null,"cacheReader"),more=button("加载更早的记录","quiet wide",older);
    root.append(el("p","本机只读 · "+new Date(first.time).toLocaleString(),"drawerHint"),more);
    settingsModal("离线 · "+first.title,root);parentPage(back||dismiss);
    let row=first;
    async function older(){
      more.disabled=true;
      const data=await read(s,row);
      if(!inDialog(root)||s!==state)return;
      if(!data){more.textContent="本页不可用，联网后请重新打开会话";return;}
      const body=$("dialogBody"),height=body.scrollHeight,top=body.scrollTop;
      more.after(render(data,first.engine));
      const initial=row===first,cursor=row.next;
      row=cursor==null?null:entries().find(r=>r.before===cursor&&r.session===first.session&&r.thread===first.thread&&r.project===first.project);
      more.hidden=!row;more.disabled=false;
      body.scrollTop=initial?body.scrollHeight:top+body.scrollHeight-height;
    }
    await older();
  }
  return {mount,detach,scope,erase,request,shortcut,policy,refresh};
})();
