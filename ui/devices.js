//! Guide: docs/components/clients.md
"use strict";
// The public prefix identifies a row for the owner. Keep the six-digit
// pairing check and full grant identity independent of this display label.
const phoneLabel=peer=>"手机 · "+peer.slice(0,8);
const hostedVersion=v=>v===3||v===4;
function localPhoneLabel(){
  const label=el("small",null,"phoneLabel");
  native({action:"identity"}).then(peer=>{
    if(typeof peer==="string"&&peer.length>=8)label.textContent=phoneLabel(peer);
  }).catch(()=>{});
  return label;
}
function grantSummary(data){
  const extra=[],policy=data.file_policy;
  if(data.write&&data.decide)extra.push("审批和回答问题");
  if(data.sandbox)extra.push("切换 Codex 沙箱");
  const mode={machine:"整台电脑",custom:"自定义目录"}[policy?.mode]||"任务目录";
  const files=[mode,policy?.preview_only&&"仅预览",policy?.hidden&&"显示隐藏项"].filter(Boolean);
  return {files:data.files?files.join(" · "):"未授权",extra:extra.join("、")};
}
// A gateway is the paired computer. An execution device is one explicit
// destination behind it. Never infer a destination from a path or session ID.
const execution=(()=>{
  let id="local",rows=[],peer,opening;
  const routeKey=key=>"execution.v1:"+(key||"console");
  const remote=()=>id!=="local";
  const key=value=>remote()?value+"@"+id:value;
  const label=()=>rows.find(row=>row.id===id)?.label||(remote()?"SSH 设备":"本机");
  const state=row=>({online:"已连接",offline:"按需连接",paused:"已断开",connecting:"连接中"})[row.state]||"状态未知";
  const platforms={"windows-x86_64":"Windows x64","linux-x86_64":"Linux x64","linux-aarch64":"Linux ARM64"};
  const info=row=>[row.id===id?"当前设备":"",platforms[row.platform],row.id!=="local"&&state(row)].filter(Boolean).join(" · ");
  function restore(device,list,preferred){
    peer=device;opening=null;
    let saved;
    try{saved=(mobile?localStorage:sessionStorage).getItem(routeKey(device));}catch{}
    id=preferred??(/^[0-9a-f]{32}$/.test(saved||"")?saved:"local");
    rows=list||[];
  }
  function remember(next){
    const store=mobile?localStorage:sessionStorage;
    if(next==="local")store.removeItem(routeKey(peer));
    else store.setItem(routeKey(peer),next);
  }
  function forget(device){
    try{localStorage.removeItem(routeKey(device));}catch{}
  }
  function paint(){
    const toggle=$("executionDevice");
    if(toggle){
      toggle.hidden=mobile||!remote()&&rows.length<2;
      toggle.title="切换执行设备 · "+label();
      toggle.replaceChildren(icon("devices"),el("span",label()),icon("chevron"));
    }
    if(mobile&&target&&!$("shell").hidden)computers.syncHeading();
    if(current)header();
  }
  function update(list){
    if(!Array.isArray(list))return;
    const before=label();rows=list;
    if(before!==label()||!mobile)paint();
  }
  function paired(result){
    const list=result.destinations||[];
    const next=list[0]?.id||"local";
    try{remember(next);}catch{}
    restore(peer,list,next);
  }
  function route(body,selected=id){
    if(selected==="local"||body.destinations_only||/^(pair_|relay_|ssh_)/.test(body.op)||
      ["actions","about","check_update","check_wsl","devices","destinations","device_access","revoke","scope"].includes(body.op))return body;
    return {...body,destination:selected};
  }
  async function discover(){
    const source=agentClient;
    const list=mobile?(await rpc("catalog",{destinations_only:true})).destinations:await rpc("destinations");
    if(source!==agentClient)throw Error("STALE_BINDING");
    if(!Array.isArray(list)||!list.length)throw Error("DENIED");
    update(list);return list;
  }
  // Losing a destination need not revoke the pairing. Confirm the list on
  // the gateway and retire the old view before choosing another computer.
  function recover(){
    if(opening)return opening;
    const source=agentClient;
    opening=discover().then(list=>{
      if(source!==agentClient)return true;
      if(list.some(row=>row.id===id))return false;
      const gateway=target,previous=id,hadView=!!catalog;
      computers.suspended(false);
      if(!remote())historyCache.erase(peer).catch(()=>{});
      landing();
      if(list.length===1){
        bindDevice(gateway,list[0].id,list);
        try{remember(list[0].id);}catch{}
        enter();
        if(hadView)flash("授权范围已更改，当前设备为「"+label()+"」");
      }else{
        bindDevice(gateway,previous,list);
        manage(()=>leaveForPairing());
      }
      return true;
    }).catch(()=>source!==agentClient)
      .finally(()=>{if(source===agentClient)opening=null;});
    return opening;
  }
  function select(row,confirmed=false){
    if(row.id===id){dismiss();return;}
    if(busy.size||dispatching.size)throw Error("正在提交操作，请等收到回执后再切换设备。");
    if(!confirmed&&(hasAnswerDraft()||editableSavedAnswers().length||
        !mobile&&($("text").value||drafts.size||unconfirmed.size||attempts.size||closedDrafts.size))){
      const ok=button("切换设备","primary wide",()=>select(row,true));
      modal("切换到「"+row.label+"」？",el("p",mobile?"未提交的问题回答将丢失。":"当前页面将重新打开，未发送的草稿和待核对回执会丢失。"),guardRepeat(ok));
      parentPage(manage);return;
    }
    try{remember(row.id);}catch{if(!mobile)throw Error("无法保存选择，请允许使用浏览器的会话存储。");}
    if(!mobile){location.reload();return;}
    const gateway=target,list=rows;
    computers.leave();
    landing();bindDevice(gateway,row.id,list);enter();
  }
  function settings(back){
    const entry=settingRow("执行设备","devices",()=>manage(back),el("small",label()));
    entry.id="executionSettings";return entry;
  }
  function add(){
    const host=el("input"),port=el("input"),name=el("input"),aliases=el("datalist");
    host.id="sshHost";host.autocomplete="off";host.placeholder="SSH 别名或 user@host";
    aliases.id="sshAliases";host.setAttribute("list",aliases.id);host.maxLength=253;
    port.id="sshPort";port.type="number";port.min=1;port.max=65535;port.placeholder="沿用 SSH 配置";
    name.id="sshLabel";name.placeholder="例如 开发机";name.maxLength=64;
    const progress=el("p",null,"settingNote");progress.setAttribute("role","status");
    const start=button("连接并添加","primary wide",async()=>{
      if(!host.value.trim()||!port.checkValidity()){(!host.value.trim()?host:port).focus();throw Error("SSH_HOST");}
      progress.textContent="正在验证连接并准备远端程序，首次连接可能需要一两分钟…";
      const args={host:host.value.trim(),label:name.value.trim()||undefined,port:port.value?Number(port.value):undefined};
      try{
        const result=await rpc("ssh_add",args);
        if(inDialog(start))await manage(undefined,result.id);
      }finally{progress.textContent="";}
    });
    settingsModal("添加 SSH 设备",field("主机",host),aliases,field("端口",port),field("设备名称",name),
      el("p","请先在终端用同一账号完成 SSH 主机验证，并配置免交互登录。连接时会在远端用户目录安装程序，跨平台时可能从 GitHub 下载同版本程序。"),
      el("p","支持 Linux x64、ARM64 和 Windows x64。仅连接你信任的设备。不会自动授权给手机。"),progress,start);
    parentPage(manage);
    rpc("ssh_hosts").then(items=>{
      if(inDialog(host))aliases.replaceChildren(...items.map(alias=>new Option(alias,alias)));
    }).catch(()=>{});
    host.focus();
  }
  function detail(row){
    const active=row.id===id,paused=row.state==="paused";
    const actions=[];
    if(!active&&!paused)actions.push(settingRow("切换到此设备","devices",()=>select(row)));
    function edit(op,caption){
      const b=button(caption,"settingsItem"+(op==="ssh_remove"?" danger":""),async()=>{
        const apply=async()=>{
          await rpc(op,{id:row.id});
          if(inDialog(b)||inDialog(ok))await manage();
        };
        const ok=button("确认移除","border wide danger",apply);
        if(op==="ssh_remove"){
          modal("移除「"+row.label+"」？",el("p","同时取消所有手机对它的访问。仅授权此设备的手机会被撤权。远端程序、任务和文件将保留。"),guardRepeat(ok));
          parentPage(()=>detail(row));return;
        }
        b.textContent=op==="ssh_connect"?"连接中…":"正在断开…";
        try{await apply();}finally{b.textContent=caption;}
      });
      b.prepend(icon(op==="ssh_remove"?"unlink":"globe"));
      return b;
    }
    if(!active||row.state!=="online"){
      if(row.state!=="online")actions.push(edit("ssh_connect","连接"));
      if(!active&&!paused)actions.push(edit("ssh_disconnect","断开连接"));
    }
    if(!active)actions.push(edit("ssh_remove","移除设备"));
    settingsModal(row.label,settingGroup(info(row),el("p",row.host+(row.port?" · "+row.port:""),"settingNote"),...actions),
      el("p",active?"请先切换到其他设备，再断开或移除此设备。":"断开后手机也会暂停访问，重新连接后原授权仍然有效。","settingNote"));
    parentPage(manage);
  }
  async function manage(back,added){
    const parent=typeof back==="function"?back:mobile?phone.settings:desktopSettings;
    const loading=el("p","正在读取执行设备…","settingNote");
    settingsModal("执行设备",loading);parentPage(parent);
    try{
      const list=await discover();
      if(!inDialog(loading))return;
      const items=list.map(row=>{
        const b=settingRow(row.label,row.id===id?"check":"devices",()=>{
          if(!mobile&&row.id!=="local")return detail(row);
          return select(row);
        },el("small",info(row)));
        b.classList.add("executionChoice");
        if(row.id===id)b.setAttribute("aria-current","true");
        if(row.id===id&&(mobile||id==="local")){
          b.removeChild(b.lastElementChild);b.disabled=true;
        }
        if(mobile&&row.state==="paused")b.disabled=true;
        return b;
      });
      if(!mobile){
        const plus=settingRow("添加 SSH 设备","plus",add);
        plus.id="sshAdd";items.push(plus);
      }
      loading.replaceWith(settingGroup(added?"设备已连接，选择后可切换":"选择任务所在的电脑",...items),
        el("p",mobile?"只显示电脑授权的设备。切换后，任务、文件和新建操作都来自所选设备。":"切换后，任务、文件和引擎设置跟随所选设备。手机配对和中继始终由本机管理。","settingNote"));
    }catch(e){
      if(inDialog(loading))loading.replaceWith(el("p",failure(e)),button("重试","quiet wide",()=>manage(parent)));
    }
  }
  return {restore,paint,paired,update,route,recover,manage,remote,key,settings,label,forget,
    id:()=>id,rows:()=>rows};
})();


