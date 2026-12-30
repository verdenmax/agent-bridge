//! Guide: docs/components/clients.md
"use strict";
// A step names a live control and its page, never a screen coordinate, translated
// label or list position. Only navigation controls can be activated by the guide.
const tour=(()=>{
  let offer,run,recorded=false;
  const shown=n=>n&&!n.disabled&&n.getClientRects().length;
  const pages={
    chat:()=>!document.querySelector("dialog[open]")&&document.body,
    actions:()=>$("choicePanel").open&&$("choicePanel"),
    children:()=>$("agents").open&&$("agents"),
    drawer:()=>modalPage("navDrawer"),
    quota:()=>modalPage("quotaPage"),
    settings:()=>modalPage("settingsPage"),
    files:()=>modalPage("fileBrowser")
  };
  function modalPage(name){
    const dialog=$("modal");
    return dialog.open&&dialog.classList.contains(name)&&dialog;
  }
  const taskFolder=()=>!!current&&projectFiles();
  // Paired panels have a second, explanatory step on the real close/back
  // control. The title menu has no close button, so use its own dismiss API.
  const topics=[
    {id:"task",when:()=>!!current,steps:[
      ["chat","commands","轻点任务标题","打开操作菜单，查看这条对话有哪些可用操作。","查看操作"],
      ["actions","choicePanel","任务操作","在这里复制会话信息或查看详情。可用操作取决于引擎和电脑授权。","下一步",()=>pickers.close()]
    ]},
    {id:"files",when:taskFolder,steps:[
      ["chat","taskFolder","浏览项目文件","轻点标题旁的文件夹，打开当前任务的项目目录。","打开目录"],
      ["files","close","项目目录","可进入子目录或预览文件。轻点关闭，返回对话。","返回对话"]
    ]},
    {id:"agents",when:()=>catalog?.workspace&&shown($("agentToggle")),steps:[
      ["chat","agentToggle","跟进子 Agent","轻点这里，查看当前任务下的子 Agent 和执行进度。","查看列表"],
      ["children","agentsClose","子 Agent 列表","每条记录都有独立的对话和工具调用详情。","返回对话"]
    ]},
    {id:"menu",steps:[
      ["chat","switcher","打开任务菜单",menuHint,"打开菜单"]
    ]},
    {id:"locations",when:()=>!taskFolder()&&(computerFiles()||projectFiles()),steps:[
      ["drawer","drawerFiles","浏览已授权的文件","轻点电脑名称旁的文件夹，查看这台电脑已授权的目录。","查看文件"],
      ["files","dialogBack","已授权的目录","在这里查找目录、预览文件。轻点返回继续。","返回菜单"]
    ]},
    {id:"usage",when:()=>catalog?.machine&&quotaDisplay.enabled().length>0,steps:[
      ["drawer","drawerQuota","查看账户额度","轻点设置旁的小圆环，查看这台电脑上的引擎额度。","查看额度"],
      ["quota","dialogBack","各引擎的额度","额度按引擎分别显示，具体信息由各账户提供。","返回菜单"]
    ]},
    {id:"settings",steps:[
      ["drawer","disconnect","打开设置","在这里管理电脑、连接和应用偏好，也可以重看使用教程。","打开设置"],
      ["settings","computerPicker","切换或添加电脑","平时点左侧菜单顶部的电脑名称就能切换。这里可设默认电脑，教程不会切换连接。","完成",()=>dismiss()]
    ]}
  ];
  function menuHint(){
    if(!catalog?.workspace)return "从左侧菜单查看已配对的任务和手机设置。"+(computerFiles()?"电脑名称旁的文件夹可打开「电脑文件」。":"");
    if(!current)return "在这里选择任务。打开对话后，点标题查看操作，有子 Agent 时标题旁会出现列表入口。";
    if(computerFiles())return "在这里查找任务，或点电脑名称旁的文件夹打开「电脑文件」。";
    return "在这里查找和切换任务。"+(shown($("agentToggle"))?"":"有子 Agent 时，标题旁会出现列表入口。");
  }

  function stop(restoreFocus=false){
    offer=null;
    if(!run)return false;
    run.dispose(restoreFocus);run=null;
    taskReplies.visible();
    return true;
  }
  // Only the panel visited by the current lesson may be covering a new
  // decision. Skip/Back still leave that panel open for independent browsing.
  function interrupt(){
    offer=null;
    if(!run)return false;
    const host=pages[run.page]?.();
    stop();
    if(host===$("modal"))dismiss();
    else if(host===$("choicePanel"))pickers.close();
    else if(host===$("agents"))closeAgents();
    return true;
  }
  function paired(){offer={cycle};}
  function recordOffer(){
    recorded=true;
    return native({action:"takeTour"}).catch(()=>{recorded=false;return false;});
  }
  // A drawer can open before the first list, and the app can leave the
  // foreground while native storage is responding. Keep that one offer
  // only for the original task, until its chat is visible again.
  document.addEventListener("close",()=>{if(offer)ready();},true);
  // A decision may already be visible when the guide becomes eligible.
  function hasDecision(){
    const panel=$("decisions");
    return !panel.hidden&&!!panel.querySelector("[data-request]");
  }
  async function ready(){
    if(run&&(!online||run.task!==current?.session))stop();
    // The first snapshot can bring a decision and changes the action menu.
    // Opening that menu before it settles would immediately invalidate it.
    if(!offer||!online||!catalog||refreshing||document.hidden||current&&!snapshot)return;
    const ticket=offer;
    if(!ticket.claimed){
      if(ticket.pending)return;
      ticket.pending=true;
      ticket.task=current?.session;
      ticket.claimed=await recordOffer();
      ticket.pending=false;
      if(ticket!==offer)return;
    }
    // The list can already need attention before watch returns, including
    // a request in another task. Only suppress the automatic offer.
    if(!ticket.claimed||ticket.cycle!==cycle||ticket.task!==current?.session||
       noticeSession||hasDecision()||roster.some(row=>row.pending_count>0)){
      offer=null;return;
    }
    if(!online||document.hidden||!pages.chat())return;
    offer=null;
    const focus=document.activeElement;
    if(!phone.recording()&&!(shown(focus)&&focus.matches("input,textarea,button:not(#switcher)")))start();
  }
  function replay(){
    if(!online)return false;
    // A manual visit can precede the first snapshot or follow a pending
    // decision. It still counts if the last computer is later forgotten.
    if(!recorded)recordOffer();
    dismiss();start();return true;
  }
  function start(){
    stop();
    const session=run={cycle,task:current?.session,queue:[...topics],completed:0,dispose:()=>{}};
    show(session);
  }
  function show(session,index=0){
    if(session!==run)return;
    session.dispose();
    if(session.cycle!==cycle||session.task!==current?.session||!session.queue.length)return void stop();
    const topic=session.queue[0],step=topic.steps[index];
    function advance(){
      if(session!==run)return;
      if(index+1<topic.steps.length)show(session,index+1);
      else skipTopic(true);
    }
    function skipTopic(visited=false){
      if(visited)session.completed++;
      session.queue.shift();show(session);
    }
    const [page,id,title,text,action,custom]=step;
    session.page=page;
    // The first watch or a turn on another device can invalidate the menu.
    // A turn can start and finish before layout runs. Follow the picker's
    // invalidation, not the final set of actions. Explicit closes stay closed.
    if(page==="actions"&&sessionReady()&&pages.chat()&&!document.hidden&&
       shown($("commands"))&&session.menu!==pickers.revision()){
      session.menu=pickers.revision();
      commandMenu();
    }
    const host=pages[page]();
    if(!host)return void stop();
    if(topic.when&&!topic.when())return skipTopic();
    // The drawer may be the only file entry, even with a task open.
    const waiting=id==="drawerFiles"&&!drawer&&!!scopeRequest;
    const anchor=waiting?$("dialogBody").firstElementChild:$(id);
    if(!shown(anchor)||!host.contains(anchor))return skipTopic();
    session.dispose=coach(host,anchor,{
      topic:topic.id,title,waiting,custom,
      text:waiting?"权限确认后，这里会标出电脑允许访问的文件入口。":text,
      action:waiting?"先看下一项":action,
      progress:()=>{
        const total=session.completed+session.queue.filter(t=>!t.when||t.when()).length;
        return (session.completed+1)+" / "+total;
      },
      opening:()=>{
        session.page=(topic.steps[index+1]||session.queue[1]?.steps[0])?.[0];
        if(session.page==="actions")session.menu=pickers.revision();
      },
      valid:()=>session===run&&session.cycle===cycle&&session.task===current?.session&&pages[page]()===host&&(!topic.when||topic.when()),
      advance,skipTopic,refresh:()=>show(session,index)
    });
  }

  function coach(host,anchor,step){
    const layer=el("div",null,"tourLayer"),ring=el("div",null,"tourRing");
    const card=el("div",null,"tourCard"),body=el("div",null,"tourContent");
    const heading=el("strong",step.title),description=el("div"),counter=el("span");
    layer.id="tour";layer.dataset.topic=step.topic;
    card.setAttribute("role","dialog");card.tabIndex=-1;
    card.setAttribute("aria-modal","true");
    heading.id="tourTitle";description.id="tourText";
    card.setAttribute("aria-labelledby",heading.id);card.setAttribute("aria-describedby",description.id);
    const meta=el("div",null,"tourMeta"),label=el("span","使用教程 · "+computers.title(true));
    meta.append(label,counter);
    const buttons=el("div",null,"tourButtons"),skip=el("button","跳过","quiet"),next=el("button",step.action,"primary");
    if(step.topic!=="settings"||!step.custom)buttons.append(skip);
    buttons.append(next);body.append(meta,heading,description);card.append(body,buttons);layer.append(ring,card);
    // Children of a modal remain reachable in its top layer. Popover also
    // escapes clipping during a drawer animation; older WebViews use fixed.
    if(layer.showPopover)layer.setAttribute("popover","manual");
    host.append(layer);layer.showPopover?.();
    let frame,changing=false,disposed=false;
    const alive=()=>step.valid()&&anchor.isConnected&&shown(anchor)&&host.contains(anchor);
    function layout(){
      frame=0;
      if(step.waiting&&(!scopeRequest||drawer))return step.refresh();
      if(!anchor.isConnected&&$(anchor.id))return step.refresh();
      if(!alive()){
        if(!step.valid())return step.refresh();
        return step.skipTopic();
      }
      const text=typeof step.text==="function"?step.text():step.text,progress=step.progress();
      if(description.textContent!==text)description.textContent=text;
      if(counter.textContent!==progress)counter.textContent=progress;
      layer.toggleAttribute("data-zoomed",window.visualViewport?.scale>1);
      if(anchor.id==="computerPicker"){
        // Scroll only the sheet. scrollIntoView also moves a zoomed viewport
        // back to this row on every pan.
        const pane=$("dialogBody");
        pane.scrollTop+=anchor.getBoundingClientRect().bottom-pane.getBoundingClientRect().bottom;
      }
      position(layer,anchor);
      // A sliding drawer moves the target without resizing it.
      if(host.getAnimations?.().some(animation=>animation.playState==="running"))schedule();
    }
    function schedule(){if(!changing&&!disposed&&!frame)frame=requestAnimationFrame(layout);}
    function forward(){
      changing=true;
      step.opening();
      cancelAnimationFrame(frame);
      frame=requestAnimationFrame(step.advance);
    }
    function hit(e){
      return !step.waiting&&!step.custom&&anchor.contains(e.target);
    }
    function click(e){
      if(card.contains(e.target))return;
      if(!changing&&hit(e)&&alive()){
        // Touch correction can land on the nested path instead of the title.
        // During the title lesson the entire outline opens the same menu.
        if(anchor.id==="commands"&&$("sessionMeta").contains(e.target)){
          e.preventDefault();e.stopImmediatePropagation();anchor.click();return;
        }
        forward();return; // let the actual control perform its normal navigation
      }
      e.preventDefault();e.stopImmediatePropagation();
    }
    function pointer(e){
      if(card.contains(e.target)||hit(e))return;
      // A tap in the dimmed composer must not open the keyboard.
      e.preventDefault();e.stopImmediatePropagation();
    }
    function focus(e){
      // WebKit can focus the editor from a touch even after pointerdown was
      // cancelled. Keep focus inside the guide unless a real panel is opening.
      if(!changing&&!card.contains(e.target)&&!hit(e)&&alive())card.focus({preventScroll:true});
    }
    function keys(e){
      if(consumedKey(e))return;
      if(e.key==="Escape"){e.preventDefault();e.stopImmediatePropagation();stop(true);return;}
      if(e.key==="Tab"){
        e.preventDefault();
        const items=[...buttons.children],i=items.indexOf(document.activeElement);
        const next=e.shiftKey?(i<=0?items.length-1:i-1):(i+1)%items.length;
        items[next].focus({preventScroll:true});
      }
      // On a short screen only the instructions scroll. Keyboard focus stays
      // on the same guide action instead of moving through the menu below.
      const page=body.clientHeight;
      const dy={ArrowUp:-40,ArrowDown:40,PageUp:-page,PageDown:page,Home:-body.scrollHeight,End:body.scrollHeight}[e.key];
      if(dy&&!e.altKey&&!e.metaKey&&!e.ctrlKey){
        e.preventDefault();body.scrollTop+=dy;
      }
      // A shortcut in the real action menu must not run behind an explanation.
      if(!card.contains(e.target)||!["Enter"," "].includes(e.key))e.stopImmediatePropagation();
    }
    skip.onclick=()=>stop(true);
    next.onclick=()=>{
      if(changing||!alive())return schedule();
      if(step.waiting)return step.skipTopic(true);
      if(step.custom){forward();step.custom();}
      else anchor.click();
    };
    const resize=new ResizeObserver(schedule),changes=new MutationObserver(schedule);
    // A bottom sheet moves its header when asynchronous content arrives
    // without changing the size of the back button itself.
    for(const node of [host,anchor,card])resize.observe(node);
    if(host===document.body)for(const node of $("heading").children)resize.observe(node);
    if(step.waiting)changes.observe($("dialogBody"),{childList:true});
    for(const dialog of document.querySelectorAll("dialog"))
      changes.observe(dialog,{attributes:true,attributeFilter:["open","class"]});
    changes.observe(anchor,{attributes:true,attributeFilter:["hidden","disabled"]});
    // A foreground grant check can change the drawer hint without resizing the menu button.
    if(step.topic==="menu")for(const id of ["computerFiles","taskFolder"])
      changes.observe($(id),{attributes:true,attributeFilter:["hidden"]});
    const listeners=[
      [document,"click",click],[document,"keydown",keys],[document,"pointerdown",pointer],[document,"focusin",focus],
      // A secondary click can dispatch contextmenu even after pointerdown
      // was cancelled. Do not let a file or message menu cover the guide.
      [document,"contextmenu",e=>{e.preventDefault();e.stopImmediatePropagation();}],
      // Measuring a narrow card at full width can reset its own scroll offset.
      [window,"scroll",e=>{if(e.target!==body)schedule();}],
      [window,"resize",schedule],[window,"animationend",schedule],
      [window.visualViewport,"resize",schedule],[window.visualViewport,"scroll",schedule],
      [card,"pointerdown",e=>e.stopPropagation()]
    ];
    for(const [node,name,fn] of listeners)node?.addEventListener(name,fn,true);
    layout();card.focus({preventScroll:true});
    return restoreFocus=>{
      disposed=true;
      for(const [node,name,fn] of listeners)node?.removeEventListener(name,fn,true);
      resize.disconnect();changes.disconnect();cancelAnimationFrame(frame);layer.remove();
      if(anchor.id==="choicePanel"){anchor.style.height="";anchor.style.marginTop="";}
      if(restoreFocus){
        if(anchor.id==="choicePanel"){
          // The reader may have scrolled past Pin. Restore a visible action
          // so that Enter cannot activate one hidden above the menu.
          const actions=[...anchor.querySelectorAll("button:enabled")];
          const target=actions.find(b=>b.offsetTop>=anchor.scrollTop)||actions.at(-1);
          target?.focus({preventScroll:true});
          target?.scrollIntoView({block:"nearest"});
        }else{
          const target=step.waiting?$("dialogTitle"):anchor;
          if(shown(target))target.focus({preventScroll:true});
        }
      }
    };
  }
  function position(layer,anchor){
    const [ring,card]=layer.children,view=window.visualViewport;
    const x=view?.offsetLeft||0,y=view?.offsetTop||0;
    const width=view?.width||innerWidth,height=view?.height||innerHeight;
    const gap=16,menu=anchor.id==="choicePanel";
    // Pinch zoom changes the visual viewport without changing media queries.
    const narrow=width<220,edge=narrow?Math.max(2,Math.min(8,(width-102)/2)):gap;
    card.toggleAttribute("data-narrow",narrow);
    // A magnified title can otherwise use most of the height above the menu.
    if(menu)anchor.style.marginTop=narrow?y+edge-parseFloat(anchor.style.top)+"px":"";
    let box=anchor.getBoundingClientRect();
    const right=x+width,bottom=y+height;
    const before=box.left-x>right-box.right;
    const sideSpace=Math.min(width,before?box.left-x:right-box.right);
    const canFitSide=sideSpace>=(menu||anchor.id==="drawerFiles"?184:260)+2*gap;
    // Reserve the measured text and buttons before fitting the scrollable
    // action menu. Its picker still owns the normal maximum height.
    card.removeAttribute("data-wide");
    card.style.width=Math.min(336,width-2*edge)+"px";
    const body=card.firstElementChild,meta=body.firstElementChild,title=meta.nextElementSibling;
    meta.hidden=false;
    const buttons=card.lastElementChild.offsetHeight;
    const needed=body.scrollHeight+buttons+gap+edge;
    if(menu){
      const natural=anchor.scrollHeight+anchor.offsetHeight-anchor.clientHeight;
      const limit=Math.max(66,bottom-box.top-needed); // keep at least one action
      anchor.style.height=canFitSide||natural<=limit?"":limit+"px";
      box=anchor.getBoundingClientRect();
    }
    const cx=(box.left+box.right)/2,cy=(box.top+box.bottom)/2;
    const above=box.top-y>bottom-box.bottom;
    const room=above?box.top-y:bottom-box.bottom;
    const clamp=(a,v,b)=>Math.max(a,Math.min(v,b));
    const beside=room<needed&&canFitSide;
    // A full-height panel starts just below Back or Close. Keep its real
    // contents in view, including when there are only one or two rows.
    const preview=!above&&!beside&&anchor.matches("#close,#dialogBack,#agentsClose");
    // A short drawer can leave only one line above the buttons. In landscape
    // use the remaining width for text and keep the buttons alongside it.
    const wide=!beside&&width>=440&&room<needed+(preview?3*48:0);
    card.toggleAttribute("data-wide",wide);
    const w=Math.min(wide?560:336,(beside?sideSpace:width)-2*edge);
    const left=clamp(x+edge,beside?(before?box.left-gap-w:box.right+gap):cx-w/2,right-edge-w);
    const origin=layer.getBoundingClientRect();
    Object.assign(ring.style,{left:box.left-origin.left-3+"px",top:box.top-origin.top-3+"px",
      width:box.width+6+"px",height:box.height+6+"px"});
    card.style.width=w+"px";
    // Measure at the final width. Large controls can wrap even when the
    // viewport itself isn't narrow. Keep the title ahead of the counter.
    const available=height-2*edge;
    const limit=Math.min(available,beside?height:Math.max(buttons+36,room-gap-edge));
    const minimum=()=>title.offsetTop+title.offsetHeight+(wide?0:card.lastElementChild.offsetHeight);
    meta.hidden=limit<120||minimum()>limit;
    card.style.maxHeight=Math.min(available,Math.max(limit,minimum()))+"px";
    const h=card.offsetHeight;
    const aligned=above?box.top-gap-h:box.bottom+gap;
    const top=clamp(y+edge,preview?bottom-edge-h:beside?cy-h/2:aligned,bottom-edge-h);
    card.style.left=left-origin.left+"px";
    card.style.top=top-origin.top+"px";
    // A short screen can force the card across its target. Panning can
    // also move the target away completely. In either case omit the arrow.
    const overlaps=left<box.right&&left+w>box.left&&top<box.bottom&&top+h>box.top;
    if(overlaps||cx<x||cx>right||cy<y||cy>bottom)delete card.dataset.side;
    else card.dataset.side=beside?(before?"left":"right"):above?"top":"bottom";
    card.style.setProperty("--tip",clamp(20,beside?cy-top:cx-left,(beside?h:w)-20)+"px");
  }
  return {paired,ready,replay,stop,interrupt,active:()=>!!run};
})();
