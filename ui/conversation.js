"use strict";
// Guide: docs/components/clients.md. Shared, read-only conversation rendering.
// The controller owns session selection, stream cursors, permissions and all engine writes.
// A single library cursor for both the task lists and the read-only child
// viewer. Rebuild a moving boundary once. Never replay a write or mix filters.
function directoryPage(args){
  // The desktop sidebar can request its first page before the catalog.
  const defer=catalog?.defer_acp||!mobile&&about?.defer_acp;
  return rpc("library",defer?{...args,defer_acp:true}:args);
}
async function libraryRange(filter,active,depth,previous=null,rebuild=true){
  const rows=new Map(previous?.items.map(r=>[r.session,r]));
  let cursor=previous?.next??0,total=previous?.total,names=previous?.names_revision,page;
  let revision=previous?.items_revision,mixed=false;
  do{
    // The root index survives task selection. Descendant pages belong
    // to the selected conversation and can release its browser slot.
    const args={...filter,offset:cursor};
    page=await (filter.parent?rpc("library",args,viewSignal()):directoryPage(args));
    if(!active())return;
    if(cursor&&(page.total!==total||names!=null&&page.names_revision!==names||page.items.some(r=>rows.has(r.session)))){
      if(!rebuild)throw Error("会话列表正在变化，请重新加载。");
      return libraryRange(filter,active,Math.max(depth,cursor+page.items.length),null,false);
    }
    // A reply can reorder the first page without changing its membership.
    // Allow scrolling during streaming, but let the next poll refresh the range.
    if(cursor&&revision!==page.items_revision)mixed=true;
    revision=page.items_revision;
    total=page.total;names=page.names_revision;
    for(const r of page.items)rows.set(r.session,r);
    if(page.next==null||page.next<=cursor)break;
    cursor=page.next;
  }while(cursor<depth);
  return {...page,items:[...rows.values()],mixed};
}
function replaceTaskRows(list,nodes,priorAnchor){
  const focused=document.activeElement;
  const owned=list.contains(focused),more=owned&&focused.matches(".more");
  // Removing a focused row may empty the scroll viewport during blur.
  // Record its visual offset before replacement, never after focus is lost.
  const pane=owned?list.closest("#sessionPane,#dialogBody,#agentRows"):null;
  const rect=pane&&focused.getBoundingClientRect(),top=rect?.top||0;
  const viewport=pane?.getBoundingClientRect();
  const tools=pane?.querySelector(".drawerTools")?.getBoundingClientRect();
  const inView=!viewport||rect.bottom>Math.max(viewport.top,tools?.bottom||0)&&top<viewport.bottom;
  // After scrolling away from the focused task, keep the central visible
  // row in place. At the top, allow new pins to appear normally.
  const anchor=!inView&&pane.scrollTop>0?
    priorAnchor||readingAnchor(pane.querySelectorAll(".entry,.agentRow"),pane,true):null;
  const key=n=>n.dataset.thread||n.dataset.session;
  const seen=more?new Set([...list.querySelectorAll("[data-session]")].map(key)):null;
  updateRows(list,nodes);
  if(!owned)return;
  function restorePosition(next){
    // The other list may gain a row later in this same render.
    if(pane)queueMicrotask(()=>{
      if(document.activeElement!==next||!pane.contains(next))return;
      if(!inView){anchor?.();return;}
      const row=next.getBoundingClientRect();
      if(pane.scrollTop||row.bottom>viewport.bottom)pane.scrollTop+=row.top-top;
    });
  }
  if(more){
    // An activity poll can repaint the same page after the user scrolled
    // away. Keep their reading position even if a page is still in flight.
    if(nodes.includes(focused))return restorePosition(focused);
    // Only carry keyboard focus forward if it stayed on the load button.
    const entries=nodes.filter(n=>n.dataset.session);
    // Follow the largest surviving group, not an isolated row that may
    // have jumped to either end when another client updated its title.
    let run=0,longest=0,boundary=0;
    entries.forEach((row,i)=>{
      run=seen.has(key(row))?run+1:0;
      if(run&&run>=longest){longest=run;boundary=i+1;}
    });
    const next=entries[boundary]||list.querySelector(".more")||entries.at(-1);
    next?.focus({preventScroll:true});
    if(inView)next?.scrollIntoView({block:"nearest"});
    else if(next)restorePosition(next);
  }else if(focused.dataset.session){
    const thread=focused.dataset.thread;
    function restore(rows){
      const next=rows.find(n=>n.dataset.session===focused.dataset.session)||
        thread&&rows.find(n=>n.dataset.thread===thread);
      if(!next)return;
      next.focus({preventScroll:true});
      restorePosition(next);
      return true;
    }
    // A running thread can move between history and live tasks in one render.
    // Wait for both lists without taking focus from a newly selected control.
    if(!restore(nodes)&&thread&&pane)queueMicrotask(()=>{
      if(document.activeElement!==document.body||!pane.isConnected)return;
      if(restore([...pane.querySelectorAll(".entry[data-session]")]))return;
      // Pinning can evict a history row. Unpinning can evict a live-list
      // row. Both return through the same history pagination button.
      const boundary=list.querySelector(".more")||pane.querySelector(".historyPanel .more");
      if(boundary?.pageOffset==null)return;
      boundary.focus({preventScroll:true});
      if(inView)boundary.scrollIntoView({block:"nearest"});
      else anchor?.();
    });
  }
}
let childPoll=0,childPage,childLookup;
function retireChildReads(){
  // Reissue an interrupted directory read on return, without reloading
  // an already verified empty directory on every tab switch.
  if(childLookup||childReading?.branchRequest)childPoll=0;
}
function openAgents(){
  if(!childPage?.total||!catalog?.workspace||$("agents").open)return;
  $("agentToggle").setAttribute("aria-expanded","true");
  presentDialog($("agents"));
  subagents();
}
function closeAgents(){
  $("agents").close();
  $("agentToggle").setAttribute("aria-expanded","false");
}
function clearChildren(){
  childPoll=0;childPage=null;
  if($("agentDialog").open){
    if($("modal").open)dismiss();
    closeChild();
  }
  closeAgents();
  agentSummary($("agentToggle"));
  $("agentsTitle").textContent="子 Agent";
  $("agentRows").replaceChildren();$("agentsError").textContent="";
  syncChildLinks();
}
function selectedChild(){
  // A spawn link opens the reader without opening the header list. Keep
  // its row in scope while reading and after Back returns focus to the tool.
  const focus=document.activeElement;
  return rootReader()?.row.session||$("agentRows").querySelector(".agentRow:focus")?.dataset.session||
    linkedChild(focus?.dataset.agentRef||focus?.toolEvent?.agent_ref,current?.session)?.session;
}
async function agentRange(parent,active,depth,previous,extend,selection){
  const page=await libraryRange({parent},active,depth,extend?previous:null);
  if(!page||!active())return;
  // A newly updated child can push the selected row past the page boundary.
  // Look one page further only if this refresh displaced a known row.
  const selected=selection();
  if(selected&&page.next!=null&&previous?.items.some(r=>r.session===selected)&&
     !page.items.some(r=>r.session===selected))return libraryRange({parent},active,0,page);
  return page;
}
// The desktop aborts the old fetch. A phone may still deliver its reply.
// Resume only the interrupted page and only after the foreground roster.
function resumeChildPage(reader){
  if(reader?.loading&&reader.loading.observation!==observationRevision&&online&&!awaitingRoster())reader.load();
}
async function subagents(extend=false){
  const ref=current?.thread_ref,id=version,panel=$("agents"),previous=childPage;
  if(document.hidden||!ref||!catalog?.workspace||current.engine!=="codex")return;
  resumeChildPage(childReading);
  if(extend?previous?.next==null:childPoll>Date.now())return;
  childPoll=Date.now()+16000;
  const scope=grantKey(catalog),observation=observationRevision;
  const active=()=>id===version&&current?.thread_ref===ref&&catalog?.workspace&&childPage===previous&&
    scope===grantKey(catalog)&&observation===observationRevision;
  childLookup=active;
  try{
    const depth=panel.open||selectedChild()?previous?.items.length:0;
    const page=await agentRange(ref,active,depth,previous,extend,selectedChild);
    if(!page||!active())return;
    $("agentsError").textContent="";
    // A covered reader may have skipped the last confirmed change.
    if(json(page)===json(previous))return childReading?.refresh();
    if(!page.total){
      clearChildren();childPoll=Date.now()+16000;return;
    }
    childPage=page;
    agentSummary($("agentToggle"),page);
    $("agentsTitle").textContent="子 Agent · "+page.total;
    // A scrolled list may have no focused row, especially behind a reader.
    const list=$("agentRows"),selected=selectedChild();
    const preserve=panel.open&&!list.contains(document.activeElement)&&(selected||list.scrollTop);
    const restore=preserve&&readingAnchor(
      selected?[...list.children].filter(n=>n.dataset.session===selected):list.children,list);
    agentRows(list,page,childView,()=>subagents(true));
    if(restore)restore();
    syncChildLinks();
    return childReading?.refresh();
  }catch(err){
    if(!active())return;
    if(err.message==="DENIED")clearChildren();
    else if(panel.open)$("agentsError").textContent=failure(err);
  }finally{if(childLookup===active)childLookup=null;}
}
function agentSummary(trigger,page){
  trigger.hidden=!page?.total;
  if(trigger.hidden){
    trigger.removeAttribute("title");trigger.removeAttribute("aria-label");
    trigger.querySelector("b").textContent="";
    trigger.querySelector(".taskSpinner")?.remove();
    return;
  }
  const running=page.agent_running||0;
  syncPlainText(trigger.querySelector("b"),String(page.total));
  const title=page.total+" 个子 Agent"+(running?"，"+running+" 个正在执行":"");
  if(trigger.title!==title){
    trigger.title=title;
    trigger.setAttribute("aria-label",title);
  }
  taskActivity(trigger,{state:running?"active":"idle"});
}
const agentName=row=>visibleTaskName(row.title.replace(/^子 Agent · /,""));
// Malformed ancestry can point back to a live binding through its log row.
function alreadyReading(row,reader){
  const same=r=>r&&(r.session===row.session||r.thread_ref&&r.thread_ref===row.thread_ref);
  for(let level=reader;level;level=level.up)if(same(level.row))return true;
  return !!same(current);
}
// A completed page can put a new task under the second tap of a double tap.
function pageButton(label,load,wide=false){
  return button(label,wide?"more quiet wide":"more quiet",()=>{
    ++sheetPage;
    return load();
  },{keepFocus:true});
}
// Names are relative to the currently loaded siblings. Reuse the public
// session hint and the title split used in the main list, never a row index.
function agentLabels(items){
  const codes=new Map(),cuts=titleBreaks(items.map(agentName));
  for(const peers of duplicates(items,agentName))sessionMarkers(peers,codes);
  return row=>{
    const name=agentName(row),code=codes.get(row.session);
    return code?{text:name+" "+code,cut:name.length,code}:{text:name,cut:cuts.get(name)};
  };
}
function agentRows(list,page,choose,more){
  const labels=agentLabels(page.items);
  // A sibling's progress may arrive between pointerdown and pointerup.
  const prior=new Map(Array.from(list.querySelectorAll(".agentRow"),n=>[n.dataset.session,n]));
  const nodes=page.items.map(r=>{
    const old=prior.get(r.session);
    const open=old&&old.task.thread_ref===r.thread_ref&&old.task.engine===r.engine?
      old:button("","agentRow",()=>choose(open.task));
    if(open!==old)open.dataset.session=r.session;
    open.task=r;
    const disabled=!!alreadyReading(r,list===$("agentRows")?null:childReading);
    const {text,cut,code}=labels(r);
    const state=({running:"运行中",completed:"已完成",stopped:"已停止"})[r.agent_status];
    const label=json([text,cut,!!code,r.agent_status,disabled,online]);
    const time=json([r.updated,displayedDay,displayedZone]);
    if(open.taskLabel===label&&open.taskTime===time)return open;
    open.taskTime=time;
    open.title=["子 Agent · "+text,clockLabel(r.updated,true)].filter(Boolean).join(" · ");
    // A running row shows time only in its tooltip. Preserve its spinner.
    if(open.taskLabel===label&&(state||disabled))return open;
    open.taskLabel=label;
    open.replaceChildren();
    open.disabled=disabled;
    const name=el("span",null,code?"agentCode":"");
    syncTaskTitle(name,text,cut);
    if(disabled){
      open.append(name,el("small","上级记录"));
      return open;
    }
    if(r.agent_status==="running")taskActivity(open,{state:"active"});
    else open.append(icon(r.agent_status==="completed"?"check":"fork"));
    open.append(name,state?el("small",state):exactTime(r.updated),icon("chevron"));
    return open;
  });
  if(page.next!=null)nodes.push(pageButton("查看更多",more));
  replaceTaskRows(list,nodes);
}
// The tool only hints at an opaque reference. Resolve it against the currently
// authorized direct children, never a guessed title, native ID or tool text.
function linkedChild(ref,session){
  if(!catalog?.workspace||!ref||!session)return;
  const page=session===current?.session?childPage:session===childReading?.row.session?childReading.page:null;
  const rows=page?.items.filter(r=>r.thread_ref===ref);
  if(rows?.length===1&&!alreadyReading(rows[0],page===childPage?null:childReading))return rows[0];
}
function childLink(event,thread,parent,source){
  if(!event.agent_ref||!catalog?.workspace)return;
  // Refresh the tool in place while its child reader has the focus.
  const prior=parent?.querySelector(":scope > [data-agent-ref]");
  if(prior?.dataset.agentRef===event.agent_ref&&prior.dataset.parentSession===thread.session)return prior;
  const link=button("查看子 Agent","quiet",()=>{
    const row=linkedChild(event.agent_ref,thread.session);
    if(!row||!link.isConnected||thread.session!==(childReading?.row.session||current?.session))return;
    if($("modal").open)dismiss();
    childView(row,undefined,source||link);
  });
  link.dataset.agentRef=event.agent_ref;
  link.dataset.parentSession=thread.session;
  link.hidden=!linkedChild(event.agent_ref,thread.session);
  return link;
}
function syncChildLinks(){
  for(const link of document.querySelectorAll("[data-agent-ref]"))
    link.hidden=!linkedChild(link.dataset.agentRef,link.dataset.parentSession);
}
// A reader never changes the main session. Its parent stays mounted so that
// the original tool disclosures, pagination and image observers survive Back.
function childTitle(reader){
  const siblings=reader.up?.page||childPage;
  const {text,cut,code}=agentLabels(siblings?.items||[])(reader.row);
  $("agentTitle").classList.toggle("agentCode",!!code);
  $("agentTitle").title="子 Agent · "+text;
  syncTaskTitle($("agentTitle"),text,cut);
}
function childHeader(reader){
  for(const tip of $("agentDialog").querySelectorAll(".toast"))tip.remove();
  $("agentDialog").classList.remove("readingBranch");
  $("agentDialog").dataset.session=reader.row.session;
  childTitle(reader);
  $("agentBack").hidden=!reader.up;
  $("agentError").textContent="";
  agentSummary($("agentBranch"),reader.page);
  syncChildLinks();
}
// A nested reader polls only its own row. Keep that observation for Back,
// without replacing the whole branch's count with a filtered query's count.
function rememberChild(parent,next){
  const page=parent.page,prior=page?.items.find(item=>sameCodexLog(item,next));
  if(!prior||json(prior)===json(next))return;
  const items=page.items.map(item=>item===prior?next:item);
  // Direct children use the library's default newest-first order.
  items.sort((a,b)=>b.updated-a.updated||a.session.localeCompare(b.session));
  const delta=Number(next.agent_status==="running")-Number(prior.agent_status==="running");
  parent.page={...page,items,agent_running:Math.max(0,(page.agent_running||0)+delta)};
}
// Only the foreground reader checks its direct children. Keep the depth
// already viewed, and expire a pending request with its list or grant.
async function readBranch(reader,list,extend=false){
  const previous=reader.page,grant=grantKey(catalog),observation=observationRevision;
  const request=reader.branchRequest={observation};
  // The list can open while its header count is already being refreshed.
  const panel=()=>list||($("modal").open?$("dialogBody").firstElementChild:null);
  if(!previous)$("agentDialog").classList.add("readingBranch");
  const active=()=>reader===childReading&&reader.branchRequest===request&&reader.page===previous&&
    catalog?.workspace&&grant===grantKey(catalog)&&observation===observationRevision&&(!list||inDialog(list));
  try{
    const page=await agentRange(reader.row.thread_ref,active,extend?0:previous?.items.length,previous,extend,
      ()=>panel()?.querySelector(".agentRow:focus")?.dataset.session);
    if(!page||!active())return;
    reader.page=page;
    reader.branchPoll=childPoll;
    reader.retryBranch=false;
    agentSummary($("agentBranch"),page);
    syncChildLinks();
    panel()?.renderBranch?.(page);
  }catch(e){
    if(!active())return;
    if(e.message==="DENIED"){clearChildren();if(mobile)await recheckGrant();}
    else if(list)throw e;
    else if(previous?.total&&connectionInterrupted(e)){
      // The prior branch is still readable. Refresh it in place when
      // opened, or on the next foreground check of this child.
      reader.retryBranch="refresh";
    }else{
      const trigger=$("agentBranch");
      reader.retryBranch="retry";
      trigger.hidden=false;
      trigger.title="子 Agent 列表读取失败，点击重试";
      trigger.setAttribute("aria-label",trigger.title);
      trigger.querySelector("b").textContent="重试";
    }
  }finally{
    if(reader.branchRequest===request){
      reader.branchRequest=null;
      if(reader===childReading)$("agentDialog").classList.remove("readingBranch");
    }
  }
}
function childList(selected,top){
  const reader=childReading,list=el("div");
  if(reader?.retryBranch==="retry"){
    reader.retryBranch=false;
    $("agentBranch").querySelector("b").textContent="读取中";
    readBranch(reader);return;
  }
  if(!reader?.page?.total||!catalog?.workspace)return;
  sessionModal("子 Agent · "+reader.page.total,list);
  const choose=row=>{
    const top=$("dialogBody").scrollTop;
    dismiss();childView(row,top);
  };
  const more=()=>readBranch(reader,list,true);
  list.refreshBranch=async()=>{
    if(reader.branchRequest)return;
    try{await readBranch(reader,list);}
    catch(e){if(inDialog(list))$("dialogError").textContent=failure(e);}
  };
  agentRows(list,reader.page,choose,more);
  // Back restores the just-observed leaf. Its normal foreground poll
  // handles outstanding work without immediately rereading the parent.
  if(reader.retryBranch&&!selected)list.refreshBranch();
  if(selected){
    $("dialogBody").scrollTop=top;
    const source=[...list.children].find(n=>n.dataset.session===selected);
    source?.focus({preventScroll:true});
    source?.scrollIntoView({block:"nearest"});
  }
  list.renderBranch=page=>{
    if(!page.total){dismiss();return;}
    $("dialogTitle").textContent="子 Agent · "+page.total;
    $("dialogError").textContent="";
    const focused=list.querySelector(".agentRow:focus"),body=$("dialogBody");
    const restore=!list.contains(document.activeElement)&&body.scrollTop&&readingAnchor(list.children,body,true);
    agentRows(list,page,choose,more);
    if(restore)restore();
    if(focused&&!focused.isConnected)(list.querySelector(".more")||$("close")).focus();
  };
}
// The opener may have moved into a folded group or offscreen during a
// resize. Keep the reader's stored anchor in sync with the visible tool.
function restoreChildTool(source,view,reader){
  const group=source.closest(".steps");
  if(group)group.open=true;
  source.focus({preventScroll:true});
  source.scrollIntoView({block:"nearest"});
  rememberReading(view,reader,atTail(view));
}
function backChild(){
  const child=childReading,parent=child?.up;
  if(!parent)return closeChild();
  messageActions.stop();
  const scroll=$("agentMessages");
  child.frame.remove();
  childReading=parent;
  parent.frame.hidden=false;
  childHeader(parent);
  scroll.onscroll=parent.onscroll;
  scroll.scrollTop=parent.top;
  reflowReader(scroll,parent);
  if(child.source&&scroll.contains(child.source))restoreChildTool(child.source,scroll,parent);
  else parent.focus?.focus({preventScroll:true});
  if(parent.pending)parent.load();
  else resumeChildPage(parent);
  if(child.listTop!=null)childList(child.row.session,child.listTop);
}
function rootReader(){
  let origin=childReading;
  while(origin?.up)origin=origin.up;
  return origin;
}
function closeChild(){
  messageActions.stop();
  const dialog=$("agentDialog");
  closeReaderDialog(dialog);
  $("agentError").textContent="";
  $("agentTitle").textContent=$("agentTitle").title="";
  agentSummary($("agentBranch"));
  const origin=rootReader();
  childReading=null;
  $("agentMessages").onscroll=null;
  $("agentMessages").replaceChildren();
  // The list may have been refreshed or resized while the child was open.
  if(childPage&&$("agents").open){
    const list=$("agentRows");
    const source=[...list.children].find(n=>n.dataset.session===origin?.row.session)||
      list.querySelector(".more")||$("agentsClose");
    source.focus({preventScroll:true});
    source.scrollIntoView({block:"nearest"});
  }else if(childPage&&origin?.source?.isConnected&&
           (origin.source.toolEvent?.agent_ref||origin.source.dataset.agentRef)===origin.row.thread_ref){
    // A live tool can be grouped while the reader owns focus. The browser
    // cannot restore a button inside a closed disclosure on dialog.close().
    // A child no longer in the authorized pages leaves only its tool summary.
    const source=origin.source.hidden?origin.source.closest(".record")?.firstElementChild||$("agentToggle"):origin.source;
    restoreChildTool(source,$("scroll"),pages);
    $("latest").hidden=pages.following;
  }
  delete dialog.dataset.session;
}
function childView(row,listTop,source){
  if(alreadyReading(row,childReading))return;
  messageActions.stop();
  const dialog=$("agentDialog"),scroll=$("agentMessages"),id=version;
  const body=el("div"),older=el("div"),more=button("加载中…","quiet earlier",load,{keepFocus:true});
  const up=childReading,frame=el("div"),keyboard=document.activeElement.matches(":focus-visible");
  if(up){
    up.focus=source||document.activeElement;
    rememberReading(scroll,up,atTail(scroll));
    up.frame.hidden=true;
  }
  const position=childReading={row,frame,up,listTop,source,load,refresh,top:0,following:true};
  const active=()=>id===version&&dialog.open&&childReading===position&&catalog?.workspace;
  // A loaded page may consist entirely of tools now grouped in the live body.
  let cursor,tail,refreshError,paged=false,refreshing=false,failed=false;
  // The current tail is a local jump. A gap instead needs an explicit
  // choice to replace the pages being read. Neither should move the reader.
  const jumpSlot=el("div",null,"latestAnchor");
  const latest=position.latest=button("回到最新","border childLatest",()=>{
    if(position.gap){
      if(!online)throw Error("OFFLINE");
      return refresh(true);
    }
    scroll.tabIndex=-1;scroll.focus({preventScroll:true});
    scroll.scrollTop=scroll.scrollHeight;
    rememberReading(scroll,position,true);
  },{keepFocus:true});
  latest.prepend(icon("down"));jumpSlot.append(latest);
  function gap(value){
    position.gap=value;
    jumpSlot.classList.toggle("latestGap",value);
    const label=value?"查看最新记录":"回到最新";
    latest.lastChild.data=label;
    latest.setAttribute("aria-label",label);
    latest.hidden=!value;
  }
  gap(false);
  childHeader(position);
  frame.append(more,older,body,jumpSlot);scroll.append(frame);
  if(!dialog.open)presentDialog(dialog);
  else $("agentBack").focus({preventScroll:true});
  if(keyboard){
    scroll.tabIndex=-1;
    scroll.focus({preventScroll:true});
  }
  scroll.onscroll=position.onscroll=()=>{
    if(reflowing(scroll,position))return;
    const up=scroll.scrollTop<position.top;
    rememberReading(scroll,position,atTail(scroll));
    if(up&&position.top<90&&cursor!=null&&!failed&&document.activeElement!==more)load();
  };
  // Use the parent's ordinary list poll. A nested reader only needs its own
  // entry from its immediate parent, never the transcripts of hidden layers.
  async function refresh(jump=false){
    if(!tail||!jump&&position.loading||refreshing||!active())return;
    const index=childPage,grant=grantKey(catalog),observation=observationRevision;
    const valid=()=>active()&&index===childPage&&observation===observationRevision&&grant===grantKey(catalog);
    const foreground=()=>valid()&&online&&!document.hidden&&!document.querySelector("dialog[open]:not(#agents,#agentDialog,#modal)");
    const visible=()=>foreground()&&!$("modal").open&&(jump||!position.loading);
    if(!foreground())return;
    const origin=rootReader().row;
    const root=index?.items.find(item=>sameCodexLog(item,origin));
    if(!root?.actions?.includes("transcript"))return;
    if($("modal").open)return $("dialogBody").firstElementChild?.refreshBranch?.();
    // A child can finish without changing its parent's transcript. Keep
    // checking its status on the same poll without blocking a manual jump.
    const due=()=>row.thread_ref&&position.branchRequest?.observation!==observationRevision&&
      (position.retryBranch==="refresh"||!position.retryBranch&&
        (!position.page||position.page.agent_running&&position.branchPoll!==childPoll));
    if(!jump&&position.gap)return due()?readBranch(position):undefined;
    refreshing=true;
    try{
      const next=up?(await rpc("library",{parent:up.row.thread_ref,query:row.session})).items
        .find(item=>sameCodexLog(item,row)):root;
      if(!visible()||!next?.actions?.includes("transcript"))return;
      if(up)rememberChild(up,next);
      if(next.title!==row.title)row=position.row={...row,title:next.title};
      childTitle(position);
      if(!jump&&next.updated===row.updated&&next.agent_status===row.agent_status){
        // A recovered parent lookup can confirm the current row without
        // another transcript. Leave any later copy or action error alone.
        refreshError?.remove();
        if(due())await readBranch(position);
        return;
      }
      const page=await readingPage(row);
      if(!visible())return;
      refreshError?.remove();
      const events=page.events;
      const selection=getSelection();
      const follow=jump||atTail(scroll)&&!frame.contains(document.activeElement)&&
        (selection.isCollapsed||!scroll.contains(selection.anchorNode));
      const offset=tail.length?tail.findIndex(e=>e.position===events[0]?.position):0;
      const overlap=offset>=0&&continuesPage(tail,offset,events);
      // Never stitch a gap or replace a page being read without a choice.
      if(!overlap&&!jump&&(!follow||paged)){
        gap(true);return;
      }
      const anchor=!follow&&transcriptAnchor(body,scroll),interaction=readingInteraction(body);
      if(!overlap||jump){
        // Only a successful jump retires in-flight history for the old page.
        position.loading=null;failed=false;
        more.removeAttribute("aria-disabled");more.textContent="加载更早的消息";
        older.replaceChildren();position.rows=null;paged=false;
      }else if(offset&&(!follow||paged)){
        paged=true;
        const moved=tail.slice(0,offset).map(e=>({...e,pageEnd:page.before}));
        appendRows(messageNodes(moved,{},{thread:row,container:body,prior:position.rows}),older);
      }
      if(!paged){cursor=page.before;more.hidden=cursor==null;}
      const spawned=events.some(e=>e.agent_ref&&!tail.some(old=>old.agent_ref===e.agent_ref)&&
        !position.page?.items.some(child=>child.thread_ref===e.agent_ref));
      row=position.row=next;tail=events;
      updateRows(body,messageNodes(events,page,{thread:row,container:body,reader:position}));
      joinActivity(older.lastElementChild,body.firstElementChild);
      if(!events.length&&!older.childElementCount&&more.hidden)body.append(el("p","暂未收到子任务输出","center"));
      interaction?.();
      if(jump){scroll.tabIndex=-1;scroll.focus({preventScroll:true});gap(false);}
      if(follow)scroll.scrollTop=scroll.scrollHeight;
      else anchor?.();
      rememberReading(scroll,position,follow);
      if(spawned||due())await readBranch(position);
    }catch(e){
      if(!valid())return;
      if(e.message==="DENIED"){clearChildren();if(mobile)await recheckGrant();}
      else if(visible()){
        refreshError=document.createTextNode(failure(e));
        $("agentError").replaceChildren(refreshError);
      }
    }finally{refreshing=false;}
  }
  async function load(){
    if(position.loading?.observation===observationRevision||!active())return;
    const request=position.loading={observation:observationRevision};
    const currentPage=()=>position.loading===request&&request.observation===observationRevision;
    more.setAttribute("aria-disabled","true");failed=false;
    try{
      const page=position.pending??await readingPage(row,cursor);
      if(!currentPage())return;
      position.pending=null;
      if(!active()){
        // Measure the prepended page only when its reader owns the viewport.
        if(id===version&&frame.isConnected&&catalog?.workspace)position.pending=page;
        return;
      }
      if(cursor!=null&&page.before===cursor)throw Error("BAD_CURSOR");
      const height=scroll.scrollHeight,y=scroll.scrollTop;
      const first=cursor==null;
      if(first)tail=page.events;
      const events=first?tail:page.events.map(e=>({...e,pageEnd:cursor}));
      const rows=messageNodes(events,page,{thread:row,container:body,reader:first?position:null});
      const keyboard=pagingFocus(more,scroll);
      if(first)body.replaceChildren(...rows);
      else{paged=true;prependRows(rows,older,body);}
      cursor=page.before;
      more.hidden=cursor==null;more.textContent="加载更早的消息";
      if(first&&!rows.length&&more.hidden)body.append(el("p","暂未收到子任务输出","center"));
      scroll.scrollTop=first?scroll.scrollHeight:y+scroll.scrollHeight-height;
      if(keyboard)focusRecord(rows.at(-1));
      rememberReading(scroll,position,first||atTail(scroll));
      if(first&&row.thread_ref)readBranch(position);
    }catch(e){
      if(!currentPage()||id!==version||!frame.isConnected)return;
      if(e.message==="DENIED"){clearChildren();if(mobile)await recheckGrant();return;}
      failed=true;more.textContent=failure(e)+" · 重试";
    }finally{
      if(currentPage()){
        position.loading=null;more.removeAttribute("aria-disabled");
      }
    }
  }
  load();
}