// The address book belongs to this installation. Only one route enters a transport request.
const computers=(()=>{
  // Until storage returns successfully an unknown book must never become an empty one.
  let book,saving,saveProblem,removing,adding=false;
  const scratch=new Map();
  const idOf=entry=>entry.target.to.id;
  const find=id=>book.entries.find(e=>idOf(e)===id);
  const name=entry=>entry?.name||"电脑 · "+idOf(entry).slice(0,6);
  const visibleName=entry=>name(entry).normalize("NFC").trim().replace(/\s+/g," ");
  // A short public ID disambiguates identical labels without changing a nickname.
  function labelCode(entry){
    const id=idOf(entry),rendered=visibleName(entry);
    const others=book.entries.filter(e=>idOf(e)!==id&&visibleName(e)===rendered);
    if(!others.length)return "";
    let length=6;
    while(length<id.length&&others.some(e=>idOf(e).startsWith(id.slice(0,length))))length++;
    return id.slice(0,length);
  }
  function label(entry,compact=false){
    const title=name(entry),code=labelCode(entry);
    if(!code)return title;
    return compact?code+" · "+title:title+" · "+code;
  }
  const title=(compact=false,id=book.active)=>label(find(id),compact);
  // Preserve space for the title, path and actions. Current and default
  // computers can differ. Update this local hint only with the saved book.
  function syncHeading(){
    const button=$("switcher"),entry=find(book.active);
    const full=execution.remote()?execution.label():entry&&book.entries.length>1?title():"";
    button.title=full?"任务菜单 · 当前电脑 "+full:"任务菜单";
    button.setAttribute("aria-label",button.title);
    let tag=button.querySelector("small");
    if(!full){tag?.remove();return;}
    if(!tag)button.append(tag=el("small"));
    if(execution.remote())tag.textContent=execution.label();else syncComputerName(tag,entry,true);
  }
  // The drawer covers the compact hint. Keep the distinguishing part
  // of a shared prefix visible in both places, including after a rename.
  function syncComputerName(node,entry,compact=false){
    const code=labelCode(entry)||(!entry.name&&idOf(entry).slice(0,6));
    const text=code?(compact?code:label(entry,true)):visibleName(entry);
    const cut=code?(code.length>6?code.length-2:0):titleBreaks(book.entries.map(visibleName),{narrow:true}).get(text);
    syncTaskTitle(node,text,cut);
  }
  // A rename may finish after the editor closed. Keep the destination
  // fixed by public ID while refreshing its name in the visible sheet.
  function caption(peer,format,style){
    const node=el("p",null,style);
    node.classList.add("peerCaption");
    node.syncName=()=>{
      if(find(peer))syncPlainText(node,format(title(false,peer)));
    };
    node.syncName();
    return node;
  }
  function route({v,relay,to,rendezvous,fallback,service}){
    return {v,relay,to:{id:to.id,addrs:to.addrs},...(v===2?{rendezvous,fallback}:hostedVersion(v)?{service}:{})};
  }
  const switchBusy="正在提交操作，收到回执后再切换电脑。";
  function checkSwitch(){
    if(busy.size||dispatching.size)throw Error(switchBusy);
  }
  function syncSwitch(){
    const error=$("dialogError");
    if(!busy.size&&!dispatching.size&&error.textContent===switchBusy)error.textContent="";
  }
  function backFromScan(){
    if(!adding||$("welcome").hidden)return false;
    if(!$("savedDevices").disabled)manage();
    return true;
  }
  function confirmExit(trigger,label,leave){
    if(!hasAnswerDraft()&&!editableSavedAnswers().length)return leave();
    function resume(){
      revealConversation();
      if(hasAnswerDraft())return;
      // Only return to a live binding in the same grant and project.
      for(const {scope,ref,history} of editableSavedAnswers().reverse()){
        const row=roster.find(r=>answerScope(r)===scope&&sameDraftThread(ref,r));
        if(row){
          if(row.session!==current?.session)select(row);
          return;
        }
        if(history&&catalog?.workspace&&catalog.write&&answerScope(history)===scope)
          return openTask(history);
      }
    }
    pickers.actions(trigger,[[["rename","返回继续回答",resume],["stop",label,leave]]],
      ()=>inDialog(trigger),"回答尚未提交");
    guardRepeat($("choicePanel").querySelector(".danger"));
  }
  async function persist(entries,active,preferred,{paired=false,forgetId,editor}={}){
    if(!book)throw Error("DEVICE_STORAGE");
    if(saving)throw Error("BUSY");
    if(entries.length&&![active,preferred].every(id=>entries.some(e=>idOf(e)===id)))throw Error("STALE_BINDING");
    const changed=active!==book.active;
    if(changed||paired)checkSwitch();
    const progress=changed&&!paired&&book.active&&(entries.length?"正在切换电脑…":"正在断开连接…");
    const generation=cycle;
    removing=forgetId;
    saving=writeBook({entries,active,preferred},paired,progress);
    // Keep the existing drawer through a fast save. The outgoing host is
    // already inert. A slow write still shows its own dismissible status.
    const dialog=$("modal");
    let waiting;
    if(progress&&!$("shell").hidden){
      if(dialog.matches("[open].navDrawer")){
        dialog.inert=true;
        waiting=setTimeout(()=>{
          dialog.inert=false;
          if(dialog.open&&page===sheetPage)manage({progress});
        },140);
      }else manage({progress});
    }
    const page=sheetPage;
    try{await saving;recovered("computer");}
    catch(e){
      // The original button and the waiting list each report their own
      // failure. If the user left both, keep the new view and its feedback.
      if(generation===cycle&&!$("shell").hidden){
        const message=(progress?"当前仍是「"+title()+"」。":"")+failure(e);
        if(!$("modal").open)banner(message,"computer");
        else if(editor&&!inDialog(editor)&&!$("deviceSaving")){
          const status=$("dialogError");
          if(!status.textContent)status.textContent=message;
          else if(!status.textContent.includes(message))flash(message);
        }else if(!editor&&page!==sheetPage&&!$("deviceSaving"))flash(message);
      }
      throw e;
    }finally{
      if(waiting){clearTimeout(waiting);dialog.inert=false;}
      saving=null;removing=null;
    }
  }
  // A grant can end while a switch or local cleanup is still pending.
  // Detach immediately, but keep pairing disabled until both operations
  // settle. A successful switch shares the same native disconnect.
  let disconnecting;
  const disconnect=()=>native({action:"disconnect"}).catch(()=>{});
  async function disconnectForPairing(){
    const pending=saving;
    if(!pending)return disconnect();
    disconnecting=disconnect();
    try{
      await disconnecting;
      if(pending===saving&&!$("welcome").hidden)$("welcomeTitle").textContent="正在保存电脑列表…";
      await pending.catch(()=>{});
    }finally{disconnecting=null;}
  }
  async function writeBook(next,paired,progress){
    const keepAlerts=next.active===book.active&&!paired;
    // The OS save is asynchronous. Closing its dialog must not re-enable
    // dispatch against the outgoing computer while the route is changing.
    if(progress){
      $("deviceStatus").textContent=progress;
      $("shell").inert=true;
      // A first watch may finish before the OS save. Keep that prompt as
      // a draft even if the switch ultimately fails.
      ++writeRevision;
    }
    // The saved-device list also opens over the pairing screen. Closing it
    // during a write must not start a claim that the completed switch drops.
    const welcome=!paired&&!$("welcome").hidden;
    if(welcome){
      // A retry supersedes only this write's error. The owner may still
      // need to check a different computer's unconfirmed pairing.
      saveProblem?.remove();
      $("scan").disabled=$("paste").disabled=true;
      $("welcomeTitle").textContent="正在保存电脑列表…";
    }
    try{
      // Keep the route available for retry until both stores acknowledge
      // removal. Do not leave the old workspace on a failed cleanup.
      if(removing){
        try{await historyCache.erase(removing,true);}
        catch{throw Error("未能清空本机离线记录或文件，已保留这台电脑。请检查手机存储后重试。");}
      }
      if(next.entries.length)await native({action:"save",target:next,routeOnly:keepAlerts});
      else await native({action:"forget"});
      if(progress){
        leave();
        // Stop presenting the old host before cancelling its pending dials and watches.
        landing();$("welcome").hidden=true;
        await (disconnecting||disconnect());
      }
      book=next;syncHeading();
      $("savedDevices").hidden=!next.entries.length;
      if(keepAlerts)for(const node of document.querySelectorAll("dialog[open] .peerCaption"))node.syncName?.();
      // The editor can close and another view can open during the native
      // write. Update only its label, preserving navigation and scroll.
      if(keepAlerts&&book.active&&!online)historyCache.refresh();
      if(keepAlerts&&book.active&&$("modal").open){
        if($("modal").classList.contains("navDrawer")){
          $("drawerComputer")?.syncName();
          pickers.check();
        }
        const caption=$("dialogBody").querySelector(".computerName");
        if(caption)caption.textContent=title();
      }
    }catch(e){
      if(!paired&&!$("welcome").hidden){
        const note=$("welcomeError"),message=failure(e);
        if(!note.textContent.includes(message)){
          saveProblem=el("div",message);
          note.append(saveProblem);
          if(!$("modal").open)revealPairingError();
        }
      }
      throw e;
    }finally{
      if(welcome&&!$("welcome").hidden)pairingControls(false);
      if(progress)$("shell").inert=false;
    }
  }
  // A single-task grant does not expose a project in its catalog.
  const boundary=()=>json([!!catalog.workspace,!!catalog.machine,catalog.project]);
  // A live roster can precede the first full catalog. Its session IDs,
  // native thread IDs, project names and workspace mode must still match.
  const firstList=list=>json(list.map(row=>[row.session,row.thread_ref,row.project,!!row.workspace]).sort());
  const scratchKey=()=>execution.key(target?.to.id);
  function clearDevice(id){
    for(const k of scratch.keys())if(k===id||k.startsWith(id+"@"))scratch.delete(k);
    execution.forget(id);
  }
  const sealed=()=>scratch.has(scratchKey());
  function leave(interrupted=false){
    // Reopening an offline computer and then switching away must not
    // replace its still-sealed drafts with the empty loading screen.
    if(sealed())return;
    if(target&&target.to.id===book.active&&!$("shell").hidden){
      // A creation receipt can consume /new while the microphone is open.
      // Finish canceling that edit before snapshotting the outgoing device.
      phone.cancel();
      const text=new Map(drafts);
      if(current)saveEditorDraft(current.session,firstDraft||$("text").value,text);
      // Deliberate computer switches discard answers with confirmation.
      // An interrupted grant read can resume only the identical grant.
      if(interrupted&&catalog?.grant_revision)keepAnswers();
      const answers=interrupted&&catalog?.grant_revision?new Map(questionDrafts):null;
      if(!attempts.size&&!unconfirmed.size&&!text.size&&!answers?.size&&!closedDrafts.size)return;
      // The owner can replace the grant while a different computer is open.
      const scope={session:singleSession};
      if(catalog)scope.grant=boundary();
      else scope.roster=firstList(roster);
      // A newer reply can open the log behind an idle managed task. Switching
      // computers skips select(), which normally returns its draft to that task.
      const live=historyDraftBinding(current),receipt=attempts.get(current?.session);
      if(live&&text.get(current.session)&&!(receipt?.resume&&(receipt.check||receipt.resumeTarget)))
        scope.history={source:current.session,session:live.session,key:pinBinding(live)};
      // Keep the receipt ID and caption. Release device files and project
      // data cached under the previous grant.
      const frozen=new Map();
      function freeze(r){
        if(!frozen.has(r)){
          const outgoing=r.outgoing&&{...r.outgoing};
          if(outgoing){delete outgoing.local;delete outgoing.pendingChoice;}
          frozen.set(r,{...r,outgoing,checking:false,message:r.accepted&&!r.check?"":r.message});
        }
        return frozen.get(r);
      }
      // A turn can finish and its binding can close while we are away.
      const closed=new Map(closedDrafts);
      if(catalog?.workspace&&catalog.write)rememberManagedDrafts(closed,null,id=>text.get(id)?.text);
      const latest=new Map([...attempts].map(([k,v])=>[k,freeze(v)]));
      scratch.set(scratchKey(),{scope,drafts:text,attempts:latest,pending:[...unconfirmed].map(freeze),
        revision:catalog?.grant_revision,answerRevision,answers,closed});
    }
  }
  function suspended(interrupted){
    if(!interrupted)scratch.delete(scratchKey());
    else if(!sealed()&&(catalog||roster.length)){
      interruptDelivery();
      leave(true);
    }
  }
  function verified(list){
    if(!catalog||!sealed())return;
    const previous=scratch.get(scratchKey()),{scope}=previous;
    // A failed discovery probe can produce an empty list. Keep the draft
    // private until we can verify the single task or a different scope.
    if(scope.session&&!catalog.workspace&&!list.length)return;
    scratch.delete(scratchKey());
    const same=scope.roster
      ?scope.roster===firstList(list)&&list.every(row=>!!row.workspace===catalog.workspace)
      :scope.grant===boundary()&&scope.session===singleSession;
    if(same)restore(previous,list);
  }
  function restore(previous,list){
    if(catalog.write&&previous.answers?.size&&previous.revision===catalog.grant_revision){
      // The answer keys belong to this verified device. Revoking writes on
      // another computer must not strand them under a different revision.
      answerRevision=previous.answerRevision;
      for(const [key,item] of previous.answers)
        if(!item.blocking||catalog.decide)questionDrafts.set(key,item);
    }
    // Same scope and write access were verified. A change to file access
    // alone does not hide a text draft. Only show genuinely missing tasks.
    if(catalog.workspace&&catalog.write&&previous.closed.size){
      const present=new Set(list.map(row=>row.session));
      for(const [key,item] of previous.closed)if(!present.has(item.session||key))closedDrafts.set(key,item);
    }
    for(const [k,v] of previous.attempts){
      v.generation=cycle;
      if(!attempts.has(k))attempts.set(k,v);
    }
    for(const saved of previous.pending){
      if(!saved.check&&!saved.creation)continue;
      saved.generation=cycle;
      // A device switch can detach the editor before its first receipt.
      if(saved.creation&&!saved.failed&&!saved.check){
        saved.check=true;saved.message="请核对新任务的创建结果。";
      }
      unconfirmed.add(saved);
    }
    // Match the original project, engine, thread and binding in the new list.
    // Restore the current edit first so an earlier draft remains in the receipt.
    const link=previous.scope.history;
    if(link&&list.some(row=>row.managed&&row.session===link.session&&pinBinding(row)===link.key)){
      restoreDraft(link.session,previous.drafts.get(link.source));
      previous.drafts.delete(link.source);
    }
    // The history drawer can open a conversation before the live list arrives.
    for(const [session,saved] of previous.drafts)restoreDraft(session,saved);
    if(current)syncOutgoing(snapshot?.events);
    updateTaskChecks();
  }
  function open(){
    landing();
    const entry=find(book.active);
    if(!entry)return;
    // A → B → A still creates a fresh binding. Queued replies cannot cross the switch.
    bindDevice({...entry.target});
    enter();
  }
  async function boot(){
    $("savedDevices").onclick=manage;
    const raw=await native({action:"load"});
    if(raw==null){book={entries:[]};syncHeading();return;}
    const next=raw.to?.id?{entries:[{target:route(raw)}],active:raw.to.id,preferred:raw.to.id}:raw;
    if(!Array.isArray(next.entries)||!next.entries.length||
      !next.entries.every(e=>typeof e?.target?.to?.id==="string"&&e.target.to.id))throw Error("DEVICE_STORAGE");
    book=next;syncHeading();
    $("savedDevices").hidden=false;
    if(!find(book.preferred)){
      // The saved connections still belong to the user. Do not infer a new
      // startup target from their ordering or the last active connection.
      book.preferred=undefined;
      $("welcomeError").textContent="找不到默认电脑。请从已配对的电脑中选择，或配对新电脑作为默认电脑。";
      return;
    }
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
    if(!book)throw Error("DEVICE_STORAGE");
    const id=destination.to.id,original=find(id),entry={...original,target:route(destination)};
    const entries=original?book.entries.map(e=>e===original?entry:e):[...book.entries,entry];
    await persist(entries,id,book.preferred||id,{paired:true});
    await historyCache.erase(id).catch(()=>{});
    clearDevice(id);
    adding=false;
  }
  async function updateRoute(next){
    const entry=find(book.active);
    if(!entry||idOf(entry)!==next.to.id)throw Error("STALE_BINDING");
    await persist(book.entries.map(e=>e===entry?{...e,target:route(next)}:e),book.active,book.preferred);
  }
  // Keep the local preference outside both the transport target and the
  // encrypted pages. Clearing a grant must not undo an explicit opt-out.
  function offlineReading(id){
    const entry=find(id);
    return !!entry&&entry.offlineReading!==false&&id!==removing;
  }
  async function setOfflineReading(id,enabled){
    const entry=find(id);
    if(!entry||id!==book.active)throw Error("STALE_BINDING");
    if(offlineReading(id)===enabled)return;
    const entries=book.entries.map(e=>e===entry?{...e,offlineReading:enabled}:e);
    await persist(entries,id,book.preferred);
  }
  async function choose(entry){
    if(saving)throw Error("BUSY");
    const id=idOf(entry);
    if(id===target?.to.id&&!$("shell").hidden){dismiss();return;}
    if(id!==book.active||!book.preferred)await persist(book.entries,id,book.preferred||id);
    open();
  }
  async function forget(entry,origin){
    const id=idOf(entry),entries=book.entries.filter(e=>idOf(e)!==id);
    const remaining=entries.length?idOf(entries[0]):undefined;
    const active=id!==book.active?book.active:id===book.preferred?remaining:book.preferred;
    const preferred=id===book.preferred?active:book.preferred;
    const changed=active!==book.active;
    await persist(entries,active,preferred,{forgetId:id,editor:origin});
    taskReplies.forget(id);
    clearDevice(id);
    if(!entries.length)landing();
    else if(changed)open();
    else if(inDialog(origin))manage();
  }
  function edit(entry,draft=name(entry),visit){
    if(saving||!find(idOf(entry)))return manage();
    const body=$("dialogBody"),id=idOf(entry);
    visit??={id,top:body.scrollTop,height:body.clientHeight};
    const field=el("input",null,"rename");
    field.type="text";field.maxLength=32;field.value=draft;
    field.setAttribute("aria-label","电脑名称");field.autocomplete="off";
    const done=()=>manage(visit);
    async function apply(preferred){
      if(field.readOnly)return;
      const value=field.value.trim();
      if(!value)throw Error("请填写电脑名称");
      const entries=value===name(entry)?book.entries:book.entries.map(e=>idOf(e)===id?{...e,name:value}:e);
      field.readOnly=true;sync();
      try{await persist(entries,book.active,preferred,{editor:field});}
      finally{field.readOnly=false;sync();}
      if(inDialog(field))done();
    }
    const save=button("保存","primary wide",()=>apply(book.preferred));
    const prefer=button("设为默认电脑","border wide",()=>apply(id));
    function sync(){
      const value=field.value.trim(),changed=value!==name(entry);
      save.disabled=field.readOnly||!value||!changed;
      for(const b of options)b.disabled=field.readOnly||b===prefer&&!value;
      prefer.textContent=changed?"保存并设为默认电脑":"设为默认电脑";
    }
    field.oninput=sync;
    field.onkeydown=e=>{if(e.key==="Enter"&&!consumedKey(e))save.click();};
    const options=id===book.preferred?[]:[prefer];
    options.push(offlineFiles.shortcut(()=>edit(entry,field.value,visit),id));
    options.push(button("忘记这台电脑","quiet danger wide",()=>{
      if(saving)return done();
      const cancel=()=>edit(entry,field.value,visit);
      const back=button("取消","quiet wide cancel",cancel);
      const confirm=button("确认忘记","border danger wide",async()=>{
        back.disabled=true;
        try{await forget(entry,confirm);}finally{back.disabled=false;}
      });
      // A long name (including its distinguishing ID) must scroll with the body.
      const detail=el("p","从本机移除「"+label(entry)+"」和它的离线记录及文件。未发送的草稿和待核对的回执也会清除。若要撤销授权，请在电脑上打开「已配对设备」。");
      if(id===target?.to.id&&(hasAnswerDraft()||editableSavedAnswers().length))detail.append("当前未提交的回答也会丢失。");
      detail.id="forgetDetails";confirm.setAttribute("aria-describedby",detail.id);
      editorModal(()=>true,"忘记这台电脑？",detail,guardRepeat(confirm),back);
      parentPage(cancel);
    }));
    sync();
    const detail=label(entry);
    editorModal(()=>true,"管理电脑",el("p",detail===name(entry)?"电脑名称仅在本机显示":detail),field,save,...options);
    parentPage(done);
  }
  function draftReminder(){
    const note=el("p","切换或添加电脑后，返回时请重选草稿附件。");
    note.id="deviceDraftHint";note.hidden=$("attachments").hidden;
    return note;
  }
  function switchTo(trigger,entry){
    if(idOf(entry)===target?.to.id&&!$("shell").hidden)return choose(entry);
    return confirmExit(trigger,"放弃回答并切换电脑",()=>choose(entry));
  }
  function addComputer(trigger){
    return confirmExit(trigger,"放弃回答并添加电脑",()=>{
      if(saving)throw Error("BUSY");
      checkSwitch();
      leave();adding=true;return leaveForPairing();
    });
  }
  // The phone already owns the list. Opening this menu must not wait for
  // the current computer, dial other hosts or change the startup preference.
  function drawerTitle(){
    const caption=el("span");
    const trigger=button("","quiet",()=>{
      if(saving)throw Error("BUSY");
      const source=book;
      const choices=[];
      for(const entry of book.entries){
        const id=idOf(entry),text=label(entry,true)+(id===book.preferred?" · 默认":"");
        // Enter on the first row should simply dismiss the menu.
        if(id===book.active)choices.unshift(["check",text,()=>{}]);
        else choices.push(["devices",text,()=>switchTo(trigger,entry)]);
      }
      pickers.actions(trigger,[[draftReminder(),...choices],[["plus","添加电脑",()=>addComputer(trigger)]]],
        ()=>source===book&&inDialog(trigger),"切换电脑");
    });
    trigger.id="drawerComputer";
    trigger.setAttribute("aria-haspopup","dialog");
    trigger.setAttribute("aria-expanded","false");
    trigger.setAttribute("aria-controls","choicePanel");
    trigger.append(caption,icon("chevron"));
    trigger.syncName=()=>{
      syncComputerName(caption,find(book.active));
      trigger.setAttribute("aria-label","切换电脑 · "+caption.textContent);
    };
    trigger.syncName();
    return trigger;
  }
  async function manage(visit){
    adding=false;
    // Returning from a native save must not expose editors for the old book.
    if(saving){
      const progress=visit?.progress,waiting=el("p",progress||"正在保存电脑列表…");
      waiting.id="deviceSaving";
      waiting.setAttribute("role","status");
      // Reserve the list's height without rendering stale device actions.
      if(visit?.height){
        waiting.style.marginBlock="0";
        waiting.style.minHeight=visit.height+"px";
      }
      settingsModal("我的电脑",waiting);
      if(!progress&&!$("shell").hidden)parentPage(phone.settings);
      const error=await saving.then(()=>"",failure);
      if(!inDialog(waiting))return;
      manage(visit);$("dialogError").textContent=error;
      return;
    }
    const list=el("div",null,"deviceList"),chooseDefault=!book.preferred;
    let restore;
    for(const entry of book.entries){
      const id=idOf(entry),here=!$("shell").hidden&&id===book.active;
      const row=el("div",null,"deviceRow"),copy=el("span");
      const action=button("","quiet deviceSelect",()=>switchTo(action,entry));
      const detail=[here?"当前电脑":"",id===book.preferred?"默认电脑":""].filter(Boolean);
      const display=label(entry);
      copy.append(el("b",display),el("small",chooseDefault?"设为默认并连接":detail.join(" · ")||"切换到此电脑"));
      action.append(icon(here?"check":"devices"),copy);
      action.setAttribute("aria-current",String(here));
      const more=button("","quiet deviceEdit",()=>edit(entry));
      if(visit?.id===id)restore=more;
      more.setAttribute("aria-label","管理 "+display);more.append(icon("more"));
      row.append(action);if(!chooseDefault)row.append(more);list.append(row);
    }
    const add=button("添加电脑","quiet addComputer",()=>addComputer(add));
    add.prepend(icon("plus"));
    settingsModal(chooseDefault?"选择默认电脑":"我的电脑",draftReminder(),list,add,el("p",chooseDefault?
      "选择或添加的电脑将在启动时自动连接。":"启动时自动连接默认电脑。点右侧菜单可更改默认电脑或名称。"));
    if(!$("shell").hidden)parentPage(phone.settings);
    if(restore)restoreSetting(restore,visit.top);
  }
  function shortcut(){
    const action=button("","quiet computers",manage),label=el("span");
    action.id="computerPicker";
    label.append(el("b","切换或添加电脑"),el("small",title(),"computerName"));
    action.append(icon("devices"),label,icon("chevron"));
    return action;
  }
  return {boot,remember,syncHeading,leave,known:id=>!!book&&!!find(id),backFromScan,syncSwitch,disconnectForPairing,updateRoute,offlineReading,setOfflineReading,title,caption,drawerTitle,shortcut,sealed,suspended,verified,loaded:()=>!!book,hasEntries:()=>!!book?.entries.length};
})();

