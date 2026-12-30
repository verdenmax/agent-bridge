"use strict";
// Guide: docs/components/clients.md. A picker changes local intent only. No engine calls here.
const pickers=(()=>{
  let anchor,valid,back,point,invalidations=0;
  const panel=()=>document.getElementById("choicePanel");
  const strength=v=>({minimal:"Minimal",low:"Low",medium:"Medium",high:"High",xhigh:"Extra High",max:"Max",none:"Off"})[v]||v;
  function close(){
    if(!anchor)return;
    const origin=anchor;
    anchor.setAttribute("aria-expanded","false");
    anchor=valid=back=point=null;
    panel().close();panel().replaceChildren();
    // WebKit can spend the entire repeat window closing a native dialog.
    // Protect the newly exposed form even when the selection didn't change.
    if(lastSurfaceTap?.layer==="choicePanel")lastSurfaceTap.time=performance.now();
    // A resize can move the opener outside the editor or transcript.
    // Never steal focus from a follow-up dialog or editor.
    if(origin.matches(".fieldPicker,#taskPicker,.messageMore,.fileLink,.fileOpen,.fileSave,.fileEntry"))queueMicrotask(()=>{
      if(!panel().open&&document.activeElement===origin)
        origin.scrollIntoView({block:"nearest",inline:"nearest"});
    });
  }
  function cancel(){
    if(back&&check())back();else close();
  }
  function check(){
    if(anchor&&(!anchor.isConnected||anchor.disabled||anchor.hidden||!valid())){
      invalidations++;
      close();
    }
    return !!anchor;
  }
  function position(){
    if(!check())return;
    const box=panel(),r=point||anchor.getBoundingClientRect();
    const edge=mobile?parseFloat(getComputedStyle($("footer")).paddingLeft)||16:12;
    const view=window.visualViewport,top=view?.offsetTop||0,x=view?.offsetLeft||0;
    const bottom=top+(view?.height||innerHeight),width=view?.width||innerWidth;
    // When zoomed, the visible area can also be narrower and panned sideways.
    box.style.setProperty("--menu-width",width+"px");
    const up=r.top-top>Math.min(260,bottom-r.bottom)||r.top-top>bottom-r.bottom;
    const available=up?r.top-top:bottom-r.bottom;
    // A panned keyboard can leave the original anchor outside the viewport.
    const limit=Math.max(0,bottom-top-2*edge);
    box.style.maxHeight=Math.min(limit,Math.max(105,Math.min(420,available-22)))+"px";
    const left=point?r.left-box.offsetWidth/2:["commands","policy"].includes(anchor.id)?r.left:r.right-box.offsetWidth;
    box.style.left=Math.max(x+edge,Math.min(x+width-edge-box.offsetWidth,left))+"px";
    box.style.top=Math.max(top+edge,Math.min(bottom-edge-box.offsetHeight,up?r.top-box.offsetHeight-8:r.bottom+8))+"px";
  }
  function resize(){
    position();
    // Keep the focused action visible on rotation, without pulling it back
    // into view when the user deliberately pans the zoomed page.
    panel().querySelector(":focus")?.scrollIntoView({block:"nearest"});
  }
  function init(){
    const box=panel();
    box.onclose=()=>{if(!box.open)close();};
    box.oncancel=e=>{e.preventDefault();cancel();};
    // Closing on pointerdown lets WebViews send the same tap's click to
    // a newly uncovered button. A long press opening this menu starts elsewhere.
    let backdrop=false;
    box.onpointerdown=e=>{backdrop=e.target===box;};
    box.onpointercancel=()=>{backdrop=false;};
    box.onclick=e=>{
      if(!backdrop||e.target!==box)return;
      backdrop=false;
      const r=box.getBoundingClientRect();
      if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)close();
    };
    box.onkeydown=e=>{
      if(consumedKey(e))return;
      if(!e.ctrlKey&&!e.metaKey&&!e.altKey&&e.key.length===1){
        const action=Array.from(box.querySelectorAll("button[data-key]")).find(b=>b.dataset.key===e.key.toUpperCase());
        if(action){e.preventDefault();action.click();return;}
      }
      if(!e.altKey&&!e.ctrlKey&&!e.metaKey&&e.target.matches(".actionRow")){
        if(e.key==="ArrowLeft"&&back){e.preventDefault();cancel();return;}
        if(e.key==="ArrowRight"&&e.target.hasAttribute("aria-haspopup")){e.preventDefault();e.target.click();return;}
      }
      const page=e.key==="PageDown"||e.key==="PageUp";
      if(e.target.tagName==="INPUT"||!page&&!["ArrowUp","ArrowDown","Home","End"].includes(e.key))return;
      const choices=Array.from(box.querySelectorAll("button:enabled"));
      if(!choices.length){
        // WebKit may focus the dialog without scrolling it on navigation keys.
        if(e.altKey||e.metaKey||e.ctrlKey||e.shiftKey)return;
        const step=page?box.clientHeight:40;
        box.scrollTop=e.key==="Home"?0:e.key==="End"?box.scrollHeight:box.scrollTop+(e.key.endsWith("Up")?-step:step);
        e.preventDefault();return;
      }
      if(page)return;
      const i=choices.indexOf(document.activeElement);
      const next=e.key==="Home"?0:e.key==="End"?choices.length-1:(i+(e.key==="ArrowDown"?1:-1)+choices.length)%choices.length;
      choices[next]?.focus();e.preventDefault();
    };
    // Wait for the sidebar breakpoint to move the trigger before measuring.
    window.addEventListener("resize",()=>requestAnimationFrame(resize));
    window.visualViewport?.addEventListener("resize",resize);
    window.visualViewport?.addEventListener("scroll",position);
    document.addEventListener("visibilitychange",()=>{if(document.hidden)close();});
  }
  function begin(trigger,allowed,submenu=false){
    // Page changes in a nested action menu keep the dialog and its focus
    // boundary. Toggling showModal twice would re-layout the transcript.
    if(!submenu||anchor!==trigger||!panel().open)close();
    anchor=trigger;valid=allowed;
    trigger.setAttribute("aria-expanded","true");
  }
  function draw(title,items,previous=null){
    if(!check())return;
    const box=panel();back=previous;
    box.setAttribute("aria-label",title);
    box.replaceChildren(...items);
    if(!box.open)presentDialog(box);else ++sheetPage;
    position();box.scrollTop=0;
    // A current permission may be visible but unavailable on this device.
    // Scroll to the button that can actually receive keyboard focus.
    const target=box.querySelector('button:enabled[aria-checked="true"]')||box.querySelector("button:enabled");
    target?.focus({preventScroll:true});
    if(target&&target.offsetTop+target.offsetHeight>box.clientHeight)
      box.scrollTop=target.offsetTop-Math.max(0,(box.clientHeight-target.offsetHeight)/2);
  }
  function row(title,detail,click,checked){
    const node=el("button",null,"choiceRow"),text=el("span");
    node.type="button";text.append(el("span",title));
    if(detail)text.append(el("small",detail));
    node.append(text);
    if(checked!==undefined){
      node.setAttribute("role","radio");node.setAttribute("aria-checked",String(checked));
      if(checked)node.append(icon("check"));
    }
    node.onclick=()=>{if(check())click();};
    return node;
  }
  function list(items,label){
    const group=el("div");group.setAttribute("role","radiogroup");group.setAttribute("aria-label",label);
    group.append(...items);return group;
  }
  // On phones the select is only the form's value store. A real button
  // owns taps, label activation, keyboard focus and assistive technology.
  function field(select,title=select.getAttribute("aria-label")){
    if(!mobile||select.hidden)return {node:select,trigger:select,sync(){}};
    const trigger=el("button",null,"fieldPicker"),text=el("span");
    trigger.type="button";
    if(select.id)trigger.id=select.id+"Button";
    trigger.setAttribute("aria-haspopup","dialog");
    trigger.setAttribute("aria-controls","choicePanel");
    trigger.setAttribute("aria-expanded","false");
    if(select.hasAttribute("aria-describedby"))
      trigger.setAttribute("aria-describedby",select.getAttribute("aria-describedby"));
    select.removeAttribute("aria-label");
    select.hidden=select.inert=true;
    trigger.append(text,icon("chevron"));
    const node=document.createDocumentFragment();
    node.append(trigger,select);
    function sync(){
      const label=select.selectedOptions[0]?.label||"请选择";
      if(text.textContent!==label){
        text.textContent=label;
        trigger.setAttribute("aria-label",title+" · "+label);
      }
      trigger.disabled=select.disabled;
    }
    function choose(option){
      if(!option||option.disabled||option.selected||select.matches(":disabled"))return;
      option.selected=true;
      sync();
      select.dispatchEvent(new Event("input",{bubbles:true}));
      select.dispatchEvent(new Event("change",{bubbles:true}));
    }
    trigger.onclick=()=>{
      const selected=select.value;
      begin(trigger,()=>!select.matches(":disabled")&&select.value===selected&&trigger.getClientRects().length);
      const choices=Array.from(select.options,option=>{
        const value=option.value;
        const item=row(option.label,option.title,()=>{
          // A project refresh may have replaced/reordered the options.
          // Resolve by exact value, never by a stale index or display name.
          // Close first so manual entry can focus its path editor.
          close();
          choose(Array.from(select.options).find(o=>o.value===value));
        },option.selected);
        item.disabled=option.disabled;
        if(select.id==="harness")item.prepend(el("i",null,"badge "+option.value));
        return item;
      });
      draw(title,[el("div",title,"pickerHeading"),list(choices,title)]);
    };
    trigger.onkeydown=e=>{
      if(consumedKey(e)||e.altKey||e.ctrlKey||e.metaKey||!["ArrowDown","ArrowUp","Home","End"].includes(e.key))return;
      const options=Array.from(select.options).filter(o=>!o.disabled);
      const index=options.findIndex(o=>o.selected);
      choose(options[e.key==="Home"?0:e.key==="End"?options.length-1:index+(e.key==="ArrowDown"?1:-1)]);
      e.preventDefault();
    };
    sync();
    return {node,trigger,sync};
  }
  // History, live frames and a delayed catalog all describe the same model ID.
  // Only format known public IDs. Never rewrite what we send to the engine.
  function displayName(id,name){
    // A catalog may capitalize the ID and keep its hyphens. Preserve
    // distinct provider aliases, but keep spacing stable for equivalent names.
    if(name&&name.toLowerCase().replace(/\s+/g,"-")!==id)return name;
    const gpt=/^gpt-(\d+(?:\.\d+)?)(?:-([a-z]+(?:-[a-z]+)*))?$/.exec(id||"");
    if(!gpt)return name||id||"默认模型";
    return "GPT-"+gpt[1]+(gpt[2]?" "+gpt[2].split("-").map(s=>s[0].toUpperCase()+s.slice(1)).join(" "):"");
  }
  function selection(rows,model,effort,observed){
    // A project can override the model catalog's default. Only a choice or
    // the session itself identifies the model and effort for this turn.
    const id=model.value||observed?.model;
    const option=rows.find(r=>r.id===id);
    const level=model.value?effort.value:observed?.effort;
    const name=id?displayName(id,option?.name||(observed?.model===id?observed.modelName:null)):
      observed?"模型未确认":"引擎默认";
    return {id,option,name,level:level||""};
  }
  function label(trigger,rows,model,effort,observed,awaiting=false){
    const s=selection(rows,model,effort,observed);
    const title=[awaiting&&"待确认",s.name,strength(s.level)].filter(Boolean).join(" · ");
    if(trigger.title!==title){
      trigger.title=title;
      trigger.setAttribute("aria-label","选择模型和推理强度 · "+title);
      if(trigger.firstElementChild?.textContent!==s.name||trigger.lastElementChild?.textContent!==strength(s.level))
        trigger.replaceChildren(el("span",s.name),el("small",strength(s.level)));
    }
    if(!trigger.hasAttribute("aria-haspopup"))trigger.setAttribute("aria-haspopup","dialog");
  }
  function models(trigger,rows,model,effort,observed,change,allowed,reselect=false,requireChoice=false){
    begin(trigger,allowed);
    const current=()=>selection(rows,model,effort,observed);
    function choose(id,level=""){
      if(!check())return;
      if(reselect||model.value!==id||effort.value!==level){
        model.value=id;
        efforts(effort,rows,id,level);
        reselect=false;
      }
      // Reselecting the same model can resolve an unavailable saved effort.
      change();
    }
    function menu(){
      const header=el("div","选择模型","pickerHeading");
      const fallback=selection(rows,{value:""},null,observed);
      const description=fallback.id?[fallback.name,strength(fallback.level)].filter(Boolean).join(" · "):
        observed?"沿用当前会话的设置":"由引擎根据项目设置决定";
      const choices=requireChoice?
        []:[row(rows.some(m=>m.reset)?"沿用当前会话":"默认",description,()=>{choose("");close();},!model.value)];
      for(const m of rows){
        const option=row(displayName(m.id,m.name),null,()=>{
          // Keep only an explicit, supported level. An observed default is
          // presentation only and must not become an override on another model.
          choose(m.id,effort.value);
          if(m.efforts?.length)overview();else close();
        },model.value===m.id);
        option.dataset.model=m.id;option.title=m.id;choices.push(option);
      }
      draw("选择模型",[header,list(choices,"可用模型")],overview);
    }
    function overview(){
      const {id,option,name,level}=current(),levels=option?.efforts||[];
      if(!levels.length)return menuOnly();
      const heading=el("button",null,"pickerModel"),value=el("small",strength(level)||(model.value?"未指定":"未确认"));
      const hint=option.default_effort?"模型默认强度 · "+strength(option.default_effort):null;
      heading.append(icon("bolt"),el("span",name));
      if(levels.length>1){
        heading.append(value);
        // At high zoom the strength can wrap above the thumb.
        heading.dataset.widest=levels.map(strength).reduce((a,b)=>a.length>=b.length?a:b,value.textContent);
      }
      heading.append(icon("chevron"));
      heading.onclick=menu;
      if(levels.length===1){
        // A single supported level is still an override, distinct from
        // leaving the setting to the engine. A slider cannot express both.
        const only=levels[0];
        return draw("模型与推理强度",[heading,list([
          row("默认强度",hint,()=>{choose(model.value);close();},!effort.value),
          row(strength(only),null,()=>{choose(id,only);close();},effort.value===only)
        ],"推理强度")]);
      }
      const track=el("div",null,"effortTrack"),range=el("input");
      range.type="range";range.id="effortRange";range.min=0;range.max=levels.length-1;range.step=1;
      range.value=Math.max(0,levels.indexOf(level));
      range.setAttribute("aria-label","推理强度");
      const dots=el("div",null,"effortDots"),footer=el("div",null,"effortFooter");
      const known=levels.includes(level),unset=()=>!known&&!effort.value;
      const note=el("small",hint||(known?"沿用会话强度":"选择档位后生效"),"rangeHint");
      const reset=el("button","恢复默认强度"+(option.default_effort?" · "+strength(option.default_effort):""));
      reset.onclick=()=>{choose(model.value);close();};
      footer.append(note,reset);
      for(const x of levels)dots.append(el("i"));
      function reflect(text){
        const x=Number(range.value)/Number(range.max);
        track.style.setProperty("--fill",x*100+"%");
        range.setAttribute("aria-valuetext",text);
        value.textContent=text;
        note.hidden=!!effort.value;
        reset.disabled=!effort.value;
        track.classList.toggle("unset",unset());
      }
      range.oninput=()=>{
        const next=levels[Number(range.value)];
        choose(id,next);reflect(strength(next));
      };
      reflect(value.textContent);track.append(dots,range);
      // The thumb starts at zero for an unknown default. Choosing that first
      // stop with a pointer or keyboard does not fire a native input event.
      const first=()=>{if(unset())range.oninput();};
      range.onclick=first;
      // Some WebViews emit neither click nor input when the thumb is tapped
      // at its initial position. Only an unmoved touch on that thumb counts.
      let start;
      // The native slider can emit input before click, or never click.
      range.addEventListener("touchstart",e=>{
        if(lastSurfaceTap?.held&&lastSurfaceTap.page!==sheetPage&&!tour.active()){
          start=null;e.preventDefault();
        }
      },{passive:false});
      range.onpointerdown=e=>{
        start=e.isPrimary&&e.pointerType==="touch"&&unset()&&
          e.clientX-range.getBoundingClientRect().left<=34?e:null;
      };
      range.onpointerup=e=>{
        if(start?.pointerId===e.pointerId&&range.value==="0"&&
          Math.hypot(e.clientX-start.clientX,e.clientY-start.clientY)<10)first();
        start=null;
      };
      range.onkeydown=e=>{
        if(!e.ctrlKey&&!e.metaKey&&!e.altKey&&["Home","ArrowLeft","ArrowDown"].includes(e.key))first();
      };
      draw("模型与推理强度",[heading,track,footer]);
    }
    function menuOnly(){menu();back=null;}
    if(reselect)menuOnly();else overview();
  }
  function permissions(trigger,mode,flags,confirm,subscribe,change,allowed){
    begin(trigger,allowed);
    const items=[el("div","如何审批操作？","pickerHeading")];
    if(flags.modes?.length){
      items.push(list(flags.modes.filter(key=>Object.hasOwn(acpModes,key)).map(key=>{
        const [name,detail]=acpModes[key];
        return row(name,detail,()=>{close();if(flags.confirmMode||key!==flags.activeMode)subscribe("mode",key);},key===flags.activeMode);
      }),"会话模式"));
    }else if(flags.edit){
      const selected=mode.value||mode.dataset.active;
      const choices=[
        ["user","由我审批",flags.presets?"在工作区外写入或联网时请求你的批准。":"把需要人工审批的操作交给你。"],
        ["auto_review","Approve for me","由 Codex 评估操作，必要时再询问你。"],
        ["full_access","完全访问",flags.presets?"不再询问，允许联网和访问电脑上的任意文件。":"需在电脑设置中单独授予整机设备切换沙箱的权限。"]
      ].map(([key,title,description])=>{
        const item=row(title,description,()=>{close();confirm(key,flags.presets);},selected===key);
        if(key==="full_access"){
          item.classList.add("fullAccess");
          item.disabled=!flags.presets;
        }
        return item;
      });
      items.push(list(choices,"审批方式"));
      if(mode.value)items.push(row("取消下一轮变更",null,()=>{mode.value="";change();close();}));
    }else if(has("reviewer")&&snapshot?.active_turn)items.push(el("p","当前轮次结束后可切换审批方式。"));
    if(flags.withdrawn)items.push(row("沿用当前权限",flags.detail,()=>{change();close();}));
    if(flags.subscribe){
      const cmd=flags.subscribe;
      items.push(row(cmd==="observe"?"接收审批与提问":"停止接收审批",null,()=>{close();subscribe(cmd);}));
    }else if(flags.receiving)items.push(el("p","已接收审批，由发起端管理。"));
    if(flags.edit&&mode.value)items.push(el("p","下次发送时生效，可能影响电脑端后续轮次。"));
    if(!flags.withdrawn)items.push(el("p",mode.options[0].text));
    if(flags.noDecide)items.push(el("p","这台手机没有审批和回答问题的权限。请在电脑上处理，或在电脑的「已配对设备」中核对权限。"));
    draw("审批方式",items);
  }
  function actions(trigger,groups,allowed,title="会话操作",previous=null,at=null){
    begin(trigger,allowed,!!(previous||back));
    point=at;
    const items=[],dynamic=[];
    function action([symbol,label,run,key]){
      const node=button("","actionRow",async()=>{
        if(!node.isConnected||!check())return;
        if(key!=="›")close();
        await run();
      },{anchor:trigger});
      node.disabled=!run;
      node.append(icon(symbol),el("span",label));
      if(key==="›"){node.setAttribute("aria-haspopup","dialog");node.append(icon("chevron"));}
      else if(key){node.dataset.key=key;node.append(el("kbd",key));}
      if(symbol==="stop")node.classList.add("danger");
      if(symbol==="check")node.setAttribute("aria-current","true");
      return node;
    }
    for(const group of groups.filter(group=>group.length)){
      if(items.length)items.push(el("hr"));
      for(const entry of group){
        if(entry instanceof Node){items.push(entry);continue;}
        if(typeof entry!=="function"){items.push(action(entry));continue;}
        const index=items.push(action(entry()))-1;
        dynamic.push(()=>{
          // Key/pointer release still belongs to the old action. Never
          // retarget a pressed Stop button to the new Play command.
          const old=items[index],focused=document.activeElement===old;
          const next=items[index]=action(entry());
          old.replaceWith(next);
          if(focused)next.focus({preventScroll:true});
        });
      }
    }
    draw(title,items,previous&&(()=>{
      previous();
      if(anchor===trigger)panel().querySelector(".actionRow[aria-haspopup]")?.focus();
    }));
    // Preserve focus and the original text snapshot when a live action ends.
    return ()=>{
      if(anchor!==trigger||!items[0]?.isConnected)return;
      for(const render of dynamic)render();
      position();
    };
  }
  return {init,close,cancel,check,field,models,permissions,label,strength,actions,displayName,revision:()=>invalidations};
})();