const executing=r=>["active","busy"].includes(r.state)&&!taskOffline(r);
// An idle managed binding holds a reusable thread ID, not a running engine.
const idleTask=r=>r?.state==="idle"&&r.engine==="codex"&&r.session.startsWith("task-")&&!!r.thread_ref;
function taskDot(button,key){
  const dot=button.querySelector(".taskUnread");
  if(!taskReplies.unread(key)||button.querySelector(".taskSpinner")){dot?.remove();return;}
  if(dot)return;
  const mark=el("i",null,"taskUnread");
  mark.setAttribute("role","img");
  mark.title="有未读回复";mark.setAttribute("aria-label",mark.title);
  button.append(mark);
}
function taskActivity(button,r){
  const running=online&&(executing(r)||r.desktop_running);
  // A project and collision code can use the entire subtitle. Keep the
  // pending count in the same fixed slot as the running indicator.
  const pending=online&&r.pending_count&&!taskOffline(r)?r.pending_count:0;
  const indicator=button.querySelector(".taskSpinner");
  if(!running&&!pending){
    indicator?.remove();
    if(r.session)taskDot(button,threadKey(r));
    return;
  }
  button.querySelector(".taskUnread")?.remove();
  const title=pending?(running?"正在执行 · ":"")+pending+" 项待处理":r.desktop_running?"Codex 正在执行 · 仅观察到本地记录":"正在执行";
  if(indicator?.title===title)return;
  const ring=indicator||el("i",null,"taskSpinner");
  ring.setAttribute("role","img");
  ring.setAttribute("aria-label",pending?title:"正在执行");
  ring.title=title;
  ring.classList.toggle("taskPending",!!pending);
  ring.classList.toggle("pendingActive",!!pending&&!!running);
  ring.textContent=pending>9?"9+":pending||"";
  if(!indicator)button.append(ring);
}
const folderName=path=>path?.split(/[\\/]/).filter(Boolean).pop()||path;
// Expand duplicate directory names only as far as needed. Count reversed
// path components once per project list, independently of task count.
function projectLabels(paths){
  const tree=new Map(),labels=new Map();
  for(const path of paths){
    let branch=tree;
    const suffix=[];
    for(const name of path.split(/[\\/]/).filter(Boolean).reverse()){
      if(!branch.has(name))branch.set(name,{count:0,children:new Map()});
      const node=branch.get(name);
      node.count++;suffix.push([name,node]);branch=node.children;
    }
    labels.set(path,suffix);
  }
  for(const [path,suffix] of labels){
    const parts=[];
    for(const [name,node] of suffix){
      parts.push(name);
      if(node.count===1)break;
    }
    labels.set(path,parts.reverse().join(path.includes("\\")?"\\":"/")||path);
  }
  return labels;
}
const namesByThread=new Map();
const unnamedTask="未命名任务";
// A watch can beat the list preview, and older hosts don't supply one.
// Match Timeline::append and files::title_preview, counting Unicode scalars.
function promptPreview(events,task){
  for(const {role,kind,text} of events){
    if(role!=="user"&&(task.managed||role!=="peer"))continue;
    if(kind&&kind!=="text"||typeof text!=="string")continue;
    let label=text.replace(/^\p{White_Space}+/u,"");
    if(label.startsWith("附件 "))label=label.split("\n",1)[0];
    label=label.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g,"").match(/^.{0,4096}/su)[0];
    const words=label.match(/\P{White_Space}+/gu);
    if(words)return Array.from(words.join(" ")).slice(0,44).join("");
  }
}
function knownTaskTitle(r){
  const log=namesByThread.get(threadKey(r));
  return r.title||(!log?.untitled&&log?.title)||r.message_preview||previews.get(r.session);
}
function taskTitle(r){return knownTaskTitle(r)||unnamedTask;}
function taskTime(r){
  // An external client can finish a newer turn while this binding stays idle.
  // A moved thread's old project and a log's file mtime are not new replies.
  const log=r.thread_ref&&namesByThread.get(threadKey(r));
  const same=log&&log.project===r.project?log:null;
  return Math.max(r.updated||0,r.reply_at||0,same?.reply_at||0)||same?.updated;
}
// Creating a locale formatter per message dominates long history redraws.
function localClocks(){
  return {
    time:new Intl.DateTimeFormat("zh-CN",{hour:"2-digit",minute:"2-digit",hour12:false}),
    day:new Intl.DateTimeFormat("zh-CN",{month:"numeric",day:"numeric"}),
    date:new Intl.DateTimeFormat("zh-CN",{month:"numeric",day:"numeric",year:"numeric"})
  };
}
let clocks=localClocks();
function clockInstant(value){
  return new Date(typeof value==="number"&&value<1e11?value*1000:value);
}
function clockLabel(value,exact=false,now=new Date()){
  const date=value instanceof Date?value:clockInstant(value);
  if(!value||!Number.isFinite(date.valueOf()))return "";
  const day=date.toDateString()===now.toDateString()?"":(date.getFullYear()===now.getFullYear()?clocks.day:clocks.date).format(date);
  return [day,(!day||exact)?clocks.time.format(date):""].filter(Boolean).join(" ");
}
function exactTime(value){
  const date=clockInstant(value),stamp=el("time");
  if(value&&Number.isFinite(date.valueOf())){
    stamp.dateTime=date.toISOString();
    stamp.textContent=clockLabel(date,true);
  }
  return stamp;
}
// Paged history is deliberately outside the live row cache. Relabel clocks
// where they are, keeping selections and open tool groups in every window.
let displayedZone=clocks.time.resolvedOptions().timeZone,displayedDay=new Date().toDateString();
function refreshCalendar(now=new Date()){
  // Equal UTC offsets today need not match for older messages (DST).
  // Sample the system zone once per list refresh, never per message.
  const zone=Intl.DateTimeFormat().resolvedOptions().timeZone,today=now.toDateString();
  if(today!==displayedDay||zone!==displayedZone){
    if(zone!==displayedZone)clocks=localClocks();
    displayedZone=zone;displayedDay=today;
    for(const stamp of document.querySelectorAll("time[datetime]")){
      const next=clockLabel(stamp.dateTime,true,now);
      if(stamp.textContent!==next)stamp.textContent=next;
    }
    header();
  }
  return today+"|"+zone;
}
// Render one row per native thread. Never use the display title as an identity,
// and never use this display key as a dispatch target.
function threadKey(r){
  if(!r.thread_ref)return r.session;
  return json([r.engine,r.thread_ref]);
}
// Use the same winner in the rail, search, history dialogs and open conversation.
// A delivery or approval already in flight belongs to its original binding.
const terminal=r=>r?.managed===false&&r.state!=="history";
function priority(r){
  if(r.pending_count)return 6;
  if(executing(r))return 5;
  if(r.state==="history")return r.desktop_running?3:0;
  if(r.state==="offline")return 1;
  return terminal(r)?4:2;
}
function bindings(rows){
  const result=new Map();
  for(const r of rows){
    const key=threadKey(r),prior=result.get(key);
    if(!prior||priority(r)>priority(prior))result.set(key,r);
  }
  return result;
}
function connected(row){
  if(!row?.thread_ref)return;
  const key=threadKey(row);
  let best;
  for(const r of roster){
    if(r.thread_ref&&threadKey(r)===key&&(!best||priority(r)>priority(best)))best=r;
  }
  return best;
}
const actionable=r=>!taskOffline(r)&&(r.pending_count||
  (!mobile||catalog?.write!==false)&&r.actions.some(a=>["send","send_peer","steer","interrupt","redirect","cancel"].includes(a)));
