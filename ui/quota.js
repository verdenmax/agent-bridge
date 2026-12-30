//! Guide: docs/components/clients.md
"use strict";
// A viewer's choices outlive connections. Only the current connection owns
// readings, grants and retries. No account information belongs in storage.
const quotaDisplay=(()=>{
  const engines=["codex","claude","antigravity"];
  let order=engines,disabled=[],revision=0,temporary=false,changed;
  const storageKey=()=>mobile?"phone.quotaDisplay":"console.quotaDisplay";
  const enabled=()=>order.filter(key=>!disabled.includes(key));
  function read(){
    let saved;
    try{saved=JSON.parse((ios?window.bridgeQuotaDisplay:localStorage.getItem(storageKey()))||"null");}catch{return false;}
    const known=list=>Array.isArray(list)?list.filter(key=>engines.includes(key)):[];
    order=[...new Set([...known(saved?.order),...engines])];
    disabled=known(saved?.disabled);
    temporary=false;
    return true;
  }
  function init(refresh){
    changed=refresh;
    read();
    if(!ios)window.addEventListener("storage",e=>{
      if(e.key!==null&&e.key!==storageKey())return;
      // An inaccessible store must not silently enable a disabled probe.
      if(!read())return;
      reflect();changed();
    });
  }
  function save(source){
    const value=json({order,disabled}),id=++revision;
    if(source)$("quotaOrder").lastEdit=source;
    function finish(failed){
      if(id!==revision)return;
      temporary=failed;reflect();
    }
    if(ios){
      // Keep a focused retry mounted until the device confirms the write.
      reflect();changed();
      return native({action:"quotaDisplay",value}).then(()=>finish(false),()=>finish(true));
    }
    try{localStorage.setItem(storageKey(),value);temporary=false;}catch{temporary=true;}
    reflect();changed();
  }
  function summary(){
    const count=enabled().length;
    return temporary?"仅本次生效":count?"已开启 "+count+" 个引擎":"已全部关闭";
  }
  function reflect(){
    const detail=$("quotaSettings")?.querySelector("small");
    if(detail)detail.textContent=summary();
    const list=$("quotaOrder");
    if(!list||!inDialog(list))return;
    const focus=document.activeElement;
    for(const [index,key] of order.entries()){
      const item=list.querySelector('[data-harness="'+key+'"]');
      if(list.children[index]!==item)list.insertBefore(item,list.children[index]);
      item.querySelector('[role="switch"]').setAttribute("aria-checked",String(!disabled.includes(key)));
      item.querySelector(".raise").setAttribute("aria-disabled",String(!index));
      item.querySelector(".lower").setAttribute("aria-disabled",String(index===order.length-1));
    }
    // Use the dialog footer so a failed write is visible even above a
    // landscape keyboard. Return to the edited control when Retry goes away.
    let retry=$("quotaRetry");
    if(temporary&&!retry){
      retry=button("偏好未保存，点击重试","quiet",save,{keepFocus:true});
      retry.id="quotaRetry";
      $("dialogError").append(retry);
    }else if(!temporary&&retry){
      retry.remove();
      if(focus===retry)(list.lastEdit||list.querySelector(".quotaToggle")).focus();
    }
    if(list.contains(focus)){
      if(document.activeElement!==focus)focus.focus({preventScroll:true});
      if(dialogKeys)focus.scrollIntoView({block:"nearest"});
    }
  }
  function item(key){
    const row=el("div",null,"quotaOption"),name=names[key];
    row.dataset.harness=key;
    const toggle=button("","quotaToggle",()=>{
      disabled=disabled.includes(key)?disabled.filter(k=>k!==key):[...disabled,key];
      save(toggle);
    });
    toggle.setAttribute("role","switch");
    toggle.append(badge(key),el("span",name),el("i",null,"noticeSwitch"));
    function move(step){
      const up=step<0;
      const action=button("",up?"raise":"lower",()=>{
        const i=order.indexOf(key),to=i+step;
        if(!order[to])return;
        [order[i],order[to]]=[order[to],order[i]];
        save(action);
        action.scrollIntoView({block:"nearest"});
        $("quotaPosition").textContent=name+" 已移至第 "+(to+1)+" 位";
      });
      action.title=(up?"上移 ":"下移 ")+name;
      action.setAttribute("aria-label",action.title);
      action.append(icon(up?"up":"down"));
      return action;
    }
    row.append(toggle,move(-1),move(1));
    return row;
  }
  function row(back){
    const entry=settingRow("账户额度","meter",()=>{
      const top=$("dialogBody").scrollTop;
      const list=el("div",null,"quotaOptions"),position=el("span");
      list.id="quotaOrder";
      position.id="quotaPosition";position.setAttribute("role","status");
      list.append(...order.map(item));
      settingsModal("账户额度",list,position,
        el("p","用箭头调整顺序。关闭后停止查询额度，仍可正常使用引擎。"),
        el("p","圆环跟随当前任务或默认引擎。若未开启对应额度，则显示第一个已开启的引擎。"));
      parentPage(()=>{back();restoreSetting($("quotaSettings"),top);});
      reflect();
    },el("small",summary()));
    entry.id="quotaSettings";
    return entry;
  }
  return {init,enabled,row};
})();

