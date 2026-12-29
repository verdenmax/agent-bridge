//! Guide: docs/components/clients.md
"use strict";
// The native shell owns authenticated, installation-local storage. Only the
// event array crosses this boundary. Never restore a snapshot, grant or RPC.
const historyCache=(()=>{
  const slots=48,days=30,retention=days*86400000,limit=300*1024,hotPages=4;
  const bytes=new TextEncoder();
  function disk(peer,op,slot=-1,data){
    // Native page operations are idempotent. A single transient failure
    // during an app transition need not disable the cache for this visit.
    const run=()=>native({action:"historyCache",peer,op,slot,data});
    return run().catch(run);
  }
  const stamp=/^\d+:[a-f0-9]{64}$/;
  const validTime=until=>Number.isFinite(until)&&until>Date.now();
  const fresh=record=>validTime(record.time+retention)&&record.time<=Date.now()+60000;
  let state,expiry,homeKey,queue=Promise.resolve();
  // A failed OS deletion must not reopen that index on a device switch.
  const uncleared=new Map();
  // A clear must run after outstanding writes and before the next mount.
  function serial(fn){
    const job=queue.then(fn);
    queue=job.catch(()=>{});
    return job;
  }
  // Freeze each publication when enqueued. Later pages may still be waiting
  // for their body write when an earlier publication reaches the OS.
  function publish(s,retired=[],page){
    const book=s.book,data=json(book);
    serial(async()=>{
      if(s.book!==book||s.error)return;
      if(page)await disk(s.peer,"write",page.slot,page.body);
      if(s.book!==book)return;
      await disk(s.peer,"write",-1,data);
      // Shortened slices can still be referenced by the last committed
      // index. Reclaim them only after its replacement is durable.
      for(const slot of retired)await disk(s.peer,"write",slot,"");
    }).catch(()=>{
      if(s===state&&s.book===book){s.error="保存失败";refresh();}
    });
  }
  function entries(){
    return validTime(state?.book?.until)?state.book.rows.filter(fresh):[];
  }
  function heads(){
    return entries().filter(r=>r.before===null);
  }
  const identity=({session,engine,thread_ref,project})=>({session,engine,thread:thread_ref,project});
  const same=(a,b)=>a.session===b.session&&a.engine===b.engine&&a.thread===b.thread&&a.project===b.project;
  const previous=(rows,row)=>row.next==null?null:rows.find(r=>same(r,row)&&r.before===row.next);
  // A jump of at least one window has no overlap yet. Keep the old tail
  // provisionally until the viewer fetches the missing interval. It is never
  // traversed by the reader until a cursor or positioned overlap matches.
  const awaiting=new WeakMap();
  const candidate=(rows,row)=>rows.includes(awaiting.get(row))?awaiting.get(row):null;
  // A valid 500-byte rename fits in 500 UTF-16 units. Avoid leaving
  // a high surrogate at the end of longer fallback message previews.
  const cacheTitle=title=>title.slice(0,500).replace(/[\uD800-\uDBFF]$/,"");
  // A roster can learn about a rename after the last changed watch. Preserve
  // the original page age, order and version when updating the label alone.
  function titles(list){
    const s=state,book=s?.book;
    if(!book||book.grant!==s.grant||!validTime(book.until))return;
    let changed=false;
    for(const item of list){
      if(!item.title||item.grant_revision&&item.grant_revision!==book.grant)continue;
      const key=identity(item),title=cacheTitle(item.title);
      for(const row of book.rows)if(same(row,key)&&row.title!==title){
        row.title=title;changed=true;
      }
    }
    if(changed){publish(s);refresh();}
  }
  function refresh(){
    const home=$("localHistory");
    const copiesFailed=offlineFiles.refresh();
    const items=heads(),visible=items.length>0;
    for(const b of document.querySelectorAll(".cachedHistory"))b.hidden=!visible;
    const status=$("cacheStatus");
    if(status)status.textContent=state?.busy||state?.saving||state?.error||(state?.saveError?"设置未保存":!state?.enabled?"已关闭":
      state.grant===null?"电脑端暂不支持":`已用 ${entries().length}/${slots} 页`);
    if($("cacheAction")&&state)syncPolicy(state);
    const offline=state&&!current&&!online&&!$("shell").hidden;
    const showHome=offline&&visible;
    const buttons=$("dialogBody").querySelectorAll(".cacheReader.cacheRows .settingsItem");
    if(buttons.length){
      const labels=projects(items),cuts=titleBreaks(items.map(item=>item.title));
      for(const b of buttons)b.sync?.(items,labels,cuts);
    }
    const reader=$("dialogBody").querySelector(".cacheReader");
    if(reader?.reading){
      const entry=items.find(r=>same(r,reader.reading));
      if(entry)reader.sync(entry,items);
    }
    // Reading promotes a head in storage. Keep the mounted home list (and
    // the button the native dialog returns focus to) stable during a visit.
    const key=showHome&&json(items.map(r=>json([r.session,r.engine,r.thread,r.project,r.time,r.title,r.origin])).sort());
    if(key!==homeKey){
      homeKey=key;
      home.replaceChildren();
      if(showHome)rows(home,items);
    }
    const copies=!$("savedFileList").hidden;
    home.hidden=!showHome;
    if(!offline||!visible&&!copies&&isConnecting())return false;
    $("empty").hidden=false;
    const reason=state.busy||state.error||(!state.enabled?"离线阅读已关闭":"暂无离线记录");
    syncPlainText($("emptyTitle"),visible?"最近查看":copiesFailed?"暂时无法读取离线文件":copies?"已保存到手机":reason);
    const hint=visible||copies?"本机只读":state.error?"请在设置中检查离线阅读。":"可从左上角菜单的设置中切换电脑";
    syncPlainText($("emptyBody"),computers.title()+" · "+hint);
    return true;
  }
  function clearView(stale){
    const affected=node=>node&&(!stale||stale.some(r=>node.reading===r||node.displayed?.has(r))||
      node.classList.contains("cacheRows")&&!heads().length);
    const preview=$("cachePreview");
    if(affected(preview))preview.remove();
    if(affected($("dialogBody").querySelector(".cacheReader"))){
      dismiss();$("dialogBody").replaceChildren();
    }
  }
  function detach(){
    clearTimeout(expiry);state=null;clearView();refresh();
  }
  // A watch may have advanced its cursor while the index was unavailable.
  // Fetch just the visible page without restarting a draft or other observers.
  function refreshPage(s){
    if(!s.enabled||s.saving||!s.grant||!validTime(s.until)||!current||!online||document.hidden)return;
    rpc(current.state==="history"?"transcript":"watch",{session:current.session}).catch(()=>{});
  }
  // Called inside the history queue. A newer revocation or pairing can
  // arrive before the previous launch's interrupted deletion was mounted.
  async function retiringFiles(peer){
    if(uncleared.get(peer)===true)return true;
    try{
      const book=JSON.parse(await disk(peer,"read"));
      return book?.clear===true&&book.includeFiles===true;
    }catch{return false;}
  }
  function erase(peer,includeFiles=false){
    // A retry after a failed "forget" must also remove files even if
    // offline reading remains enabled for that computer.
    includeFiles||=uncleared.get(peer)===true;
    uncleared.set(peer,includeFiles);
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
          if(!s.error&&!includeFiles)refreshPage(s);
        }
      });
    }
    return serial(clear);
    async function clear(){
      if(!includeFiles&&await retiringFiles(peer)){
        includeFiles=true;
        uncleared.set(peer,true);
      }
      // Replace the index before deletion so a cold start cannot open old
      // pages. A partial deletion may remove the index before a page fails.
      const mark=()=>disk(peer,"write",-1,json({clear:true,includeFiles})).catch(()=>{});
      await mark();
      try{
        // Keep the intent durable until the other store has acknowledged it.
        if(includeFiles)await offlineFiles.erase(peer,true);
        await disk(peer,"clear");
      }
      catch(e){uncleared.set(peer,includeFiles);await mark();throw e;}
      uncleared.delete(peer);
    }
  }
  // A removed middle page also retires everything that can no longer be
  // reached from a head. Clean up old indexes when mounting them as well.
  function prune(s,stale=[]){
    const book=s.book;
    const rows=book.rows.filter(r=>!stale.includes(r)),keep=new Set();
    for(const head of rows)if(head.before===null){
      for(let row=head;row&&!keep.has(row);row=previous(rows,row)||candidate(rows,row))keep.add(row);
    }
    const removed=book.rows.filter(r=>!keep.has(r));
    if(!removed.length)return [];
    book.rows=rows.filter(r=>keep.has(r));
    for(const r of removed)s.hot.delete(r.slot);
    return removed.map(r=>r.slot);
  }
  function retire(s,stale){
    const removed=prune(s,stale);
    if(!removed.length)return;
    publish(s,removed);
    if(stale.length)clearView(stale);
    refresh();
  }
  function expire(s){
    if(s!==state||!s.book)return;
    clearTimeout(expiry);
    const left=s.book.until-Date.now();
    if(left<=0){erase(s.peer).catch(()=>{});return;}
    const stale=s.book.rows.filter(row=>!fresh(row));
    if(stale.length)retire(s,stale);
    // A replacement in the index does not replace text already on screen.
    const reader=$("modal").open&&$("dialogBody").querySelector(".cacheReader");
    const visible=[...reader?.displayed||[],$("cachePreview")?.reading].filter(Boolean);
    const expired=visible.filter(r=>!fresh(r));
    if(expired.length)clearView(expired);
    const oldest=Math.min(...[...s.book.rows,...visible.filter(fresh)].map(r=>r.time+retention-Date.now()));
    expiry=setTimeout(()=>expire(s),Math.min(left,oldest,3600000));
  }
  document.addEventListener("visibilitychange",()=>{if(!document.hidden&&state)expire(state);});
  function scope(data){
    if(!state)return;
    const policy=data?.event_cache;
    const until=policy?.expires===null?Number.MAX_SAFE_INTEGER:policy?.expires*1000;
    const grant=policy?.version===1&&validTime(until)&&data.grant_revision;
    state.grant=grant||null;state.until=until;
    if(state.error==="读取失败"&&!state.busy&&!state.saving&&state.enabled){
      loadIndex(state);
    }else if(state.book&&(state.book.grant!==grant||state.book.until>until))
      erase(state.peer).catch(()=>{});
    else refresh();
  }
  function mount(peer){
    detach();
    const s=state={peer,enabled:computers.offlineReading(peer),hot:new Map(),epoch:0,reads:0};
    loadIndex(s);
  }
  // Only an explicit interrupted forget/opt-out retires received files.
  // A missing history grant, damaged chat index or unreachable host cannot.
  async function allowFiles(peer){
    if(state?.peer===peer){
      await state.ready;
      return uncleared.get(peer)!==true;
    }
    return serial(async()=>{
      if(!await retiringFiles(peer))return true;
      erase(peer,true).catch(()=>{});
      return false;
    });
  }
  function loadIndex(s){
    const {peer,epoch}=s,waitingForScope=s.grant===undefined;
    s.busy="正在读取…";
    if(s.error==="读取失败")s.error=null;
    refresh();
    return s.ready=serial(async()=>{
      // A disabled computer must finish removing both stores even if the
      // process stopped just after persisting the preference.
      if(!s.enabled||uncleared.has(peer)){erase(peer,!s.enabled).catch(()=>{});return;}
      const raw=await disk(peer,"read");
      if(s!==state||s.epoch!==epoch||raw==null)return;
      // Older versions invalidated the chat index with an empty string.
      if(raw===""){erase(peer).catch(()=>{});return;}
      const book=JSON.parse(raw);
      if(!book||book.clear||!book.grant||!validTime(book.until)||!Array.isArray(book.rows)||book.rows.length>slots||
        s.grant!==undefined&&(s.grant!==book.grant||book.until>s.until)){
        erase(peer,book?.clear===true&&book.includeFiles===true).catch(()=>{});return;
      }
      for(const item of book.rows)item.seq=0;
      s.book=book;retire(s,[]);expire(s);
    }).catch(()=>{
      if(s!==state||s.epoch!==epoch)return;
      s.error="读取失败";
      // The scope update may have raced the failed read. Apply its retry
      // once, just as if it arrived immediately after the read failed.
      if(waitingForScope&&s.grant!==undefined&&s.enabled)return loadIndex(s);
    }).finally(()=>{
      if(s===state&&s.epoch===epoch){s.busy=null;refresh();}
    });
  }
  function syncPolicy(s){
    const action=$("cacheAction"),hint=$("cacheHint"),read=$("cacheRetry");
    const retry=s.error==="清空失败",clear=s.enabled||retry;
    const available=s.grant&&validTime(s.until),busy=s.busy||s.saving;
    read.hidden=!s.enabled||s.error!=="读取失败";
    read.disabled=!!busy;
    action.disabled=!!busy||(!clear&&!available);
    action.className=clear?"border danger wide":"primary wide";
    action.textContent=busy||(retry?"重试清空":clear?"关闭并清空":"开启离线阅读");
    if(busy)hint.textContent="";
    else if(retry)hint.textContent="未能清空离线记录，手机上可能仍有副本。请检查应用存储后重试。";
    else if(s.saveError)hint.textContent=s.saveError;
    else if(!read.hidden)hint.textContent="暂时无法读取离线历史。请先重试，关闭并清空会删除消息记录和文件副本。";
    else if(s.error)hint.textContent="离线记录"+s.error+"，请检查应用存储和可用空间。";
    else if(s.grant===null)hint.textContent=s.enabled?
      "当前电脑端不支持保存会话记录，已收到的文件仍可离线查看。关闭后需先更新电脑端才能重新开启。":"请更新电脑端后再开启离线阅读。";
    else hint.textContent=!clear&&!available?"请先连接电脑，再开启离线阅读。":"";
    hint.hidden=!hint.textContent;
  }
  function policy(back){
    const s=state;
    if(!s)return;
    const intro=computers.caption(s.peer,name=>`仅限「${name}」。加密保存看过的消息和工具记录，各会话共用 ${slots} 页。每页最多 128 条，超过 ${limit/1024} KiB 的页会跳过。`);
    const copies=el("p","完整收到的附件和文件会保存到本机，最多 512 MiB。断网或电脑撤权后仍能查看。空间不足时优先移除较早使用的副本。");
    const privacy=el("p","离线只能阅读，不能发言或审批。离线期间无法获知电脑撤权，重新连接核实后会清除失效记录。");
    const action=button("","wide",async()=>{
      if(state!==s||s.busy||s.saving)return;
      s.saveError=null;
      // Automatic cleanup (e.g. a grant change) must not opt the user out.
      if(s.error==="清空失败")return erase(s.peer,!s.enabled).catch(()=>{});
      const enable=!s.enabled;
      if(enable&&(!s.grant||!validTime(s.until)))throw Error("请先连接已更新的电脑端。");
      s.saving=enable?"正在开启…":"正在关闭…";refresh();
      try{await computers.setOfflineReading(s.peer,enable);}
      catch(e){s.saveError=failure(e);}
      finally{s.saving=null;}
      if(state!==s)return;
      if(s.saveError)return refresh();
      s.enabled=enable;
      offlineFiles.enabled(enable);
      if(!enable)return erase(s.peer,true).catch(()=>{});
      refresh();refreshPage(s);
    },{keepFocus:true});
    // The same button can turn into the opposite action under a second tap.
    let tap;
    action.addEventListener("click",e=>{
      if(!e.detail)return;
      if(tap&&tap.label!==action.textContent&&s.error!=="清空失败"&&repeatTap(tap,e)){
        e.preventDefault();e.stopImmediatePropagation();return;
      }
      tap={label:action.textContent,x:e.clientX,y:e.clientY,time:e.timeStamp};
    },true);
    const read=button("重新读取离线历史","border wide",async()=>{
      if(state!==s||s.busy||s.saving||!s.enabled||s.error!=="读取失败")return;
      await loadIndex(s);
      if(state===s&&!s.busy&&!s.error)refreshPage(s);
    });
    read.id="cacheRetry";
    const hint=el("p");
    hint.id="cacheHint";hint.setAttribute("role","status");
    action.id="cacheAction";
    const list=shortcut(()=>policy(back));
    settingsModal("离线阅读",intro,el("p",`会话最多保留 ${days} 天，授权提前过期时停止显示。`),privacy,list,copies,offlineFiles.shortcut(()=>policy(back)),hint,read,action);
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
    if(!row||s!==state||!fresh(row)||!s.book?.rows.includes(row)||!validTime(s.book.until))return;
    const known=s.hot.get(row.slot);
    if(known?.row===row)return touch(s,row,known.events);
    try{
      const value=JSON.parse(await disk(s.peer,"read",row.slot));
      if(value?.version!==row.version||!Array.isArray(value.events)||
        value.events.length!==Number(row.version.split(":")[0]))return;
      if(s!==state||!s.book?.rows.includes(row)||!fresh(row)||!validTime(s.book.until))return;
      return touch(s,row,value.events);
    }catch{return;}
  }
  function write(s,book,row,body){
    const rows=book.rows.filter(item=>item.slot!==row.slot);
    // Publish via a spare slot when possible. If the OS suspends us between
    // the two writes, the previous index still points to the previous body.
    const replaced=rows.length<book.rows.length&&book.rows.length<slots?row.slot:null;
    if(replaced!==null){
      s.hot.delete(replaced);
      row.slot=availableSlot(book.rows,row);
    }
    rows.unshift(row);book.rows=rows;
    const removed=prune(s);
    if(replaced!==null)removed.push(replaced);
    // The renderer may reconcile a streamed reply in-place.
    touch(s,row,JSON.parse(body).events);
    publish(s,removed,{slot:row.slot,body});
    expire(s);refresh();
  }
  // Only a deliberate visit promotes a saved page. A watch, list poll or
  // title change must never extend the original retention timestamp.
  function visit(s,row){
    const rows=s.book.rows;
    if(rows[0]===row||!rows.includes(row))return;
    s.book.rows=[row,...rows.filter(r=>r!==row)];
    publish(s);refresh();
  }
  function availableSlot(rows,meta,rejoining=false){
    if(rows.length<slots)
      return Array.from({length:slots},(_,i)=>i).find(i=>!rows.some(r=>r.slot===i));
    // Older pages are reached through their newer neighbour. Evict only
    // the end of another chain so every remaining page stays reachable.
    // A normal page-back cannot evict the page that links to it. When
    // joining a displaced window, its oldest tail is eligible for eviction.
    return rows.findLast(r=>(rejoining||meta.before===null||!same(r,meta))&&
      !previous(rows,r)&&!candidate(rows,r))?.slot;
  }
  // A page-back has a fixed end cursor. Cold starts between appends can
  // leave several short slices before the page containing its first event.
  // Use counts only to locate that candidate, then verify the actual overlap.
  function boundary(book,row,count){
    let remaining=book.rows.length;
    while(row&&remaining--&&fresh(row)){
      const size=row.take??Number(row.version.split(":")[0]);
      if(count<=size)return row;
      count-=size;
      row=previous(book.rows,row);
    }
  }
  // A sliding window can displace the first few events of a saved page.
  // Only join at a verified overlap of positioned, identical events. Reuse
  // the original slot and timestamp; "take" is solely for local display.
  function bridge(s,book,old,meta,events){
    const start=events[0]?.position;
    if(start==null)return;
    const first=old.take&&meta.before!=null?boundary(book,old,events.length):old;
    let remaining=book.rows.length;
    for(let page=first;page&&remaining--;page=previous(book.rows,page)){
      const hot=s.hot.get(page.slot);
      if(hot?.row!==page||!fresh(page))return;
      const data=hot.events.slice(0,page.take);
      const at=data.findIndex(e=>e.position===start);
      if(at<0)continue;
      if(!at||data.some(e=>e.position==null)||
          json(data.slice(at))!==json(events.slice(0,data.length-at)))return;
      let slot=old.slot;
      if(page===old){
        // Subsequent one-event shifts can extend the already saved prefix
        // instead of using one of the 48 slots for every incoming message.
        const prior=previous(book.rows,page),known=prior?.take&&s.hot.get(prior.slot);
        if(known&&known.row===prior&&fresh(prior)&&
            json(known.events.slice(prior.take,prior.take+at))===json(data.slice(0,at))){
          prior.take+=at;prior.before=meta.next;
          return slot;
        }
        slot=availableSlot(book.rows,meta,true);
        if(slot==null||slot===old.slot)return;
      }
      page.take=at;page.before=meta.next;
      return slot;
    }
  }
  function remember(s,book,meta,events,version){
    const parent=meta.before==null?null:book.rows.find(r=>same(r,meta)&&r.next===meta.before);
    if(meta.before!==null&&!parent)return;
    const old=book.rows.find(item=>same(item,meta)&&item.before===meta.before)||
      (parent&&candidate(book.rows,parent));
    const matches=old&&same(old,meta)&&fresh(old);
    const unchanged=matches&&!old.take&&old.version===version;
    if(unchanged&&old.before===meta.before&&s.hot.get(old.slot)?.row===old&&old.next===meta.next){
      old.seq=meta.seq;
      if(old.title!==meta.title){
        old.title=meta.title;
        publish(s);
        refresh();
      }
      return;
    }
    const body=json({version,events});
    if(body.length>limit||bytes.encode(body).length>limit){
      if(old)retire(s,[old]);
      return;
    }
    let slot=old?.slot??availableSlot(book.rows,meta);
    if(slot==null)return;
    let hold;
    if(matches&&meta.next!=null){
      if(old.next===meta.next){meta.gap=old.gap;hold=candidate(book.rows,old);}
      else if(!previous(book.rows,meta)){
        const moved=bridge(s,book,old,meta,events);
        if(moved!=null)slot=moved;
        else{
          // Its previous page may still be in flight on the first swipe.
          // Preserve this boundary even if it is the only saved page.
          meta.gap=true;
          const spare=availableSlot(book.rows,meta,true);
          if(spare!=null&&spare!==old.slot){
            old.before=undefined;hold=old;slot=spare;
          }
        }
      }
    }
    const row={...meta,slot,version,time:unchanged?old.time:Date.now()};
    if(hold)awaiting.set(row,hold);
    write(s,book,row,body);
  }
  // The server compares an ordered prefix of already projected events.
  // Reassemble it before exposing the response to any live consumer.
  async function request(op,args,call){
    const s=state,row=current,view=version,revision=observationRevision;
    if(!s?.enabled||!s.grant||!row||row.session!==args.session)
      return call(args);
    await s.ready;
    if(s!==state||!s.enabled||!computers.offlineReading(s.peer)||s.error||s.busy||!s.grant||!validTime(s.until))return call(args);
    // A fresh pairing needs no setup write. Save the index with the first
    // authorized page, after the local preference and host scope are known.
    const book=s.book??={grant:s.grant,until:s.until,rows:[]};
    if(book.grant!==s.grant||!validTime(book.until))return call(args);
    const before=args.before??null,seq=++s.reads;
    const key=identity(row);
    // A locally shortened page is not a server-issued base for its new cursor.
    const old=entries().find(item=>item.before===before&&same(item,key));
    const saved=old?.take?null:await read(s,old);
    // Older pages are pinned to their cursor across route/foreground changes.
    // A live watch must still belong to the latest observation.
    const active=()=>s===state&&s.book===book&&view===version&&(before!==null||revision===observationRevision)&&
      current&&same(key,identity(current));
    if(!active())return call(args);
    if(saved&&!snapshot&&before===null&&!pages.resuming){
      visit(s,old);
      preview(old,saved);
    }
    const result=await call({...args,event_base:saved?old.version:"0"});
    const page=op==="watch"?result.snapshot:result;
    if(!Array.isArray(page?.events))return result;
    if(page.reused_events){
      if(!saved||page.reused_events!==saved.length||page.grant_revision!==book.grant||
          Number(page.event_version?.split(":")[0])!==saved.length+page.events.length)
        return call(args);
      page.events=JSON.parse(json(saved)).concat(page.events);
    }
    if(page.writer_busy&&!page.events.length)return result;
    // Read at most one extra slot on explicit page-back, never on a watch.
    if(op==="transcript"&&before!=null&&page.before!=null&&active()){
      const parent=book.rows.find(r=>same(r,key)&&r.next===before);
      const edge=old?.take?boundary(book,old,page.events.length):candidate(book.rows,parent);
      if(edge)await read(s,edge);
    }
    if(active()&&book.grant===page.grant_revision&&validTime(book.until)&&
       current?.session===row.session&&stamp.test(page.event_version)&&
       Number(page.event_version.split(":")[0])===page.events.length&&!page.events.some(e=>e.streaming)){
      const latest=book.rows.find(r=>r.session===row.session&&r.before===before);
      if(!latest||latest.seq<=seq){
        const title=page.name||current.title||page.events.find(e=>e.role==="user")?.text||names[row.engine];
        const origin=row.state==="history"?"history":row.managed?"managed":"terminal";
        remember(s,book,{...key,origin,before,next:page.before??null,title:cacheTitle(title),seq},page.events,page.event_version);
      }
    }
    return result;
  }
  function shortcut(back){
    const link=button("离线历史","sideButton cachedHistory",()=>list(back));
    link.prepend(icon("document"));link.hidden=!heads().length;
    return link;
  }
  const projects=items=>projectLabels(new Set(items.map(item=>item.project).filter(Boolean)));
  // Earlier mobile indexes stored the public session key without its origin.
  // Use the host's key families only as display hints, never as authority.
  function sourceName(row){
    if(row.origin)return ({history:"历史记录",managed:"受管会话",terminal:"原终端"})[row.origin];
    if(row.session.startsWith("log-"))return "历史记录";
    if(/^(task|agy)-/.test(row.session))return "受管会话";
    if(/^(codex|claude)-/.test(row.session))return "原终端";
    return "旧版副本";
  }
  function sourceLabel(row,items){
    const title=visibleTaskName(row.title);
    const siblings=items.filter(r=>r.session!==row.session&&r.project===row.project&&r.engine===row.engine&&
      (row.thread&&r.thread===row.thread||title===visibleTaskName(r.title)));
    if(!siblings.length)return "";
    const source=sourceName(row);
    const same=siblings.filter(r=>sourceName(r)===source);
    if(!same.length)return source;
    return source+" "+sessionMarkers([row,...same]).get(row.session);
  }
  function rows(root,items,back){
    const labels=projects(items),cuts=titleBreaks(items.map(item=>item.title));
    for(const row of items){
      // The live watch can replace a slot while the chooser is still open.
      const b=button("","settingsItem",()=>{
        const latest=heads().find(item=>same(item,row));
        const top=$("dialogBody").scrollTop;
        if(latest)return show(latest,back&&(()=>back(b,top)));
      },{keepFocus:true});
      const label=el("span"),title=el("b"),time=el("small"),folder=el("small",null,"copyFolder");
      label.append(title,folder,time);
      b.sync=(items,labels,cuts)=>{
        const latest=items.find(item=>same(item,row));
        b.hidden=!latest;
        if(!latest)return;
        syncTaskTitle(title,latest.title,cuts.get(latest.title));
        const path=labels.get(row.project)||"";
        if(folder.textContent!==path)folder.textContent=path;
        folder.hidden=!path;
        const source=sourceLabel(latest,items);
        if(b.savedAt===latest.time&&b.source===source)return;
        b.savedAt=latest.time;b.source=source;
        time.textContent=[names[row.engine],source,new Date(latest.time).toLocaleString("zh-CN",
          {month:"short",day:"numeric",hour:"2-digit",minute:"2-digit"})].filter(Boolean).join(" · ");
      };
      b.sync(items,labels,cuts);
      b.append(badge(row.engine),label,icon("chevron"));root.append(b);
    }
  }
  function list(back){
    const root=el("div",null,"cacheReader cacheRows");
    const s=state,items=heads();
    if(!items.length)return;
    // Visits update recency for the next opening, not the keyboard order of
    // this list. Revalidate titles and visibility before restoring the row.
    function present(item,top){
      if(s!==state||!heads().length)return dismiss();
      settingsModal("离线历史",root);
      parentPage(back);
      if(item){refresh();restoreSetting(item,top);}
    }
    rows(root,items,present);
    present();
  }
  function render(events,{engine,session,project}){
    const root=el("div",null,"cacheItems");
    for(const event of events){
      if(event.kind==="tool"){
        root.append(phone.savedTool(event));continue;
      }
      if(event.role==="assistant"||event.role==="user"||event.role==="peer"){
        // Only the local resolver sees the original identity. Do not supply
        // a live session, remote file cards or conversation actions.
        const {attachments,...message}=event;
        root.append(messageRow(message,{engine,offline:{session,project}}));
        for(const part of attachments||[]){
          const f=part?.path?messageFiles.projectRef(part.path,{session,project},event.cwd):{...part,session};
          root.append(f&&!part?.unavailable?offlineFiles.reference(f):el("small","附件未保存到本机"));
        }
      }else if(["system","summary","plan"].includes(event.role))root.append(transcriptNote(event));
      else if(event.text)root.append(el("p",event.text,"drawerHint"));
    }
    return root;
  }
  function preview(row,events){
    if($("cachePreview"))return;
    const box=el("div");box.id="cachePreview";box.reading=row;
    box.append(el("p","本机记录 · 正在核对最新消息","drawerHint"),render(events,row));
    $("messages").before(box);end();
  }
  async function show(first,back){
    const s=state,root=el("div",null,"cacheReader"),more=button("加载更早的记录","quiet wide",older,{keepFocus:true});
    const hint=el("p",null,"drawerHint"),savedAt=new Date(first.time).toLocaleString();
    root.append(hint,more);
    root.reading=first;
    root.displayed=new Set();
    root.sync=(entry,items)=>{
      syncPlainText($("dialogTitle"),"离线 · "+entry.title);
      const project=projects(items).get(entry.project);
      if(row&&!fresh(row))more.hidden=true;
      const label=["本机只读",project,sourceLabel(entry,items),savedAt].filter(Boolean).join(" · ");
      if(hint.textContent===label)return;
      // A rename can add or remove a wrapped line above the visible page.
      const body=$("dialogBody"),top=body.scrollTop,height=hint.offsetHeight;
      syncPlainText(hint,label);
      if(root.offlineReader&&top>height)body.scrollTop=top+hint.offsetHeight-height;
    };
    let row=first,take=first.take;
    settingsModal("离线 · "+first.title,root);parentPage(back||dismiss);
    root.sync(first,heads());
    async function older(){
      const initial=row===first,cursor=row.next;
      if(initial){more.textContent="正在读取本机记录…";more.disabled=true;}
      const data=await read(s,row);
      if(!inDialog(root)||s!==state)return;
      if(!data){more.disabled=true;more.textContent="本页不可用，联网后请重新打开会话";return;}
      root.displayed.add(row);
      visit(s,row);
      const body=$("dialogBody"),height=body.scrollHeight,top=body.scrollTop;
      const page=render(data.slice(0,take),first),keyboard=pagingFocus(more,body);
      more.after(page);
      const gap=row.gap;
      row=cursor==null?null:entries().find(r=>r.before===cursor&&same(r,first));
      take=row?.take;
      if(!row&&gap){more.disabled=true;more.textContent="记录有变化，请联网后重新加载更早的消息";}
      else{more.hidden=!row;more.disabled=false;more.textContent="加载更早的记录";}
      body.scrollTop=initial?body.scrollHeight:top+body.scrollHeight-height;
      if(keyboard)focusRecord(page.lastElementChild);
      root.offlineReader??={width:body.clientWidth,height:body.clientHeight,following:true};
    }
    await older();
  }
  return {mount,detach,scope,erase,request,shortcut,policy,refresh,titles,allowFiles};
})();