function connectionSource(r){
  if(r.managed)return "Bridge";
  if(r.managed===false)return r.engine==="codex"?"共享 CLI":"原终端";
  return "";
}
// A poll can land between pointerdown and click. Reuse a button only for the
// same binding in this list. Actions always use the most recent authorized row.
function taskButton(r,log){
  // A slow first read must not disable returning to this task after a switch.
  // openTask coalesces same-session selections and readHistory checks version.
  const b=el("button",null,log?"entry log":"entry");
  b.onclick=()=>openTask(b.task,{trigger:b});
  b.dataset.session=r.session;b.dataset.thread=threadKey(r);
  const body=el("div");
  const info=el("small"),summary=el("span",null,"taskSummary");
  summary.append(el("span",null,"taskPlace"),el("span",null,"taskInfo"));
  info.append(summary,el("span",null,"taskWhen"));
  body.append(el("b"),info);
  const mark=badge(r.engine);
  mark.setAttribute("role","img");
  mark.setAttribute("aria-label",mark.title);
  b.append(mark,body);
  return b;
}
function highlightTask(b,selected){
  if(b.classList.contains("selected")===selected)return;
  b.classList.toggle("selected",selected);
  if(selected)b.setAttribute("aria-current","true");else b.removeAttribute("aria-current");
}
// Use only the public binding ID for these display hints. A duplicated
// title has no bearing on the selected task, search, or command routing.
function visibleTaskName(title){
  return (title||"").normalize("NFC").trim().replace(/\s+/g," ");
}
// A title and a minute (or date) can describe more than one task. Only
// ambiguous rows need an identifier. Saved copies use the same suffix.
function sessionMarkers(rows,markers){
  const tails=rows.map(r=>r.session.slice(r.session.lastIndexOf("-")+1));
  const ids=new Set(tails).size===rows.length?tails:rows.map(r=>r.session);
  // Only neighbours in sorted order can share the longest prefix.
  const sorted=[...ids].sort(),labels=new Map();
  sorted.forEach((id,i)=>{
    let size=8;
    while(size<id.length){
      const prefix=id.slice(0,size);
      if(!sorted[i-1]?.startsWith(prefix)&&!sorted[i+1]?.startsWith(prefix))break;
      size++;
    }
    labels.set(id,"#"+id.slice(0,size));
  });
  rows.forEach((r,i)=>markers.set(r.session,labels.get(ids[i])));
}
// Preserve the distinguishing part of a long name. A shared prefix
// is contiguous in lexical order, so only adjacent titles need comparing.
function titleBreaks(titles,{narrow=false,serials=true}={}){
  const cuts=new Map();
  const names=[...new Set(titles.filter(t=>t?.length>(narrow?1:3)))].sort();
  for(let i=1;i<names.length;i++){
    const a=names[i-1],b=names[i];
    let n=0;
    while(n<a.length&&a[n]===b[n])n++;
    // Computer names and folders can be narrower than a task title.
    if(!n||!narrow&&(n<3||n<10&&!/[\u3000-\u9fff\uac00-\ud7af\uff01-\uff60]/.test(a.slice(0,n))))continue;
    for(const text of [a,b])if(n<text.length)cuts.set(text,Math.max(n,cuts.get(text)||0));
  }
  // Keep short serials intact. A cut between the digits makes
  // “Report 14” and “Report 4” both end in “…4” on narrow screens.
  if(serials)for(const [text,cut] of cuts){
    if(text.length-cut>=4)continue;
    const serial=text.slice(-5).match(/[0-9]+$/)?.[0];
    if(serial&&serial.length<=4)cuts.set(text,Math.min(cut,text.length-serial.length));
  }
  return cuts;
}
let graphemes;
function syncTaskTitle(field,text,cut){
  if(cut>=text.length)cut=undefined;
  if(field.cut===cut&&field.textContent===text)return;
  field.cut=cut;
  if(cut&&Intl.Segmenter){
    graphemes??=new Intl.Segmenter();
    cut=graphemes.segment(text).containing(cut)?.index;
  }else if(cut&&/[\uDC00-\uDFFF]/.test(text[cut]))cut--;
  field.classList.toggle("splitTitle",!!cut);
  if(cut)field.replaceChildren(el("span",text.slice(0,cut)),el("span",text.slice(cut)));
  else if(field.firstElementChild)field.textContent=text;
  else syncPlainText(field,text);
}
// This hint is never an identity. A live binding can arrive before the
// corresponding history page, or a legacy host may lack creation metadata.
function threadOrigin(row){
  const origin=row.thread_origin??(!row.local&&row.thread_ref&&namesByThread.get(threadKey(row))?.thread_origin);
  if(typeof origin?.forked==="boolean"&&Number.isSafeInteger(origin.created_at)&&
    origin.created_at>0&&origin.created_at<=8640000000000000)return origin;
}
function duplicates(items,key){
  const groups=new Map();
  for(const r of items){
    const k=key(r);
    if(!groups.has(k))groups.set(k,[]);
    groups.get(k).push(r);
  }
  return [...groups.values()].filter(group=>group.length>1);
}
function taskMarkers(rows){
  const markers=new Map();
  const name=r=>json([visibleTaskName(taskTitle(r)),r.engine]);
  const year=new Date().getFullYear();
  for(const group of duplicates(rows,name)){
    const paths=new Set(group.map(r=>r.project).filter(Boolean));
    const places=paths.size>1?projectLabels(paths):null;
    const placeCuts=places&&titleBreaks([...places.values()],{narrow:true,serials:false});
    const hints=new Map(),codes=new Map();
    for(const peers of duplicates(group,r=>r.project)){
      // Creation dates don't change with a tool event, a rename or a resume.
      const days=new Map(),known=[];
      for(const r of peers){
        const origin=threadOrigin(r);
        if(!origin)continue;
        const date=new Date(origin.created_at);
        const day=(date.getFullYear()===year?"":date.getFullYear()+"年")+(date.getMonth()+1)+"月"+date.getDate()+"日";
        days.set(day,(days.get(day)||0)+1);
        known.push({r,date,day,kind:origin.forked?"分支":"原会话"});
      }
      for(const {r,date,day,kind} of known){
        const time=days.get(day)>1?" "+clocks.time.format(date):"";
        const numeric=date.getFullYear()===year?clocks.day:clocks.date;
        const short=kind+" "+numeric.format(date)+time;
        hints.set(r,{kind,full:kind+" · "+day+time,short,long:!!time&&numeric===clocks.date,
          cut:time?short.length-time.length+1:kind.length+1});
      }
      // Legacy rows may still be distinguishable by their visible timestamp.
      for(const same of duplicates(peers,r=>hints.get(r)?.full??clockLabel(taskTime(r))))
        sessionMarkers(same,codes);
    }
    for(const r of group){
      const place=places?.get(r.project);
      markers.set(r.session,{place,placeCut:placeCuts?.get(place),code:codes.get(r.session),origin:hints.get(r)});
    }
  }
  const cuts=titleBreaks(rows.map(taskTitle));
  if(cuts.size)for(const r of rows){
    const cut=cuts.get(taskTitle(r));
    if(cut)markers.set(r.session,{...markers.get(r.session),cut});
  }
  return markers;
}
// Let the available row width select the date format without measuring
// each task on every poll. Preserve the pressed text node in WebKit.
function syncTaskInfo(field,origin,detail){
  if(field.origin===origin?.full&&field.detail===detail)return;
  field.origin=origin?.full;field.detail=detail;
  field.classList.toggle("longDate",!!origin?.long);
  if(!origin){
    field.textContent=detail;
    return;
  }
  const full=el("span",origin.kind,"taskOrigin");
  full.append(el("span",origin.full.slice(origin.kind.length)),el("span","创建","creationLabel"));
  const brief=el("span",null,"taskBrief");
  syncTaskTitle(brief,origin.short,origin.cut);
  field.replaceChildren(full,brief);
  if(detail)field.append(el("span"," · "+detail,"taskDetail"));
}
function taskEntries(list,markers,panel){
  const previous=new Map(Array.from(list.children,b=>[b.dataset.session,b]));
  return (r,project=folderName(r.project),logSource)=>{
    const key=threadKey(r),log=!!logSource;
    let b=previous.get(r.session);
    if(!b||b.dataset.thread!==key||b.task.engine!==r.engine||b.classList.contains("log")!==log)
      b=taskButton(r,log);
    b.task=r;
    const title=log?r.title:taskTitle(r),time=log?r.updated:taskTime(r);
    const state=r.local?"":r.archived?"已归档":log?"":
      r.readonly_reason==="WRITER_BUSY"?"其他应用占用":
      taskOffline(r)?"离线":r.pending_count?"待处理":
      r.desktop_running||r.state!=="history"&&!actionable(r)?"仅查看":"";
    const source=r.local?r.source:log?"":connectionSource(r),pinned=r.pinned;
    const shared=panel?.marker(r.session),local=markers.get(r.session);
    const marker=shared?.code||local?.code,place=shared?.place||local?.place||project;
    const placeCut=shared?.place?shared.placeCut:local?.placeCut;
    const origin=shared?.origin||local?.origin;
    const cut=local?.cut||shared?.cut;
    // Project paths and disambiguation codes can fill the subtitle.
    // Keep local availability and access on ambiguous active rows separate.
    const activity=logSource||r;
    const running=online&&!r.local&&(activity.desktop_running||executing(activity));
    const access=r.local?(r.preview?"":r.savedMessages?"已保存":"仅标题"):
      origin&&running?(actionable(activity)?"可操作":"仅查看"):"";
    const label=json([marker,place,placeCut,origin,cut,title,state,source,access,r.project,time,displayedDay,displayedZone,pinned]);
    if(b.taskLabel!==label){
      b.taskLabel=label;
      // Collision hints share the metadata line. Live updates can add or
      // remove them without moving the title or the next task.
      const meta=b.querySelector("small");
      if(marker){
        if(!b.taskCode){
          b.taskCode=el("span",null,"taskCode");
          b.taskCode.append(el("bdi"));
          meta.querySelector(".taskSummary").append(b.taskCode);
        }
        syncPlainText(b.taskCode.firstChild,marker);
      }else if(b.taskCode){b.taskCode.remove();b.taskCode=null;}
      // The badge distinguishes otherwise identical titles across engines.
      // A live row without a directory may already spell it out in the subtitle.
      const engineLabel=!origin&&!place&&!log&&names[r.engine];
      b.firstElementChild.setAttribute("aria-hidden",String(!!engineLabel));
      if(access){
        if(!b.taskAccess){
          b.taskAccess=el("span",null,"taskAccess");
          meta.parentElement.prepend(b.taskAccess);
        }
        syncPlainText(b.taskAccess,access);
      }else if(b.taskAccess){b.taskAccess.remove();b.taskAccess=null;}
      const detail=(origin?[state!==access&&state,r.local&&source]:[state,source,engineLabel]).filter(Boolean).join(" · ");
      syncTaskInfo(meta.querySelector(".taskInfo"),origin,detail);
      meta.classList.toggle("hasOrigin",!!origin);
      const stamp=clockLabel(time);
      syncTaskTitle(b.querySelector("b"),title,cut);
      syncTaskTitle(meta.querySelector(".taskPlace"),place||"",placeCut);
      const when=meta.querySelector(".taskWhen"),text=stamp&&(place||detail)&&!origin?" · "+stamp:stamp;
      if(!when.firstChild)when.textContent=text;
      else if(when.firstChild.data!==text)when.firstChild.data=text;
      b.title=[title,r.project,origin&&origin.full+"创建",marker,names[r.engine],access,state!==access&&state,source,clockLabel(time,true)].filter(Boolean).join(" · ");
      const mark=b.querySelector(".pinMark");
      if(pinned&&!mark){
        const pin=el("i",null,"pinMark");
        pin.setAttribute("aria-label","已置顶");pin.append(icon("pin"));b.querySelector("div").after(pin);
      }else if(!pinned)mark?.remove();
    }
    taskActivity(b,activity);
    if(!log)highlightTask(b,!!current&&key===threadKey(current));
    return b;
  };
}
// Older hosts and some native terminals expose only the last update. Freeze
// that estimate for one observed busy interval, never across an idle row.
const runningSince=new WeakMap();
function trackRunning(rows,previous){
  const prior=new Map(previous.map(r=>[r.session,r]));
  for(const r of rows){
    const old=prior.get(r.session);
    // A log read during this turn may still mark the same thread busy.
    // Recheck ownership promptly instead of assuming it has been released.
    if(idleTask(r)&&sameLiveCodex(old,r)&&executing(old))nextActivity=0;
    if(!executing(r)&&!r.desktop_running)continue;
    const start=r.turn_started_at||runningSince.get(old)||r.updated||Date.now();
    runningSince.set(r,start);
  }
  return rows;
}
// Group running tasks in one place. Observed rows never enter the control roster.
function topTasks(panel){
  const observed=panel?.observed()||[],pins=panel?.pins()||[];
  const rows=bindings([...roster,...observed,...pins]);
  // Borrow a native start time for a shared CLI without switching its binding.
  // Keep it for this busy interval even when search filters the log out.
  for(const log of observed){
    const live=rows.get(threadKey(log));
    if(log.turn_started_at&&executing(live)&&!live.turn_started_at)
      runningSince.set(live,log.turn_started_at);
  }
  const pinnedRunning=[],pinned=[],running=[],idle=[];
  // Pick the binding before filtering so an old cwd cannot bring the log back.
  for(const r of rows.values()){
    if(panel&&!panel.matches(r))continue;
    const active=executing(r)||r.desktop_running;
    if(r.pinned)(active?pinnedRunning:pinned).push(r);
    else (active?running:idle).push(r);
  }
  const start=r=>r.turn_started_at||(r.desktop_running?desktopStarts.get(r.session):runningSince.get(r))||0;
  const newestBy=time=>(a,b)=>(time(b)||0)-(time(a)||0)||a.session.localeCompare(b.session);
  const byStart=newestBy(start),byMessage=newestBy(taskTime);
  return pinnedRunning.sort(byStart).concat(pinned.sort(byMessage),running.sort(byStart),idle.sort(byMessage));
}
function liveLabel(rows){
  if(!online)return !rows.length?"":isConnecting()?"正在同步任务…":"连接中断";
  const live=rows.filter(r=>r.state!=="history"||r.desktop_running);
  const running=live.filter(r=>executing(r)||r.desktop_running).length;
  const offline=live.filter(taskOffline).length;
  const available=live.filter(actionable).length;
  const viewOnly=live.length-offline-available;
  return [running?"正在执行 "+running:"",available?"可操作 "+available:"",viewOnly?"仅查看 "+viewOnly:"",offline?"离线 "+offline:""].filter(Boolean).join(" · ");
}
function emptyRosterLabel(verifying=false){
  if(isConnecting())return verifying?"正在核实权限和会话列表…":"正在读取任务…";
  return online?"暂未找到已配对的任务，正在自动重试…":"连接中断，正在重试…";
}
function renderList(priorAnchor){
  // A local drawer owns its presentation rows until the live grant is verified.
  const pending=mobile&&!drawer&&$("pendingRoster");
  if(pending&&inDialog(pending)&&computers.sealed())syncPlainText(pending,emptyRosterLabel(true));
  if(drawer&&!drawer.local){
    const rows=topTasks(drawer.panel),entry=taskEntries(drawer.list,taskMarkers(rows),drawer.panel);
    const missing=!drawer.panel&&!rows.length;
    syncPlainText(drawer.count,missing?emptyRosterLabel():liveLabel(rows));
    replaceTaskRows(drawer.list,rows.map(r=>entry(r,drawer.panel?.folder(r.project))),priorAnchor);
  }
  if(!sidebar)return;
  sidebar.highlight();
  const rows=topTasks(sidebar),entry=taskEntries($("roster"),taskMarkers(rows),sidebar);
  syncPlainText($("count"),liveLabel(rows));$("count").hidden=!$("count").textContent;
  replaceTaskRows($("roster"),rows.map(r=>entry(r,sidebar.folder(r.project))),priorAnchor);
}
function header(){
  const row=current||pages.local?.row;
  $("commands").hidden=!row;$("homeTitle").hidden=!!row;
  $("commands").disabled=!!row&&!current;
  const meta=$("sessionMeta");
  if(!row){meta.textContent=$("sessionTitle").textContent=meta.title=$("commands").title="";return;}
  const title=snapshot?.name||taskTitle(row);
  syncPlainText($("sessionTitle"),title);
  if($("commands").title!==title)$("commands").title=title;
  syncPlainText(meta,[execution.remote()?execution.label():"",names[row.engine],row.project].filter(Boolean).join("  ·  "));
  const details=[meta.textContent,clockLabel(taskTime(row)||row.time,true)].filter(Boolean).join(" · ");
  if(meta.title!==details)meta.title=details;
}

