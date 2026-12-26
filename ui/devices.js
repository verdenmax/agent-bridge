//! Guide: docs/components/clients.md
"use strict";
// The address book belongs to this installation. Only one route enters a transport request.
const computers=(()=>{
  let book={entries:[]},saving=false;
  const scratch=new Map();
  const idOf=entry=>entry.target.to.id;
  const find=id=>book.entries.find(e=>idOf(e)===id);
  const name=entry=>entry?.name||"电脑 · "+idOf(entry).slice(0,6);
  const title=()=>name(find(book.active));
  function route({v,relay,to,rendezvous,fallback,service}){
    return {v,relay,to:{id:to.id,addrs:to.addrs},...(v===2?{rendezvous,fallback}:v===3?{service}:{})};
  }
  function checkSwitch(){
    if(busy.size||dispatching.size)throw Error("正在提交操作，收到回执后再切换电脑。");
  }
  async function persist(entries,active,preferred,{paired=false}={}){
    const changed=active!==book.active,keepAlerts=!changed&&!paired;
    if(saving)throw Error("BUSY");
    if(!keepAlerts)checkSwitch();
    // The OS save is asynchronous. Closing its dialog must not re-enable
    // dispatch against the outgoing computer while the route is changing.
    const switching=changed&&!paired&&!!book.active;
    if(switching)$("shell").inert=true;
    saving=true;
    try{
      const next={entries,active,preferred};
      if(entries.length)await native({action:"save",target:next,routeOnly:keepAlerts});
      else await native({action:"forget"});
      if(switching){
        leave();
        // Stop presenting the old host before cancelling its pending dials and watches.
        landing();$("welcome").hidden=true;
        await native({action:"disconnect"}).catch(()=>{});
      }
      book=next;
      $("savedDevices").hidden=!entries.length;
    }finally{
      if(switching)$("shell").inert=false;
      saving=false;
    }
  }
  function leave(){
    if(target&&target.to.id===book.active&&!$("shell").hidden){
      const text=new Map(drafts);
      if(current)text.set(current.session,firstDraft||$("text").value);
      scratch.set(book.active,{drafts:text,attempts:new Map(attempts),pending:[...unconfirmed]});
    }
  }
  function restore(previous){
    for(const [k,v] of previous.drafts)drafts.set(k,v);
    // Preserve aliases between the latest send and the receipt list, but never
    // reconnect a callback from a former binding to the current one.
    const copies=new Map();
    function copy(r){
      if(!copies.has(r))copies.set(r,{...r,generation:cycle,checking:false,
        outgoing:r.outgoing&&{...r.outgoing}});
      return copies.get(r);
    }
    for(const [k,v] of previous.attempts)attempts.set(k,copy(v));
    for(const r of previous.pending)if(r.check)unconfirmed.add(copy(r));
    updateTaskChecks();
  }
  function open(){
    landing();
    const entry=find(book.active);
    if(!entry)return;
    // A → B → A still creates a fresh binding. Queued replies cannot cross the switch.
    bindDevice({...entry.target});
    const previous=scratch.get(book.active);
    if(previous){
      restore(previous);
      scratch.delete(book.active);
    }
    enter();
  }
  async function boot(){
    $("savedDevices").onclick=manage;
    const raw=await native({action:"load"});
    if(!raw)return;
    if(raw.to?.id)book={entries:[{target:route(raw)}],active:raw.to.id,preferred:raw.to.id};
    else book=raw;
    if(!Array.isArray(book.entries)||!find(book.preferred))throw Error("BAD_TICKET");
    $("savedDevices").hidden=false;
    // An alert opens only its own active host, never a matching session on a different PC.
    if(book.active!==book.preferred){
      let notified;
      if(window.BridgeNative){
        try{notified=await native({action:"noticeTarget",peek:true,active:book.active});}
        catch(e){if(e.message!=="APP_UNSUPPORTED")throw e;}
      }
      if(notified!==book.active)await persist(book.entries,book.preferred,book.preferred);
    }
    open();
  }
  async function remember(destination){
    const id=destination.to.id,original=find(id),entry={...original,target:route(destination)};
    const entries=original?book.entries.map(e=>e===original?entry:e):[...book.entries,entry];
    await persist(entries,id,book.preferred||id,{paired:true});
    scratch.delete(id);
  }
  async function updateRoute(next){
    const entry=find(book.active);
    if(!entry||idOf(entry)!==next.to.id)throw Error("STALE_BINDING");
    await persist(book.entries.map(e=>e===entry?{...e,target:route(next)}:e),book.active,book.preferred);
  }
  async function choose(entry){
    if(saving)throw Error("BUSY");
    const id=idOf(entry);
    if(id===target?.to.id&&!$("shell").hidden){dismiss();return;}
    if(id!==book.active)await persist(book.entries,id,book.preferred);
    open();
  }
  // A native save may finish after the user has opened an unrelated dialog.
  function refreshList(origin){
    if(inDialog(origin)||$("modal").open&&$("dialogBody").querySelector(".deviceList"))manage();
  }
  async function forget(entry,origin){
    const id=idOf(entry),entries=book.entries.filter(e=>idOf(e)!==id);
    const remaining=entries.length?idOf(entries[0]):undefined;
    const active=id!==book.active?book.active:id===book.preferred?remaining:book.preferred;
    const preferred=id===book.preferred?active:book.preferred;
    const changed=active!==book.active;
    await persist(entries,active,preferred);
    scratch.delete(id);
    if(!entries.length)landing();
    else if(changed)open();
    else refreshList(origin);
  }
  function edit(entry,draft=name(entry)){
    const field=el("input",null,"rename");
    field.type="text";field.maxLength=32;field.value=draft;
    field.setAttribute("aria-label","电脑名称");field.autocomplete="off";
    const id=idOf(entry);
    async function apply(preferred){
      const value=field.value.trim();
      if(!value)throw Error("请填写电脑名称");
      const entries=value===name(entry)?book.entries:book.entries.map(e=>idOf(e)===id?{...e,name:value}:e);
      field.readOnly=true;
      try{await persist(entries,book.active,preferred);}
      finally{field.readOnly=false;}
      refreshList(field);
    }
    const save=button("保存","primary wide",()=>apply(book.preferred));
    const prefer=button("设为默认电脑","border wide",()=>apply(id));
    function sync(){
      const value=field.value.trim(),changed=value!==name(entry);
      save.disabled=!value||!changed;
      prefer.disabled=!value;
      prefer.textContent=changed?"保存并设为默认电脑":"设为默认电脑";
    }
    field.oninput=sync;sync();
    field.onkeydown=e=>{if(e.key==="Enter"&&!e.isComposing)save.click();};
    const options=id===book.preferred?[]:[prefer];
    options.push(button("忘记这台电脑","quiet danger wide",()=>{
      const confirm=button("确认忘记","border danger wide",()=>forget(entry,confirm));
      const cancel=()=>edit(entry,field.value);
      modal("忘记「"+name(entry)+"」？",el("p","只从本机移除这台电脑。若要撤销授权，请在电脑上打开「已配对设备」。"),
        confirm,button("取消","quiet wide",cancel));
      parentPage(cancel);
    }));
    modal("管理电脑",el("p","电脑名称仅在本机显示"),field,save,...options);
    parentPage(manage);
  }
  function manage(){
    const list=el("div",null,"deviceList");
    for(const entry of book.entries){
      const id=idOf(entry),here=!$("shell").hidden&&id===book.active;
      const row=el("div",null,"deviceRow"),copy=el("span");
      const action=button("","quiet deviceSelect",()=>choose(entry));
      const detail=[here?"当前电脑":"",id===book.preferred?"默认电脑":""].filter(Boolean);
      copy.append(el("b",name(entry)),el("small",detail.join(" · ")||"切换到此电脑"));
      action.append(icon(here?"check":"devices"),copy);
      action.setAttribute("aria-current",String(here));
      const more=button("","quiet deviceEdit",()=>edit(entry));
      more.setAttribute("aria-label","管理 "+name(entry));more.append(icon("more"));
      row.append(action,more);list.append(row);
    }
    const add=button("添加电脑","quiet addComputer",()=>{
      if(saving)throw Error("BUSY");
      checkSwitch();
      leave();landing();
    });
    add.prepend(icon("plus"));
    modal("我的电脑",list,add,el("p","启动时自动连接默认电脑。点右侧菜单可更改默认电脑或名称。"));
    if(!$("shell").hidden)parentPage(phone.settings);
  }
  function shortcut(){
    const action=button("","quiet computers",manage),label=el("span");
    label.append(el("b","切换或添加电脑"),el("small",title()));
    action.append(icon("devices"),label,icon("chevron"));
    return action;
  }
  return {boot,remember,updateRoute,title,shortcut,hasEntries:()=>!!book.entries.length};
})();