// A ring always refers to one harness. Different plans never share a denominator.
const quota=(()=>{
  const cache=new Map(),buttons=()=>document.querySelectorAll(".quotaRing");
  // The first roster may precede the owner's defaults. Keep a generic
  // button until a task or a confirmed default identifies the account.
  const selected=()=>{
    const key=current?.engine||pages.local?.row.engine||catalog?.defaults?.harness;
    if(!key)return;
    const active=quotaDisplay.enabled();
    return active.includes(key)?key:active[0];
  };
  const allowed=()=>!mobile||catalog?.machine===true;
  // Permission rechecks also put the roster in the connecting state.
  // Only the first sync can precede an otherwise fresh quota reading.
  let confirmedCycle;
  const disconnected=()=>!online&&(confirmedCycle===cycle||!isConnecting());
  const format=n=>n>0&&n<0.01?"<0.01":n.toLocaleString("zh-CN",{maximumFractionDigits:2});
  const percent=n=>n>0&&n<1?"<1%":n<100&&n>99?">99%":Math.round(n)+"%";
  const messages={updating:"正在刷新额度…",missing:"未安装对应的 CLI",sign_in:"请先在电脑上登录",no_plan:"当前账户未提供套餐额度",unavailable:"暂时无法读取额度",offline:"暂时连不上电脑",denied:"需要整台电脑的查看权限"};
  const launchErrors={permission:"HARNESS_DENIED",bad_path:"HARNESS_BAD_PATH",wrapper:"HARNESS_WRAPPER_ONLY",
    desktop:"HARNESS_DESKTOP_ONLY",launch:"HARNESS_START_FAILED"};
  const liveErrors={timeout:"实时查询超时",missing:"未找到可用的 Codex 引擎",
    forbidden:"Codex 未允许此账户查询额度",
    unsupported:"此版本的 Codex 不支持额度查询",empty:"Codex 未返回有效额度",unavailable:"实时查询暂不可用"};
  // A five-hour limit can reset while the weekly window is still valid.
  // Suppress only the expired observations while the next read is in flight.
  function usable(data,now=Date.now()){
    if(data?.observed&&(data.observed+86400)*1000<=now)return null;
    if(data?.status!=="ok")return data;
    const windows=data.windows.filter(w=>!w.resets||w.resets*1000>now);
    if(windows.length===data.windows.length)return data;
    return windows.length||data.unlimited||Number.isFinite(data.credits)?{...data,windows}:null;
  }
  const hasReading=data=>data?.status==="ok"||data?.status==="limited";
  const recheckable=data=>data.live_error||["missing","unavailable","sign_in","no_plan"].includes(data.status);
  const lastReading=data=>hasReading(data)&&!data.stale?{...data,stale:true}:data;
  function schedule(entry,old,data,now){
    const seconds=entry.retry?5:data.retry_after||45;
    entry.until=now+seconds*1000;
    function limit(seconds,minimum=0){
      if(!seconds)return;
      const deadline=seconds*1000;
      // Retry once when a reset was crossed in transit. Repeatedly receiving
      // an expired window must not turn every roster poll into another read.
      if(deadline<=now){
        entry.crossed=true;
        if(old?.crossed)return;
      }
      entry.until=Math.min(entry.until,Math.max(now+minimum,deadline));
    }
    // A second viewer can receive a nearly expired host sample. The host
    // reports whole seconds. Allow for rounding and leave a floor for skew.
    if(data.checked)limit(data.checked+seconds+1,seconds<45?1000:5000);
    for(const w of data.windows||[])limit(w.resets);
    if(data.observed)limit(data.observed+86400);
  }
  function fetchQuota(harness,verified=false,refresh=false){
    if(!quotaDisplay.enabled().includes(harness))return;
    const old=cache.get(harness);
    if(old&&(!online||old.until===Infinity||!refresh&&old.until>Date.now()))return old.promise;
    // A fresh scope reply can arrive before the first roster. Opening
    // a cached drawer during an outage is not evidence of a usable link.
    if(!online&&!verified){
      const view={status:"offline"},promise=Promise.resolve(view);
      cache.set(harness,{view,promise,until:0});
      return promise;
    }
    const next={until:Infinity,view:usable(old?.view)};
    if(old?.view!==next.view&&harness===selected())paint(next.view);
    next.promise=rpc("quota",refresh?{harness,refresh:true}:{harness}).catch(e=>{
      next.retry=true;
      return {status:e.message==="DENIED"?"denied":connectionInterrupted(e)?"offline":"unavailable"};
    }).then(data=>{
      const now=Date.now();
      if(data.status==="offline"&&hasReading(next.view))data=lastReading(usable(next.view,now))||data;
      schedule(next,old,data,now);
      next.view=usable(data,now)||{status:"unavailable"};
      if(disconnected())next.view=lastReading(next.view);
      if(cache.get(harness)===next&&harness===selected())paint(next.view);
      return next.view;
    });
    cache.set(harness,next);
    return next.promise;
  }
  function paint(data){
    if(data?.status!=="ok")data=null;
    const limited=data?.windows?.filter(w=>Number.isFinite(w.remaining)).sort((a,b)=>a.remaining-b.remaining)[0];
    const value=limited?.remaining;
    const text=limited?limited.label+"剩余 "+percent(value):data?.unlimited?"不限量":
      Number.isFinite(data?.credits)?"余额 "+format(data.credits):"查看账户额度";
    const name=names[selected()];
    const hide=!quotaDisplay.enabled().length;
    for(const b of buttons()){
      b.hidden=hide;
      b.title=(name?name+" · ":"")+text+(data?.stale?" · 上次读取":"");
      b.setAttribute("aria-label",b.title);
      b.classList.toggle("unknown",value===undefined);
      b.classList.toggle("low",value!==undefined&&value<=10);
      b.style.setProperty("--quota",(value||0)+"%");
    }
  }
  function sync(){
    const key=selected();
    paint(allowed()?usable(cache.get(key)?.view):null);
    if(key&&online&&allowed()&&!$("modal").matches("[open].quotaPage")&&(!mobile||$("modal").matches("[open].navDrawer")))fetchQuota(key);
    // Either scope discovery or the first successful read after an outage
    // can supply the initial grant. Only fill the still-open waiting page.
    const waiting=mobile&&catalog&&document.querySelector("#modal[open].quotaPage .quotaGrant");
    if(waiting)populate(waiting.parentElement,true);
    // A desktop reader can open the cards before discovery advertises refresh.
    if(!mobile&&catalog?.quota_refresh&&$("modal").matches("[open].quotaPage"))
      for(const row of $("modal").querySelectorAll("section[data-harness]"))
        refreshState(row,cache.get(row.dataset.harness));
  }
  function render(node,data){
    const list=node.parentElement,body=$("dialogBody");
    // A retry may still be holding its previous offline view.
    if(data.status==="offline"&&list&&[...list.children].every(row=>{
      const entry=cache.get(row.dataset.harness);
      return entry?.view?.status==="offline"&&(!online||entry.until!==Infinity);
    })){
      if(list.contains(document.activeElement))list.focus({preventScroll:true});
      list.replaceChildren(el("p",messages.offline,"quotaOffline"));
      return;
    }
    // A slower card above the last one can grow after the user scrolled down.
    // Several windows may expire together, temporarily removing the
    // scrollbar. Follow the bottom only if the reader was already there.
    const atEnd=body.scrollHeight<=body.clientHeight?list.keepEnd:
      body.scrollTop>0&&body.scrollTop+body.clientHeight>=body.scrollHeight-1;
    renderCard(node,data);
    list.keepEnd=false;
    if(atEnd){
      body.scrollTop=body.scrollHeight;
      list.keepEnd=body.scrollTop===0;
    }
  }
  function renderCard(node,data){
    const head=node.querySelector("h3");
    head.querySelector("small")?.remove();
    if(data.plan)head.append(el("small",data.plan[0].toUpperCase()+data.plan.slice(1)+" 套餐"));
    // Preserve focus on the refresh control while replacing only the reading.
    while(node.childElementCount>1)node.lastElementChild.remove();
    const problem=errors[launchErrors[data.live_error]]||liveErrors[data.live_error];
    if(data.status==="limited"){
      node.append(el("p","当前套餐额度已受限"));
    }else if(data.status!=="ok"){
      node.append(el("p",problem||messages[data.status]||messages.unavailable));return;
    }
    function line(label,value,time){
      const row=el("div",null,"quotaLine");
      row.append(el("span",label),el("b",value));
      if(time)row.append(el("small",clockLabel(time,true)+" 重置"));
      node.append(row);
    }
    for(const w of data.status==="ok"?data.windows:[]){
      const value=Number.isFinite(w.remaining)?percent(w.remaining):format(w.count);
      line(w.label,"剩余 "+value,w.resets);
    }
    if(data.status==="ok"&&(data.unlimited||Number.isFinite(data.credits)))line("额度",data.unlimited?"不限量":format(data.credits));
    if(data.observed){
      node.append(el("p","来自本地记录 · "+clockLabel(data.observed,true)+(problem?" · "+problem:"")));
    }else if(!data.stale&&data.checked&&["shared","standalone"].includes(data.source)){
      const source=data.source==="shared"?"共享服务":"独立引擎";
      node.append(el("p",source+"实时查询 · "+clockLabel(data.checked,true)));
    }
    if(data.stale)node.append(el("p","上次读取的额度，暂时无法更新。"));
  }
  function open(){
    if(!quotaDisplay.enabled().length)return;
    expire();
    const list=el("div",null,"quotaList");
    list.setAttribute("aria-live","polite");
    // In WebKit, a sheet with no actions below its heading otherwise
    // offers no way to scroll through the quota windows by keyboard.
    list.tabIndex=0;
    list.setAttribute("role","region");list.setAttribute("aria-labelledby","dialogTitle");
    modal("账户额度",list);
    $("modal").classList.add("quotaPage");
    drawerParent(".quotaRing");
    if(mobile&&!catalog){
      const waiting=el("p","正在核对权限…","quotaGrant");
      list.append(waiting);
      readScope().catch(e=>{if(inDialog(waiting))waiting.textContent=failure(e);});
      return;
    }
    populate(list);
  }
  function populate(list,verified=false){
    list.replaceChildren();
    if(!allowed()){list.append(el("p",messages.denied));return;}
    if(!verified&&!online&&isConnecting()&&!cache.size){
      list.append(el("p","正在同步任务列表…","quotaOpening"));return;
    }
    for(const key of quotaDisplay.enabled()){
      const node=el("section"),head=el("h3",names[key]);
      node.dataset.harness=key;
      head.prepend(badge(key));
      const top=el("div",null,"quotaTop");
      top.append(head);
      node.append(top,el("p","正在读取…"));
      list.append(node);
      update(node,{opening:true,verified});
    }
  }
  function refreshState(node,entry){
    if(!node||!entry||!catalog?.quota_refresh)return;
    let reload=node.querySelector(".quotaRefresh");
    if(!reload){
      const key=node.dataset.harness;
      reload=button("","quotaRefresh",()=>{
        if(online&&allowed()&&inDialog(node))update(node,{refresh:true});
      });
      reload.title="刷新 "+names[key]+" 额度";
      reload.setAttribute("aria-label",reload.title);
      reload.append(icon("refresh"));
      node.querySelector(".quotaTop").append(reload);
    }
    const pending=online&&entry.until===Infinity;
    reload.setAttribute("aria-disabled",String(!online||pending));
    reload.setAttribute("aria-busy",String(pending));
  }
  function update(node,{opening=false,verified=false,refresh=false}={}){
    const id=cycle,key=node.dataset.harness,old=cache.get(key)?.view,read=fetchQuota(key,verified,refresh);
    if(!read)return;
    const entry=cache.get(key),pending=entry.view,list=node.parentElement;
    refreshState(node,entry);
    function show(){
      if(id!==cycle||cache.get(key)!==entry||!inDialog(list)||!allowed())return;
      refreshState(node,entry);
      if(list.contains(node))render(node,entry.view);
      else if(entry.view.status!=="offline"&&list.querySelector(".quotaOffline"))populate(list);
    }
    // A drawer lookup may still be in flight. Show the offline state as
    // soon as all cards are mounted, then accept any late reading in place.
    if(disconnected()&&!verified&&entry.until===Infinity)queueMicrotask(show);
    else if(old!==pending||opening&&hasReading(pending)){
      (opening?renderCard:render)(node,pending||{status:"updating"});
      // A settled cache hit has already been painted in this dialog.
      if(hasReading(pending)&&entry.until!==Infinity)return;
    }
    read.then(show);
  }
  const visibleCard=key=>document.querySelector(`#modal[open].quotaPage section[data-harness="${key}"]`);
  // Windows can expire during a slow refresh or an outage.
  function expire(){
    const now=Date.now(),offline=disconnected();
    for(const [key,entry] of cache){
      if(!offline&&entry.until!==Infinity)continue;
      refreshState(visibleCard(key),entry);
      const valid=usable(entry.view,now);
      const value=offline?lastReading(valid)||{status:"offline"}:valid;
      if(value===entry.view)continue;
      entry.view=value;
      if(key===selected())paint(entry.view);
      const row=visibleCard(key);
      if(row)render(row,value||{status:"updating"});
    }
  }
  // The visible roster already has a foreground heartbeat.
  function tick(){
    if(document.hidden||!allowed())return;
    const opening=document.querySelector("#modal[open].quotaPage .quotaOpening");
    if(opening&&!isConnecting())populate(opening.parentElement);
    expire();
    if(!online)return;
    const panel=document.querySelector("#modal[open].quotaPage"),key=selected();
    if(panel){
      const offline=panel.querySelector(".quotaOffline");
      if(offline&&[...cache.values()].every(entry=>entry.until<=Date.now()))populate(offline.parentElement);
      for(const node of panel.querySelectorAll("section[data-harness]")){
        const entry=cache.get(node.dataset.harness);
        if(!entry||entry.until<=Date.now())update(node);
      }
    }else if(key&&(!mobile||$("modal").matches("[open].navDrawer")))fetchQuota(key);
  }
  function reconnect(){
    confirmedCycle=cycle;
    // An old read can report a network failure after the roster reconnects.
    // A replacement request or device change already retired its cache entry.
    for(const [key,entry] of cache)entry.promise.then(()=>{
      if(!online||cache.get(key)!==entry)return;
      refreshState(visibleCard(key),entry);
      if(!entry.view?.stale&&entry.view?.status!=="offline")return;
      entry.until=0;
      tick();
    });
    // Restore the cards immediately, reusing any outstanding requests.
    const offline=document.querySelector("#modal[open].quotaPage .quotaOffline");
    if(offline&&allowed()){
      for(const entry of cache.values())if(entry.until!==Infinity)entry.until=0;
      populate(offline.parentElement);
    }
  }
  function preferencesChanged(){
    // Retire in-flight reads too. Their completions check cache identity.
    const active=quotaDisplay.enabled();
    for(const key of cache.keys())if(!active.includes(key))cache.delete(key);
    const list=document.querySelector("#modal[open].quotaPage .quotaList");
    // Another tab can reorder or retire the focused card. Never move
    // keyboard activation to a different engine at the same position.
    if(!active.length&&(list||document.activeElement.matches(".quotaRing"))){
      if(list)dismiss();
      const target=$("modal").matches("[open].navDrawer")?$("disconnect"):sidebar?$("settings"):$("switcher");
      target.focus({preventScroll:true});
    }else if(list&&(!mobile||catalog)){
      const row=document.activeElement.closest(".quotaList section");
      populate(list);
      if(row){
        const retry=visibleCard(row.dataset.harness)?.querySelector(".quotaRefresh");
        (retry||list).focus({preventScroll:true});
        if(retry&&dialogKeys)retry.scrollIntoView({block:"nearest"});
      }
    }
    sync();
  }
  function init(){
    quotaDisplay.init(preferencesChanged);
    for(const b of buttons())b.onclick=open;
    paint(null);
    $("modal").addEventListener("click",event=>{
      const box=$("modal");
      if(event.target!==box||!box.classList.contains("quotaPage"))return;
      const r=box.getBoundingClientRect();
      if(event.clientX<r.left||event.clientX>r.right||event.clientY<r.top||event.clientY>r.bottom)dismiss();
    });
  }
  function recheckInstallations(installed,previous){
    // A read begun before detection may finish afterwards. Only retire
    // that exact failed read, without overlapping it or dropping a good one.
    for(const [key,entry] of cache){
      // An explicit owner scan covers all failed reads. An ordinary catalog
      // only invalidates a failure for a CLI that has just become available.
      if(installed&&!installed[key]?.selected)continue;
      entry.promise.then(data=>{
        if(cache.get(key)!==entry||!recheckable(data))return;
        // A missing quota probe may be the only observation of an uninstall
        // between two otherwise identical catalogs.
        if(installed&&(!previous?.[key]||previous[key].selected)&&
           data.status!=="missing"&&data.live_error!=="missing")return;
        cache.delete(key);
        const row=visibleCard(key);
        if(row&&allowed())update(row);
        else if(key===selected())sync();
      });
    }
  }
  return {init,sync,tick,reconnect,recheckInstallations,reset:()=>{cache.clear();paint(null);}};
})();