// Split only on structural pipes. A literal or a probability such as P(A|B)
// must reach the inline renderer as one cell.
function tableCells(line){
  const text=line.trim(),cells=[],tokens=/\\[\\$(\[|]|\$\$?|``[^\n]*?``|`[^`\n]+`|\[|\|/g;
  let start=0,match;
  while((match=tokens.exec(text))){
    const [token]=match;
    if(token==="|"){
      if(match.index)cells.push(text.slice(start,match.index).trim());
      start=tokens.lastIndex;
    }else if(token==="["){
      const last=messageFiles.referenceEnd(text,match.index);
      if(last>=0)tokens.lastIndex=last+1;
    }else{
      const source=replyMath.cellSource(text,match.index,token);
      if(source)tokens.lastIndex=match.index+source.length;
    }
  }
  if(!start)return;
  if(start<text.length)cells.push(text.slice(start).trim());
  return cells;
}
// A deliberately small block renderer. Tool and model content never become HTML.
function renderResponse(node,text,thread,cwd,refs,depth=0){
  const inline=(element,value,more)=>messageFiles.inline(element,value,thread,cwd,refs,more);
  const fenceStart=/^[ \t]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)?(~{3,}|`{3,})(.*)$/;
  const lines=text.split(/\r\n?|\n/);
  let i=0;
  // An unfinished Markdown link may continue on a soft break in its paragraph.
  function continuation(){
    const next=lines[i+1];
    if(!next?.trim()||fenceStart.test(next)||/^\s*(?:>|#{1,6}\s|[-*+]\s|\d+[.)]\s|\$\$|\\\[)/.test(next))return;
    if(next.includes("|")&&lines[i+2]?.includes("--"))return;
    return lines[++i];
  }
  function display(root,line){
    const block=replyMath.block(lines,i,line);
    if(!block)return false;
    if(block.prefix)inline(root,block.prefix);
    root.append(block.node);
    if(block.suffix.trim())inline(root,block.suffix);
    i=block.last;
    return true;
  }
  for(;i<lines.length;i++){
    const line=lines[i],heading=line.match(/^(#{1,5})\s+(.+)/);
    const fence=line.match(fenceStart);
    // Treat examples inside quotations and indented code as inert source,
    // including paths that would normally generate a preview.
    const indent=/^(?: {4}|\t)/;
    if(fence||indent.test(line)&&(!i||!lines[i-1].trim())){
      const language=fence?.[2].trim(),code=[];
      if(!fence){
        for(;;){
          code.push(lines[i].replace(indent,""));
          let next=i+1;
          while(next<lines.length&&!lines[next].trim())next++;
          if(!indent.test(lines[next]))break;
          while(i+1<next){i++;code.push(lines[i].replace(indent,""));}
          i=next;
        }
      }else{
        const end=new RegExp("^[ \t]*"+fence[1][0]+"{"+fence[1].length+",}[ \\t]*$");
        while(++i<lines.length&&!end.test(lines[i]))code.push(lines[i]);
      }
      const block=el("div",null,"snippet"),bar=el("div",language||"代码");
      const pre=el("pre",code.join("\n"));
      const copy=button("复制","quiet",async()=>{
        const source=pre.textContent;
        copy.textContent="复制";
        await copyText(source,bar);
        if(pre.textContent===source)copy.textContent="已复制";
      },{keepFocus:true});
      copy.disabled=!pre.textContent;
      bar.append(copy);
      readingBlock(pre,"代码块");
      block.append(bar,pre);node.append(block);continue;
    }
    const header=line.includes("|")&&lines[i+1]?.includes("|")&&lines[i+1].includes("--")&&
      tableCells(lines[i+1])?.every(s=>/^:?-{2,}:?$/.test(s))&&tableCells(line);
    if(header){
      const wrap=el("div",null,"markdownTable"),table=el("table");
      const add=(cells,tag)=>{
        const row=el("tr");
        for(const s of cells){const cell=el(tag);inline(cell,s);row.append(cell);}
        table.append(row);
      };
      add(header,"th");i++;
      while(lines[i+1]?.includes("|")){
        const cells=tableCells(lines[i+1]);
        if(!cells)break;
        add(cells,"td");i++;
      }
      readingBlock(wrap,"表格");
      wrap.append(table);node.append(wrap);continue;
    }
    if(heading){
      const title=el(heading[1].length<3?"h3":"h4");
      if(!display(title,heading[2]))inline(title,heading[2]);
      node.append(title);continue;
    }
    const ordered=line.match(/^\s*(\d{1,9})[.)][ \t]+/);
    const marker=ordered?/^\s*\d{1,9}[.)][ \t]+/:/^\s*[-+*][ \t]+/;
    if(marker.test(line)){
      const list=el(ordered?"ol":"ul");
      if(ordered)list.start=Number(ordered[1]);
      do{
        const li=el("li"),item=lines[i].replace(marker,"");
        if(!display(li,item))inline(li,item,continuation);
        list.append(li);
      }
      while(marker.test(lines[i+1])&&!fenceStart.test(lines[i+1])&&++i);
      node.append(list);continue;
    }
    if(depth<8&&/^ {0,3}>/.test(line)){
      const quote=el("blockquote"),body=[];
      // Parse one container at a time so a '>' inside a fenced example
      // stays part of the code and of the text copied to the clipboard.
      do{body.push(lines[i].replace(/^ {0,3}> ?/,""));}while(/^ {0,3}>/.test(lines[i+1])&&++i);
      renderResponse(quote,body.join("\n"),thread,cwd,refs,depth+1);
      node.append(quote);continue;
    }
    if(!display(node,line))inline(node,line,continuation);
    if(i+1<lines.length)node.append("\n");
  }
}
const copyDenied="浏览器未允许复制，请检查剪贴板权限";
// A delayed permission denial must not copy a newer selection or overwrite
// a later copy through the synchronous fallback.
let copyAttempt=0;
function beginCopy(){return ++copyAttempt;}
// A fallback steals focus to select its text. After the user starts an
// IME conversion that would commit the preedit and turn Enter into Send.
for(const type of ["copy","cut","compositionstart"])document.addEventListener(type,beginCopy,true);
document.addEventListener("visibilitychange",()=>{if(document.hidden)beginCopy();});
const staleCopy=Error("复制已取消");
async function copyText(text,parent,valid=()=>true){
  // A retry can fail while the previous copy confirmation is still visible.
  if(parent?.matches(".messageFooter,.messageEditActions"))parent.querySelector(":scope>.toast")?.remove();
  // Only discard a prior clipboard error in the same reading surface.
  const dialog=parent?.closest("dialog");
  if(!dialog&&$("banner").textContent===copyDenied)banner("");
  if(dialog===$("modal")&&$("dialogError").textContent===copyDenied)$("dialogError").textContent="";
  if(dialog===$("agentDialog")&&$("agentError").textContent===copyDenied)$("agentError").textContent="";
  const attempt=beginCopy(),page=sheetPage;
  function check(){
    const dialog=document.activeElement?.closest("dialog");
    if(attempt!==copyAttempt||page!==sheetPage||document.hidden||!valid()||!parent?.isConnected||
       parent.closest("[hidden],dialog:not([open])")||dialog&&!dialog.contains(parent))throw staleCopy;
  }
  try{await navigator.clipboard.writeText(text);}
  catch{
    check();
    const field=el("textarea");field.value=text;field.className="clipboardFallback";
    const prior=document.activeElement;parent.append(field);
    try{
      field.focus({preventScroll:true});field.select();
      if(document.activeElement===field&&document.execCommand?.("copy"))return;
    }catch{/* Some WebViews expose the method but forbid it. */}
    finally{field.remove();prior?.focus({preventScroll:true});}
    throw Error(copyDenied);
  }
  check();
}
function messageFooter(e,agent){
  const bar=el("div",null,"messageFooter");
  if(e.timestamp){
    const stamp=exactTime(e.timestamp);
    stamp.title=({turn:"引擎轮次时间",received:"电脑收到消息的时间",native:"消息时间"})[e.time_source]||"消息时间";
    if(stamp.dateTime)bar.append(stamp);
  }
  if(e.text){
    const copy=button("","quiet copyAnswer",async()=>{
      copy.replaceChildren(icon("copy"));
      const text=e.text;
      await copyText(text,bar);
      if(e.text!==text)return flash("已复制点击时的内容",bar);
      copy.replaceChildren(icon("check"));setTimeout(()=>copy.replaceChildren(icon("copy")),1400);
    },{keepFocus:true});
    copy.title=e.truncated?"复制可见部分":agent?"复制回复":"复制消息";
    copy.setAttribute("aria-label",copy.title);copy.append(icon("copy"));bar.append(copy);
  }
  return bar;
}
// Each earlier page owns its tool cursor. Live redraws must not replace those DOM nodes.
let pages={top:0},childReading=null;
const atTail=view=>view.scrollHeight-view.scrollTop-view.clientHeight<85;
const reflowing=(view,state)=>view.clientWidth!==state.width||view.clientHeight!==state.height;
// A visible selection may be the reason to stop following the last line.
// Ignore a stale selection after the reader scrolls elsewhere.
function rememberSelection(view,state){
  const selection=getSelection();
  if(!selection?.rangeCount||selection.isCollapsed||!view.contains(selection.focusNode)){
    state.picked=null;
    return;
  }
  if(!state.height||reflowing(view,state))return;
  state.picked=null;
  const range=selection.getRangeAt(0),rect=range.getBoundingClientRect();
  if(!rect.height||rect.height>state.height)return;
  const center=rect.top+rect.height/2-view.getBoundingClientRect().top;
  if(center>=0&&center<=state.height)state.picked={range,offset:center/state.height};
}
document.addEventListener("selectionchange",()=>{
  rememberSelection($("scroll"),pages);
  if(childReading)rememberSelection($("agentMessages"),childReading);
});
// A rotation or splitter drag rewraps text. Anchor the middle of the reader
// to a paragraph or row. Hit testing avoids scanning all loaded pages on scroll.
function rememberReading(view,state,following){
  const {clientWidth:width,clientHeight:height,scrollTop:top}=view;
  Object.assign(state,{width,height,top,following});
  state.latest?.toggleAttribute("hidden",following&&!state.gap);
  rememberSelection(view,state);
  // An explicit jump can land inside the tail-following threshold.
  const jump=conversationNav.jumpAnchor(view);
  if(jump){state.anchor=jump;state.following=false;return;}
  if(following){state.anchor=null;return;}
  const bounds=view.getBoundingClientRect(),y=bounds.top+height/2;
  if(state.anchor?.align!=null)state.anchor=null;
  const x=bounds.left+width/2;
  for(const dy of [0,-24,24]){
    const row=document.elementFromPoint(x,y+dy)?.closest("li,tr,.bubble p,.snippet,.msg,.note,.record,.activityLog,.delta pre,.savedTool");
    if(!row||!view.contains(row))continue;
    const rect=row.getBoundingClientRect();
    if(!rect.height)continue;
    // Short rows already have a stable visual anchor. Only hit-test the
    // precise character in a live fragment or an oversized message.
    const point=(row.closest(".delta")||rect.height>height&&row.closest(".msg"))&&readingPoint(row,x,y+dy);
    state.anchor={row,offset:(y-rect.top)/rect.height,point};
    return;
  }
}
function focusedFile(view){
  const button=document.activeElement;
  if(!view?.contains(button)||!button.matches(":focus-visible:is(.fileOpen,.fileSave,.fileLink)"))return;
  const restore=readingAnchor([button],view);
  if(!restore)return;
  return ()=>{
    restore();
    // Showing a scrollbar may resize the reader before its scroll event.
    if(view===$("scroll"))trackTranscript();
    else if(childReading)rememberReading(view,childReading,atTail(view));
  };
}
function reflowReader(view,state){
  if(!state||!view.clientWidth)return;
  // An approval can move the editor into the transcript before the keyboard
  // opens. Keep the answer in view even if the reader was following the tail.
  const field=document.activeElement;
  // Opening a group can add a scrollbar before toggle runs. Respect the
  // pointer's summary while visible, but never pull it back after scrolling.
  if(view.contains(field)&&(field.closest(".answerField")||field.matches("summary:focus-visible")||
     field.matches("details[open]>summary")&&visibleWithin(field,view))){
    // A user may have scrolled away without dismissing the keyboard.
    const top=view.getBoundingClientRect().top,r=field.getBoundingClientRect();
    if(state.following||r.bottom>top&&r.top<top+state.height){
      field.scrollIntoView({block:"nearest"});
      return rememberReading(view,state,atTail(view));
    }
  }
  const picked=state.picked,selection=picked&&getSelection();
  if(picked&&selection?.rangeCount&&!selection.isCollapsed&&selection.getRangeAt(0)===picked.range&&
     view.contains(selection.focusNode)){
    const rect=picked.range.getBoundingClientRect();
    if(rect.height&&rect.height<=view.clientHeight){
      view.scrollTop+=rect.top+rect.height/2-view.getBoundingClientRect().top-picked.offset*view.clientHeight;
      return rememberReading(view,state,atTail(view));
    }
  }
  const anchor=state.anchor;
  if(state.following!==false)view.scrollTop=view.scrollHeight;
  else if(anchor&&(state.width!==view.clientWidth||anchor.align!=null)&&view.contains(anchor.row)){
    const rect=anchor.row.getBoundingClientRect(),point=anchor.point;
    const line=point&&anchor.row.contains(point.startContainer)&&point.getBoundingClientRect();
    const target=line?.height?line.top+line.height/2:rect.top+rect.height*anchor.offset;
    view.scrollTop+=target-view.getBoundingClientRect().top-view.clientHeight*(anchor.align??.5);
  }
  rememberReading(view,state,state.following!==false||atTail(view));
}
// A confirmed resume can keep the log visible until the first live snapshot.
// Retire all old cursors, file controls and request handlers immediately.
function holdHistory(){
  const {top,width,height,following}=pages;
  activeReply=null;
  pages={resuming:true,top,width,height,following};
  $("earlier").inert=$("messages").inert=$("previous").inert=true;
  for(const action of document.querySelectorAll("#messages button,#previous button"))action.onclick=null;
}
// The live timeline may have a different start and position namespace.
// An identical visible row can anchor the viewport, never identify a binding.
function resumePosition(container){
  const view=$("scroll"),top=view.getBoundingClientRect().top;
  const row=Array.from(container.children).find(node=>node.getBoundingClientRect().bottom>top);
  if(!row)return;
  const offset=row.offsetTop-view.scrollTop,start=container.firstElementChild.offsetTop-view.scrollTop;
  return ()=>{
    const matches=Array.from(container.children).filter(node=>node.isEqualNode(row));
    if(matches.length===1)view.scrollTop=matches[0].offsetTop-offset;
    else if(container.firstElementChild)view.scrollTop=container.firstElementChild.offsetTop-start;
  };
}
function resetPages(){
  if(pages.resuming){
    $("messages").replaceChildren();
    $("latest").hidden=true;
    $("earlier").inert=$("messages").inert=$("previous").inert=false;
  }
  activeReply=null;
  pages={top:0};
  $("previous").replaceChildren();
  $("previous").hidden=$("earlier").hidden=true;
}
function pageControl(){
  conversationNav.sync();
  const b=$("earlier");
  b.hidden=pages.cursor==null;
  b.setAttribute("aria-disabled",String(!!pages.busy||!!pages.needsConnection));
  b.textContent=pages.needsConnection?"更早的消息需联网查看":pages.failed?"加载失败，点击重试":pages.busy?"正在加载…":"加载更早的消息";
}
// Prepending a page moves the loading button off screen. Carry keyboard
// focus to the adjacent record, without moving a pointer reader's viewport.
function pagingFocus(trigger,view){
  if(document.activeElement!==trigger)return false;
  if(trigger.matches(":focus-visible")&&visibleWithin(trigger,view))return true;
  // A pointer click must not keep blocking automatic paging after the
  // button moves off screen.
  trigger.blur();
  return false;
}
function focusRecord(row){
  if(!row)return;
  const next=row.querySelector("summary,button:not(:disabled),a[href]")||row;
  if(next===row)next.tabIndex=-1;
  next.focus({preventScroll:true});next.scrollIntoView({block:"nearest"});
}
function prependRows(rows,older=$("previous"),body=$("messages")){
  if(!rows.length)return;
  const newer=older.firstElementChild||body.firstElementChild;
  older.hidden=false;
  older.prepend(...rows);
  const joined=joinActivity(rows.at(-1),newer);
  if(joined)rows[rows.length-1]=joined;
}
function appendRows(rows,older=$("previous")){
  if(!rows.length)return;
  const previous=older.lastElementChild;
  older.hidden=false;
  older.append(...rows);
  joinActivity(previous,rows[0],{append:true});
}
async function loadEarlier(){
  if(pages.needsConnection)return;
  if(mobile&&(pages.local||!online))return historyCache.older();
  const state=pages, before=state.cursor;
  if(state.busy||before==null||!current||!snapshot)return;
  // Pin the cursor from the first request through a retry. Displaced rows
  // already belong to the previous page even if its response is lost.
  state.paging=true;state.busy=true;state.failed=false;pageControl();
  try{
    const page=await readingPage(current,before);
    if(pages!==state)return;
    if(page.before===before||page.mirror_id!==snapshot.mirror_id)throw Error("BAD_CURSOR");
    if(page.mirror_id&&page.history_incomplete){
      mergeMirrorWarnings(snapshot,page);
      controls();
    }
    const scroll=$("scroll"), height=scroll.scrollHeight,top=scroll.scrollTop;
    const events=page.events.map(e=>({...e,pageEnd:before}));
    const rows=messageNodes(events,{}),keyboard=pagingFocus($("earlier"),scroll);
    prependRows(rows);
    state.cursor=page.before;
    pageControl();
    scroll.scrollTop=top+scroll.scrollHeight-height;
    if(keyboard)focusRecord(rows.at(-1));
    state.top=scroll.scrollTop;
  }catch(err){
    if(pages!==state)return;
    if(mobile&&err.message==="DENIED")await recheckGrant();
    state.failed=true;
  }finally{
    state.busy=false;
    if(pages===state)pageControl();
  }
}
// Reconcile just the live window. Unchanged rows keep the browser selection,
// keyboard focus and horizontal scroll. Earlier pages own their own cursors.
function updateRows(container,rows){
  if(!container.childElementCount){container.replaceChildren(...rows);return;}
  const keep=new Set(rows);
  const children=[...container.children];
  for(const node of children)if(!keep.has(node))node.remove();
  let next=container.firstChild;
  for(const node of rows){
    if(node===next)next=node.nextSibling;
    else container.insertBefore(node,next);
  }
}
// A one-step fragment has no group header. If the leading step moves
// to an older page, the remaining group's header follows the last step.
function readingRef(node){
  const last=node.matches(".steps>summary")?node.nextElementSibling.lastElementChild:null;
  return ()=>node.isConnected?node:last?.closest(".steps")?.firstElementChild;
}
// A drawer return builds fresh authorized buttons. Keep only display keys,
// and ignore a row that moved to the pins while the user was away.
function drawerReadingRef(node){
  const key=node.dataset.thread,log=node.classList.contains("log");
  return ()=>Array.from($("dialogBody").querySelectorAll(".entry")).find(
    row=>row.dataset.thread===key&&row.classList.contains("log")===log);
}
// Measure before either page changes. Rows may leave the live window and
// reappear in the previous page in the same update.
function readingAnchor(rows,viewport=$("scroll"),tasks=false,reference=readingRef){
  const bounds=viewport.getBoundingClientRect();
  const center=tasks||viewport===$("scroll")||viewport===$("agentMessages")?bounds.top+bounds.height/2:bounds.top;
  let restore;
  for(const node of rows){
    if(!viewport.contains(node)||node.closest(".steps:not([open]) .activityLog"))continue;
    const rect=node.getBoundingClientRect();
    if(rect.bottom<=bounds.top||rect.top>=bounds.bottom)continue;
    if(restore&&rect.top>center)break;
    // A task at the center may itself move between history and the pins.
    const offset=rect.top-bounds.top,anchor=reference(node),fallback=tasks?restore:null;
    restore=()=>{
      const row=anchor();
      if(!viewport.contains(row))return fallback?.();
      const group=row.closest(".activityLog")?.closest(".steps");
      if(group&&!group.open)group.open=true;
      const view=viewport.getBoundingClientRect();
      // Returning from an older page after rotation can put the original
      // line entirely below the new viewport. Only then scale its offset.
      const next=row.getBoundingClientRect();
      let y=offset;
      if(viewport===$("scroll")&&bounds.height&&rect.height){
        if(offset>=view.height)y=offset*view.height/bounds.height;
        else if(offset+next.height<=0){
          const fraction=Math.min(1,(bounds.height/2-offset)/rect.height);
          y=view.height/2-fraction*next.height;
        }
      }
      viewport.scrollTop+=next.top-view.top-y;
      // The saved offset can fall outside a shorter task drawer on return.
      if(tasks&&view.height<bounds.height)row.scrollIntoView({block:"nearest"});
    };
    if(rect.bottom>=center)break;
  }
  return restore;
}
function transcriptAnchor(container,viewport){
  const rows=container.querySelectorAll(":scope > :not(.steps,.liveSteps,.activityLog), .steps > summary, .activityLog > *");
  return readingAnchor(container===$("messages")&&!$("flow").hidden?[...rows,...$("flow").children]:rows,viewport);
}
// Reparenting during folding or pagination can clear focus and native selection.
// Restore only nodes that actually survived in this transcript.
function readingInteraction(container){
  const focused=document.activeElement,selection=window.getSelection();
  const {anchorNode,anchorOffset,focusNode,focusOffset}=selection||{};
  const picked=selection&&!selection.isCollapsed&&(container.contains(anchorNode)||container.contains(focusNode));
  const refocus=container.contains(focused)?readingRef(focused):null;
  const expanded=container.querySelectorAll(".steps[open] > .activityLog > :last-child");
  // Moving a block to an earlier page can reset its inner scroll position,
  // even when the browser preserved the text selection in a wide table.
  const scrolled=[];
  for(const block of container.querySelectorAll(".note[open]>pre,.record[open] pre,.markdownTable,.snippet pre,bridge-formula>*")){
    const {scrollTop:top,scrollLeft:left}=block;
    if(top||left)scrolled.push({block,top,left});
  }
  if(!picked&&!refocus&&!expanded.length&&!scrolled.length)return;
  function reveal(node){
    const group=node.parentElement?.closest(".activityLog")?.closest(".steps");
    if(group&&!group.open)group.open=true;
  }
  return ()=>{
    for(const last of expanded)if(last.isConnected)reveal(last);
    const target=refocus?.();
    if(target?.isConnected&&target!==document.activeElement){
      reveal(target);target.focus({preventScroll:true});
    }
    if(picked&&anchorNode.isConnected&&focusNode.isConnected&&
      (anchorNode!==selection.anchorNode||focusNode!==selection.focusNode)){
      reveal(anchorNode);reveal(focusNode);
      selection.setBaseAndExtent(anchorNode,anchorOffset,focusNode,focusOffset);
    }
    for(const {block,top,left} of scrolled)if(block.isConnected){
      if(top&&block.scrollTop!==top)block.scrollTop=top;
      if(left&&block.scrollLeft!==left)block.scrollLeft=left;
    }
  };
}
function frozenRows(events,before,container,prior){
  // Tool actions must carry the cursor for the page containing their record.
  const rows=events.map(e=>activity(e)?{...e,pageEnd:before}:e);
  return messageNodes(rows,{},{container,prior});
}
// A managed watch may append an unpositioned preview outside the timeline.
// Positioned streaming rows (ACP) still participate in history validation.
const watchPreview=e=>e?.streaming===true&&e.role==="assistant"&&e.position==null;
// A rewritten log can reuse offsets. Require matching identities and stable
// text while allowing the last assistant reply and tool output to grow.
function continuesPage(tail,at,events){
  for(let i=at;i<tail.length;i++){
    const old=tail[i],next=events[i-at];
    if(i===tail.length-1&&i>at&&watchPreview(old))break;
    if(old.position==null||old.position!==next?.position||old.role!==next.role||old.kind!==next.kind)return false;
    if(activity(old)){if(old.id!==next.id)return false;continue;}
    // Advancing the text budget can clip an unchanged overlapping row.
    // Keep earlier pages only with evidence about the whole text. Never
    // graft the old full text onto the new (possibly shorter) projection.
    if(old.truncated||next.truncated){
      if(old.text_revision!==next.text_revision)return false;
      if(!!old.truncated!==!!next.truncated){
        const [preview,full]=old.truncated?[old,next]:[next,old];
        if(!old.text_revision||!full.text?.startsWith(preview.text))return false;
        continue;
      }
    }
    if(old.text!==next.text&&!(i===tail.length-1&&old.role==="assistant"&&next.text?.startsWith(old.text)))return false;
  }
  return true;
}
// A backgrounded reader may miss more than one live window. Keep the two
// windows visibly separate until a history read proves they overlap.
function bridgeGap(before,container){
  const state=pages,tail=state.tail,prior=state.rows,previous=$("previous");
  const frozen=el("div",null,"frozenPage"),more=button("正在同步中间记录…","quiet earlier",fill,{keepFocus:true});
  previous.hidden=false;
  previous.append(frozen,more);
  // The missing page can contain the published reply. Never archive its preview.
  if(watchPreview(tail.at(-1)))echoRows.get(tail.at(-1))?.remove();
  frozen.append(...container.children);
  state.rows=null;
  more.click();
  async function fill(){
    try{
      const page=await rpc("transcript",{session:current.session,before});
      if(pages!==state||!more.isConnected)return;
      if(page.before===before)throw Error("BAD_CURSOR");
      const following=nearEnd(),scroll=$("scroll"),top=more.getBoundingClientRect().top;
      const below=top<scroll.getBoundingClientRect().top,height=scroll.scrollHeight;
      // A recovery page can contain the entire smaller live window.
      // Never prepend its older prefix over pages already being read.
      const offset=tail[0]?.position==null?-1:page.events.findIndex(e=>e.position===tail[0].position);
      const events=offset>0?page.events.slice(offset):page.events;
      const first=events[0],at=first?tail.findIndex(e=>e.position===first.position):-1;
      const next=more.nextElementSibling||container.firstElementChild;
      if(at>=0&&continuesPage(tail,at,events)){
        // Filling a gap can split the tool group the user is still reading.
        const restore=following||below?null:transcriptAnchor(frozen);
        const interaction=readingInteraction(frozen);
        const head=frozenRows(tail.slice(0,at),page.before,frozen,prior);
        const middle=frozenRows(events,before,frozen,prior);
        updateRows(frozen,[...head,...middle]);
        joinActivity(head.at(-1),middle[0]);
        joinActivity(frozen.previousElementSibling,frozen.firstElementChild);
        const joined=joinActivity(frozen.lastElementChild,next);
        if(!frozen.childElementCount)frozen.remove();
        interaction?.();
        restore?.();
        if(more.matches(":focus-visible"))focusRecord(frozen.children[tail.length]||joined||frozen.lastElementChild);
        more.remove();
      }else if(page.before!=null&&at<0){
        // One automatic page per gap. A large burst must not drain a phone's data plan.
        const rows=frozenRows(page.events,before,previous);
        more.after(...rows);
        joinActivity(rows.at(-1),next);
        before=page.before;
        more.textContent="加载中间的消息";
      }else{
        // Replacement or truncation: never splice incompatible snapshots.
        resetPages();draw(snapshot);return;
      }
      // A delayed gap page can land after the directory indexed the live window.
      conversationNav.sync();
      if(mobile)phone.syncToolSheet([],current);
      if(following)end();
      else if(below)scroll.scrollTop+=scroll.scrollHeight-height;
      state.top=scroll.scrollTop;
    }catch(err){
      if(pages!==state)return;
      if(mobile&&err.message==="DENIED")await recheckGrant();
      more.textContent="同步中断，点击重试";
    }
  }
}
// Keep the precise character while a long reply grows or wraps. The fallback
// below uses a relative offset on engines without caret hit testing.
function readingPoint(root,x,y){
  const caret=document.caretPositionFromPoint?.(x,y)||document.caretRangeFromPoint?.(x,y);
  const text=caret?.offsetNode||caret?.startContainer;
  if(text?.nodeType!==Node.TEXT_NODE||!root.contains(text))return;
  let at=caret.offset??caret.startOffset;
  if(at&&(!text.data[at]||text.data[at]==="\n"))at--;
  const range=document.createRange();
  range.setStart(text,at);range.collapse(true);
  return range;
}
// Both the live and settled reply can now contain formatted runs. Skip generated
// labels and count a formula once by its source, not by its HTML and MathML.
function* replyRuns(root,source){
  let from=0;
  function* visit(parent){
    for(const node of parent.childNodes){
      if(node.nodeType===Node.ELEMENT_NODE&&node.localName!=="bridge-formula"){
        if(!node.matches(".snippet>div"))yield* visit(node);
        continue;
      }
      const raw=node.source||node.data;
      if(!raw)continue;
      const start=source.indexOf(raw,from);
      // Quoted or indented code loses a prefix on each line. Fences also
      // normalize CRLF. Map those lines back to the single rendered text node.
      if(start<0&&node.nodeType===Node.TEXT_NODE&&parent.matches(".snippet pre")){
        let base=0;
        for(const line of raw.split("\n")){
          const at=line?source.indexOf(line,from):-1;
          if(at>=0){
            from=at+line.length;
            yield {node,start:at,end:from,base};
          }
          base+=line.length+1;
        }
        continue;
      }
      if(start<0)continue;
      from=start+raw.length;
      if(node.nodeType===Node.TEXT_NODE)yield {node,start,end:from,base:0};
    }
  }
  yield* visit(root);
}
// A caret on typeset math may hit generated HTML or no text at all. Keep
// the central formula itself as an anchor, plus each horizontal scroll.
function formulaReading(live,center){
  const saved=[];
  // A table owns the horizontal scroll of all of its cells.
  const targets=".markdownTable,bridge-formula";
  const viewport=node=>node?.localName==="bridge-formula"?node.firstElementChild:node;
  live.querySelectorAll(targets).forEach((node,i)=>{
    const box=viewport(node),focused=box===document.activeElement;
    if(!box||!box.scrollLeft&&node!==center&&!focused)return;
    const width=box.scrollWidth-box.clientWidth;
    saved.push({i,source:node.source,fraction:width>0?box.scrollLeft/width:0,active:node===center,focused});
  });
  if(!saved.length)return;
  return body=>{
    const formulas=body.querySelectorAll(targets);
    let anchor;
    for(const {i,source,fraction,active,focused} of saved){
      const node=formulas[i],box=viewport(node);
      if(!box||node.source!==source)continue;
      if(fraction)box.scrollLeft=fraction*(box.scrollWidth-box.clientWidth);
      if(focused&&document.activeElement===document.body){
        // The new scroll region has not yet reached its ResizeObserver.
        if(!box.hasAttribute("tabindex"))box.tabIndex=-1;
        box.focus({preventScroll:true});
      }
      if(active)anchor=box;
    }
    return anchor;
  };
}
// A long reply can move from a rolling tail to a different tail and
// eventually back to the full message. Translate only unique overlaps
// within a verified message. Use DOM text offsets, never UTF-8 byte counts.
function clippedShift(old,text,final=false){
  if(!old||!text||Math.min(old.length,text.length)<256)return;
  const part=final?old:text.slice(0,256),body=final?text:old;
  const at=body.indexOf(part);
  if(at<=0||body.indexOf(part,at+1)>=0)return;
  if(final)return at;
  if(text.indexOf(part,1)<0&&text.startsWith(old.slice(at)))return -at;
}
// The first complete formula can turn a single plain text node into Markdown
// mid-stream. Preserve the same source offsets as the final watch handoff.
function replyReading(live,source,following,{plan=false,shift=0}={}){
  const view=$("scroll"),selection=getSelection();
  const matching=!!shift||source?.startsWith(plan?live.textContent:live.replySource);
  // A drag can start in an older message and end in this reply. Removing
  // the live row otherwise expands the selection to the entire new message.
  const span=(!mobile||plan||shift)&&selection?.rangeCount&&!selection.isCollapsed&&selection.getRangeAt(0);
  const start=span?.startContainer,inside=span&&live.contains(span.endContainer);
  // A watch can publish another record immediately before this reply.
  // Do not silently select that new row either.
  function preceding(node){
    const row=node.closest(".delta,.msg");
    return row?.previousElementSibling||(row?.parentElement===$("flow")?$("messages").lastElementChild:null);
  }
  const prior=inside&&!plan&&!live.contains(start)&&start.nodeType===Node.TEXT_NODE&&view.contains(start)&&
    start.parentElement.closest(".msg .bubble")&&{text:start.data,offset:span.startOffset,row:preceding(live)};
  const picked=inside&&(prior||matching&&live.contains(start));
  if(following&&!picked&&!live.firstElementChild)return;
  const bounds=view.getBoundingClientRect(),rect=live.getBoundingClientRect();
  const x=bounds.left+bounds.width/2,y=bounds.top+bounds.height/2;
  const range=(plan||shift)&&picked&&selection.getRangeAt(0);
  const selected=range&&visibleWithin(range,view)&&range.getBoundingClientRect().height<bounds.height/2;
  const reading=!following&&(selected||rect.top<=y&&y<rect.bottom);
  // Formula indices change when the prefix disappears or comes back.
  const math=matching&&!shift&&live.firstElementChild;
  const center=reading&&math&&document.elementFromPoint(x,y)?.closest("bridge-formula");
  const formulas=math?formulaReading(live,center):null;
  if(!reading&&!picked&&!formulas)return;
  const point=reading&&matching&&!center?.firstElementChild&&(selected?range:readingPoint(live,x,y));
  function at(target,offset){
    if(target===live&&(plan||!live.firstElementChild))return (offset?live.textContent.length:0)+shift;
    for(const {node,start,end,base} of replyRuns(live,shift?live.replySource??live.textContent:source))
      if(node===target&&offset>=base&&offset-base<=end-start)return start+offset-base+shift;
  }
  const reverse=picked&&selection.focusNode===start&&selection.focusOffset===span.startOffset;
  const from=picked&&!prior&&at(start,span.startOffset);
  const to=picked&&matching?at(span.endContainer,span.endOffset):undefined;
  const index=point&&at(point.startContainer,point.startOffset);
  const anchor=center?.firstElementChild||point;
  const offset=anchor?anchor.getBoundingClientRect().top-bounds.top:0;
  return body=>{
    if(!body?.isConnected){
      if(prior)selection.removeAllRanges();
      return;
    }
    const formula=formulas?.(body);
    function locate(index,last=false,limit){
      if(index==null||index<0)return;
      for(const {node,start,end,base} of replyRuns(body,source)){
        // Leading Markdown syntax may vanish. Move only inward and never
        // beyond the selected source or into a clipped-away prefix.
        if(index<start)return start<limit?[node,base]:undefined;
        if(index<end||last&&index===end)return [node,base+index-start];
      }
    }
    if(picked){
      const a=prior?[start,prior.offset]:locate(from,false,to),b=locate(to,true);
      // An unseen prefix restored ahead of a clipped tail would also be
      // inside a cross-message selection. Never include that text silently.
      if(prior&&(shift>0||!b||!view.contains(start)||start.data!==prior.text||
          preceding(body)!==prior.row||
          !(start.compareDocumentPosition(body)&Node.DOCUMENT_POSITION_FOLLOWING)))selection.removeAllRanges();
      else if(a&&b){
        if(reverse)selection.setBaseAndExtent(...b,...a);
        else selection.setBaseAndExtent(...a,...b);
      }
    }
    if(!reading)return;
    const target=point&&locate(index),range=document.createRange();
    if(target){
      range.setStart(...target);
      // A collapsed caret at the start of a line can land on the
      // previous line in WebKit. Measure the selected glyph instead.
      if(selected)range.setEnd(target[0],target[1]+1);
    }
    const box=formula?.getBoundingClientRect()||target&&range.getBoundingClientRect();
    const next=body.getBoundingClientRect();
    // A final plan scrolls inside its disclosure. Center the same line there
    // before positioning the outer transcript, or use progress after a rewrite.
    const position=box?.height?box.top-next.top+(plan?body.scrollTop:0):
      (plan?body.scrollHeight:next.height)*(y-rect.top)/rect.height;
    if(plan){
      body.scrollTop=position-body.clientHeight/2;
      if(!atTail(body))pages.readingPlan=body;
    }
    const top=next.top+position-(plan?body.scrollTop:0)-(box?.height?offset:view.clientHeight/2);
    view.scrollTop+=top-view.getBoundingClientRect().top;
  };
}
// Only the exact event identified by the stream may inherit its reading
// position. Measure all live rows before detaching any of them.
function replyHandoff(settled,following){
  const pane=$("flow"),restore=[];
  for(const row of [...pane.children]){
    const record=settled.get(row.partKey),live=row.lastElementChild;
    if(!record||!live.firstChild)continue;
    // The final authorized projection can be shorter than the stream. Map
    // the old offsets, then restore only endpoints found in the visible body.
    const plan=record.role==="plan",text=plan?live.textContent:live.replySource;
    const source=record.truncated&&text?.startsWith(record.text)?text:record.text;
    const part=row.flowPart;
    const clipped=!plan&&part?.clipped&&part.turn&&(!record.turn||part.turn===record.turn)&&
      part.message_ref&&part.message_ref===record.message_ref;
    const shift=clipped?clippedShift(text,source,true):undefined;
    const apply=replyReading(live,source,following,{plan,shift});
    if(apply)restore.push(()=>apply(echoRows.get(record)?.querySelector(plan?"pre":".bubble")));
  }
  for(const row of [...pane.children])if(settled.has(row.partKey))row.remove();
  pane.hidden=!pane.childElementCount;
  return ()=>{for(const apply of restore)apply();};
}
// A managed watch can deliver the first preview before the stream connects.
// Measure it before draw removes the row and the browser clamps scrollTop.
// Without a message reference only the same turn's stream or the new record
// immediately after the last published position can inherit its selection.
function watchHandoff(items,following,stream=false){
  const prior=pages.tail?.at(-1);
  if(!prior?.streaming||!current?.managed)return;
  const row=echoRows.get(prior),turn=row?.watchTurn;
  if(!turn||!row.isConnected)return;
  const previous=pages.tail.at(-2)?.position;
  const matches=items.filter((item,i)=>item.role==="assistant"&&!item.streaming&&
    (!item.turn||item.turn===turn)&&item.text?.startsWith(prior.text)&&
    (!prior.message_ref||item.message_ref===prior.message_ref)&&
    (stream?item.turn===turn:prior.position!=null?item.position===prior.position:
      previous!=null&&items[i-1]?.position===previous));
  if(matches.length!==1)return;
  const item=matches[0],restore=replyReading(row.lastElementChild,item.text,following);
  if(restore)return rows=>restore(stream?rows[items.indexOf(item)].lastElementChild:
    echoRows.get(item)?.querySelector(".bubble"));
}
function draw(view,settled){
  if(view.reply_at)taskReplies.observe([{...current,reply_at:view.reply_at,reply_ref:view.reply_ref}]);
  const events=view.events.filter(e=>!e.streaming||!liveAssistant);
  const tail=events.at(-1),prior=pages.tail?.at(-1);
  const changed=pages.previewTop!==undefined&&tail&&
    (tail.position!==prior?.position||tail.text!==prior?.text||events.length!==pages.tail?.length);
  const bottom=nearEnd(changed),container=$("messages"),restoreInteraction=readingInteraction(container);
  const held=messageFiles.pressedAnchor(bottom&&end),selected=selectedOutput();
  const editing=document.activeElement?.closest(".replyCard .answerField :is(textarea,.choice)");
  // Grouping can temporarily detach the live stack and clamp scrollTop.
  // Measure the individual step before messageNodes moves it.
  const local=pages.local,localFocus=local&&container.contains(document.activeElement);
  const restore=bottom?null:local?readingAnchor(container.children,$("scroll"),false,node=>
    ()=>Array.from(container.children).find(r=>r.readPosition===node.readPosition)||
      Array.from($("previous").children).find(r=>r.readPosition===node.readPosition)):
    pages.resuming?resumePosition(container):transcriptAnchor(container);
  if(local)historyCache.handoff(view,events);
  const preview=!liveAssistant&&watchHandoff(events,bottom);
  for(const row of $("flow").children){
    const plan=recordedPlan(row.flowPart,events);
    if(plan)(settled??=new Map()).set(row.partKey,plan);
  }
  const handoff=settled&&replyHandoff(settled,bottom);
  if(pages.resuming)resetPages();
  let displaced;
  // The reader can lose a page to a burst before ever reaching the lazy loader.
  // A tool record can still be open after its call leaves the live window.
  // Preserve the source and its detail cursor even when opened at the end.
  if((!bottom||$("modal").toolSource?.isConnected)&&view.before!=null&&pages.tail?.[0]?.position!=null&&
     events[0]?.position!=null&&events[0].position!==pages.tail[0].position)pages.paging=true;
  // Retain the rows displaced from the current window when a new turn arrives.
  if(!pages.paging)pages.cursor=view.before;
  else if(pages.tail?.length&&events.length&&events[0].position!=null){
    const at=pages.tail.findIndex(e=>e.position===events[0].position);
    if(at<0&&view.before!=null)bridgeGap(view.before,container);
    else if(at<0||!continuesPage(pages.tail,at,events)){resetPages();pages.cursor=view.before;}
    else if(at>0)displaced=frozenRows(pages.tail.slice(0,at),view.before,container,pages.rows);
  }
  pages.tail=events;
  const last=lastReplyEvent(events),latest=last?.followup;
  // A later question or a message from another client can retire the editor.
  // An empty read while switching tasks says nothing about the old question.
  if((last||view.before!=null)&&current&&!view.readFailed&&!pages.resuming&&catalog?.write!==false){
    if(questionDrafts.size)retireSavedAnswers(current,latest);
    // A still-visible editor is newer than its last stored field values.
    if(activeReply?.isConnected)activeReply.retireFor?.(latest);
  }
  const q=latest&&!answeredFollowups.has(followupKey(current,latest))?latest:null;
  let prompt=q&&current.state!=="history"&&!view.pending?.length&&!view.waiting_on&&catalog?.write!==false&&
    !deferredQuestions.has(json([current.session,q.id]))?q:null;
  const replies=new Map(Array.from(document.querySelectorAll("#messages .replyCard,#decisions .replyCard"),
    node=>[node.dataset.request,node]));
  // Reparenting an active IME can commit its preedit as literal text.
  // Hold only this question in place, without delaying a new approval.
  if(q&&catalog?.write!==false&&activeReply?.composing&&activeReply.contains(editing)&&
     replies.get(json([current.session,q.id]))===activeReply){
    const inPanel=$("decisions").contains(activeReply);
    if(inPanel!==!!prompt){
      activeReply.pendingMove=true;
      prompt=inPanel?q:null;
    }
  }
  const afterRows=restore&&!held?[]:null;
  const out=messageNodes(events,{...view,prompt,question:q},{container,replies,afterRows,liveWindow:true});
  if(view.readFailed){
    const row=current;
    const retry=button("读取会话失败，点击重试","border earlier",()=>{
      if(pagingFocus(retry,$("scroll")))$("scroll").focus({preventScroll:true});
      return openTask(row);
    });
    out.push(retry);
  }else if(!events.length&&!snapshot?.active_turn&&view.before==null&&!pages.paging)out.push(el("p",current.state==="history"?"没有可显示的消息":"想让 "+names[current.engine]+" 做什么？","center welcomePrompt"));
  pageControl();
  if(displaced)appendRows(displaced);
  updateRows(container,out);
  joinActivity($("previous").lastElementChild,out[0]);
  restoreInteraction?.();
  // Do not move focus to a potentially different action in the new snapshot.
  if(localFocus&&document.activeElement===document.body)$("scroll").focus({preventScroll:true});
  reconcileFlow(events,selected);
  if(mobile)phone.syncToolSheet(events,current);
  if(view===snapshot&&!pages.resuming&&!view.readFailed&&current&&catalog?.write!==false&&questionDrafts.size){
    // A reply can disappear while the reader is on a different task.
    // A blocking request expires. An ordinary follow-up is still user text.
    for(const [key,draft] of questionDrafts){
      if(draft.scope!==answerScope(current)||!sameDraftThread(draft.ref,current))continue;
      if(draft.blocking&&current.state!=="history"&&!view.pending?.some(q=>q.request===draft.request))
        questionDrafts.delete(key);
    }
  }
  syncOutgoing(events);header();decisions(view.pending||[],prompt,view.waiting_on,replies);
  activeReply=q?document.querySelector("#decisions .replyCard,#messages .replyCard"):null;
  if(held)held();
  else if(bottom)end();
  else{
    restore?.();
    // A watch preview can typeset a whole paragraph before the stream
    // connects. Its text anchor is more precise than the enclosing row.
    if(afterRows)for(const apply of afterRows)apply();
    if(pages.following)trackTranscript();
    else $("latest").hidden=false;
  }
  handoff?.();
  if(preview)preview();
  // Moving an async question between the transcript and the request panel
  // detaches its controls. Keep typing in that same field, never a replacement.
  if(editing?.isConnected&&editing!==document.activeElement){
    editing.focus({preventScroll:true});
    editing.scrollIntoView({block:"center"});
    if(container.contains(editing)){
      const reader=$("scroll");
      rememberReading(reader,pages,atTail(reader));
      $("latest").hidden=pages.following;
    }
  }
  pages.top=$("scroll").scrollTop;
  conversationNav.sync();
}
function interruptionLine(text){
  const line=el("div",null,"turnEnd");
  line.append(icon("stop"),el("span",text));
  return line;
}
function transcriptNote(e,previous){
  // Only a typed terminal notice is final. Untyped system text may
  // still grow and must retain its disclosure state and keyboard focus.
  if(e.role==="system"&&e.notice==="turn_aborted"&&e.text==="本轮已中断"){
    if(previous?.matches(".turnEnd"))return previous;
    const line=interruptionLine(e.text);
    line.classList.add("note");
    return line;
  }
  if(previous?.matches(".turnEnd"))previous=null;
  const note=previous||el("details",null,"note");
  if(!previous){
    note.open=e.role!=="summary";
    note.append(el("summary",({system:"系统提示",summary:"思考摘要",plan:"执行计划"})[e.role]),el("pre"));
  }
  syncPlainText(note.lastElementChild,e.text||"");
  readingBlock(note.lastElementChild,note.firstElementChild.textContent);
  return note;
}
function messageNodes(events,view,{thread=current,container=document.createDocumentFragment(),liveWindow=false,reader=liveWindow?pages:null,prior=reader?.rows,replies,afterRows}={}){
  const out=[];
  // Scope reuse to one page and one binding. Use position when available.
  // Interactive question cards have their own request-based lifecycle.
  const rows=new Map();
  const scope=reader||prior?json([thread.session??thread.offline?.session,thread.engine]):null;
  function row(event,index,content,render){
    if(!scope){
      const node=render();
      if(thread.offline)node.readPosition=event.position??index;
      return node;
    }
    const key=json([scope,event.position??index,content]);
    const node=render(prior?.get(key));
    if(mobile)node.readPosition=event.position??index;
    prior?.delete(key);
    // Only plain notes can cross from a saved head into a verified live view.
    // Rebuild messages, tools and their actions from the authorized snapshot.
    if(!thread.offline||node.matches(".note"))rows.set(key,node);
    return node;
  }
  const expanded=new Set(Array.from(container.querySelectorAll("details[open]"),d=>d.dataset.id));
  const settled=new Set(Array.from(container.querySelectorAll(".steps"),d=>d.dataset.id));
  const first=current&&thread===current&&!previews.has(current.session)&&promptPreview(events,current);
  if(first){
    const title=taskTitle(current);
    previews.set(current.session,first);
    // A new preview can create or clear a collision with either list.
    if(taskTitle(current)!==title)redrawTaskLists();
  }
  for(let i=0;i<events.length;i++) {
    const e=events[i];
    if(view.prompt && e.followup===view.prompt)continue;
    if(activity(e)){
      const group=[e];
      let turn=e.turn;
      while(activity(events[i+1])){
        const next=events[i+1];
        if(next.turn_boundary||turn&&next.turn&&turn!==next.turn)break;
        turn??=next.turn;
        group.push(events[++i]);
      }
      // A native interruption can lack a turn ID. Consume it only as a
      // terminator, never as a bridge to the next turn's tools.
      const end=events[i+1];
      const stopped=turnInterrupted(end)&&(!turn||!end.turn||turn===end.turn);
      if(stopped&&group.some(item=>item.kind==="tool"))group.push(events[++i]);
      const tail=i===events.length-1;
      // External logs can report progress without an app-server turn handle.
      const active=view.active_turn?(!turn||turn===view.active_turn):
        liveWindow?(view.desktop_running||thread.desktop_running||desktopBusy(thread)):
          reader&&thread.agent_status==="running";
      const live=tail&&active&&(thread!==current||!liveAssistant);
      const start=i-group.length+1;
      // A page boundary can split a group. Reuse its calls by their own
      // positions, independently of which step is first in the new group.
      const step=(event,offset,content,build)=>row(event,start+offset,content,old=>{
        const revision=reader&&json(event);
        if(old&&old.stepRevision===revision)return old;
        const node=build(old);
        node.stepRevision=revision;
        return node;
      });
      const node=row(e,start,["activity",e.turn,e.id],previous=>{
        // A page cut can move a few calls to history while most of their
        // siblings remain live. Extract the prefix into a separate stack.
        if(!reader&&tail&&rollingStack(previous))previous=null;
        return toolGroup(group,expanded,live,thread,settled,previous,step);
      });
      const prefix=activityStack(node).toolPrefix;
      turn??=prefix?.turn??(stopped?end.turn:null);
      const joins=prefix?prefix.joins:!start&&!e.turn_boundary;
      node.interruption=joins&&stopped?{turn}:null;
      node.fragment=!reader&&tail&&!stopped?{turn,joins}:null;
      // Cached pages expire and hand off independently on reconnect. Never
      // move one into the replaceable head of an offline reader.
      node.edge=e.position!=null&&!thread.offline?{joins,turn,live,session:thread.session}:null;
      out.push(node);
      continue;
    }
    if(["system","summary","plan"].includes(e.role)){
      const note=row(e,i,[e.role,e.turn,e.position??e.id??e.timestamp],previous=>transcriptNote(e,previous));
      // Older hosts may leave the stop alone at the start of a page.
      // Keep the note readable while ending the preceding calls once loaded.
      note.interruption=!i&&!thread.offline&&e.position!=null&&turnInterrupted(e)?{turn:e.turn,session:thread.session}:null;
      out.push(note);
      if(liveWindow&&e.role==="plan")echoRows.set(e,note);
      continue;
    }
    if(liveWindow&&thread.managed&&view.active_turn&&e.streaming&&e.role==="assistant"&&e.text&&
       !e.followup&&(!e.turn||e.turn===view.active_turn)){
      const {text,truncated,text_revision,...shape}=e;
      out.push(row(e,i,[shape,view.active_turn],previous=>{
        const node=previous||deltaRow("assistant");
        syncPlainText(node.firstElementChild,truncated?"正在回复 · 已截断":"正在回复");
        node.watchTurn=view.active_turn;
        syncAssistantStream(node.lastElementChild,text,afterRows);
        return node;
      }));
    }else if(e.role==="assistant"&&e.text&&!e.followup&&!e.truncated){
      const {text,text_revision,...shape}=e;
      out.push(row(e,i,shape,previous=>assistantRow(previous,shape,text,thread)));
    }else{
      const interactive=e.followup&&e.followup===view.question&&catalog?.write!==false;
      out.push(row(e,i,e.followup?[e,interactive]:e,previous=>previous||
        messageRow(e,thread,null,interactive?replies:null)));
    }
    if(e.role==="user"&&!e.streaming&&e.delivery!=="rejected"&&(e.text?.trim()||e.attachments?.length))
      out.at(-1).promptEvent=e;
    if(liveWindow)echoRows.set(e,out.at(-1));
  }
  if(reader)reader.rows=rows;
  return out;
}
// Only extend an unchanged message identity and text prefix. Reparse Markdown
// so a partial table, link or fence can change shape when the next chunk lands.
function assistantRow(previous,shape,text,thread){
  const message=previous?.message;
  if(!message||!text.startsWith(message.text)){
    const copy={...shape,text},row=messageRow(copy,thread);
    row.message=copy;
    return row;
  }
  if(text===message.text)return previous;
  const bubble=previous.querySelector(".bubble"),next=document.createDocumentFragment();
  const refs=new Map(),wrap=bubble.parentNode;
  renderResponse(next,text,thread,shape.cwd,refs);
  extendResponse(bubble,next);
  const files=messageFiles.cards(shape,thread,refs,bubble,wrap.querySelector(":scope > .replyFiles"));
  if(files&&!files.parentNode)bubble.after(files);
  message.text=text;
  return previous;
}
function deltaRow(role){
  const row=el("section",null,role==="assistant"?"delta replyDelta":"delta");
  row.append(el("b"),el("pre"));
  return row;
}
// Keep the plain stream fast. When math closes, reuse the final renderer but
// with no project context: transient text can never offer a file action.
function syncAssistantStream(parent,text,afterRows){
  if(parent.replySource===text)return;
  // Once a plain-text prefix (e.g. a pair of prices) failed the math
  // parse, only a new delimiter can justify parsing that prefix again.
  const prior=parent.replySource;
  const plainAppend=prior&&!parent.firstElementChild&&text.startsWith(prior);
  const changed=!plainAppend||/\\[)\]]|\$/.test(text.slice(prior.length-1));
  if(changed&&/\\[)\]]|\$[^$\n]*\$/.test(text)){
    const next=document.createDocumentFragment();
    renderResponse(next,text);
    if(next.querySelector("bridge-formula")){
      const first=parent.firstChild&&!parent.firstElementChild&&parent.isConnected;
      const restore=first?replyReading(parent,text,nearEnd()):null;
      parent.replySource=text;
      extendResponse(parent,next);
      if(restore&&afterRows)afterRows.push(()=>restore(parent));
      else restore?.(parent);
      return;
    }
  }
  parent.replySource=text;
  if(parent.firstElementChild)parent.textContent=text;
  else syncPlainText(parent,text);
}
// A growing single text node can keep both its scroll position and selection.
function syncPlainText(parent,text){
  const old=parent.firstChild;
  if(!old||!text.startsWith(old.data))parent.textContent=text;
  else if(text.length>old.length)appendText(old,text.slice(old.length));
}
function appendText(old,suffix){
  const parent=old.parentNode;
  // A whole-block selection can end at the element boundary just
  // after this text. Anchor it before appending any new characters.
  const sel=getSelection();
  if(sel&&!sel.isCollapsed){
    const edge=(node,i)=>node===parent&&parent.childNodes[i-1]===old;
    if(edge(sel.focusNode,sel.focusOffset)){
      sel.setBaseAndExtent(sel.anchorNode,sel.anchorOffset,old,old.length);
    }else if(edge(sel.anchorNode,sel.anchorOffset)){
      sel.setBaseAndExtent(old,old.length,sel.focusNode,sel.focusOffset);
    }
  }
  old.appendData(suffix);
}
// Reuse only structural Markdown containers. Links and file actions can
// change destinations as syntax completes, so replace those as a unit.
function extendResponse(parent,next){
  let old=parent.firstChild;
  while(old&&next.firstChild){
    const part=next.firstChild;
    if(old.nodeType===Node.TEXT_NODE&&part.nodeType===Node.TEXT_NODE){
      // Closing a Markdown delimiter can shorten the plain-text prefix.
      // Mutate only its tail so a selection in the unchanged part survives.
      if(part.data.startsWith(old.data)){
        if(part.length>old.length)appendText(old,part.data.slice(old.length));
      }else if(old.data.startsWith(part.data))old.deleteData(part.length,old.length-part.length);
      else break;
    }else if(old.localName==="bridge-formula"&&old.source===part.source){
      // The mounted node contains typeset HTML and MathML, the new one only source.
    }else if(!old.isEqualNode(part)){
      if(old.nodeType!==Node.ELEMENT_NODE||old.tagName!==part.tagName)break;
      if(old.matches(".fileLink")&&part.matches(".fileLink")){
        // Touch feedback and menu state are transient. Keep the actual button.
        if((old.dataset.fileName??old.textContent)!==(part.dataset.fileName??part.textContent)||
            json(old.fileReference)!==json(part.fileReference))break;
      }else if(old.className!==part.className)break;
      else if(old.matches(".snippet")){
        const pre=old.lastChild,source=part.lastChild.textContent;
        if(old.firstChild.firstChild.data!==part.firstChild.firstChild.data)break;
        if(source!==pre.textContent){
          extendResponse(pre,part.lastChild);
          const copy=old.querySelector("button");
          copy.disabled=!source;copy.textContent="复制";
        }
      }else if(old.matches(".markdownTable,table,tr,th,td,ul,li,h3,h4,blockquote,code,strong,.imageReference")||
          old.localName==="ol"&&old.start===part.start){
        extendResponse(old,part);
      }else break;
    }
    old=old.nextSibling;part.remove();
  }
  while(old){const dropped=old;old=old.nextSibling;dropped.remove();}
  while(next.firstChild)parent.append(next.firstChild);
  if(parent.matches?.(".snippet pre,.markdownTable"))readingBlock(parent);
}
function messageRow(e,thread,status,replies){
  const agent=e.role==="assistant",row=el("section",null,agent?"msg":"msg me");
  if(agent)row.append(badge(thread.engine));
  const wrap=el("div",null,"copy");
  const label=agent?names[thread.engine]:e.role==="peer"?"协作消息":"我";
  const bubble=el("div",null,"bubble"),refs=agent?new Map():null;
  if(agent&&e.followup&&replies){
    bubble.append(replies?.get(json([thread.session,e.followup.id]))||followupCard(e.followup,thread));
  }else if(agent&&e.followup){
    const record=el("details",null,"questionRecord"),questions=e.followup.questions;
    record.append(el("summary",questions.length>1?questions.length+" 个提问":questions[0].question));
    for(const item of questions){
      if(questions.length>1)record.append(el("b",item.question));
      for(const option of item.options||[])record.append(el("p",option.label));
    }
    if(record.childElementCount>1)bubble.append(record);
    else bubble.textContent=questions[0].question;
  }else if(agent){
    renderResponse(bubble,e.text||"",thread,e.cwd,refs);
  }else bubble.textContent=e.text||"";
  if(e.truncated)bubble.append(el("small"," … 已截断"));
  row.setAttribute("aria-label",label);
  if(e.role==="peer")wrap.append(el("div",label,"who"));
  const footer=messageFooter(e,agent);
  if((thread?.session||thread?.offline)&&e.text&&!e.followup)
    messageActions.bind(bubble,footer,()=>e.text,e.truncated,thread.savedUntil);
  if(status)footer.prepend(el("span",status));
  const files=messageFiles.cards(e,thread,refs,bubble);
  if(files&&!agent)wrap.append(files);
  if(agent||bubble.hasChildNodes()||!files)wrap.append(bubble);
  if(files&&agent)wrap.append(files);
  if(e.role==="user"&&["rejected","unknown"].includes(e.delivery)){
    const message=e.delivery==="rejected"?"引擎未接受这条追加指令":"未能确认是否送达，请先核对会话";
    const notice=el("small",message,"problem");
    notice.setAttribute("role","status");wrap.append(notice);
  }
  wrap.append(footer);
  row.append(wrap);return row;
}

