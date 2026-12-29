//! Guide: docs/components/clients.md
"use strict";
// The native shell owns authenticated, installation-local storage. Only the
// event array crosses this boundary. Never restore a snapshot, grant or RPC.
const historyCache=(()=>{
  const slots=12,week=7*86400000,limit=300*1024;
  const bytes=new TextEncoder();
  const disk=(peer,op,slot=-1,data)=>native({action:"historyCache",peer,op,slot,data});
  const stamp=/^\d+:[a-f0-9]{64}$/;
  const validTime=until=>Number.isFinite(until)&&until>Date.now();
  const fresh=record=>validTime(record.time+week)&&record.time<=Date.now()+60000;
  let state,expiry,queue=Promise.resolve();
  // A clear must run after outstanding writes and before the next mount.
  function serial(fn){
    const job=queue.then(fn);
    queue=job.catch(()=>{});
    return job;
  }
  function index(s){
    return disk(s.peer,"write",-1,json(s.book));
  }
  function entries(){
    return state?.book?.rows.filter(fresh)||[];
  }
  function heads(){
    return entries().filter(r=>r.before===null);
  }
  function refresh(){
    const visible=heads().length>0;
    for(const b of document.querySelectorAll(".cachedHistory"))b.hidden=!visible;
    const status=$("cacheStatus");
    if(status)status.textContent=state?.error?"读取或保存失败":state?.book?"已开启":"未开启";
    if(!current&&!online&&visible&&!$("shell").hidden){
      $("empty").hidden=false;
      $("emptyTitle").textContent="最近查看";
      $("emptyBody").textContent="可先阅读这台电脑保存在手机上的历史。";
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
    if(state?.peer===peer){
      clearTimeout(expiry);
      state.book=null;state.hot.clear();state.epoch++;
      clearView();refresh();
    }
    return serial(()=>disk(peer,"clear"));
  }
  function expire(s){
    clearTimeout(expiry);
    if(s!==state||!s.book)return;
    const left=s.book.until-Date.now();
    if(left<=0){erase(s.peer).catch(()=>{});return;}
    expiry=setTimeout(()=>expire(s),Math.min(left,3600000));
  }
  function scope(data){
    if(!state)return;
    const policy=data?.event_cache;
    const until=policy?.expires===null?Number.MAX_SAFE_INTEGER:policy?.expires*1000;
    const grant=policy?.version===1&&validTime(until)&&data.grant_revision;
    state.grant=grant;state.until=until;
    if(state.book&&(state.book.grant!==grant||state.book.until>until))
      erase(state.peer).catch(()=>{});
  }
  function mount(peer){
    detach();
    const s=state={peer,hot:new Map(),epoch:0,reads:0};
    s.ready=serial(async()=>{
      const raw=await disk(peer,"read");
      if(s!==state||s.epoch||!raw)return;
      const book=JSON.parse(raw);
      if(!book.grant||!validTime(book.until)||!Array.isArray(book.rows)||book.rows.length>slots||
        s.grant!==undefined&&(s.grant!==book.grant||book.until>s.until)){
        erase(peer).catch(()=>{});return;
      }
      for(const item of book.rows)item.seq=0;
      s.book=book;expire(s);refresh();
    }).catch(()=>{if(s===state){s.error=true;refresh();}});
  }
  function policy(back){
    const s=state;
    if(!s)return;
    const on=!!s.book;
    const intro=el("p","仅限「"+computers.title()+"」。加密保存最近打开的 12 页消息和工具摘要，最多保留 7 天，且不超过授权期限。不下载附件或项目文件。");
    const privacy=el("p","离线只能阅读，不能发言或审批。离线期间无法获知电脑撤权，重新连接核实后会清除失效记录。");
    const action=button(on||s.error?"关闭并清空":"开启离线阅读",on||s.error?"border danger wide":"primary wide",async()=>{
      if(state!==s)return;
      action.disabled=true;
      try{
        if(on||s.error)await erase(s.peer);
        else{
          if(!s.grant||!validTime(s.until))throw Error("请先连接已更新的电脑端。");
          const book={grant:s.grant,until:s.until,rows:[]},epoch=++s.epoch;
          await serial(()=>disk(s.peer,"write",-1,json(book)));
          if(s!==state||epoch!==s.epoch||s.grant!==book.grant){await erase(s.peer);return;}
          s.book=book;expire(s);
          // Only refresh the visible page. No background transcript crawl.
          if(current&&online){
            restartObservations();
            if(current.state==="history"&&snapshot)readHistory();
          }
        }
        if(state!==s)return;
        s.error=false;refresh();
        if(inDialog(action))policy(back);
      }finally{action.disabled=false;}
    });
    const list=shortcut(()=>policy(back));
    settingsModal("离线阅读",intro,privacy,list,action);
    if(!on&&!s.error&&!s.grant){
      action.disabled=true;
      action.after(el("p","请连接支持离线阅读的电脑端后再开启。"));
    }
    parentPage(back);
  }
  async function read(s,row){
    if(!row||!fresh(row)||!s.book||!validTime(s.book.until))return;
    const known=s.hot.get(row.slot);
    if(known?.row===row)return known.events;
    try{
      const value=JSON.parse(await disk(s.peer,"read",row.slot));
      if(value?.version!==row.version||!Array.isArray(value.events)||
        value.events.length!==Number(row.version.split(":")[0]))return;
      if(s!==state||!s.book?.rows.includes(row))return;
      return value.events;
    }catch{return;}
  }
  function write(s,book,row,events){
    const body=json({version:row.version,events});
    if(body.length>limit||bytes.encode(body).length>limit)return;
    const rows=book.rows.filter(item=>item.slot!==row.slot);
    rows.unshift(row);book.rows=rows;
    s.hot.set(row.slot,{row,events});
    // Coalesce rapid observations and don't serialize a disk write into a watch.
    serial(async()=>{
      if(s.book!==book||!book.rows.includes(row))return;
      await disk(s.peer,"write",row.slot,body);
      if(s.book===book)await index(s);
    }).catch(()=>{if(s===state&&s.book===book){s.error=true;refresh();}});
    refresh();
  }
  function remember(s,book,meta,events,version){
    const old=book.rows.find(item=>item.session===meta.session&&item.before===meta.before);
    if(old?.version===version&&fresh(old)&&s.hot.get(old.slot)?.row===old)return;
    const slot=old?.slot??(book.rows.length<slots?
      Array.from({length:slots},(_,i)=>i).find(i=>!book.rows.some(r=>r.slot===i)):book.rows.at(-1).slot);
    write(s,book,{...meta,slot,version,time:Date.now()},events);
  }
  // The server compares an ordered prefix of already projected events.
  // Reassemble it before exposing the response to any live consumer.
  async function request(op,args,call){
    const s=state,row=current;
    if(!s||!s.grant||!row||row.session!==args.session||!["transcript","watch"].includes(op))
      return call(args);
    await s.ready;
    const book=s.book;
    if(s!==state||!book||book.grant!==s.grant||!validTime(book.until))return call(args);
    const before=args.before??null,seq=++s.reads;
    const old=entries().find(item=>item.session===row.session&&item.before===before&&
      item.engine===row.engine&&item.thread===row.thread_ref&&item.project===row.project);
    const saved=await read(s,old);
    if(s!==state||s.book!==book||row.session!==current?.session)return call(args);
    if(saved&&!snapshot&&before===null&&current.session===old.session&&!pages.resuming)
      preview(old,saved);
    const result=await call({...args,event_base:saved?old.version:"0"});
    const page=op==="watch"?result.snapshot:result;
    if(!Array.isArray(page?.events))return result;
    if(page.reused_events){
      if(!saved||page.reused_events!==saved.length||page.grant_revision!==book.grant||
          Number(page.event_version?.split(":")[0])!==saved.length+page.events.length)
        return call(args);
      page.events=saved.concat(page.events);
    }
    if(s===state&&s.book===book&&book.grant===page.grant_revision&&validTime(book.until)&&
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
  function list(back){
    const root=el("div",null,"cacheReader");
    const items=heads();
    if(!items.length)return;
    for(const row of items){
      const b=button("","settingsItem",()=>show(row,()=>list(back)));
      const label=el("span");
      label.append(el("b",row.title),el("small",names[row.engine]+" · "+new Date(row.time).toLocaleString()));
      b.append(badge(row.engine),label,icon("chevron"));root.append(b);
    }
    settingsModal("离线历史",root);
    parentPage(back);
  }
  function render(events){
    const root=el("div",null,"cacheItems");
    for(const event of events){
      if(event.kind==="tool"){
        root.append(el("p",event.name||"工具调用","drawerHint"));continue;
      }
      if(!event.text&&!event.attachments?.length)continue;
      const row=el("section",null,event.role==="user"?"msg me":"msg");
      const body=el("div",null,"copy");
      body.append(el("div",event.text||"附件需联网查看","bubble"));
      row.append(body);root.append(row);
    }
    return root;
  }
  function preview(row,events){
    if($("cachePreview"))return;
    const box=el("div");box.id="cachePreview";
    box.append(el("p","本机记录 · 正在核对最新消息","drawerHint"),render(events));
    $("messages").before(box);end();
  }
  async function show(first,back){
    const s=state,root=el("div",null,"cacheReader"),more=button("加载更早的记录","quiet wide",older);
    root.append(el("p","本机只读 · "+new Date(first.time).toLocaleString(),"drawerHint"),more);
    settingsModal(first.title,root);parentPage(back);
    let row=first;
    async function older(){
      more.disabled=true;
      const data=await read(s,row);
      if(!inDialog(root)||s!==state)return;
      if(!data){more.textContent="本页不可用，联网后请重新打开会话";return;}
      const body=$("dialogBody"),height=body.scrollHeight,top=body.scrollTop;
      more.after(render(data));
      const cursor=row.next;
      row=cursor==null?null:entries().find(r=>r.before===cursor&&r.session===first.session&&r.thread===first.thread&&r.project===first.project);
      more.hidden=!row;more.disabled=false;
      body.scrollTop=height&&cursor!==first.next?top+body.scrollHeight-height:body.scrollHeight;
    }
    await older();
  }
  return {mount,detach,scope,erase,request,shortcut,policy,refresh,list};
})();