// Owner only. The one-time ticket belongs to the current pairing dialog.
// Keep it separate from the phone's persistent computer list above.
const phoneAccess=(()=>{
  let ticket,issuing;
  const confirming=new Set();
  function retire(){
    const prior=ticket;
    ticket=null;
    prior?.reader?.abort();
  }
  function cancel(){
    if(!ticket)return;
    const {token,confirming}=ticket;
    retire();
    if(!confirming)rpc("pair_cancel",{token}).catch(()=>{});
  }
  function check(id, enabled=false){
    const node=el("input");node.type="checkbox";node.id=id;node.checked=enabled;return node;
  }
  // Leaving a confirmation does not cancel a write. Any reopened device list
  // must wait for that write before it can offer another permission edit.
  let changing,unseenChange;
  function rememberChange(peer,message,restore,approved=false){
    const note=phoneLabel(peer)+" · "+message;
    unseenChange={note,restore,approved};
    if($("modal").open||approved)flash(note);
    else banner(note,"devices");
  }
  function revealHint(field,warning){
    if(!inDialog(field)||warning.hidden)return;
    const area=$("dialogBody"),box=area.getBoundingClientRect();
    const control=field.getBoundingClientRect(),hint=warning.getBoundingClientRect();
    // Keep the origin visible when large fonts or a short window admit
    // only part of the description.
    if(hint.bottom>box.bottom)
      area.scrollTop+=Math.max(0,Math.min(control.top-box.top-4,hint.bottom-box.bottom+4));
  }
  async function change(op,params,source,restore){
    if(changing)return;
    const label=op==="revoke"?"正在撤销权限…":"正在保存权限…";
    source.textContent=label;
    let invalidFolders=false;
    const done=rpc(op,params).then(
      result=>result?.relay_synced===false?"电脑已撤权，中继暂未同步。":"",
      e=>{
        if(pairInterrupted(e))return "未收到操作结果，请核对设备当前权限。";
        invalidFolders=params.file_mode==="custom"&&["BAD_GRANT","PROJECT_UNAVAILABLE"].includes(e.message);
        return invalidFolders?"未保存。请检查目录是否存在、可访问且不在受保护的位置。":failure(e);
      });
    const write=changing={label,done,restore};
    const note=await done;
    changing=null;
    if(!inDialog(source)){
      if(note&&!(write.reader&&inDialog(write.reader)))rememberChange(params.peer,note,restore);
      return;
    }
    // Only a definite input rejection can be corrected against this revision.
    if(invalidFolders)return note;
    await devices(note?phoneLabel(params.peer)+" · "+note:"",restore);
  }
  function destinations(list,selected,change){
    const box=el("fieldset",null,"executionGrant");
    box.append(el("legend","可访问的设备"));
    const options=list.map((row,index)=>{
      const input=check("destination"+index,selected.includes(row.id));
      input.value=row.id;
      input.onchange=change;
      box.append(field(row.id==="local"?"本机":row.label+" · SSH",input));
      return input;
    });
    return {box,ids:()=>options.filter(b=>b.checked).map(b=>b.value)};
  }
  function editDestinations(r,restore){
    const initial=r.destinations||["local"];
    const list=destinations(execution.rows(),initial,()=>{
      save.disabled=!list.ids().length||json(list.ids())===json(initial);
    });
    const save=button("保存设备范围","primary wide",async()=>{
      list.box.disabled=true;
      await change("device_access",{peer:r.peer,if_revision:r.revision,destinations:list.ids()},save,restore);
    });
    save.disabled=true;
    modal("可访问的设备",el("p",phoneLabel(r.peer)),list.box,
      el("p","所选设备将开放全部项目与历史，并沿用此手机的"+(r.write?"读写":"只读")+"权限。"+
        (r.files?(r.file_policy?.mode==="custom"?"自定义目录仅限本机，SSH 文件不开放。":"文件权限也会应用到所有选中设备。"):"")+
        (r.sandbox?"允许在所选设备上切换 Codex 沙箱。":"")),save);
    parentPage(()=>devices("",restore));
  }
  function deviceRange(r){
    if(r.machine&&r.destinations?.some(id=>id!=="local"))
      return r.destinations.map(id=>execution.rows().find(x=>x.id===id)?.label||"设备已移除").join("、")+" · 全部项目";
    if(r.session)return (r.workspace?"旧版工作区和":"")+"任务 #"+short(r.session);
    return r.machine?"整台电脑":r.project||"旧版工作区";
  }
  function editScope(r,restore){
    const files=check("fileGrant",r.files),decide=check("scopeDecide",r.decide);
    decide.disabled=!r.write;
    const sandbox=check("scopeSandbox",r.sandbox),policy=r.file_policy||{};
    const mode=el("select"),options=el("div",null,"fileGrantOptions"),folders=el("div"),warning=el("p");
    const hidden=check("showHidden",policy.hidden),exports=check("fileExport",!policy.preview_only);
    const roots=[...(policy.roots||[])],limit=16;
    mode.id="fileMode";
    warning.id="fileScopeHint";mode.setAttribute("aria-describedby",warning.id);
    for(const [id,title] of [["project","仅任务目录"],["custom","自定义目录"],["machine","整台电脑"]])mode.add(new Option(title,id));
    mode.value=policy.mode||"project";
    if(execution.remote()||r.destinations?.some(id=>id!=="local")){
      mode.options[1].disabled=true;
      if(mode.value==="custom")options.append(el("p","自定义目录只在本机生效。请切换到本机后编辑。"));
    }
    const add=button("选择文件夹","border wide",()=>{
      if(execution.remote())throw Error("请先切换到本机，再选择授权目录。");
      fileBrowser({choose:value=>addFolder(value,true),back:()=>{show();add.focus();}});
    });
    const path=el("input",null,"rename");
    path.placeholder="或输入电脑上的绝对路径";path.setAttribute("aria-label","授权目录路径");
    const insert=button("添加","border",()=>addFolder(path.value));
    function folderRow(root){
      const line=el("div",null,"row"),remove=button("移除","quiet",()=>{
        const next=line.nextElementSibling||line.previousElementSibling||path;
        roots.splice(roots.indexOf(root),1);line.remove();changed();next.focus();
      });
      line.tabIndex=-1;
      remove.setAttribute("aria-label","移除 "+root);
      line.append(el("span",root),remove);return line;
    }
    folders.append(...roots.map(folderRow));
    function addFolder(value,picked=false){
      if(!value.trim()||roots.length>=limit)return;
      const key=filePathKey(value),existing=roots.findIndex(root=>filePathKey(root)===key);
      if(existing<0){roots.push(value);folders.append(folderRow(value));}
      path.value="";
      if(picked)show();else changed();
      if(existing>=0)$("dialogError").textContent="此目录已添加。";
      const target=existing>=0?folders.children[existing]:path.disabled?folders.lastElementChild:picked?add:path;
      target.focus({preventScroll:true});
      target.scrollIntoView({block:"nearest"});
    }
    path.onkeydown=e=>{if(e.key==="Enter"&&!consumedKey(e)){e.preventDefault();insert.click();}};
    path.oninput=changed;
    const pathRow=el("div",null,"row");pathRow.append(path,insert);
    const locations=el("div");locations.append(folders,add,pathRow);
    options.append(field("文件范围",mode),locations,warning,field("显示隐藏项",hidden),
      field("允许保存、分享和引用文件",exports),el("p","关闭后仅可预览和复制，不能将项目文件添加为附件。预览仍会传输文件内容。显示隐藏项时仍会排除常见凭据。"));
    function config(){
      if(!files.checked)return {files:false};
      return {files:true,file_mode:mode.value,file_roots:mode.value==="custom"?roots:[],
        hidden_files:hidden.checked,preview_only:!exports.checked};
    }
    const before=json(config());
    const modified=()=>before!==json(config())||decide.checked!==!!r.decide||sandbox.checked!==!!r.sandbox;
    const unfinished=()=>files.checked&&!locations.hidden&&path.value.trim();
    // The confirmation only guards a local edit. A submitted write keeps
    // its existing receipt flow even when the owner leaves this screen.
    options.changed=()=>!files.disabled&&(modified()||unfinished());
    options.discardPrompt="要放弃未保存的设备权限修改吗？";
    options.resumeField=()=>unfinished()?path:decide.checked!==!!r.decide?decide:
      sandbox.checked!==!!r.sandbox?sandbox:files;
    const save=button("保存权限","primary wide",async()=>{
      if(!r.revision)throw Error("STALE_GRANT");
      const params={peer:r.peer,if_revision:r.revision,workspace:r.workspace,
        ...config(),decide:decide.checked,sandbox:sandbox.checked};
      const enabled=$("dialogBody").querySelectorAll(":is(input,select,button):enabled");
      for(const input of enabled)input.disabled=true;
      const error=await change("scope",params,save,restore);
      if(error){
        for(const input of enabled)input.disabled=false;
        save.textContent="保存权限";
        $("dialogError").textContent=error;
        if(!document.activeElement?.matches("#dialogBack,#close"))(path.disabled?folders.lastElementChild:path).focus();
      }
    });
    function changed(){
      $("dialogError").textContent="";
      sandbox.disabled=!decide.checked;
      if(sandbox.disabled)sandbox.checked=false;
      options.hidden=!files.checked;
      locations.hidden=mode.value!=="custom";
      warning.textContent=mode.value==="machine"?"允许这台手机从系统根目录或本地磁盘浏览文件，范围可能超出已授权的会话。":
        mode.value==="custom"?"仅允许查看选定的目录及子目录，任务文件也受此范围限制。":"只允许在任务所属项目内浏览。";
      warning.classList.toggle("fileWarning",mode.value==="machine");
      path.disabled=roots.length>=limit;
      if(!locations.hidden&&path.disabled)warning.textContent+="已达 "+limit+" 个目录上限，请先移除一个再添加。";
      add.disabled=path.disabled||!!path.value.trim();
      insert.disabled=path.disabled||!path.value.trim();
      save.disabled=!modified()||files.checked&&!locations.hidden&&(!roots.length||!!path.value.trim());
    }
    for(const input of [files,decide,sandbox,hidden,exports])input.onchange=changed;
    mode.onchange=()=>{changed();if(mode.value==="machine")revealHint(mode,warning);};
    function show(){
      modal("设备权限",el("p",phoneLabel(r.peer)),
        el("p","会话范围 · "+deviceRange(r),"grantRange"),
        field("允许浏览电脑文件",files),options,
        el("p","修改项目或任务范围需要重新配对。"),
        field("允许审批和回答问题",decide),el("p",r.write?"仅能处理授权范围内仍在等待的请求。":"只读设备无法审批。重新配对可授予写权限。"),
        ...(r.machine&&r.write?[field("允许切换 Codex 沙箱",sandbox),
          el("p","包括完全访问，允许不经审批联网、读写任意文件。可能影响电脑上的后续轮次。")]:[]),save);
      parentPage(()=>devices("",restore));changed();
    }
    show();
  }
  async function devices(note="",restore){
    const pending=changing;
    const loading=el("p",pending?.label||(confirming.size?"正在确认配对…":"正在读取设备…"));
    loading.setAttribute("role","status");
    settingsReport("已配对设备",desktopSettings,loading);
    try{
      if(pending){
        pending.reader=loading;
        const result=await pending.done;
        if(!inDialog(loading))return;
        restore=pending.restore;
        if(result)note=phoneLabel(restore.peer)+" · "+result;
        loading.textContent="正在读取设备…";
      }
      // Closing a submitted pairing cannot revoke it. A list opened in the
      // meantime should reflect the committed result, never a pre-write read.
      if(confirming.size){
        await Promise.allSettled(confirming);
        if(!inDialog(loading))return;
        loading.textContent="正在读取设备…";
      }
      const notice=unseenChange;
      $("dialogError").textContent=[note,!notice?.approved&&notice?.note].filter(Boolean).join(" · ");
      restore??=notice?.restore;
      const [list]=await Promise.all([rpc("devices"),about?.destinations?rpc("destinations").then(execution.update):null]);
      if(!inDialog(loading))return;
      if(unseenChange===notice){unseenChange=null;recovered("devices");}
      let target;
      const lines=list.map((r,index)=>{
        const location=action=>({peer:r.peer,action,index,top:$("dialogBody").scrollTop});
        const row=el("div",null,"row grantRow"),info=el("div"),{files,extra}=grantSummary(r);
        info.append(el("b",phoneLabel(r.peer)),
          el("p",deviceRange(r)+" · "+(r.interrupt?"读写及中断":r.write?"可读写":"只读"),"grantRange"),
          el("p",r.persistent?"持续授权 · 直到撤销":new Date(r.expires*1000).toLocaleString()+" 到期"));
        if(r.files)info.append(el("p","文件 · "+files));
        if(r.machine&&execution.rows().length>1){
          info.append(button("更改设备范围","quiet",()=>editDestinations(r,location("edit"))));
        }
        if(extra)info.append(el("p",extra));
        const revoke=button("撤销","border danger",()=>{
          const restore=location("revoke"),back=()=>devices("",restore);
          const cancel=button("取消","quiet wide cancel",back);
          const confirm=button("确认撤销","border danger wide",async()=>{
            if(!r.revision)throw Error("STALE_GRANT");
            cancel.disabled=true;
            await change("revoke",{peer:r.peer,if_revision:r.revision},confirm,restore);
          });
          const targetInfo=info.cloneNode(true);targetInfo.id="revokeDevice";
          confirm.setAttribute("aria-describedby",targetInfo.id);
          modal("撤销设备权限？",targetInfo,el("p","该手机将无法继续访问这台电脑。恢复访问需要重新配对。"),cancel,guardRepeat(confirm));
          parentPage(back);
        });
        const edit=button("权限","quiet",()=>editScope(r,location("edit")));
        if(restore?.peer===r.peer)target=restore.action==="revoke"?revoke:edit;
        for(const b of [edit,revoke])b.setAttribute("aria-label",b.textContent+" · 手机 "+r.peer.slice(0,8));
        row.append(info,edit,revoke);return row;
      });
      // A post-pairing link names a device, not a list position. A grant
      // that expired during the read must never focus a different phone.
      if(restore&&!target&&restore.index===undefined){
        $("dialogError").textContent=phoneLabel(restore.peer)+" 不在已授权设备列表中，请核对配对结果。";
        restore=null;
      }
      if(lines.length){
        if(notice?.approved&&target){
          const granted=el("p",notice.note,"settingNote");
          granted.setAttribute("role","status");loading.before(granted);
        }
        loading.replaceWith(...lines);
        if(restore&&document.activeElement===$("dialogTitle")){
          // A removed device has no action to restore. Focus its neighbour's
          // non-destructive editor rather than a different revoke button.
          target??=lines[Math.min(restore.index,lines.length-1)].querySelector(".quiet");
          restoreSetting(target,restore.top);
          const row=target.closest(".grantRow");
          if(restore.index===undefined&&row.offsetHeight<=$("dialogBody").clientHeight)
            row.scrollIntoView({block:"nearest"});
        }
      }else{
        const pair=button("全局配对手机","primary wide",()=>start(true,devices));
        pair.id="pairComputer";
        const reason=el("p");reason.id="pairUnavailable";
        loading.replaceWith(el("p","暂无已授权的设备。"),pair,reason);
        syncPairButtons();
      }
      return true;
    }catch(e){
      if(inDialog(loading))loading.replaceWith(el("p",failure(e)),button("重试","quiet",()=>devices(note,restore)));
    }
  }
  const pairInterrupted=e=>networkFailure(e)||e.name==="SyntaxError"||e.message==="OFFLINE";
  // A pairing can start directly or inside one of several settings pages.
  function pairingPage(back,...content){
    modal(...content);
    if(back)parentPage(()=>{cancel();back();});
  }
  const pairedTarget=peer=>({peer,action:"edit",top:0});
  function checkPairedDevice(peer,back){
    retire();
    pairingPage(back,"请核对配对结果",el("p",phoneLabel(peer)+" 的授权可能已生效。请先在「已配对设备」核对权限，必要时撤销。"),
      button("查看设备","primary wide",()=>devices("",pairedTarget(peer))));
  }
  function pairingError(error,machine,back){
    // Confirmation may consume the ticket even on refusal. Retire polling
    // before presenting the cause, so EXPIRED cannot overwrite it.
    cancel();
    pairingPage(back,"配对手机",el("p",failure(error),"problem"),button("重新生成","border wide",()=>start(machine,back)));
  }
  async function confirmGrant(params,code){
    try{return {grant:await rpc("pair_confirm",params)};}
    catch(error){
      if(!pairInterrupted(error)&&error.message!=="CLAIMED")return {error};
      // Only this ticket can confirm success. An existing grant to this
      // phone may predate the request. Never retry the write here.
      const receipt=await rpc("pair_check",{token:params.token}).catch(()=>null);
      if(receipt?.peer===params.peer){
        if(receipt.approved)return {grant:receipt};
        if(receipt.code===code)return {waiting:true};
      }
      return receipt?.withdrawn?{error:Error("手机已取消此次配对。")}:{};
    }
  }
  function confirmDevice(q,peer,code){
    const workspace=check("workspace",q.machine),files=check("fileGrant");
    const fileChoice=field("允许浏览授权项目文件",files);
    const fileHint=el("p","配对后点「查看设备」→「权限」开放任务文件。","row");
    const write=check("write"),interrupt=check("canInterrupt"),decide=check("decide");
    decide.disabled=interrupt.disabled=true;
    write.onchange=()=>{decide.disabled=interrupt.disabled=!write.checked;if(!write.checked)decide.checked=interrupt.checked=false;};
    const ttl=el("select");ttl.append(new Option("15 分钟","900"),new Option("1 小时","3600",true,true),new Option("8 小时","28800"),new Option("24 小时","86400"),new Option("直到手动撤销","persistent"));
    const warning=el("p","持续授权会在服务重启后保留，丢失手机请立即在「已配对设备」撤销。","problem");
    warning.hidden=true;warning.id="durationWarning";warning.setAttribute("role","status");
    ttl.id="duration";
    ttl.onchange=()=>{
      warning.hidden=ttl.value!=="persistent";
      for(const field of [ttl,confirm]){
        if(warning.hidden)field.removeAttribute("aria-describedby");
        else field.setAttribute("aria-describedby",warning.id);
      }
      if(warning.hidden)ttl.scrollIntoView({block:"nearest"});
      else revealHint(ttl,warning);
    };
    const workspaceOnly=!q.session;
    const scope=el("select");scope.id="pairScope";
    const choose=field("授权范围",scope);
    const targetLabel=el("p",null,"grantRange");
    targetLabel.id="pairTarget";scope.setAttribute("aria-describedby",targetLabel.id);
    const list=q.destinations?.length>1?destinations(q.destinations,[execution.id()],showScope):null;
    const selected=()=>list?list.ids():["local"];
    const ssh=()=>selected().some(id=>id!=="local");
    const missingRange=()=>!selected().length||!ssh()&&(workspace.checked?!scope.value:workspaceOnly);
    const expand=field(workspaceOnly?"授权项目或整台电脑（必选）":"扩大到项目或整台电脑",workspace);
    let original=workspace.checked;
    function showScope(){
      if(!workspace.disabled)original=workspace.checked;
      workspace.disabled=ssh();
      workspace.checked=ssh()||original;
      expand.hidden=ssh();
      choose.hidden=ssh()||!workspace.checked;
      if(execution.remote())choose.hidden=true;
      files.disabled=!workspace.checked;
      if(files.disabled)files.checked=false;
      fileChoice.hidden=!workspaceOnly&&!workspace.checked;
      fileHint.hidden=!fileChoice.hidden;
      confirm.disabled=missingRange();
      const range=scope.value&&scope.value!=="*"?"项目 · "+scope.value:scope.selectedOptions[0]?.textContent;
      const initial=workspaceOnly?"请选择项目或整台电脑。":q.label;
      const caption=!selected().length?"请至少选择一台设备":ssh()||execution.remote()?
        q.destinations.filter(item=>selected().includes(item.id)).map(item=>item.label).join("、")+" · 所有项目与历史":
        workspace.checked?range||"请选择授权范围":initial;
      targetLabel.replaceChildren(phoneLabel(peer),el("br"),caption);
    }
    function projects(data,loading=false){
      const selected=scope.value,paths=knownProjects(data,q.project||data?.project),labels=projectLabels(paths);
      // Native options collapse spaces even if the surrounding label wraps.
      const items=paths.map(path=>new Option("项目 · "+labels.get(path).replaceAll(" ","\u00a0"),path));
      if(!items.length)items.push(new Option(loading?"正在读取项目…":"暂时无法读取项目",""));
      scope.replaceChildren(...items,new Option("整台电脑 · 所有项目与历史","*"));
      scope.value=selected||(q.machine?"*":paths[0]||"");
      showScope();
    }
    const form=el("fieldset",null,"dialogFields");
    // A second press on Copy or the code can land on the new grant form.
    // Guard the fieldset so a late scope refresh cannot unlock the button.
    if(q.codePress!=null)guardRepeat(form,q.codePress);
    const confirm=button("确认连接","primary wide",async()=>{
      if(ticket!==q||form.disabled||!inDialog(form))return;
      if(missingRange())throw Error("BAD_GRANT");
      const machine=ssh()||workspace.checked&&scope.value==="*";
      const project=workspace.checked&&!machine?scope.value:undefined;
      q.confirming=form.disabled=true;
      q.connection.textContent="";
      confirm.textContent="正在确认配对…";
      const request=confirmGrant({machine,project,destinations:list?selected():undefined,token:q.token,session:q.session,peer,workspace:workspace.checked,
        files:files.checked,decide:decide.checked,write:write.checked,interrupt:interrupt.checked,
        persistent:ttl.value==="persistent",seconds:ttl.value==="persistent"?3600:Number(ttl.value)},code);
      confirming.add(request);
      let outcome;
      try{outcome=await request;}
      finally{
        confirming.delete(request);
        q.confirming=form.disabled=false;
        confirm.textContent="确认连接";
      }
      const {grant,error,waiting}=outcome;
      if(ticket!==q||!inDialog(form)){
        // The owner left during confirmation. Publish only a device-specific
        // result. Retire a still-unapproved ticket, never an active grant.
        if(waiting)rpc("pair_cancel",{token:q.token}).catch(()=>{});
        const note=error?failure(error):waiting?"配对未完成，请重新扫码。":
          !grant?"配对结果未确认，请核对设备和授权范围。":
          grant.relay_synced===false?"电脑已授权，中继暂未同步。":"电脑已授权，请在手机上确认连接。";
        rememberChange(peer,note,grant?pairedTarget(peer):null,!!grant&&grant.relay_synced!==false);
        return;
      }
      if(error)return pairingError(error,q.machine,q.back);
      if(waiting){
        // The form was frozen while the scope could finish loading.
        if(catalog)projects(catalog);
        if(document.activeElement===document.body&&!document.hidden)confirm.focus({preventScroll:true});
        throw Error("电脑仍在等待确认，请核对数字和权限后再次确认。");
      }
      if(!grant)return checkPairedDevice(peer,q.back);
      retire();
      // The phone still has to poll this receipt and save its connection.
      const manage=button("查看设备","quiet wide",()=>devices("",pairedTarget(peer)));
      if(grant?.relay_synced===false){pairingPage(q.back,"电脑已授权，中继待同步",targetLabel,el("p","若手机不能直连，请在「已配对设备」中撤销后重新扫码。"),manage);return;}
      pairingPage(q.back,"电脑已授权",targetLabel,el("p","请在手机上确认连接结果。"),button("完成","primary wide",dismiss),manage);
    },{keepFocus:true});
    confirm.setAttribute("aria-live","polite");
    // A fast scan can beat engine discovery. Never default a normal pairing
    // to the whole computer just because its project list is still pending.
    const pending=!catalog&&catalogRequest?.promise;
    workspace.onchange=scope.onchange=showScope;
    projects(catalog,!!pending);
    // The first successful scope read may arrive after discovery failed.
    // Keep the same ticket and any explicit selection in this form.
    scope.showProjects=data=>{
      if(ticket===q&&!q.confirming&&inDialog(form))projects(data);
    };
    if(pending)pending.catch(()=>{if(!catalog)scope.showProjects();});
    form.append(el("p","核对手机上的六位数字。仅当两端一致时确认。"),
      el("div",code,"digits"),...(list?[list.box]:[]),targetLabel,
      field("允许发送消息",write),field("允许停止或改方向",interrupt),
      ...(q.machine?[]:[expand]),
      choose,fileChoice,fileHint,field("允许审批和回答问题",decide),field("授权时长",ttl),warning,
      el("p","默认只读。项目及整机授权包含范围内的历史与原始工具记录。允许发送后可调用电脑工具，工具可访问范围取决于引擎沙箱。"),
      confirm);
    q.connection=el("p");
    q.connection.setAttribute("role","status");
    pairingPage(q.back,"确认是你的手机",form,q.connection);
  }
  // Preserve four white modules on each side. Downscaling a dense code
  // to a fixed dialog width used to produce alternating 2/3 pixel cells.
  function drawTicket(canvas,zoom,{size,bits}){
    if(!canvas.isConnected)return;
    const n=size+8,ratio=window.devicePixelRatio||1;
    const expanded=canvas.classList.contains("qrLarge");
    // The usable width depends on the grid, window height and display scale.
    // Only offer zoom if another whole pixel per module actually fits.
    canvas.style.width="100%";
    function pitch(large){
      canvas.classList.toggle("qrLarge",large);
      const room=canvas.getBoundingClientRect().width;
      const preferred=Math.round((large?Math.max(4,520/n):Math.max(3,334/n))*ratio);
      return Math.max(2,Math.min(preferred,Math.floor(room*ratio/n)));
    }
    const normal=pitch(false),bigger=pitch(true);
    if(bigger<=normal&&document.activeElement===zoom)$("dialogTitle").focus({preventScroll:true});
    zoom.hidden=bigger<=normal;
    const large=expanded&&!zoom.hidden;
    zoom.textContent=large?"还原大小":"放大二维码";
    canvas.classList.toggle("qrLarge",large);
    canvas.style.cursor=zoom.hidden?"default":large?"zoom-out":"zoom-in";
    const step=large?bigger:normal,edge=n*step;
    canvas.style.width="min(100%,"+edge/ratio+"px)";
    if(canvas.width===edge&&canvas.height===edge)return;
    canvas.width=canvas.height=edge;
    const ctx=canvas.getContext("2d");
    ctx.fillStyle="#fff";ctx.fillRect(0,0,edge,edge);ctx.fillStyle="#000";
    for(let i=0;i<bits.length;i++)if(bits[i]==="1")
      ctx.fillRect((i%size+4)*step,(Math.floor(i/size)+4)*step,step,step);
  }
  async function start(machine,back){
    machine=machine||execution.remote();
    const session=!machine&&current&&!["offline","history"].includes(current.state)?current.session:undefined;
    const project=current?.project||railFilter.project||catalog?.project;
    // The approval page has no neighbouring rows to distinguish unnamed tasks.
    const label=execution.remote()?execution.label()+" · 扫码后选择设备":machine?"整台电脑 · 所有项目与历史":session?
      "当前任务 · "+(knownTaskTitle(current)||unnamedTask+" · #"+short(session)):"扫码后在电脑上选择授权范围";
    const loading=el("p","正在生成一次性二维码…");
    pairingPage(back,"配对手机",loading);
    let q,redraw,clock;
    // Changing formats replaces Copy. Track pointer presses across the
    // whole code page without delaying keyboard-only pairing.
    function codePress(){
      if(ticket===q&&!q.presented)q.codePress=performance.now();
    }
    try{
      // Issuing a ticket invalidates its predecessor on the host. A slow
      // request from a closed dialog must finish before a newer one starts.
      if(issuing)await issuing.catch(()=>{});
      if(!inDialog(loading))return;
      issuing=rpc("pair_start",session?{session}:{workspace:true});
      try{
        q={...await issuing,session,label,project,machine,back};
        if(execution.remote()&&!q.destinations?.some(row=>row.id===execution.id())){
          await rpc("pair_cancel",{token:q.token});throw Error("SSH_REMOVED");
        }
      }
      finally{issuing=null;}
      if(!inDialog(loading)){rpc("pair_cancel",{token:q.token}).catch(()=>{});return;}
      ticket=q;
      const canvas=el("canvas");
      canvas.setAttribute("aria-label","手机配对二维码");
      const hint=el("p","在手机上点「扫码配对」，让二维码连同白边占取景框约八成。","center");
      const zoom=button("放大二维码","quiet pairZoom",()=>{
        canvas.classList.toggle("qrLarge");
        redraw();
      });
      hint.append(zoom);
      canvas.onclick=()=>{if(!zoom.hidden)zoom.click();};
      const info=el("p",null,"center");
      // The two renderings share a single entry, approval and expiry.
      let shown=q;
      const copyTicket=()=>copyCodeButton("复制配对信息","quiet wide",json(shown.ticket),"已复制，请勿转发");
      let copy=copyTicket();
      if(q.compat){
        const format=button("旧版手机兼容码","quiet pairFormat",()=>{
          shown=shown===q?q.compat:q;
          format.textContent=shown===q?"旧版手机兼容码":"返回精简码";
          const next=copyTicket();
          copy.replaceWith(next);
          copy=next;
          canvas.width=0;
          redraw();
          if(getComputedStyle(canvas).position!=="sticky")canvas.scrollIntoView({block:"nearest"});
        });
        hint.append(format);
      }
      pairingPage(back,"配对手机",el("p",label+" · "+(hostedVersion(q.ticket.v)?"自建中继 · P2P 优先":about.network==="auto"?"P2P 优先 · 失败时由自有服务器转发":about.network==="p2p"?"仅 P2P 直连 · 需要新版手机端":about.network==="forward"?"自有服务器转发 · 可跨网络":q.ticket.relay?"允许公共中继":"直连 · 请连接同一局域网")),
        canvas,hint,info,copy);
      redraw=()=>drawTicket(canvas,zoom,shown);
      redraw();
      $("dialogBody").addEventListener("pointerdown",codePress);
      window.addEventListener("resize",redraw);
      const end=Date.now()+q.ttl*1000;
      // The ticket has a wall-clock deadline, even when the last status
      // request stalls. Confirmation and its receipt own a separate lifetime.
      q.reader=new AbortController();
      const {signal}=q.reader;
      let interrupted=false;
      function tick(){
        if(document.hidden||ticket!==q||q.confirming)return;
        const sec=Math.ceil((end-Date.now())/1000);
        if(sec<=0)return pairingError(Error("EXPIRED"),machine,back);
        if(!q.presented)syncPlainText(info,(interrupted?"连接中断，正在重新查询配对状态…":"等待扫码")+" · "+sec+" 秒后过期");
      }
      document.addEventListener("visibilitychange",tick,{signal});
      clock=setInterval(tick,1000);
      tick();
      while(ticket===q){
        if(q.confirming||document.hidden){await delay(800);continue;}
        if(Date.now()>=end)throw Error("EXPIRED");
        let result;
        try{result=await rpc("pair_check",{token:q.token},signal);}
        catch(e){
          if(ticket!==q)return;
          if(q.confirming)continue;
          if(!pairInterrupted(e))throw e;
          interrupted=true;
          if(q.connection)q.connection.textContent="连接中断，正在重新查询配对状态…";
          else tick();
          await delay(1200);
          continue;
        }
        if(ticket!==q)return;
        if(q.confirming)continue;
        if(q.connection)q.connection.textContent="";
        if(result.approved)return checkPairedDevice(result.peer,back);
        if(Date.now()>=end)throw Error("EXPIRED");
        if(interrupted){interrupted=false;tick();if(ticket!==q)return;}
        if(result.withdrawn)throw Error("手机已取消此次配对。");
        if(result.peer&&!q.presented){
          q.presented=true;
          confirmDevice(q,result.peer,result.code);
        }
        await delay(800);
      }
    }catch(e){
      if(q?ticket!==q:!inDialog(loading))return;
      pairingError(e,machine,back);
    }finally{
      clearInterval(clock);
      q?.reader?.abort();
      $("dialogBody").removeEventListener("pointerdown",codePress);
      if(redraw)window.removeEventListener("resize",redraw);
    }
  }
  return {start,devices,cancel};
})();