let decisionKey="",activeReply,answerErrorId=0;
const deferredQuestions=new Set();
// A local visit may move the card between the transcript and the composer.
// Store only editable answers, never approvals, buttons or submission state.
const questionDrafts=new Map();
let answerRevision=0;
// A late refusal can arrive while the user is reading a different task.
// Remember only that this live request needs attention, never submitted values.
const refusedAnswers=new Set();
function keepAnswers(){
  for(const card of document.querySelectorAll("#decisions .decision,#messages .replyCard"))
    card.keepAnswers?.();
}
function lastReplyEvent(events){
  return events.findLast(e=>e.followup||e.role==="user"||e.role==="peer");
}
const latestFollowup=events=>lastReplyEvent(events)?.followup;
function answerLimit(item,array){
  if(item.answerType==="integer"||item.answerType==="number"){
    const integer=item.answerType==="integer";
    const min=Number.isFinite(item.minimum)?item.minimum:-Infinity;
    const max=Number.isFinite(item.maximum)?item.maximum:Infinity;
    const range=Number.isFinite(min)?Number.isFinite(max)?" "+min+" 至 "+max+" 之间的":"不小于 "+min+" 的":
      Number.isFinite(max)?"不大于 "+max+" 的":"";
    const hint="填写"+range+(integer?"整数":"数字");
    // Keep the original digits for the host. A numeric keypad can omit the minus sign.
    return {hint,inputMode:min>=0?(integer?"numeric":"decimal"):"text",valid:raw=>{
      let n;
      try{n=JSON.parse(raw);}catch{return false;}
      return Number.isFinite(n)&&n>=min&&n<=max&&(!integer||/^-?\d+$/.test(raw));
    }};
  }
  const limit=n=>Number.isSafeInteger(n)&&n>=0?n:null;
  const min=limit(array?item.minItems:item.minLength)||0,max=limit(array?item.maxItems:item.maxLength);
  if(!min&&max===null)return;
  const range=min===max?min:max===null?"至少 "+min:!min?"最多 "+max:min+"–"+max;
  return {min,max,hint:(array?"选择 ":"填写 ")+range+(array?" 项":" 个字符")};
}
function answerScope(row){
  return json([row.session,row.engine,row.project,answerRevision]);
}
// A newer follow-up can replace a visible card or arrive while another
// task is selected. Both paths leave delivery recovery to the receipt.
function recoverAnswer(session,{key,text},keep=keepUnsentForSession){
  const r=attempts.get(session);
  if(!text||answeredFollowups.has(key)||r?.followup===key&&(r.outgoing||r.accepted)||
     [...unconfirmed].some(item=>item.followup===key)||
     keep===keepUnsentForSession&&r?.unsent?.some(item=>item.followup===key&&item.text===text))return;
  keep(session,text,key);
}
// A press only tracks the card's revision. Never copy answers into input guards.
function invalidateDecisionPress(card){
  card.decisionRevision=(card.decisionRevision||0)+1;
}
// A blocking question belongs to its live request. A non-blocking question
// sends a normal message. Never manufacture a decision from chat text.
function questionFields(parent,questions,onChange,{blocking=false}={}){
  const answers=[];
  function changed(input){
    invalidateDecisionPress(parent);
    onChange(input);
  }
  const owner=current,ref=owner?.thread_ref||null;
  const key=()=>json([answerScope(owner),blocking,parent.dataset.request,questions]);
  const initial=key(),draft=questionDrafts.get(initial);
  // A managed task can ask its first question before the roster reports
  // the native thread. Never transfer an answer between two known threads.
  const saved=draft&&sameDraftThread(draft.ref,owner)?draft.fields:null;
  questionDrafts.delete(initial);
  parent.keepAnswers=()=>{
    if(current?.session!==owner.session||answerScope(current)!==answerScope(owner)||!sameDraftThread(ref,current)||
       mobile&&(!catalog?.write||blocking&&!catalog.decide))return;
    if(blocking&&[...unconfirmed].some(r=>r.session===current.session&&r.request===parent.dataset.request))return;
    const fields=answers.map(input=>input.draft());
    if(!fields.some(f=>f.picked.length||f.text))return;
    // The editor can remain visible through an unrelated grant update.
    // Store only an answer that is still editable under the current grant.
    const history=current.state==="history"?current:null;
    questionDrafts.set(key(),{blocking,history,managed:!history&&current.managed&&current.session,
      title:current.title,request:parent.dataset.request,
      scope:answerScope(current),ref:current.thread_ref||null,fields,reply:parent.pendingReply?.()});
    if(questionDrafts.size>16)questionDrafts.delete(questionDrafts.keys().next().value);
  };
  for(const item of questions){
    const body=el("div",null,"answerField");
    parent.append(body);
    const array=item.array&&item.options?.length;
    // Native form enums accept only their option values. Suggested answers
    // in open questions (and older hosts) still have a free-text editor.
    const single=blocking&&item.options?.length&&["boolean","string"].includes(item.answerType);
    const input=el(array||single?"input":"textarea");
    if(array||single){
      input.type="hidden";
      if(array&&!item.optional)input.value="[]";
    }else{
      input.rows=1;input.placeholder=item.optional?"可选":"输入回答";
    }
    input.required=blocking&&!item.optional&&!array;
    input.setAttribute("aria-label",item.question);
    const limit=blocking&&answerLimit(item,array);
    if(limit?.inputMode)input.inputMode=limit.inputMode;
    const hint=single?(item.optional?"再次选择可取消":"单选"):limit?.hint||(item.multiSelect?"可多选":"");
    const title=hint?item.question+"（"+(item.optional?"选填，":"")+hint+"）":item.question;
    if(item.options?.length){
      body.setAttribute("role","group");
      body.setAttribute("aria-label",title);
    }
    body.append(el("p",title));
    if(item.description)body.append(el("small",item.description));
    const previous=saved?.[answers.length],picked=new Set(previous?.picked),choices=[];
    if(limit)input.limitIssue=()=>{
      if(item.optional&&!input.value.trim())return false;
      if(limit.valid)return !limit.valid(input.value.trim())&&limit.hint;
      const count=array?picked.size:[...input.value].length;
      return (count<limit.min||limit.max!==null&&count>limit.max)&&limit.hint;
    };
    input.draft=()=>({picked:[...picked],text:array?"":input.value});
    if(previous){
      if(array&&picked.size)input.value=json([...picked]);
      else if(!array)input.value=previous.text;
    }
    function sync(){for(const b of choices)b.setAttribute("aria-pressed",String(picked.has(b.dataset.value)));}
    for(const opt of item.options||[]){
      const value=opt.value??opt.label;
      const choice=button(opt.label,"border choice",()=>{
        const clear=picked.has(value)&&(item.multiSelect||item.optional);
        if(!item.multiSelect)picked.clear();
        if(clear)picked.delete(value);else picked.add(value);
        input.value=item.array&&(!item.optional||picked.size)?json([...picked]):[...picked].join(", ");
        sync();changed(input);
      });
      choice.dataset.value=value;choices.push(choice);
      choice.title=opt.description||"";body.append(choice);
      if(opt.description)body.append(el("small",opt.description));
    }
    sync();input.oninput=()=>{picked.clear();sync();changed(input);};
    answers.push(input);body.append(input);
  }
  return answers;
}
function retireSavedAnswers(thread,next){
  const scope=answerScope(thread);
  for(const [key,{reply,ref}] of questionDrafts){
    if(!reply||reply.scope!==scope||reply.id===next?.id||!sameDraftThread(ref,thread))continue;
    questionDrafts.delete(key);
    recoverAnswer(thread.session,reply);
  }
}
function followupCard(q,thread){
  const body=el("section",null,"decision replyCard");
  body.dataset.request=json([thread.session,q.id]);
  body.addEventListener("compositionstart",()=>{body.composing=true;});
  body.addEventListener("compositionend",()=>{
    body.composing=false;
    if(!body.pendingMove)return;
    // Let the IME finish the input event. Re-read the current request set.
    requestAnimationFrame(()=>{
      if(activeReply!==body||!body.isConnected||body.composing||!body.pendingMove||!snapshot)return;
      body.pendingMove=false;
      draw(snapshot);controls();
    });
  });
  const title=el("b","回复提问");
  body.append(title);
  const status=el("small","");
  status.setAttribute("role","status");
  const answers=questionFields(body,q.questions,changed);
  function changed(){
    if(!status.hasAttribute("data-blocked"))status.textContent="";
    if(answers.length>1)title.textContent="回复提问 · 已答 "+answers.filter(a=>a.value.trim()).length+"/"+answers.length;
  }
  changed();
  const bar=el("div",null,"row");
  const defer=()=>{
    deferredQuestions.add(body.dataset.request);
    if(deferredQuestions.size>64)deferredQuestions.delete(deferredQuestions.values().next().value);
    draw(snapshot);
  };
  bar.append(button("稍后回复","quiet deferReply",defer));
  const send=el("button","发送回答","primary");
  const answerText=()=>answers.flatMap(({value},i)=>value.trim()?["「"+q.questions[i].question+"」"+value]:[]).join("\n");
  // A card can outlive the roster row which created it. Refer to the
  // current binding just as the sender does, including a newly supplied ID.
  body.pendingReply=()=>({scope:answerScope(current),id:q.id,key:followupKey(current,q),text:answerText()});
  body.retireFor=next=>{
    if(next?.id===q.id||thread.session!==current?.session||answerScope(current)!==answerScope(thread)||
       !sameDraftThread(thread.thread_ref||null,current))return;
    recoverAnswer(thread.session,body.pendingReply());
  };
  function warn(message){
    status.textContent=message;
    status.scrollIntoView({block:"center"});
  }
  send.onclick=event=>{
    if(!body.isConnected||send.disabled||thread.session!==current?.session)return;
    if(event.detail&&repeatDecision(event))return;
    const answer=answerText();
    if(!answer)return warn("请先选择或输入回答。");
    if(!fitsMessage(answer))return warn("回答过长，请精简到 32 KiB 以内。");
    if(event.detail)lastDecisionTap={x:event.clientX,y:event.clientY,time:event.timeStamp};
    status.textContent="";
    sendFollowup(q,answer);
  };
  bar.append(send);
  body.append(status,bar);
  return body;
}
function syncFollowup(card,blocked,locked){
  const button=card.querySelector(".primary");
  if(button.disabled!==!!blocked)button.disabled=!!blocked;
  for(const field of card.querySelectorAll(".choice,textarea,input"))if(field.disabled!==locked)field.disabled=locked;
  const status=card.querySelector("small[role=status]");
  if((blocked||status.hasAttribute("data-blocked"))&&status.textContent!==blocked)status.textContent=blocked;
  status.toggleAttribute("data-blocked",!!blocked);
}
// Tool details and other requests may arrive in one update. Both layout
// passes follow the same visible control. Receipts can replace the action.
function answerAnchor({rows,actions=false}={}){
  const field=document.activeElement;
  if(!field?.closest("#decisions .answerField")&&!(actions&&keyboardDecision(field)))return;
  if(!rows||rows.includes(field.closest(".decision")))return readingAnchor([field],$("decisions"));
}
// Cards can be replaced while a reply is in flight. The binding and request
// identify the only card we may update. Do not retain its DOM or answer values.
function syncReply(r){
  if(current?.session!==r.session)return;
  const card=[...$("decisions").children].find(node=>node.dataset.request===r.request);
  if(!card)return;
  // The receipt can settle before watch removes the form. Leaving the task
  // in that gap must not turn a finished request back into an unsent draft.
  if(!r.check&&(r.accepted||r.rejection==="STALE_REQUEST"))delete card.keepAnswers;
  // A full writer queue rejects before dispatch. A busy status lookup,
  // however, says nothing about delivery of the original decision.
  const restore=answerAnchor(),editable=r.editable||!r.check&&["BAD_DECISION","BAD_INPUT","BUSY"].includes(r.rejection);
  // A long form can end at the bottom of the viewport. Follow its error
  // or status action only while the user is still looking at that request.
  const report=card.querySelector(".replyStatus"),focus=document.activeElement;
  const reveal=(r.check||r.rejection)&&(focus===document.body||card.contains(focus))&&
    readingAnchor([card.querySelector("fieldset"),report],$("decisions"));
  // A keyboard submission may lock and reopen the same form under a pointer.
  if(!editable)invalidateDecisionPress(card);
  card.toggleAttribute("data-correctable",editable);
  for(const field of card.querySelectorAll("button.choice,input,textarea,.row button"))field.disabled=!editable;
  // The normal acknowledgement replaces the action strip in place. An
  // error or a status query needs its own row and may allow a correction.
  const progress=!editable&&!r.check&&!r.rejection&&!r.failed;
  report.classList.toggle("problem",!progress);
  report.parentElement.classList.toggle("pending",progress);
  const keyboard=dialogKeys&&card.contains(focus)&&focus.matches(".row button,.replyStatus button");
  showReceipt(report,r);
  if(keyboard&&!r.check){
    report.tabIndex=-1;report.focus({preventScroll:true});
  }
  if(restore)restore();
  else if(reveal)(report.querySelector("button")||report).scrollIntoView({block:"nearest"});
}
// A request may precede its tool event. Refresh only that part of the card
// so a new snapshot never replaces the answer or the focused approval button.
const approvalTools=new WeakMap();
function syncApprovalTools(panel,items){
  let restore;
  for(const q of items){
    if(!q.item)continue;
    const card=[...panel.children].find(node=>node.dataset.request===q.request);
    if(!card)continue;
    const tool=snapshot?.events?.find(e=>e.kind==="tool"&&e.id===q.item);
    const prior=approvalTools.get(card),key=json(tool);
    if(prior?.key===key)continue;
    restore??=answerAnchor({actions:true});
    if(!tool){prior?.node.remove();approvalTools.delete(card);continue;}
    // The request owns this tool row. Replacing it resets the output's own
    // scroll position and breaks focus restoration when a phone sheet closes.
    const node=toolCard(tool,true,current,prior?.node);
    if(!prior)card.querySelector(".decisionActions").before(node);
    approvalTools.set(card,{key,node,event:tool});
  }
  restore?.();
  if(mobile)phone.syncApprovalSheet(approvalTools);
}
// Resolving a card can move a different decision under the same finger.
// Keep only the last pointer position, never the request or its contents.
let lastDecisionTap;
const repeatDecision=event=>repeatTap(lastDecisionTap,event);
function decisions(items,followup,waiting,replies){
  const notice=!items.length&&waiting&&({question:"回答问题",approval:"审批",both:"审批和回答问题"})[waiting];
  const subscribe=notice&&has("observe");
  // controls() may refresh the terminal notice independently of draw().
  if(notice&&!replies&&activeReply?.composing&&$("decisions").contains(activeReply))
    followup=latestFollowup(snapshot.events);
  const panel=$("decisions"),key=json([current?.session,items.map(q=>q.request),followup?.id,notice,subscribe]);
  if(key===decisionKey)return syncApprovalTools(panel,items);
  const existing=new Map(Array.from(panel.children,node=>[node.dataset.request,node]));
  // A real question or approval must be reachable even inside a lesson.
  // Do not let the next tap meant for the guide accept a newly exposed action.
  const interrupted=mobile&&(items.some(q=>!existing.has(q.request))||
    followup&&!existing.has(json([current.session,followup.id])))&&tour.interrupt();
  const rows=[];
  const focused=dialogKeys&&document.activeElement?.closest("#decisions .decision:not(.replyCard)");
  decisionKey=key;panel.hidden=!items.length&&!followup&&!notice;
  if(notice){
    const body=el("section",null,"decision terminalWait"),details=el("div");
    details.append(el("b","等待"+notice),el("span","本次请在原终端处理"));
    body.append(details);
    if(subscribe)body.append(button("接收审批与提问","quiet",()=>commandMenu("observe")));
    rows.push(body);
  }
  for(const q of items){
    if(existing.has(q.request)){rows.push(existing.get(q.request));continue;}
    const session=current.session,body=el("section",null,"decision");
    const answerKey=json([session,q.request]);
    body.dataset.request=q.request;
    body.append(el("b",q.title));
    if(q.reason)body.append(el("p",q.reason));
    const question=q.kind==="question";
    const alert=el("div","","problem replyStatus");
    alert.setAttribute("role","status");
    if(question&&refusedAnswers.has(answerKey)){
      body.setAttribute("data-correctable","");
      alert.textContent="上次回答未通过校验，请重新填写。";
    }
    function checkAnswer(input,index){
      const field=input.parentElement,prior=field.querySelector(".answerError");
      const target=input.type==="hidden"?field:input;
      const number="第 "+(index+1)+" 项";
      const fits=fitsBytes(input.value,4096),limit=fits&&input.limitIssue?.();
      const issue=input.required&&!input.value.trim()?"请填写"+number+"回答。":
        limit?number+"请"+limit+"。":
        !fits?number+"回答超过 4 KiB，请精简后再提交。":"";
      if(issue){
        const warning=prior||el("div","","problem answerError");
        if(!prior){
          warning.id="answerError"+(++answerErrorId);
          warning.setAttribute("role","alert");
          field.insertBefore(warning,input.type==="hidden"?field.querySelector(".choice"):null);
          target.setAttribute("aria-invalid","true");
          target.setAttribute("aria-describedby",warning.id);
        }
        if(warning.textContent!==issue)warning.textContent=issue;
      }else if(prior){
        prior.remove();target.removeAttribute("aria-invalid");target.removeAttribute("aria-describedby");
      }
      return !!issue;
    }
    let submittedTap,correctedTap;
    const answers=question?questionFields(body,q.questions,input=>{
      if(body.hasAttribute("data-correctable")){
        refusedAnswers.delete(answerKey);
        body.removeAttribute("data-correctable");
        correctedTap=submittedTap;alert.textContent="";
      }
      if(input.parentElement.querySelector(".answerError"))checkAnswer(input,answers.indexOf(input));
    },{blocking:true}):[];
    if(!question){
      const details=Object.fromEntries(Object.entries(q).filter(([key,val])=>
        !["request","kind","title","reason","questions","decisions","item"].includes(key)&&val!=null));
      if(Object.keys(details).length)body.append(el("pre",JSON.stringify(details,null,2)));
    }
    const reply=(decision,event)=>{
      if(!body.isConnected)return;
      const values=decision==="answer"?answers.map(a=>a.value):[];
      if(decision==="answer"){
        const [invalid]=answers.filter(checkAnswer);
        if(invalid){
          // Array answers use a hidden input. Bring the choices into view
          // without transferring focus to an invisible field.
          const target=invalid.type==="hidden"?invalid.parentElement.querySelector(".choice"):invalid;
          target?.focus({preventScroll:true});
          invalid.parentElement.querySelector(".answerError").scrollIntoView({block:invalid.type==="hidden"?"start":"end"});
          return;
        }
      }
      if(event.detail)lastDecisionTap={x:event.clientX,y:event.clientY,time:event.timeStamp};
      submittedTap=decision==="answer"&&event.detail?lastDecisionTap:null;
      return resolveDecision(session,q,decision,values);
    };
    const bar=el("fieldset",null,"row");
    bar.setAttribute("aria-label",q.title);
    // The whole request stays locked through acknowledgement, including the clicked button.
    const labels={cancel:"取消本轮",deny:question?"跳过":"拒绝",answer:"提交回答",approve:"允许本次"};
    const available=q.decisions||(question?["deny","answer"]:["deny","approve"]);
    for(const action of ["cancel","deny","answer","approve"]){
      if(!available.includes(action))continue;
      const b=el("button",labels[action],action==="answer"||action==="approve"?"primary":"border danger");
      if(interrupted)guardRepeat(b);
      // An edited, explicitly rejected answer may retry immediately. The
      // exception belongs only to this card and this submission, never Skip.
      const repeatedTap=e=>repeatDecision(e)&&!(action==="answer"&&correctedTap===lastDecisionTap);
      let repeated;
      b.onpointerdown=e=>{repeated=repeatedTap(e);};
      // A discarded double click must not leave Enter aimed at the
      // next request that appeared under the pointer.
      b.onmousedown=e=>{if(repeated||repeatedTap(e))e.preventDefault();};
      b.onpointercancel=()=>{repeated=false;};
      b.onclick=e=>{
        // Count a long press from contact, even if released after the guard.
        if(e.detail){
          const ignore=repeated||repeatedTap(e);
          repeated=false;
          if(ignore)return;
        }
        return reply(action,e);
      };
      bar.append(b);
    }
    const actions=el("div",null,"decisionActions");
    actions.append(bar,alert);body.append(actions);rows.push(body);
  }
  if(followup){
    const id=json([current.session,followup.id]);
    rows.push(existing.get(id)||replies?.get(id)||followupCard(followup,current));
  }
  // Keep a surviving request in place as earlier cards disappear. A new
  // set starts at its title instead of inheriting the previous actions' offset.
  const restore=answerAnchor({rows,actions:true})||readingAnchor(rows,panel);
  updateRows(panel,rows);
  syncApprovalTools(panel,items);
  // An unrelated request must not replace a focused status query.
  for(const r of unconfirmed)if(r.request&&!existing.has(r.request))syncReply(r);
  if(restore)restore();else panel.scrollTop=0;
  // WebKit restarts Tab at the sidebar when a focused request disappears.
  // Continue from a neutral container, never from another approval button.
  if(focused&&!focused.isConnected&&document.activeElement===document.body){
    const index=[...existing.values()].indexOf(focused);
    const next=rows[Math.min(index,rows.length-1)]?.querySelector(":scope>b")||$("composer");
    next.tabIndex=-1;next.focus({preventScroll:true});
  }
}

