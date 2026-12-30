//! Guide: docs/components/clients.md
"use strict";
// The native shell stores projected events and their display index.
// Never restore a snapshot, grant or RPC from the phone.
const historyCache=(()=>{
  const directoryLimit=120,slots=1024,days=30,retention=days*86400000,limit=300*1024,hotPages=4;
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
  let state,expiry,queue=Promise.resolve();
  // A failed OS deletion must not reopen that index on a device switch.
  const uncleared=new Map();
  // A clear must run after outstanding writes and before the next mount.
  function serial(fn){
    const job=queue.then(fn);
    queue=job.catch(()=>{});
    return job;
  }
  // Each encrypted record has a 300 KiB plaintext budget.
  // Keep small/legacy indexes inline. Larger ones have a small atomic root
  // (LRU order + block IDs). Stable slot groups avoid rewriting every block
  // on each visit. Negative IDs below -1 belong only to index blocks.
  const blockWidth=64,blockLimit=64;
  function indexSnapshot(book){
    const {grant,until,rows}=book;
    if(rows.length<=blockWidth){
      const data=json(book);
      if(bytes.encode(data).length<=limit)return {data};
    }
    const groups=new Map(),blocks=[];
    // The observation sequence is process-local. Resetting it at startup
    // must not dirty every block on the next visit.
    for(const {seq,...row} of rows){
      const group=Math.floor(row.slot/blockWidth);
      if(!groups.has(group))groups.set(group,[]);
      groups.get(group).push(row);
    }
    function split(group){
      const raw=json({grant,until,rows:group});
      if(bytes.encode(raw).length<=limit){blocks.push(raw);return;}
      if(group.length===1)throw Error("DEVICE_STORAGE");
      const middle=Math.floor(group.length/2);
      split(group.slice(0,middle));split(group.slice(middle));
    }
    for(const group of groups.values())split(group.sort((a,b)=>a.slot-b.slot));
    if(blocks.length>blockLimit)throw Error("DEVICE_STORAGE");
    return {grant,until,order:rows.map(r=>r.slot),blocks};
  }
  async function saveIndex(s,book,snapshot){
    // Never overwrite blocks reachable from the last committed root, even
    // when an OS write fails or the app closes halfway through a change.
    const old=s.blocks||new Map(),next=new Map(),reserved=new Set(old.values());
    let id=-2;
    for(const raw of snapshot.blocks||[]){
      let slot=old.get(raw);
      if(slot===undefined){
        while(reserved.has(id))id--;
        slot=id--;
        await disk(s.peer,"write",slot,raw);
        if(s.book!==book)return;
      }
      next.set(raw,slot);
    }
    const {grant,until,order}=snapshot;
    await disk(s.peer,"write",-1,snapshot.data||json({grant,until,order,parts:[...next.values()]}));
    if(s.book!==book)return;
    s.blocks=next;
    for(const [raw,slot] of old)if(!next.has(raw))await disk(s.peer,"write",slot,"");
  }
  async function expandIndex(s,root){
    const {grant,until,parts,order}=root;
    if(!Array.isArray(order)||order.length>slots||new Set(order).size!==order.length||
       !Array.isArray(parts)||parts.length>blockLimit||new Set(parts).size!==parts.length||
       parts.some(id=>!Number.isInteger(id)||id> -2||id< -1-2*blockLimit))throw Error("DEVICE_STORAGE");
    const pages=new Map(),blocks=new Map();
    for(const id of parts){
      const raw=await disk(s.peer,"read",id),part=JSON.parse(raw);
      if(part?.grant!==grant||part.until!==until||!Array.isArray(part.rows)||part.rows.length>blockWidth)
        throw Error("DEVICE_STORAGE");
      blocks.set(raw,id);
      for(const row of part.rows)pages.set(row.slot,row);
    }
    if(pages.size!==order.length||order.some(id=>!pages.has(id)))throw Error("DEVICE_STORAGE");
    // A concurrent device change must not adopt stale block identities.
    return {book:{grant,until,rows:order.map(id=>pages.get(id))},blocks};
  }
  // Freeze each publication when enqueued. Later pages may still be waiting
  // for their body write when an earlier publication reaches the OS.
  function publish(s,retired=[],page){
    const book=s.book;
    let snapshot;
    try{snapshot=indexSnapshot(book);}
    catch{s.error="保存失败";return;}
    serial(async()=>{
      if(s.book!==book||s.error)return;
      if(page)await disk(s.peer,"write",page.slot,page.body);
      if(s.book!==book)return;
      await saveIndex(s,book,snapshot);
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
  function summary(item){
    const {updated,pinned}=item,title=item.title||item.message_preview;
    return {...identity(item),title:title&&cacheTitle(title),updated,pinned,thread_origin:threadOrigin(item),
      rank:priority(item),origin:item.state==="history"?"history":undefined};
  }
  // The last displayed directory belongs to the verified visit, not the
  // dialog. Opening a conversation must not discard the other titles.
  // Keep just one set, updated by polls and replaced by a fresh drawer.
  function retain(buttons){
    const s=state;
    if(!s?.directory||s.held||s.clearingDirectory||!validTime(s.until))return;
    const rows=new Map();
    for(const {task} of buttons){
      if(!task||task.local||
         task.grant_revision&&task.grant_revision!==s.directory)continue;
      // A still-open drawer can contain logs from before a grant change.
      // Only rebuild an evicted summary from a row observed in this grant.
      const row=s.known.get(task.session);
      if(row||s.directoryRows.has(task))rows.set(task.session,row||summary(task));
    }
    if(rows.size)s.held=rows;
  }
  function releaseDrawer(){if(state)state.held=null;}
  const hasTitles=s=>s?.known.size||s?.held?.size;
  // Unopened titles belong only to this verified visit. Persist display
  // hints for viewed pages only. Never copy a roster, grants or actions.
  function titles(list,complete,{visibleOnly=false,pins,partialAcp=false}={}){
    const s=state;
    if(!s?.directory||s.clearingDirectory||!validTime(s.until))return;
    const held=s.held;
    // An authoritative empty result retires its own titles. A search or
    // a partial page cannot tell us that another task has disappeared.
    if(complete){
      const ids=new Set(list.map(r=>r.session));
      const history=complete==="history";
      if(history)s.indexed=true;
      for(const rows of [s.known,held])if(rows){
        for(const [id,row] of rows)
          if((row.origin==="history")===history&&!ids.has(id)&&
             !(partialAcp&&row.engine==="antigravity"))rows.delete(id);
      }
    }
    const updates=new Map();
    for(const item of list){
      if(item.grant_revision&&item.grant_revision!==s.directory)continue;
      s.directoryRows.add(item);
      if(visibleOnly)continue;
      const key=summary(item),pin=pins?.get(pinBinding(item));
      if(typeof pin==="boolean")key.pinned=pin;
      s.known.delete(key.session);
      s.known.set(key.session,key);
      if(held?.has(key.session))held.set(key.session,key);
      updates.set(key.session,key);
    }
    // A long history page should not evict the current task, pins or
    // live sessions before ordinary logs of the same visit.
    if(s.known.size>directoryLimit){
      for(const [id,row] of s.known){
        if(!row.rank&&!row.pinned&&id!==current?.session)s.known.delete(id);
        if(s.known.size<=directoryLimit)break;
      }
      while(s.known.size>directoryLimit)s.known.delete(s.known.keys().next().value);
    }
    syncSavedTitles(s,updates);
  }
  // The OS can finish reading the saved pages after the host has
  // already supplied a newer title or pin for this same grant.
  function syncSavedTitles(s,updates){
    if(!updates.size)return;
    // A roster and a log share the pin, never each other's title or reader.
    const binding=({project,engine,session,thread})=>pinBinding({project,engine,session,thread_ref:thread});
    const pins=new Map();
    for(const row of updates.values())if(typeof row.pinned==="boolean")pins.set(binding(row),row.pinned);
    for(const rows of [s.known,s.held])if(rows)applyRosterPins(rows.values(),pins,binding);
    const book=s.book;
    if(!s.enabled||!s.grant||book?.grant!==s.grant||!validTime(book.until))return;
    let changed=applyRosterPins(book.rows.filter(r=>r.before===null),pins,binding);
    for(const row of book.rows){
      const key=updates.get(row.session);
      if(!key||!same(row,key))continue;
      const {title,updated}=key;
      if(title&&row.title!==title){row.title=title;changed=true;}
      if(row.before!==null)continue;
      if(key.thread_origin&&!row.thread_origin){row.thread_origin=key.thread_origin;changed=true;}
      if(updated&&updated!==row.updated){row.updated=updated;changed=true;}
    }
    if(changed){publish(s);if(!s.busy)refresh();}
  }
  function forgetDirectory(s){
    s.known=new Map();s.directoryRows=new WeakSet();s.indexed=false;
    s.held=null;
    // A drawer awaiting its grant has not joined the polling panels yet.
    // Remove only its presentation rows, even if that request never returns.
    for(const b of document.querySelectorAll("#modal.navDrawer .entry"))if(b.task?.preview)b.remove();
  }
  function refresh(){
    const copiesFailed=offlineFiles.refresh();
    const status=$("cacheStatus");
    if(status)status.textContent=state?.busy||state?.saving||state?.error||(state?.saveError?"设置未保存":!state?.enabled?"已关闭":
      state.grant===null?"电脑端暂不支持":`已用 ${entries().length}/${slots} 页`);
    if($("cacheAction")&&state)syncPolicy(state);
    if(!state||$("shell").hidden)return false;
    if(!online)syncLocalDrawer();
    const local=pages.local;
    if(local&&!current&&(!online||local.missing))$("footer").hidden=true;
    if(local?.prompt)syncPlainText(local.prompt,!online?"联网后可查看消息":local.missing?
      "暂时找不到此会话，正在重试…":"正在读取会话…");
    if(current||local)return !!local;
    if(online)return false;
    const count=heads().length,visible=count>0,copies=!$("savedFileList").hidden;
    if(isConnecting()&&state.starting)return false;
    $("empty").hidden=false;
    $("create").hidden=true;
    $("showSessions").hidden=!visible&&!hasTitles(state);
    // A slow first dial can outlast the cache read by many seconds.
    // Identify the destination without claiming the device is offline.
    if(isConnecting()&&!visible&&!copies){
      syncPlainText($("emptyTitle"),"正在连接 "+computers.title()+"…");
      syncPlainText($("emptyBody"),"可从左上角菜单的设置中切换电脑。");
      return true;
    }
    const reason=state.busy||state.error||(!state.enabled?"离线阅读已关闭":"暂无离线记录");
    syncPlainText($("emptyTitle"),visible?`${count} 个会话可离线查看`:copiesFailed?"暂时无法读取离线文件":copies?"已保存到手机":reason);
    const hint=visible||copies?"本机只读":state.error?"请在设置中检查离线阅读。":"可从左上角菜单的设置中切换电脑";
    syncPlainText($("emptyBody"),computers.title()+" · "+hint);
    return true;
  }
  function clearView(stale){
    conversationNav.expire(stale);
    const saved=pages.local||pages.savedPrefix;
    if(stale&&!stale.some(r=>saved?.displayed.has(r)))return;
    for(const action of messageActions.savedActions())action.close();
    if(!saved)return;
    if(pages.savedPrefix){
      resetPages();
      if(state&&snapshot)draw(snapshot);
      return;
    }
    resetPages();
    $("messages").replaceChildren();$("latest").hidden=true;
    if(!current){
      $("footer").hidden=$("scroll").hidden=true;
      $("empty").hidden=false;
      header();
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
  function erase(peer,includeFiles=false,{staleIndex=false}={}){
    // A retry after a failed "forget" must also remove files even if
    // offline reading remains enabled for that computer.
    includeFiles||=uncleared.get(peer)===true;
    uncleared.set(peer,includeFiles);
    const s=state?.peer===peer?state:null;
    if(s){
      clearTimeout(expiry);
      // The new grant may already have returned a roster while the OS
      // was reading an obsolete index. Its titles never belong to disk.
      s.clearingDirectory=!staleIndex||includeFiles&&s.enabled;
      if(s.clearingDirectory)forgetDirectory(s);
      s.book=null;s.blocks=null;s.hot.clear();s.busy="正在清空…";s.error=null;
      const epoch=++s.epoch;
      if(s.clearingDirectory||!pages.local?.prompt||pages.local.grant!==s.directory)clearView();
      refresh();
      return serial(clear).finally(()=>{
        if(state===s&&epoch===s.epoch){
          s.busy=null;s.clearingDirectory=false;
          if(uncleared.has(peer))s.error="清空失败";
          expire(s);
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
    const expired=new Set(stale),rows=book.rows.filter(r=>!expired.has(r)),keep=new Set();
    const byCursor=new Map(),retained=new Set(rows),bound=new Map();
    for(const row of rows)if(row.before!=null){
      if(!byCursor.has(row.session))byCursor.set(row.session,new Map());
      byCursor.get(row.session).set(row.before,row);
    }else if(row.before===null&&row.origin==="managed"&&row.thread)bound.set(row.session,row);
    for(const head of rows)if(head.before===null){
      // A new managed session can save its first page before the engine
      // publishes a thread. Retire that provisional chain only once this
      // exact binding has a saved replacement. Never use it as a read base.
      const next=!head.thread&&head.origin==="managed"&&bound.get(head.session);
      if(next&&next.engine===head.engine&&next.project===head.project)continue;
      let row=head;
      while(row&&!keep.has(row)){
        keep.add(row);
        const older=byCursor.get(row.session)?.get(row.next),pending=awaiting.get(row);
        row=older&&same(row,older)?older:retained.has(pending)?pending:null;
      }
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
  // Only clock ticks and a return to the foreground may retire a live
  // reader here. Mount and scope checks can run before the roster arrives.
  function checkExpiry(s){
    if(s!==state||suspendExpiredReader())return;
    expire(s);
  }
  function expire(s){
    if(s!==state)return;
    clearTimeout(expiry);
    if(!s.book){
      if(s.directory&&validTime(s.until))expiry=setTimeout(()=>checkExpiry(s),Math.min(s.until-Date.now(),3600000));
      else if(hasTitles(s)){forgetDirectory(s);if(pages.local?.prompt)clearView();refresh();}
      return;
    }
    const left=s.book.until-Date.now();
    if(left<=0){erase(s.peer).catch(()=>{});return;}
    const stale=s.book.rows.filter(row=>!fresh(row));
    if(stale.length)retire(s,stale);
    // A replacement in the index does not replace text already on screen.
    const visible=[...(pages.local||pages.savedPrefix)?.displayed||[],...conversationNav.savedRows()];
    const expired=visible.filter(r=>!fresh(r));
    if(expired.length)clearView(expired);
    let oldest=Math.min(...[...s.book.rows,...visible.filter(fresh)].map(r=>r.time+retention-Date.now()));
    // A local editor can outlive its row when a verified snapshot replaces it.
    for(const {until,close} of messageActions.savedActions()){
      if(!validTime(until))close();
      else oldest=Math.min(oldest,until-Date.now());
    }
    expiry=setTimeout(()=>checkExpiry(s),Math.min(left,oldest,3600000));
  }
  document.addEventListener("visibilitychange",()=>{if(!document.hidden&&state)checkExpiry(state);});
  function scope(data){
    if(!state)return;
    const policy=data?.event_cache;
    const until=!policy||policy.expires===null?Number.MAX_SAFE_INTEGER:policy.expires*1000;
    const grant=policy?.version===1&&validTime(until)&&data.grant_revision;
    // A verified connection can remember titles for this visit even if
    // persistent reading is off. Only event_cache authorizes page storage.
    const directory=(policy?grant:data.grant_revision)||null;
    if(directory!==state.directory){
      forgetDirectory(state);
      if(pages.local?.prompt&&pages.local.grant!==directory)clearView();
    }
    state.directory=directory;
    state.grant=grant||null;state.until=until;
    if(!state.book)expire(state);
    if(state.error==="读取失败"&&!state.busy&&!state.saving&&state.enabled){
      loadIndex(state);
    }else if(state.book&&(state.book.grant!==grant||state.book.until>until))
      erase(state.peer,false,{staleIndex:true}).catch(()=>{});
    else refresh();
  }
  function mount(peer){
    detach();
    const s=state={peer,enabled:computers.offlineReading(peer),hot:new Map(),known:new Map(),epoch:0,reads:0,starting:true};
    // Give a fast initial roster one chance to win over the offline home.
    // Explicit drawer visits and confirmed outages can still read immediately.
    setTimeout(()=>{
      s.starting=false;
      if(state===s&&isConnecting()&&!online)refresh();
    },200);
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
      // Startup cleanup predates this visit's verified, memory-only titles.
      if(!s.enabled||uncleared.has(peer)){
        erase(peer,!s.enabled,{staleIndex:!s.enabled}).catch(()=>{});return;
      }
      const raw=await disk(peer,"read");
      if(s!==state||s.epoch!==epoch||raw==null)return;
      // Older versions invalidated the chat index with an empty string.
      if(raw===""){erase(peer,false,{staleIndex:true}).catch(()=>{});return;}
      let book=JSON.parse(raw);
      if(!book||book.clear||!book.grant||!validTime(book.until)||
        s.grant!==undefined&&(s.grant!==book.grant||book.until>s.until)){
        erase(peer,book?.clear===true&&book.includeFiles===true,{staleIndex:true}).catch(()=>{});return;
      }
      if(book.parts){
        const expanded=await expandIndex(s,book);
        book=expanded.book;
        if(s!==state||s.epoch!==epoch)return;
        if(!validTime(book.until)||s.grant!==undefined&&(s.grant!==book.grant||book.until>s.until)){
          erase(peer,false,{staleIndex:true}).catch(()=>{});return;
        }
        s.blocks=expanded.blocks;
      }else s.blocks=null;
      if(!Array.isArray(book.rows)||book.rows.length>slots||new Set(book.rows.map(r=>r.slot)).size!==book.rows.length||
        book.rows.some(r=>!Number.isInteger(r.slot)||r.slot<0||r.slot>=slots))throw Error("DEVICE_STORAGE");
      for(const item of book.rows)item.seq=0;
      // Legacy local Antigravity pages could include internal system context.
      // Retire only affected histories, preserving drafts and unrelated tasks.
      const outdated=book.rows.filter(r=>r.session?.startsWith("log-agy-")&&r.mirrorFormat!==2);
      s.book=book;retire(s,outdated);expire(s);
      syncSavedTitles(s,s.known);
      // A title selected during a storage failure has no saved events.
      // Keep its verified reconnect eligible when the index retry succeeds.
      if(pages.local?.prompt&&pages.local.grant===book.grant)pages.local.book=book;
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
    syncPlainText($("cacheUsage"),`已保存 ${heads().length} 个会话 · 已用 ${entries().length}/${slots} 页`);
    const available=s.grant&&validTime(s.until),busy=s.busy||s.saving;
    read.hidden=!s.enabled||s.error!=="读取失败";
    read.disabled=!!busy;
    action.disabled=!!busy||(!clear&&!available);
    action.className=clear?"border danger wide":"primary wide";
    action.textContent=busy||(retry?"重试清空":clear?"关闭并清空":"开启离线阅读");
    if(busy)hint.textContent="";
    else if(retry)hint.textContent="未能清空离线记录，手机上可能仍有副本。请检查应用存储后重试。";
    else if(s.saveError)hint.textContent=s.saveError;
    else if(!read.hidden)hint.textContent="暂时无法读取本机记录。请先重试，关闭并清空会删除消息记录和文件副本。";
    else if(s.error)hint.textContent="离线记录"+s.error+"，请检查应用存储和可用空间。";
    else if(s.grant===null)hint.textContent=s.enabled?
      "当前电脑端不支持保存会话记录，已收到的文件仍可离线查看。关闭后需先更新电脑端才能重新开启。":"请更新电脑端后再开启离线阅读。";
    else hint.textContent=!clear&&!available?"请先连接电脑，再开启离线阅读。":"";
    hint.hidden=!hint.textContent;
  }
  function policy(back){
    const s=state;
    if(!s)return;
    const intro=computers.caption(s.peer,name=>`仅限「${name}」。加密保存看过的消息和工具记录，各会话共用 ${slots} 页。每页最多 128 条，超过 ${limit/1024} KiB 的页会跳过。合并重复内容或记录到期后，已用页数会减少。`);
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
    const read=button("重新读取本机记录","border wide",async()=>{
      if(state!==s||s.busy||s.saving||!s.enabled||s.error!=="读取失败")return;
      await loadIndex(s);
      if(state===s&&!s.busy&&!s.error)refreshPage(s);
    });
    read.id="cacheRetry";
    const hint=el("p");
    hint.id="cacheHint";hint.setAttribute("role","status");
    action.id="cacheAction";
    const usage=el("p");usage.id="cacheUsage";
    settingsModal("离线阅读",intro,el("p",`会话最多保留 ${days} 天，授权提前过期时停止显示。`),privacy,usage,copies,offlineFiles.shortcut(()=>policy(back)),hint,read,action);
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
    if(rows.length<slots){
      const taken=new Set(rows.map(r=>r.slot));
      let first=0;
      while(taken.has(first))first++;
      return first;
    }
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
        // instead of using one of the slots for every incoming message.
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
      if(old.title!==meta.title||old.pinned!==meta.pinned||old.updated!==meta.updated||
         meta.thread_origin&&!old.thread_origin){
        if(meta.thread_origin)old.thread_origin=meta.thread_origin;
        Object.assign(old,{title:meta.title,pinned:meta.pinned,updated:meta.updated});
        publish(s);
        refresh();
      }
      return;
    }
    const body=json({version,events});
    if(body.length>limit||bytes.encode(body).length>limit){
      // A large append need not orphan every older page. Keep only a
      // verified unchanged prefix at the same boundary, with its original
      // version and expiry. A changed transcript still invalidates the chain.
      const saved=matches&&!old.take&&old.before===meta.before&&old.next===meta.next&&s.hot.get(old.slot);
      if(saved&&saved.row===old&&saved.events.length&&saved.events.length<events.length&&
         json(saved.events)===json(events.slice(0,saved.events.length))){
        old.seq=meta.seq;
        return;
      }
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
  async function request(op,args,call,opening){
    const s=state,row=opening?.row||current,view=version,revision=observationRevision;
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
    const owner=()=>opening?opening.view():view===version&&current;
    const active=()=>s===state&&s.book===book&&(before!==null||revision===observationRevision)&&
      owner()&&same(key,identity(owner()));
    if(!active())return call(args);
    if(saved&&before===null){
      const preview=()=>{
        if(active()&&!snapshot&&!pages.resuming&&!pages.local&&fresh(old)&&entries().includes(old)){
          visit(s,old);
          present(old,saved);
        }
      };
      if(opening&&current?.session!==row.session)opening.preview=preview;
      else preview();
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
    if(page.history_source==="local"&&page.mirror_format!==2)return result;
    // Read at most one extra slot on explicit page-back, never on a watch.
    if(op==="transcript"&&before!=null&&page.before!=null&&active()){
      const parent=book.rows.find(r=>same(r,key)&&r.next===before);
      const edge=old?.take?boundary(book,old,page.events.length):candidate(book.rows,parent);
      if(edge)await read(s,edge);
    }
    const reader=owner();
    if(active()&&book.grant===page.grant_revision&&validTime(book.until)&&
       reader?.session===row.session&&stamp.test(page.event_version)&&
       Number(page.event_version.split(":")[0])===page.events.length&&!page.events.some(e=>e.streaming)){
      const latest=book.rows.find(r=>r.session===row.session&&r.before===before);
      if(!latest||latest.seq<=seq){
        const title=page.name||reader.title||reader.message_preview||promptPreview(page.events,reader)||unnamedTask;
        const origin=row.state==="history"?"history":row.managed?"managed":"terminal";
        const hints=before===null?{pinned:reader.pinned,updated:page.updated||reader.updated,
          thread_origin:threadOrigin(reader)??old?.thread_origin}:{};
        if(row.session.startsWith("log-agy-"))hints.mirrorFormat=2;
        remember(s,book,{...key,...hints,origin,before,next:page.before??null,title:cacheTitle(title),seq},page.events,page.event_version);
      }
    }
    return result;
  }
  // Earlier mobile indexes stored the public session key without its origin.
  // Use the host's key families only as display hints, never as authority.
  function sourceName(row){
    if(row.origin)return ({history:"历史记录",managed:"受管会话",terminal:"原终端"})[row.origin];
    if(row.session.startsWith("log-"))return "历史记录";
    if(/^(task|agy)-/.test(row.session))return "受管会话";
    if(/^(codex|claude)-/.test(row.session))return "原终端";
    return "旧版副本";
  }
  function sourceLabels(items){
    // Group collisions once, even when all 1024 pages are different tasks.
    // Leave date and short-code disambiguation to the shared task list.
    const first=new Map(),labels=new Map();
    for(const row of items){
      for(const [kind,value] of [["title",visibleTaskName(row.title)],["thread",row.thread]]){
        if(kind==="thread"&&!value)continue;
        const key=json([row.project,row.engine,kind,value]);
        const prior=first.get(key);
        if(!prior){first.set(key,row);continue;}
        labels.set(prior,sourceName(prior));
        labels.set(row,sourceName(row));
      }
    }
    return labels;
  }
  // Supply the same task panel with presentation rows, never RPC targets.
  // Only distinct saved sources may occupy two rows for the same thread.
  function tasks(preview=false){
    const s=state,items=preview&&s?.indexed?[]:heads(),labels=sourceLabels(items);
    function display(r){
      return {engine:r.engine,session:r.session,project:r.project,thread_ref:r.thread,thread_origin:r.thread_origin,title:r.title||unnamedTask,
        updated:r.updated||r.time,pinned:r.pinned,local:true,source:labels.get(r)||""};
    }
    const rows=items.map(r=>({...display(r),savedMessages:true}));
    if(!hasTitles(s)||!s.directory||!validTime(s.until))return rows;
    // A second saved copy has its own reader. Never use an alias to pick
    // between copies, or to carry a search across project boundaries.
    const seen=new Map();
    for(const row of rows){
      const key=threadKey(row);
      seen.set(key,seen.has(key)?null:row);
    }
    // A roster refresh moves its entries to the end of the recency map.
    // Keep the normal binding preference independent of arrival order.
    const candidates=[...s.known.values()];
    for(const r of s.held?.values()||[])if(!s.known.has(r.session))candidates.push(r);
    for(const r of candidates.sort((a,b)=>b.rank-a.rank)){
      const row=display(r),key=threadKey(row),visible=seen.get(key);
      if(!seen.has(key)){rows.push(row);seen.set(key,row);}
      else if(visible&&visible.project===row.project&&visible.session!==row.session)
        (visible.searchIds??=[]).push(row.session);
    }
    return rows;
  }
  function offlineThread({engine,session,project,time}){
    return {engine,offline:{session,project},savedUntil:time+retention};
  }
  function present(row,events){
    const local=pages.local={row,events,displayed:new Set(events?[row]:[]),book:state.book,
      grant:state.book?.grant||state.directory};
    if(events){
      const thread=offlineThread(row);
      $("messages").replaceChildren(...messageNodes(events,{},{thread,reader:local}));
      if(!events.length)$("messages").append(el("p","暂无消息","center welcomePrompt"));
      updateCursor(row);
    }else{
      // A roster title may survive an outage, never its permissions.
      local.prompt=el("p","","center connectionPrompt");
      local.prompt.setAttribute("role","status");
      $("messages").replaceChildren(local.prompt);
    }
    $("scroll").hidden=false;
    $("empty").hidden=true;
    header();controls();end();
  }
  function updateCursor(row){
    const local=pages.local;
    local.cursor=row.next;
    local.previous=previous(entries(),row);
    pages.cursor=local.previous?.before;
    pageControl();
    if(row.next!=null&&!local.previous){
      local.gap=el("p",row.gap?"记录有变化，请联网后重新加载更早的消息":"更早的消息需联网查看","center");
      $("previous").hidden=false;
      $("previous").prepend(local.gap);
    }
  }
  // Also serve a cached cursor if the connection drops while reading a
  // live conversation. Never turn local metadata into a live snapshot.
  // Only an exact cursor on the linked, unexpired chain can serve navigation.
  // Return a read-only thread, never native actions or a reconstructed grant.
  async function navigationPage(before){
    const s=state,key=pages.local?.row||current&&identity(current);
    if(!s?.enabled||!key||before==null)return;
    const rows=entries(),seen=new Set();
    let row=rows.find(r=>r.before===null&&same(r,key));
    while(row&&row.before!==before&&!seen.has(row)){
      seen.add(row);row=previous(rows,row);
    }
    if(!row||row.before!==before)return;
    const events=await read(s,row);
    if(events&&s===state&&entries().includes(row))
      return {events:events.slice(0,row.take),before:row.next,thread:offlineThread(row),saved:row};
  }
  async function older(){
    const p=pages,s=state,local=p.local,cursor=p.cursor;
    if(cursor==null||p.busy)return;
    const key=local?.row||current&&identity(current);
    const row=local?local.previous:key&&entries().find(r=>r.before===cursor&&same(r,key));
    p.busy=true;p.failed=false;pageControl();
    const take=row?.take,data=await read(s,row);
    if(p!==pages||p.local!==local)return;
    p.busy=false;
    if(!data||p.cursor!==cursor||s!==state||!entries().includes(row)){
      if(!local&&online)return pageControl();
      p.failed=true;p.needsConnection=!row;pageControl();
      if(row)$("earlier").textContent="本页暂不可用，点击重试";
      return;
    }
    const view=$("scroll"),height=view.scrollHeight,top=view.scrollTop;
    const keyboard=pagingFocus($("earlier"),view);
    const rows=messageNodes(data.slice(0,take),{},{thread:offlineThread(row)});
    prependRows(rows);
    if(local){
      local.displayed.add(row);
      updateCursor(row);
    }else{
      p.savedPrefix??={displayed:new Set()};
      p.savedPrefix.displayed.add(row);
      p.paging=true;p.cursor=row.next;pageControl();
    }
    view.scrollTop=top+view.scrollHeight-height;
    if(keyboard)focusRecord(rows.at(-1));
    rememberReading(view,p,atTail(view));
  }
  async function open(item){
    const s=state,id=version,dialog=sheetPage,key=identity(item);
    if(!s)return;
    const choice=s.choice={};
    const active=()=>s===state&&choice===s.choice&&id===version&&dialog===sheetPage&&$("modal").open;
    // The title can arrive before the OS returns this task's saved page.
    if(s.busy){await s.ready;if(!active())return;}
    const row=heads().find(r=>same(r,key));
    if(current&&same(key,identity(current))&&snapshot&&!snapshot.readFailed||
        pages.local&&same(pages.local.row,key)&&(!row||!pages.local.prompt)){
      dismiss();
      // Only the live snapshot can confirm which reply was actually seen.
      if(taskReplies.unread(threadKey(item)))end();
      return;
    }
    const events=row?await read(s,row):null;
    if(!active())return;
    const hint=s.known.get(key.session)||s.held?.get(key.session);
    const valid=row?heads().includes(row):hint&&same(hint,key)&&validTime(s.until);
    if(!valid||online&&!item.preview)return flash("会话已更新，请重新选择。");
    cancelNotice();dismiss();
    select(null,{browsing:true});
    // Reserve an empty composer before positioning the cached tail. The
    // previous task's controls stay invisible and inert until select().
    if(online&&item.preview&&events?.length){
      const footer=$("footer"),text=$("text");
      footer.setAttribute("inert","");footer.hidden=false;
      $("composer").classList.remove("blocked");
      text.style.height=text.placeholder="";
      text.disabled=$("send").disabled=true;
    }
    present(row||hint,events);
    if(events)visit(s,row);
    return pages.local;
  }
  // A reconnect must identify the exact saved source in a fresh, authorized
  // list. Neither a display alias nor a matching title can choose a writer.
  async function reconnect(list){
    const local=pages.local,s=state;
    if(!local||current||!online||local.checking||computers.sealed()||messageActions.savedActions().length||!s?.directory||
       s.book!==local.book||local.grant!==s.directory||!validTime(s.until))return;
    const {row}=local,revision=observationRevision;
    const match=r=>same(identity(r),row);
    let verified=list.find(match);
    local.checking=true;
    try{
      if(!verified&&catalog?.workspace&&(row.origin==="history"||!row.origin&&row.session.startsWith("log-"))){
        if(local.missing&&Date.now()<local.retryAt)return;
        const page=await rpc("library",{query:row.session,offset:0});
        verified=page.items.find(match);
      }
      if(pages.local!==local||current||!online||revision!==observationRevision||s!==state||
         s.book!==local.book||s.directory!==local.grant||!validTime(s.until)||!local.prompt&&!fresh(row))return;
      if(!verified||verified.grant_revision&&verified.grant_revision!==s.directory){
        local.missing=true;local.retryAt=Date.now()+16000;
        controls();return;
      }
      // A saved file or message may have opened while the lookup was in flight.
      if(readingOfflineFiles()||messageActions.savedActions().length)return;
      const log=verified.state==="history";
      select(log?{...verified,actions:["transcript"]}:verified,{rejoining:true});
      if(log)readHistory();
    }catch(e){
      if(pages.local!==local||revision!==observationRevision)return;
      if(e.message==="DENIED"){$("footer").hidden=true;return recheckGrant();}
      local.missing=true;local.retryAt=Date.now()+3500;
      controls();
    }finally{local.checking=false;}
  }
  // Older visible rows stay local-only until the next navigation. Bound
  // their lifetime even after the live window replaces its cached head.
  function handoff(view,events){
    const local=pages.local,tail=local.events;
    local.gap?.remove();
    delete pages.local;
    pages.busy=pages.failed=false;
    if(local.prompt)return;
    const offset=tail.findIndex(e=>e.position!=null&&e.position===events[0]?.position);
    const overlap=local.row.version===view.event_version||offset>=0&&continuesPage(tail,offset,events);
    const verified=overlap&&view.grant_revision===local.book.grant&&same(identity(current),local.row);
    if(verified)pages.rows=local.rows;
    if(!verified||view.before==null){
      $("previous").replaceChildren();$("previous").hidden=true;
      return;
    }
    // Never pass cached events to frozenRows, whose callers own live tool
    // and file handles. A displaced prefix remains read-only and expires.
    if(offset>0){
      const displaced=messageNodes(tail.slice(0,offset),{},{thread:offlineThread(local.row),prior:pages.rows});
      appendRows(displaced);
    }
    $("previous").hidden=!$("previous").childElementCount;
    if(local.displayed.size>1||offset>0){
      pages.savedPrefix={displayed:local.displayed};
      pages.cursor=local.cursor;
      pages.paging=true;
    }
  }
  return {mount,detach,scope,erase,clearView,request,policy,refresh,titles,retain,releaseDrawer,allowFiles,tasks,open,older,navigationPage,reconnect,handoff};
})();
