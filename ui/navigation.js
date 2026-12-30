// Guide: docs/components/clients.md
"use strict";
// A directory is a projection of one reader. Native positions are opaque:
// log offsets, managed sequence numbers and CLI cursors are not comparable.
const conversationNav=(()=>{
  let trigger,windowView,bar,rail,root,frame,scrollFrame;
  let mounted=[],chunks=[],items=[],panel,loading,opening,visit,highlight;
  let hover,closing,drag,preview,serial=0;
  const source=()=>pages.local?.row||current;
  const sheetOpen=()=>!!(mobile&&panel&&$("modal").open&&panel.box.isConnected);
  const canRead=()=>current&&online&&!pages.local&&catalog?.conversation_navigation;
  const base=()=>pages.local?pages.local.cursor:pages.cursor;
  const boundary=()=>chunks.length?chunks.at(-1).next:base();
  const active=()=>panel?.box.isConnected&&(!mobile||sheetOpen());
  const view=()=>windowView.hidden?root:windowView;
  function localItem(event,node,chunk,index){
    const files=event.attachments||[],text=event.text?.trim()||"";
    if(event.role!=="user"||event.streaming||event.delivery==="rejected"||
       event.kind==="tool"||!text&&!files.length)return;
    const key=event.position??(node?(node.navId??="row:"+ ++serial):"page:"+chunk.before+":"+index);
    return {key,node,chunk,index,text,position:event.position,timestamp:event.timestamp,attachments:files.length,
      images:files.filter(file=>file.mime?.startsWith("image/")).length};
  }
  function collect(){
    mounted=[];
    for(const node of root.querySelectorAll("#previous .msg.me,#messages .msg.me")){
      const item=node.promptEvent&&localItem(node.promptEvent,node);
      if(item)mounted.push(item);
    }
    const seen=new Set(mounted.map(item=>item.key)),extra=[];
    // Newer rows win when a cache handoff or manual scroll has moved a page
    // into the main document. Never collapse two identical user messages.
    for(const chunk of chunks){
      for(let i=chunk.items.length-1;i>=0;i--){
        const item=chunk.items[i];
        if(!seen.has(item.key)){seen.add(item.key);extra.push(item);}
      }
    }
    items=extra.reverse().concat(mounted);
  }
  function sync(){
    if(!trigger||frame)return;
    frame=requestAnimationFrame(()=>{
      frame=0;
      if(!source()||root.hidden||pages.resuming){reset();return;}
      // Retire pages which are now in the reader, keeping the older chain.
      if(chunks.length&&chunks[0].before!==base()){
        const at=chunks.findIndex(chunk=>chunk.before===base());
        chunks=at<0?[]:chunks.slice(at);
      }
      collect();
      trigger.hidden=!items.length&&base()==null;
      updateMarks();
      updateBar();
      if(active()){
        render();
        if(panel.offline&&canRead()){
          panel.offline=false;panel.error="";
          load();
        }
      }
    });
  }
  function currentKey(){
    if(!visit&&atTail(root))return mounted.at(-1)?.key;
    if(!windowView.hidden)return visit?.key;
    const line=root.getBoundingClientRect().top+root.clientHeight*.25;
    // The visible rows are in document order, even for nonmonotonic CLI IDs.
    let low=0,high=mounted.length;
    while(low<high){
      const mid=(low+high)>>1;
      if(mounted[mid].node.getBoundingClientRect().top<=line)low=mid+1;
      else high=mid;
    }
    return mounted[Math.max(0,low-1)]?.key;
  }
  function updateMarks(){
    const height=drag?.height??root.clientHeight;
    if(mobile){
      rail.hidden=trigger.hidden||height<186;
      if(rail.hidden&&drag)cancelDrag();
    }
    if(trigger.hidden||rail.hidden)return;
    const rows=drag?.rows||items;
    const n=mobile?Math.min(19,Math.floor((height-144)/11),rows.length||3):
      Math.min(Math.max(1,Math.floor((height-24)/9)),28,rows.length||3);
    if(mobile&&!drag){
      const size=Math.min(height-144,Math.max(72,(n-1)*12+22))+"px";
      if(rail.style.height!==size)rail.style.height=size;
    }
    if(rail.childElementCount!==n)
      rail.replaceChildren(...Array.from({length:n},()=>el("i")));
    const key=drag?.rows?null:currentKey(),at=drag?.index??rows.findIndex(x=>x.key===key);
    const tick=at<0?-1:Math.round(at*(n-1)/Math.max(1,rows.length-1));
    for(let i=0;i<n;i++)rail.children[i].classList.toggle("here",i===tick);
  }
  // The round button remains the accessible path to the same directory.
  // Keep the narrow touch strip outside the scroll container and off the text.
  function bindScrubber(){
    preview=el("div");
    preview.id="outlinePreview";preview.setAttribute("aria-hidden","true");
    rail.hidden=preview.hidden=true;
    trigger.before(rail,preview);
    rail.oncontextmenu=e=>e.preventDefault();
    rail.onpointerdown=e=>{
      if(!e.isPrimary||e.button!==0||drag||opening||active()||tour.active())return;
      // WebKit can otherwise start a native text drag outside the strip
      // and never deliver the matching pointerup.
      e.preventDefault();
      rail.setPointerCapture(e.pointerId);
      const d=drag={id:e.pointerId,x:e.clientX,y:e.clientY,start:e.clientY,
        rect:rail.getBoundingClientRect(),height:root.clientHeight};
      d.hold=setTimeout(()=>startDrag(d),190);
    };
    rail.onpointermove=e=>{
      if(drag?.id!==e.pointerId)return;
      // Slide left to abandon the jump, even outside the original strip.
      if(e.clientX<drag.x-66){cancelDrag();return;}
      const moved=Math.abs(e.clientY-drag.start)>5;
      drag.y=e.clientY;
      if(!drag.started&&moved)startDrag(drag);
      else if(drag.rows)showPrompt(drag);
    };
    rail.onpointercancel=rail.onlostpointercapture=e=>{
      if(drag?.id===e.pointerId)cancelDrag();
    };
    rail.onpointerup=e=>{
      const d=drag;
      if(d?.id!==e.pointerId)return;
      const selected=d.rows?.[d.index];
      cancelDrag();
      if(e.clientX<d.x-66||document.hidden||document.querySelector("dialog[open]"))return;
      // Releasing a hold before an older page arrives must not open a
      // second reader or repeat its pending request.
      if(!d.started){open();return;}
      if(!selected)return;
      // Resolve the original key against the latest page, never its ordinal.
      const item=items.find(row=>row.key===selected.key);
      if(item)jump(item);
      else flash("记录已变化，请重新选择");
    };
    document.addEventListener("visibilitychange",()=>{if(document.hidden)cancelDrag();});
    document.addEventListener("pointerdown",e=>{if(drag&&e.pointerId!==drag.id)cancelDrag();},true);
    window.addEventListener("blur",cancelDrag);
  }
  async function startDrag(d){
    if(drag!==d||d.started)return;
    d.started=true;
    // A recent window can contain only tool output. Fill that gap on
    // deliberate contact, never on each move or each transcript update.
    try{
      for(let i=0;i<4&&items.length<2&&boundary()!=null;i++){
        if(!d.wait)d.wait=setTimeout(()=>{
          preview.style.bottom="calc(var(--reader-height)/2)";
          preview.textContent="正在查找提问…";preview.hidden=false;
        },160);
        const before=boundary(),chunk=await fetchChunk(before,d);
        if(drag!==d)return;
        if(before!==boundary())break;
        chunks.push(chunk);collect();
      }
    }catch(e){
      if(drag!==d)return;
      if(e.message==="DENIED"){failureHint(e);return;}
    }
    clearTimeout(d.wait);
    if(!items.length){
      preview.style.bottom="calc(var(--reader-height)/2)";
      preview.textContent="轻点刻度，在目录中查找更早的提问";
      preview.hidden=false;
      return;
    }
    // collect() publishes a new array. Preserve this one until release so
    // a watch or cache handoff cannot change what is under the finger.
    d.rows=items;
    rail.classList.add("scrubbing");
    showPrompt(d);
  }
  function showPrompt(d){
    const top=d.rect.top+10,span=d.rect.height-20;
    const ratio=Math.min(1,Math.max(0,(d.y-top)/span));
    const index=Math.round(ratio*(d.rows.length-1));
    if(index===d.index)return;
    d.index=index;
    const item=d.rows[index];
    label(preview,item,"",index+1+" / "+d.rows.length);
    const offset=d.rows.length===1?0:(.5-index/(d.rows.length-1))*span;
    preview.style.bottom=(d.height/2+offset)+"px";
    preview.hidden=false;
    updateMarks();
  }
  function cancelDrag(){
    if(!drag)return;
    clearTimeout(drag.hold);clearTimeout(drag.wait);
    drag=null;
    rail.classList.remove("scrubbing");
    preview.hidden=true;preview.replaceChildren();preview.signature=null;
    updateMarks();
  }
  function describe(item){
    const docs=item.attachments-item.images;
    return [item.images?item.images+" 张图片":"",docs?docs+" 个文件":""].filter(Boolean).join(" · ");
  }
  // Keep hits in long messages visible without transferring the entire text.
  function label(node,item,query,ordinal=""){
    const text=item.hit||item.text,at=query?text.toLowerCase().indexOf(query):-1;
    const start=Math.max(0,at-22),end=start+Math.max(130,query.length+54);
    const before=start||item.prefix?"…":"",after=text.length>end||item.clipped?"…":"";
    const file=describe(item),preview=text.slice(start,end);
    const signature=json([preview,query,file,item.timestamp,before,after,ordinal]);
    if(node.signature===signature)return;
    node.signature=signature;
    const body=el("span",null,"outlineText");
    if(file)body.append(el("small",file+(text?" · ":"")));
    if(at<0)body.append(before+preview+after);
    else body.append(before+text.slice(start,at),el("mark",text.slice(at,at+query.length)),text.slice(at+query.length,end)+after);
    node.replaceChildren(body);
    const stamp=item.timestamp&&clockLabel(item.timestamp,true);
    if(stamp||ordinal)node.append(el("time",[ordinal,stamp].filter(Boolean).join(" · ")));
  }
  function firstVisible(list,top){
    let low=0,high=list.children.length;
    while(low<high){
      const mid=(low+high)>>1;
      if(list.children[mid].getBoundingClientRect().bottom<=top)low=mid+1;
      else high=mid;
    }
    return list.children[low];
  }
  function centerPrompt(p,target){
    const {list}=p;
    const align=()=>list.scrollTop+=target.getBoundingClientRect().top-list.getBoundingClientRect().top-
      (list.clientHeight-target.offsetHeight)/2;
    align();
    // The initial layout may be using estimates for offscreen prompts.
    // Recenter once after measurement unless the reader already moved.
    const start=list.scrollTop;
    p.align=new ResizeObserver((_,observer)=>{
      observer.disconnect();
      if(target.isConnected&&list.scrollTop===start)align();
    });
    p.align.observe(list);
  }
  function render(center=false){
    if(!active())return;
    const p=panel,{list,query}=p;
    const shown=items.filter(item=>!query||(item.hit||item.text).toLowerCase().includes(query)||
      describe(item).includes(query));
    const here=visit?.key??currentKey(),top=list.getBoundingClientRect().top;
    const anchor=center?null:firstVisible(list,top);
    const offset=anchor?.getBoundingClientRect().top;
    const nodes=new Map(),rows=[];
    for(const item of shown){
      let node=p.nodes.get(item.key);
      if(!node){
        node=el("button",null,"outlineEntry");
        node.onclick=()=>jump(node.entry);
      }
      node.entry=item;
      label(node,item,query);
      if(item.key===here)node.setAttribute("aria-current","location");
      else node.removeAttribute("aria-current");
      nodes.set(item.key,node);rows.push(node);
    }
    p.nodes=nodes;
    updateRows(list,rows);
    const target=nodes.get(here);
    if(center){
      p.align?.disconnect();
      if(query||!target)list.scrollTop=query?0:list.scrollHeight;
      else centerPrompt(p,target);
    }else if(anchor?.isConnected)list.scrollTop+=anchor.getBoundingClientRect().top-offset;
    const more=boundary()!=null;
    // Looking up a clipped prompt can fail after the last page is loaded.
    p.more.hidden=p.error?!p.retry:!more;
    p.more.disabled=!!loading;
    syncPlainText(p.more,p.error?"重试":loading?"查找中…":"查看更早");
    const local=mobile&&(!online||pages.local);
    const empty=query?"未找到匹配的消息":"还没有发送过消息";
    const hint=p.error||(opening?"正在定位…":!shown.length&&!more&&!loading?empty:
      local?(more?"仅显示本机记录":"本机记录"):query?shown.length+" 条匹配":more?"已收录 "+items.length+" 条":"共 "+items.length+" 条");
    syncPlainText(p.hint,hint);
  }
  async function fetchChunk(before,token=loading){
    const chunk={before};
    const cached=mobile&&await historyCache.navigationPage(before);
    if(token!==loading&&token!==opening&&token!==drag)throw Error("CANCELLED");
    if(cached){
      chunk.saved=cached.saved;
      chunk.next=cached.before;
      chunk.items=cached.events.map((e,i)=>localItem(e,null,chunk,i)).filter(Boolean);
    }else{
      if(!canRead())throw Error("OFFLINE");
      const page=await rpc("outline",{session:current.session,before},viewSignal());
      chunk.next=page.before;
      chunk.items=page.items.map(entry=>({...entry,chunk,key:entry.position??entry.target}));
    }
    if(chunk.next===before||chunk.next!=null&&chunks.some(c=>c.before===chunk.next))throw Error("BAD_CURSOR");
    return chunk;
  }
  async function searchClipped(chunk,query,p){
    if(!query||chunk.saved||!canRead()||!chunk.items.some(e=>e.clipped))return;
    const page=await rpc("outline",{session:current.session,before:chunk.before,query},viewSignal());
    if(panel!==p||!active()||query!==p.query)return;
    const matches=new Map(page.items.map(hit=>[hit.target,hit.text]));
    for(const item of chunk.items)item.hit=matches.get(item.target);
  }
  function failureHint(error){
    if(error.message==="DENIED"){
      reset();
      if(mobile)recheckGrant();
      return "无法查看此会话";
    }
    if(error.message==="BAD_CURSOR"||error.message==="STALE_BINDING")
      return "记录已变化，请重新打开目录";
    if(online&&!pages.local&&error.message==="OFFLINE"&&!catalog?.conversation_navigation)return "请升级电脑端以查看更早的消息";
    if(!online||pages.local||connectionInterrupted(error))return "更早的消息需联网查看";
    return "读取失败，请重试";
  }
  function readFailure(p,error,item){
    // Enter can select a cached result before the search timer fires.
    clearTimeout(p.timer);
    p.offline=!online||!!pages.local;
    p.error=!item&&items.length&&p.offline?"仅显示本机记录":failureHint(error);
    p.retry=canRead()&&!["STALE_BINDING","BAD_CURSOR","DENIED"].includes(error.message)&&{key:item?.key};
  }
  // Fetch only compact entries on demand. A search goes past tool-only
  // windows; a casual hover stops after the first useful page.
  async function load(search=false){
    if(!active()||loading)return;
    const p=panel,token=loading={},query=p.query;
    const alive=()=>loading===token&&active()&&panel===p&&query===p.query;
    p.error="";p.retry=null;render();
    try{
      if(search)for(const chunk of chunks){
        await searchClipped(chunk,query,p);
        if(!alive())return;
      }
      let reads=0;
      while(alive()&&boundary()!=null){
        const before=boundary(),chunk=await fetchChunk(before);
        if(!alive()||before!==boundary())return;
        chunks.push(chunk);
        collect();
        await searchClipped(chunk,query,p);
        if(!alive())return;
        render();
        if(!query&&(chunk.items.length||++reads>=4))break;
        // Yield between cached pages, including a run of invisible tools.
        await new Promise(resolve=>setTimeout(resolve,0));
      }
    }catch(e){
      if(alive()&&(p.retry?.key==null||e.message==="DENIED"))readFailure(p,e);
    }finally{
      if(loading===token){loading=null;updateMarks();render();updateBar();}
    }
  }
  function cancelOpening(){
    if(!opening)return;
    opening=null;
    updateBar();
  }
  function close(){
    clearTimeout(hover);clearTimeout(closing);
    cancelOpening();
    if(!panel)return;
    const p=panel;
    clearTimeout(p.timer);
    p.align?.disconnect();
    panel=loading=null;
    trigger.setAttribute("aria-expanded","false");
    if(mobile){if(p.box.isConnected&&$("modal").open)dismiss();}
    else p.box.remove();
    for(const item of items)delete item.hit;
  }
  function open(preview=false){
    cancelDrag();
    if(active()){
      if(!preview){panel.pinned=true;panel.input.focus({preventScroll:true});}
      return;
    }
    if(trigger.hidden||!source()||document.querySelector("dialog[open]")||tour.active())return;
    close();
    if(snapshot&&pages.cursor!=null&&!pages.local)pages.paging=true;
    const box=el("section"),input=el("input"),list=el("div"),hint=el("span"),more=el("button");
    box.id="outlinePanel";list.className="outlineList";list.setAttribute("role","navigation");
    list.setAttribute("aria-label","我发送的消息");
    input.type="search";input.maxLength=120;input.placeholder="搜索我发送的消息";
    input.setAttribute("aria-label",input.placeholder);
    const field=el("label",null,"outlineSearch"),line=el("div",null,"outlineStatus");
    field.append(icon("search"),input);line.append(hint,more);hint.setAttribute("role","status");
    const p=panel={box,input,list,more,hint,query:"",pinned:!preview,nodes:new Map(),offline:!canRead()};
    if(!mobile){
      const title=el("h2","对话目录"),x=el("button");
      x.append(icon("x"));x.setAttribute("aria-label","关闭对话目录");
      x.onclick=()=>{close();trigger.focus({preventScroll:true});};
      title.append(x);box.append(title);
      box.onpointerenter=()=>clearTimeout(closing);
      box.onpointerleave=leave;
      box.onfocusin=()=>p.pinned=true;
    }
    box.append(field,line,list);
    if(mobile)sessionModal("对话目录",box);
    else trigger.after(box);
    trigger.setAttribute("aria-expanded","true");
    input.oninput=()=>{
      if(panel!==p)return;
      cancelOpening();
      loading=null;clearTimeout(p.timer);
      for(const item of items)delete item.hit;
      p.query=input.value.trim().toLowerCase();p.error="";p.retry=null;
      render(true);
      if(p.query)p.timer=setTimeout(()=>load(true),210);
    };
    input.onkeydown=e=>{
      if(consumedKey(e))return;
      if(e.key==="Enter"||e.key==="ArrowDown"){
        e.preventDefault();
        if(e.key==="Enter")list.firstElementChild?.click();
        else list.firstElementChild?.focus();
      }
    };
    more.onclick=()=>{
      if(opening)return;
      // A failed location belongs to the chosen prompt, not the next page.
      if(p.retry?.key==null)return load(!!p.query);
      const entry=p.nodes.get(p.retry.key)?.entry;
      if(entry)return jump(entry);
      p.error="记录已变化，请重新打开目录";p.retry=null;render();
    };
    list.onscroll=()=>{
      const up=list.scrollTop<p.top;p.top=list.scrollTop;
      if(up&&p.top<80&&!p.error&&boundary()!=null)load();
    };
    render(true);p.top=list.scrollTop;
    if(boundary()!=null)load();
    if(!mobile&&!preview)input.focus({preventScroll:true});
  }
  function leave(){
    clearTimeout(hover);clearTimeout(closing);
    if(!panel?.pinned)closing=setTimeout(()=>{if(!panel?.pinned)close();},210);
  }
  function updateBar(){
    bar.hidden=!visit;
    if(!visit)return;
    const i=items.findIndex(x=>x.key===visit.key);
    $("jumpPrev").disabled=!!opening||i<0||i===0&&boundary()==null;
    $("jumpNext").disabled=!!opening||i<0||i===items.length-1;
    syncPlainText($("jumpIndex"),i<0?"目录":(i+1)+" / "+items.length);
    $("jumpIndex").title=boundary()==null?"对话目录":"已载入的消息 · 查看更多";
  }
  function remember(){
    const top=root.scrollTop,{width,height,anchor}=pages;
    // At the end of a long reply, remember its final line, not a later reply.
    const last=pages.following&&$("flow").hidden&&$("outgoing").hidden&&$("messages").lastElementChild;
    const currentAnchor=pages.top===top&&!reflowing(root,pages)&&
      (anchor||last&&{row:last,offset:1,align:1});
    const restore=readingAnchor([...$("previous").children,...$("messages").children],root,false,node=>
      ()=>node.isConnected?node:node.readPosition!=null?
        [...$("previous").children,...$("messages").children].find(other=>other.readPosition===node.readPosition):null);
    return ()=>{
      // Pixel offsets inside a long reply become stale when the text rewraps.
      if(currentAnchor&&root.contains(currentAnchor.row)&&
         (width!==root.clientWidth||last&&height!==root.clientHeight))
        reflowReader(root,{width,anchor:currentAnchor,following:false});
      else{root.scrollTop=top;restore?.();}
      trackTranscript();
    };
  }
  function clearWindow(){
    root.inert=false;
    windowView.hidden=true;windowView.replaceChildren();
    if(visit){visit.saved.clear();visit.reading=null;}
  }
  const jumpInset=.2;
  let jumpLocked=false;
  // Preserve a jump through rotation only while the row remains where we
  // placed it. Once the reader scrolls, the usual paragraph anchor wins.
  function jumpAnchor(reader){
    if(!jumpLocked||!highlight||!reader.contains(highlight))return;
    const delta=highlight.getBoundingClientRect().top-reader.getBoundingClientRect().top-reader.clientHeight*jumpInset;
    // The first and last entries may not have enough room for the inset.
    const position=Math.max(0,Math.min(reader.scrollTop+delta,reader.scrollHeight-reader.clientHeight));
    if(Math.abs(position-reader.scrollTop)<2)return {row:highlight,offset:0,align:jumpInset};
    jumpLocked=false;
  }
  function mark(node,reader){
    highlight?.classList.remove("jumpTarget");
    highlight=node;jumpLocked=true;node.classList.add("jumpTarget");
    reader.scrollTop+=node.getBoundingClientRect().top-reader.getBoundingClientRect().top-reader.clientHeight*jumpInset;
    node.tabIndex=-1;node.focus({preventScroll:true});
    if(reader===root)trackTranscript();
    else{
      visit.reading={};
      rememberReading(reader,visit.reading,false);
    }
  }
  // Open an isolated reading window, never turn an older page into the live
  // snapshot. The original composer, pending requests and watch stay mounted.
  async function context(item){
    const {before}=item.chunk,owner=opening;
    const cached=mobile&&await historyCache.navigationPage(before);
    if(owner!==opening)throw Error("CANCELLED");
    if(cached){
      const e=cached.events[item.index];
      if(e?.role==="user"&&e.position===item.position&&e.text?.trim()===item.text&&
        (!item.chunk.saved||cached.saved.version===item.chunk.saved.version))
        return {...cached,index:item.index};
    }
    if(!canRead())throw Error("OFFLINE");
    let target=item.target;
    if(!target){
      const summary=await rpc("outline",{session:current.session,before},viewSignal());
      if(owner!==opening)throw Error("CANCELLED");
      target=summary.items.find(e=>item.position!=null&&e.position===item.position&&
        (e.clipped?item.text.startsWith(e.text):item.text===e.text))?.target;
      if(!target)throw Error("STALE_BINDING");
    }
    return rpc("around",{session:current.session,before,target},viewSignal());
  }
  function buildRows(page,before){
    const events=page.events.map(e=>({...e,pageEnd:before}));
    const rows=messageNodes(events,{},{thread:page.thread||current});
    const target=rows.find(node=>node.promptEvent===events[page.index]);
    if(!target)throw Error("STALE_BINDING");
    return {rows,target};
  }
  function showContext(item,page){
    const {rows,target}=buildRows(page,item.chunk.before);
    const body=el("article"),next=button("继续向下阅读","earlier",loadNext,{keepFocus:true});
    body.append(...rows);
    clearWindow();
    windowView.append(body,next);
    windowView.hidden=false;root.inert=true;
    if(page.saved)visit.saved.add(page.saved);
    let chunk=item.chunk;
    async function loadNext(){
      const at=chunks.indexOf(chunk),owner=visit;
      if(at<=0){
        clearWindow();root.scrollTop=0;trackTranscript();root.focus({preventScroll:true});
        return;
      }
      const newer=chunks[at-1];
      next.textContent="正在加载…";
      try{
        const before=newer.before,session=current?.session;
        const data=mobile&&await historyCache.navigationPage(before);
        if(!next.isConnected||owner!==visit)return;
        if(!data&&!canRead())throw Error("OFFLINE");
        const result=data||await rpc("transcript",{session,before},viewSignal());
        if(!next.isConnected||owner!==visit)return;
        if(result.before!==chunk.before)throw Error("BAD_CURSOR");
        const events=result.events.map(e=>({...e,pageEnd:before}));
        const extra=messageNodes(events,{},{thread:result.thread||current});
        // A reader may have scrolled back while this page was in flight.
        const follow=visibleWithin(next,windowView),keyboard=pagingFocus(next,windowView);
        appendRows(extra,body);chunk=newer;
        if(data)visit.saved.add(data.saved);
        const first=extra[0]?.closest(".steps")||extra[0];
        if(follow&&first){
          first.scrollIntoView({block:"start"});
          // The first action can be several screens below a long message.
          if(keyboard){first.tabIndex=-1;first.focus({preventScroll:true});}
        }
      }catch(e){if(next.isConnected)flash(failureHint(e));}
      finally{next.textContent="继续向下阅读";}
    }
    return target;
  }
  async function jump(item){
    // Ignore a double click, but let a different row supersede a slow read.
    if(!item||opening?.key===item.key)return;
    const token=opening={key:item.key},p=panel;
    if(p){p.error="";p.retry=null;}
    const valid=()=>opening===token&&(!p||active()&&panel===p);
    const delay=setTimeout(()=>{if(valid()){render();updateBar();}},180);
    try{
      const page=item.chunk?await context(item):null;
      if(!valid())return;
      if(!page&&!item.node.isConnected)throw Error("STALE_BINDING");
      const restore=visit?.restore||remember();
      const prior=visit;
      visit={key:item.key,restore,saved:new Set()};
      let node;
      try{
        if(page)node=showContext(item,page);
        else{clearWindow();node=item.node;}
      }catch(e){visit=prior;throw e;}
      close();
      mark(node,view());
      updateMarks();
    }catch(e){
      if(!valid())return;
      if(active()){readFailure(p,e,item);render();}
      else flash(failureHint(e));
      if(["STALE_BINDING","BAD_CURSOR"].includes(e.message))chunks=[];
    }finally{
      clearTimeout(delay);
      if(opening===token)opening=null;
      updateBar();
    }
  }
  async function step(direction){
    if(!visit||opening)return;
    const pos=items.findIndex(item=>item.key===visit.key);
    if(pos<0)return;
    if(!pos&&direction<0&&boundary()!=null){
      const token=opening={};
      updateBar();
      try{
        while(boundary()!=null&&items[0]?.key===visit?.key){
          const before=boundary(),chunk=await fetchChunk(before,token);
          if(token!==opening||before!==boundary())return;
          chunks.push(chunk);collect();
        }
      }catch(e){
        if(token===opening)flash(failureHint(e));
        return;
      }finally{
        if(token===opening)opening=null;
        updateBar();
      }
    }
    const at=items.findIndex(item=>item.key===visit?.key);
    if(at>=0)await jump(items[at+direction]);
  }
  function back(latest=false){
    if(drag){cancelDrag();return true;}
    if(active()){close();return true;}
    if(!visit)return false;
    opening=null;
    const restore=visit.restore;
    clearWindow();visit=null;
    highlight?.classList.remove("jumpTarget");highlight=null;
    updateBar();
    if(latest)end();else restore();
    root.focus({preventScroll:true});
    taskReplies.visible();
    return true;
  }
  function reset(){
    if(!trigger)return;
    cancelDrag();close();clearWindow();
    if(mobile)rail.hidden=true;
    mounted=[];chunks=[];items=[];visit=null;
    trigger.hidden=bar.hidden=true;
    highlight?.classList.remove("jumpTarget");highlight=null;
  }
  function savedRows(){
    return [...(visit?.saved||[]),...chunks.map(chunk=>chunk.saved).filter(Boolean)];
  }
  function expire(stale){
    if(!trigger)return;
    const rows=new Set([...savedRows(),...(pages.local?.displayed||[]),...(pages.savedPrefix?.displayed||[])]);
    if(stale?stale.some(row=>rows.has(row)):rows.size||mobile&&items.length){
      reset();sync();
    }
  }
  function sent(){
    cancelDrag();
    if(!visit&&!panel)return;
    close();clearWindow();
    visit=null;updateBar();
    highlight?.classList.remove("jumpTarget");highlight=null;
    end();
  }
  function init(){
    trigger=$("outlineButton");rail=$("outlineTicks");bar=$("jumpBar");
    windowView=$("jumpWindow");root=$("scroll");
    if(mobile)bindScrubber();
    trigger.onclick=()=>{if(active()&&panel.pinned)close();else open();};
    trigger.onpointerenter=e=>{
      if(!mobile&&e.pointerType==="mouse"){
        clearTimeout(closing);
        hover=setTimeout(()=>open(true),180);
      }
    };
    trigger.onpointerleave=leave;
    $("jumpBack").onclick=()=>back();
    $("jumpLatest").onclick=()=>back(true);
    $("jumpIndex").onclick=()=>open();
    $("jumpPrev").onclick=()=>step(-1);
    $("jumpNext").onclick=()=>step(1);
    $("modal").addEventListener("close",()=>{if(mobile&&panel&&!sheetOpen())close();});
    document.addEventListener("pointerdown",e=>{
      if(!mobile&&panel&&!panel.box.contains(e.target)&&!trigger.contains(e.target))close();
    },true);
    document.addEventListener("keydown",e=>{
      if(!consumedKey(e)&&e.key==="Escape"&&!document.querySelector("dialog[open]")&&
         !e.target.closest("input:not(#outlinePanel input),textarea,[contenteditable]")){
        const menu=active();
        if(back()){e.preventDefault();if(menu)trigger.focus({preventScroll:true});}
      }
    });
    // A jump to an unmounted page has its own scroll position. Reuse the
    // transcript's reflow rules without changing the live reader behind it.
    windowView.addEventListener("scroll",()=>{
      const state=visit?.reading;
      if(state&&!reflowing(windowView,state))rememberReading(windowView,state,atTail(windowView));
    },{passive:true});
    new ResizeObserver(()=>{
      const state=visit?.reading;
      if(state&&reflowing(windowView,state))reflowReader(windowView,state);
    }).observe(windowView);
    root.addEventListener("scroll",()=>{
      if(!scrollFrame)scrollFrame=requestAnimationFrame(()=>{scrollFrame=0;updateMarks();});
    },{passive:true});
    new ResizeObserver(()=>{
      const anchor=trigger.parentElement,height=root.clientHeight;
      anchor.style.setProperty("--reader-height",height+"px");
      if(mobile){
        anchor.toggleAttribute("data-short",height<56);
        cancelDrag();updateMarks();
      }
    }).observe(root);
  }
  return {init,sync,sheetOpen,reset,expire,savedRows,sent,back,jumpAnchor};
})();