// Hand off only exact text interactions, never file access or a changed copy.
const echoRows=new WeakMap();
function handoffInteraction(draft,event){
  if(!event.text||event.text!==draft.text||event.truncated||event.followup)return;
  const row=echoRows.get(event),old=[...$("outgoing").children].find(n=>n.draft===draft);
  if(!old||!row?.isConnected)return;
  const focus=document.activeElement;
  if(old.contains(focus)&&focus.matches(".copyAnswer,.messageMore")){
    const selector=focus.classList.contains("copyAnswer")?".copyAnswer":".messageMore";
    row.querySelector(selector)?.focus({preventScroll:true});
  }
  const selection=getSelection();
  if(!selection||selection.isCollapsed)return;
  const source=old.querySelector(".bubble")?.firstChild,target=row.querySelector(".bubble")?.firstChild;
  if(source?.nodeType===Node.TEXT_NODE&&target?.nodeType===Node.TEXT_NODE&&source.data===target.data&&
    selection.anchorNode===source&&selection.focusNode===source)
    selection.setBaseAndExtent(target,selection.anchorOffset,target,selection.focusOffset);
}

// Local delivery feedback never enters the transcript, tool cursors or task title.
function showOutgoing(draft,status){
  const pane=$("outgoing"),rows=[];
  const previous=[...pane.children];
  function append(item,label){
    const files=item.local;
    const text=typeof item==="string"?item:!files?item.caption:fileOnly(item)?"":item.text;
    if(!text&&!files?.length)return;
    let row=previous.find(n=>n.draft===item&&n.files===files);
    if(row)syncPlainText(row.querySelector(".messageFooter span"),label);
    else{
      const attachments=files&&messageFiles.localAttachments(files);
      row=messageRow({role:"user",text,attachments},current,label);
      row.draft=item;row.files=files;
    }
    rows.push(row);
  }
  for(const prior of pages.submitted||[])append(prior,"已提交，正在同步…");
  if(draft)append(draft,status);
  // A message written during a reply goes below the text already visible.
  // When the reply starts after the send, preserve the usual question-first order.
  const flow=$("flow");
  if(rows.at(-1)?.draft.afterFlow){
    if(pane.nextElementSibling===flow)flow.after(pane);
  }else if(flow.nextElementSibling===pane)flow.before(pane);
  if(!rows.length){
    // First watch releases the preview and starts the actual send in the
    // same turn. Keep one delay across both rows, including on slow hosts.
    if(!pane.hidden)queueMicrotask(()=>{
      if(!pane.hidden)return;
      clearTimeout(pane.feedback);pane.feedback=null;pane.classList.remove("delivering");
    });
    pane.hidden=true;pane.replaceChildren();return;
  }
  pane.feedback??=setTimeout(()=>pane.classList.add("delivering"),180);
  if(previous.length===rows.length&&rows.every((n,i)=>n===previous[i]))return;
  // WebKit clamps scrollTop while replacing the draft with its checked copies.
  const scroll=pane.firstChild&&$("scroll"),follow=scroll&&nearEnd(),top=scroll?.scrollTop;
  pane.hidden=false;
  updateRows(pane,rows);
  if(follow)end();
  else if(scroll)scroll.scrollTop=top;
}

// Only compaction may connect two calls. Errors and decisions stay separate.
function activity(e){
  return e?.kind==="tool"||e?.role==="system"&&e.text==="已压缩上下文";
}
const turnInterrupted=e=>e?.role==="system"&&!e.turn_boundary&&
  (e.notice?e.notice==="turn_aborted":e.text==="本轮已中断");
const activityStack=node=>node.matches(".steps,.liveSteps")?node.lastElementChild:node;
// A rolling window can archive one call per refresh. Fold across known page
// seams, retaining each original control and the cursor that owns its detail.
function joinActivity(left,right,{append=false}={}){
  if(left?.classList.contains("frozenPage"))left=left.lastElementChild;
  if(right?.classList.contains("frozenPage"))right=right.firstElementChild;
  const fragment=left?.fragment,head=right?.edge;
  continueInterruption(left,right);
  if(!fragment||!left.edge||!head?.joins||head.live||left.edge.session!==head.session||
     fragment.turn&&head.turn&&fragment.turn!==head.turn)return;
  const earlier=activityStack(left);
  let stack=activityStack(right);
  // Keep the cost of extending very long tool sequences bounded.
  if(earlier.childElementCount+stack.childElementCount>128)return;
  const tools=activityCalls([...earlier.children,...stack.children]);
  const {joins}=fragment,turn=fragment.turn??head.turn;
  const reading=node=>node.matches(".steps")?node.open:node.querySelector(".record[open],.savedTool[open]");
  const keepOpen=reading(left)||reading(right);
  const restore=readingInteraction(left),restoreNext=right.matches(".steps")?null:readingInteraction(right);
  if(append){
    // Both sides are frozen. Keep the visible history controls in place.
    earlier.append(...stack.children);
    right.remove();
    stack=earlier;
  }else{
    // The right side can still be live and reconcile its own suffix.
    const prefix=stack.toolPrefix;
    stack.toolPrefix={count:earlier.childElementCount+(prefix?.count||0),turn,joins};
    stack.prepend(...earlier.children);
    left.remove();
  }
  syncCompactions(stack);
  const list=tools.length?foldTools(stack,tools,!!right.interruption,keepOpen):stack;
  list.edge={...head,turn,joins};
  list.fragment=right.fragment?{turn,joins}:null;
  list.interruption=joins&&right.interruption?{turn:turn??right.interruption.turn}:null;
  restore?.();
  restoreNext?.();
  return list;
}
// A page cut can split a compacted run. Keep each page's count for the
// next refresh and show the total only on the first line.
function syncCompactions(stack){
  for(let row=stack.firstElementChild;row;row=row.nextElementSibling){
    if(!row.compactions)continue;
    const first=row;
    let count=row.compactions;
    first.hidden=false;
    while(row.nextElementSibling?.compactions){
      row=row.nextElementSibling;
      count+=row.compactions;
      row.hidden=true;
    }
    syncPlainText(first.lastElementChild,"已压缩上下文"+(count>1?" × "+count:""));
  }
}
// A stop can arrive after a running call moved out of the live window.
function activityCalls(rows,interrupted=false){
  const calls=[];
  for(const row of rows){
    if(!row.toolEvent)continue;
    if(interrupted&&row.toolEvent.status==="running")syncToolStatus(row,{...row.toolEvent,status:"unreported"});
    calls.push(row.toolEvent);
  }
  return calls;
}
// A run can outgrow a page before its interruption arrives. Update only
// adjacent frozen fragments, once, retaining their own calls and cursors.
function continueInterruption(node,next){
  let stop=next?.interruption;
  while(stop&&node){
    if(node.classList.contains("frozenPage"))node=node.lastElementChild;
    if(!node?.fragment||stop.session&&stop.session!==node.edge?.session)return;
    const {turn,joins}=node.fragment;
    if(turn&&stop.turn&&turn!==stop.turn)return;
    const calls=activityCalls(activityStack(node).children,true);
    if(node.matches(".steps"))toolSummary(node.firstElementChild,calls,true);
    node.fragment=null;
    stop=node.interruption=joins?{...stop,turn:turn??stop.turn}:null;
    if(!node.previousElementSibling&&node.parentElement?.classList.contains("frozenPage"))node=node.parentElement;
    node=node.previousElementSibling;
  }
}
const callKey=e=>json([e.turn,e.id,e.position]);
const rollingStack=node=>node&&(node.closest(".liveSteps")||node).edge?.live&&!node.toolPrefix&&
  node.matches(".activityLog,.liveSteps")&&!node.closest(".steps");
// Keep original records on the host. Expanded cards request pages lazily.
function toolGroup(group,expanded,live,thread,settled,previous,step=(_e,_i,_key,build)=>build()){
  const folded=previous?.closest(".steps");
  let stack=previous&&activityStack(previous);
  // The prefix belongs to earlier pages. Only reconcile this window's suffix.
  const rows=stack?.toolPrefix?Array.from(stack.children).slice(0,stack.toolPrefix.count):[];
  const interrupted=turnInterrupted(group.at(-1));
  const tools=activityCalls(rows,interrupted);
  let changed=false;
  for(let i=0;i<group.length;i++){
    let e=group[i];
    if(e.role!=="system"){
      // The archive has a call but no result. Do not infer a failed command
      // or change the source event used for receipts and later snapshots.
      if(interrupted&&e.status==="running")e={...e,status:"unreported"};
      tools.push(e);
      const key=callKey(e);
      rows.push(step(e,i,["tool",key],old=>{
        changed=true;
        return toolCard(e,expanded.has(key),thread,old);
      }));
    }else{
      const start=i;
      while(group[i+1]?.role==="system"&&group[i+1].text===e.text)i++;
      const text=e.text+(i>start?" × "+(i-start+1):"");
      rows.push(step(e,start,text,old=>{
        if(old)return old;
        if(turnInterrupted(e))return interruptionLine(text);
        const line=el("div",null,"compaction");
        line.compactions=i-start+1;
        line.append(icon("compact"),el("span",text));
        return line;
      }));
    }
  }
  // The first call, and hence the original group key, can roll off.
  // A split compaction can also replace the first row. Look for a surviving
  // live call before moving any focused or pressed controls.
  if(!stack&&live)stack=rows.find(row=>rollingStack(row.parentElement))?.parentElement;
  stack??=el("div",null,"activityLog");
  if(rows.length!==stack.childElementCount||rows.some((n,i)=>stack.children[i]!==n))updateRows(stack,rows);
  else if(folded&&!changed)return folded;
  if(stack.toolPrefix)syncCompactions(stack);
  // A one-row slice of a collapsed group still owns that choice, even if
  // its nested desktop record was open when the group was closed.
  if(!tools.length||group.length===1&&!folded&&!live)return stack.closest(".liveSteps")||stack;
  const key="steps-"+callKey(tools[0]);
  // The transient stream can clear before the final snapshot. Keep the user's choice.
  if(live&&!interrupted&&!settled?.has(key)){
    // Install the disclosure before the first press. Moving a live stack
    // into a new parent on completion cancels native clicks and Space.
    const current=stack.closest(".liveSteps");
    if(current||stack.isConnected)return current||stack;
    const list=el("details",null,"liveSteps"),title=el("summary");
    title.hidden=true;
    list.open=true;
    list.append(title,stack);
    return list;
  }
  // A reader can open a live call, then focus the composer to ask
  // about it. Only an explicit group collapse should hide that call.
  const reading=!folded&&!settled?.has(key)&&rows.some(row=>row.open);
  return foldTools(stack,tools,interrupted,reading||expanded.has(key));
}
function foldTools(stack,tools,interrupted,open){
  const folded=stack.closest(".steps,.liveSteps"),list=folded||el("details",null,"steps");
  if(list.classList.contains("liveSteps")){
    list.className="steps";
    list.firstElementChild.hidden=false;
    list.open=stack.contains(document.activeElement)||!!stack.querySelector(":active");
  }else if(!folded){
    stack.replaceWith(list);
    list.append(el("summary"),stack);
  }
  if(open)list.open=true;
  list.dataset.id="steps-"+callKey(tools[0]);
  toolSummary(list.firstElementChild,tools,interrupted);
  return list;
}
function toolSummary(title,tools,interrupted){
  const failed=tools.filter(e=>["failed","denied"].includes(e.status)).length;
  const view=describeTool(tools[0]);
  const description=tools.every(e=>describeTool(e).command!==undefined)?"运行了 "+tools.length+" 条命令":"使用了 "+tools.length+" 个工具步骤";
  const label=json([view.icon,description,failed,interrupted]);
  if(title.stepKey!==label){
    title.stepKey=label;
    title.replaceChildren(icon(view.icon),el("span",description));
    if(failed)title.append(el("small",failed+" 步未成功","failed"));
    if(interrupted)title.append(el("small","已中断","interrupted"));
  }
}
// Older hosts can provide a record digest without an ID for tool_detail.
const hasToolRecord=e=>e.record&&typeof e.id==="string"&&e.id.length>0;
function recordButton(parent,session,source){
  return parent?.querySelector(":scope > .toolRecord")||
    button("查看工具记录",mobile?"toolRecord border wide":"toolRecord quiet",()=>{
      const key=callKey(source.toolEvent);
      // The sheet can outlive the button. Follow only this retained call.
      toolRecord(session,source.toolEvent.id,()=>{
        if(callKey(source.toolEvent)!==key)throw Error("工具调用已变化，请重新打开");
        return source.toolEvent.pageEnd;
      });
    });
}
// Project only already-authorized, redacted fields. Full records still require tool_detail.
function decodeTool(value){
  if(typeof value!=="string")return value;
  try{return JSON.parse(value);}catch{return value;}
}
function describeTool(e){
  const input=decodeTool(e.input), args=decodeTool(input?.arguments)??input;
  const action=input?.action||args, name=e.name;
  const status=({running:"正在",failed:"失败 · ",denied:"已拒绝 · ",done:"已",unreported:"未返回结果 · ",unknown:"状态未知 · "})[e.status]||"";
  if(!name)return {title:"工具调用",icon:"tool",label:status?status+"调用工具":"工具调用"};
  // A clipped JSON fragment is neither a shell command nor a search query.
  const fragment=e.truncated&&typeof args==="string"&&(args===e.input||args===input?.arguments);
  const command=args?.cmd??args?.command??(typeof args==="string"?args:"");
  if(/^(commandExecution|exec_command|shell_command|shell|bash|run_command|terminal)$/i.test(name)){
    const argv=Array.isArray(command);
    const value=fragment?"":argv?JSON.stringify(command):typeof command==="string"?command:"";
    return {title:"执行一次命令",icon:"code",label:status+"运行 "+(value||"命令"),command:value,argv};
  }
  if(/^(web_?search(_call)?|search_web|web_?fetch|open_url)$/i.test(name)){
    const list=[action?.query,action?.url,...(Array.isArray(action?.queries)?action.queries:[]),input?.query,typeof args==="string"?args:null];
    const queries=fragment?[]:[...new Set(list.filter(v=>typeof v==="string"&&v.trim()))];
    return {title:"网页搜索",icon:"globe",label:status+"在网页中搜索 "+(queries[0]||""),queries};
  }
  if(/^fileChange$/i.test(name)&&Array.isArray(args?.changes)){
    const changes=args.changes.filter(change=>change&&typeof change==="object");
    return {title:"文件修改",icon:"document",
      label:status+(changes.length?changes.length+" 个文件修改":"文件修改"),changes};
  }
  return {title:name,icon:"tool",label:status+"调用 "+name};
}
// WebKit skips overflow regions during Tab navigation. Include only blocks
// that actually scroll. Growing text may not change a capped block's size.
function readingBlock(target,label){
  if(label)target.setAttribute("aria-label",label);
  readingAreas.unobserve(target);
  readingAreas.observe(target);
}
const readingAreas=new ResizeObserver(entries=>{
  for(const {target} of entries){
    const scrollable=target.scrollHeight>target.clientHeight||target.scrollWidth>target.clientWidth;
    if(scrollable)target.tabIndex=0;
    // Removing tabindex from a focused block drops focus on resize.
    else if(document.activeElement===target)target.tabIndex=-1;
    else target.removeAttribute("tabindex");
  }
  // Local math fonts can rewrap earlier lines without resizing the viewport.
  // Follow once per reader, and never overtake a scroll event still in flight.
  for(const [view,state] of [[$("scroll"),pages],[$("agentMessages"),childReading]]){
    if(!state?.following||!entries.some(({target})=>
      target.parentElement?.localName==="bridge-formula"&&(state.frame||view).contains(target)))continue;
    if(view.scrollTop!==state.top||view.scrollHeight<=state.top+view.clientHeight+1)continue;
    const selection=getSelection(),focus=document.activeElement;
    if(view!==focus&&view.contains(focus)||selection&&!selection.isCollapsed&&view.contains(selection.anchorNode)){
      if(state===pages)trackTranscript();
      else state.onscroll();
    }else reflowReader(view,state);
  }
});
// Both shells render the same redacted fields. Keep links, selections and
// copy buttons alive while output streams into the neighbouring rows.
function toolBlock(box,key,value,label,{syntax=false,link=false}={}){
  const text=typeof value==="string"?value:JSON.stringify(value,null,2);
  const prior=box.querySelector('[data-part="'+key+'"]');
  if(prior?.firstElementChild.textContent===text&&prior.dataset.label===label)return prior;
  let url;
  if(link){
    try{
      const parsed=new URL(text);
      if(["https:","http:"].includes(parsed.protocol)&&!parsed.username&&!parsed.password)url=parsed.href;
    }catch{}
  }
  const row=prior||el("div",null,"part");
  let code=row.firstElementChild;
  if(url)code=button(text,"queryLink",()=>native({action:"openLink",url}));
  else{
    if(!code?.matches("pre"))code=el("pre",null,key);
    readingBlock(code,label);
    if(syntax){
      const tokens=text.match(/^(\s*\S+)(\s+-\S+)?([\s\S]*)$/);
      if(tokens)code.replaceChildren(el("em",tokens[1]),el("strong",tokens[2]||""),tokens[3]);
      else code.textContent=text;
    }else syncPlainText(code,text);
  }
  row.dataset.label=label;row.dataset.part=key;
  const copy=row.lastElementChild||button("","quiet copyPart",async()=>{
    const source=row.firstElementChild.textContent;
    await copyText(source,row);
    if(source!==row.firstElementChild.textContent)return flash("已复制点击时的内容");
    copy.replaceChildren(icon("check"));setTimeout(()=>copy.replaceChildren(icon("copy")),1200);
  },{keepFocus:true});
  copy.setAttribute("aria-label","复制"+label);
  copy.replaceChildren(icon("copy"));
  updateRows(row,[code,copy]);
  return row;
}
function toolPreview(e,view,owner,{linkQueries=false}={}){
  const parts=[],blocks=[],box=owner?.querySelector(":scope > .callBox")||el("div",null,"callBox");
  if(e.truncated)parts.push(owner?.querySelector(".previewLimit")||el("p","预览已截断。","previewLimit"));
  if(view.queries?.length){
    for(const q of view.queries)blocks.push(toolBlock(box,"query"+blocks.length,q,"查询",{link:linkQueries}));
  }else if(view.changes?.length){
    for(const [index,change] of view.changes.entries()){
      const path=typeof change.path==="string"?change.path:"未命名文件";
      const kind=typeof change.kind==="string"?change.kind:change.kind?.type;
      const label=({add:"新增",create:"新增",delete:"删除",remove:"删除",
        update:"修改",modify:"修改"}[String(kind).toLowerCase()]||"修改")+" · "+path;
      let diff=change.diff??change.patch??change.content;
      if(typeof diff!=="string"&&typeof change.oldText==="string"&&typeof change.newText==="string")
        diff="--- 原内容\n+++ 新内容\n"+change.newText;
      if(typeof diff!=="string")diff=JSON.stringify(change,null,2);
      const row=toolBlock(box,"change"+index,diff,label);
      row.classList.add("patchPart");
      blocks.push(row);
    }
  }else if(view.command){
    blocks.push(toolBlock(box,"command",view.command,view.argv?"参数列表":"命令",{syntax:!view.argv}));
  }else if(e.input)blocks.push(toolBlock(box,"input",e.input,e.truncated?"可见输入":"输入"));
  if(e.output)blocks.push(toolBlock(box,"output",e.output,e.truncated?"可见输出":"输出"));
  updateRows(box,blocks);
  if(blocks.length)parts.push(box);
  const extra=(view.command||view.queries?.length)&&e.input!==view.command&&e.input;
  if(e.meta||extra){
    const meta=owner?.querySelector(":scope > .callMeta")||el("details",null,"callMeta");
    const lines=[meta.firstElementChild||el("summary","执行信息")];
    for(const [key,text] of [["meta",e.meta],["input",extra]])if(text){
      const line=meta.querySelector("pre."+key)||el("pre",null,key);
      syncPlainText(line,text);
      readingBlock(line,key==="meta"?"执行信息":"输入");
      lines.push(line);
    }
    updateRows(meta,lines);
    parts.push(meta);
  }
  if(!parts.length&&e.record&&!hasToolRecord(e))
    parts.push(el("p","缺少调用编号，无法查看完整记录。","drawerHint"));
  return parts;
}
// Progress often changes only the output. Preserve the pressed label and
// icon through subsequent updates to the same tool.
function syncToolStatus(row,event,view=describeTool(event)){
  row.toolEvent=event;
  if(row.classList.contains("savedTool"))return syncPlainText(row.firstElementChild,view.label);
  const bar=mobile?row:row.firstElementChild;
  if(bar.toolIcon!==view.icon){
    bar.toolIcon=view.icon;
    bar.replaceChildren(icon(view.icon),el("span"));
  }
  if(bar.title!==view.label)bar.title=view.label;
  syncPlainText(bar.lastElementChild,view.label);
  if(mobile)row.className="activity "+(event.status||"unknown");
  else bar.lastElementChild.className=event.status||"unknown";
}
function toolCard(event,open,thread=current,previous){
  const session=thread.session;
  if(thread.offline)return phone.savedTool(event);
  if(mobile)return phone.tool(event,session,thread,previous);
  const box=previous||el("details",null,"record"),bar=box.firstElementChild||el("summary",null,"tool");
  if(!previous){box.dataset.id=callKey(event);box.open=open;box.append(bar);}
  const description=describeTool(event);
  syncToolStatus(box,event,description);
  // A live window can also contain a full page of folded calls. Build
  // the latest authorized preview on first use, then keep selection and scroll.
  if(!open&&!box.open&&box.childElementCount===1){
    // Toggle can arrive one paint after the disclosure opens. Hydrate
    // on the native summary click, with toggle for programmatic opens.
    bar.onclick=box.materializeTool=()=>toolCard(box.toolEvent,true,thread,box);
    return box;
  }
  bar.onclick=box.materializeTool=null;
  const parts=[bar];
  const files=messageFiles.tool(event,thread,box);
  if(files)parts.push(files);
  const child=childLink(event,thread,box);
  if(child)parts.push(child);
  parts.push(...toolPreview(event,description,box));
  if(hasToolRecord(event))parts.push(recordButton(box,session,box));
  else if(parts.length===1)parts.push(el("small","当前授权或引擎未提供详情。"));
  updateRows(box,parts);
  return box;
}
function changedMirrorTool(){
  sessionModal("工具记录已变化",el("p","当前记录中无法确认这次调用。重新读取会话后，请从工具列表打开。"),
    button("重新读取会话","primary wide",()=>{
      // The stale call can be on a previous page of the same file. Retire
      // those pages when the fresh read succeeds, not while it is pending.
      dismiss();historyContent=null;return readHistory();
    }));
}
function toolRecord(session,call,cursor,raw=false){
  const content=el("pre","", "source"),actions=el("div",null,"recordActions");
  content.tabIndex=0;
  content.setAttribute("aria-label",raw?"原始工具记录正文":"工具记录正文");
  const binding=version;
  const active=()=>binding===version&&current&&inDialog(content);
  let offset=0,revision;
  const more=button("加载更多","border",load,{keepFocus:true});
  async function load(){
    if(!active())return;
    more.textContent="正在读取…";$("dialogError").textContent="";
    try{
      // A live append can move the record to an older page between chunks.
      const before=cursor();
      const read=before=>rpc("tool_detail",{session,before,call,offset,raw});
      let page;
      try{page=await read(before);}
      catch(e){
        if(!active()||e.message!=="NO_HISTORY"||before===cursor())throw e;
        page=await read(cursor());
      }
      if(!active())return;
      if(offset&&revision!==page.revision)throw Error("BAD_CURSOR");
      const first=!offset;
      if(first)content.replaceChildren();
      revision=page.revision;offset=page.next;content.append(page.text);
      if(first){
        content.scrollTop=0;
        if(document.activeElement===$("dialogTitle")&&$("dialogTitle").matches(":focus-visible"))
          content.focus({preventScroll:true});
      }
      const keyboard=more.matches(":focus-visible");
      more.hidden=offset==null;more.textContent="加载更多";toggle.hidden=false;
      if(keyboard){
        if(more.hidden)toggle.focus({preventScroll:true});
        (more.hidden?toggle:more).scrollIntoView({block:"nearest"});
      }
    }catch(e){
      if(!active())return;
      if(mobile&&e.message==="DENIED"){dismiss();return recheckGrant();}
      if(snapshot?.mirror_id&&(!offset&&e.message==="BAD_CURSOR"||e.message==="NO_HISTORY"))
        return changedMirrorTool();
      // A shorter record or a new UTF-8 boundary can invalidate the
      // offset before the host has a chance to return the new revision.
      if(offset&&e.message==="BAD_CURSOR"){
        offset=0;
        $("dialogError").textContent="工具记录已变化，请重试以从头读取。";
      }else if(e.message==="BAD_CURSOR"||e.message==="NO_HISTORY"){
        $("dialogError").textContent="当前页未找到这条工具记录，请重试或从原调用重新打开。";
      }else $("dialogError").textContent=failure(e);
      more.textContent="重试";
    }
  }
  const toggle=button(raw?"返回脱敏视图":"查看原始数据","quiet",()=>{
    if(raw)return toolRecord(session,call,cursor);
    sessionModal("确认查看原始数据",el("p","可能含密钥、文件内容和个人信息。请确认周围环境安全。"),confirmation("仅本次查看","primary wide",()=>toolRecord(session,call,cursor,true)));
  });
  toggle.hidden=!raw;actions.append(more,toggle);
  sessionModal(raw?"原始工具记录":"工具记录",el("p",raw?"当前页的原始记录，可能包含敏感内容":"已遮挡部分敏感字段。命令输出仍可能包含隐私。"),content,actions);
  $("modal").classList.add("recordSheet");
  more.click();
}
