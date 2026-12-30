//! Guide: docs/components/relay.md
"use strict";
const relayUI=(()=>{
  const GiB=2**30,maxGiB=100000;
  const remaining=m=>Math.floor((maxGiB-m.bytes/GiB)*4)/4;
  const unclaimed=m=>m.unclaimed??(!m.until||m.state==="pending");
  const deadlines=m=>[
    unclaimed(m)?"兑换截止 "+date(m.redeem_by):"",
    m.until?"使用期限至 "+date(m.until):"兑换后有效 "+m.duration/86400+" 天"
  ].filter(Boolean).join(" · ");
  const status={pending:"待兑换",expired:"已到期",active:"有效",paused:"已暂停",exhausted:"转发额度用尽",revoked:"已撤销"};
  const date=t=>new Date(t*1000).toLocaleString();
  const amount=n=>n===0?"0":n<1024**2?Math.ceil(n/1024)+" KiB":n<GiB?(n/1024**2).toFixed(1)+" MiB":+(n/GiB).toFixed(2)+" GiB";
  const plan=m=>amount(m.bytes)+" · "+m.bps/1e6+" Mbit/s · 最多 "+m.phones+" 台手机";
  let adminRevision;
  async function manage(op,data={}){
    try{return await rpc("relay_manage",{if_admin_revision:adminRevision,request:{op,...data}});}
    catch(e){
      if(e.message==="BAD_FIELD")throw Error("请核对输入值和成员当前的限制");
      if(e.message==="DEVICE_LIMIT")throw Error("手机上限不能低于已绑定的手机数量");
      throw e;
    }
  }
  const active=node=>node.isConnected&&$("modal").open;
  // WebKit reports malformed JSON as a DOMException named SyntaxError.
  const uncertain=e=>networkFailure(e)||e.name==="SyntaxError"||["RELAY_OFFLINE","OFFLINE"].includes(e.message);
  let pendingChange;
  function limitsChanged(){
    page("成员限制已变化",()=>members(),
      el("p","其他窗口已调整限制，或成员已不在原列表。此次未保存，请核对后再修改。"),
      button("查看最新成员","primary wide",()=>members()));
  }
  async function change(op,data,source){
    if(pendingChange)throw Error("请先等待上一次操作完成");
    try{
      pendingChange=manage(op,data);
      const result=await pendingChange;
      if(!active(source))return;
      return result.code?()=>showCode(result):()=>members();
    }catch(e){
      if(e.message==="STALE_LIMITS"){if(active(source))limitsChanged();return;}
      if(e.message==="STALE_MEMBER"){
        if(active(source))page("成员绑定已变化",()=>members(),
          el("p","其他窗口已更新邀请码或更换电脑。此次未操作，请先核对最新成员。"),
          button("查看最新成员","primary wide",()=>members()));
        return;
      }
      if(!uncertain(e))throw e;
      if(active(source))page("请核对操作结果",()=>members(),
        el("p","未收到中继的确认。请先核对成员的额度、期限或邀请状态，避免重复操作。"),
        button("查看最新成员","primary wide",()=>members()));
    }finally{pendingChange=null;}
  }
  // A public membership reference works across pages, devices and code changes.
  const reference=m=>m.id?" · #"+m.id.slice(0,8):"";
  function summary(m){
    const node=el("div",null,"relaySummary");
    const meter=el("progress");
    meter.max=m.bytes;meter.value=m.used;meter.setAttribute("aria-label","已用转发流量");
    const state=el("div");
    state.append(el("b",status[m.state]),el("small",reference(m)));
    node.append(state,el("p",deadlines(m)),
      meter,el("p","已用 "+amount(m.used)+" / "+amount(m.bytes)+" · "+m.count+" / "+m.phones+" 台手机"));
    if(m.used>=m.bytes*.8)node.append(el("p",m.used>=m.bytes?"转发已暂停，可用的直连仍可继续。":"已使用至少 80% 的转发额度。","problem"));
    return node;
  }
  // Reopening settings during a slow network read can join that request
  // only for the same verified desktop connection. Never cache its result.
  let pendingUsage;
  function readUsage(revision){
    if(!revision)return rpc("relay_usage");
    const key=json([cycle,observationRevision,rosterInterruptions,revision]);
    if(pendingUsage?.key===key)return pendingUsage.promise;
    const read=pendingUsage={key};
    read.promise=rpc("relay_usage").finally(()=>{
      if(pendingUsage===read)pendingUsage=null;
    });
    return read.promise;
  }
  function usage(container,connected=true,revision){
    const row=el("div");
    row.hidden=true;row.tabIndex=-1;
    row.setAttribute("aria-live","polite");
    container.append(row);
    async function read(tapped){
      const note=el("p","正在读取中继用量…");
      const prior=row.querySelector("button");
      if(row.contains(document.activeElement))row.focus({preventScroll:true});
      // Keep Retry disabled in place so Pair cannot move under a second tap.
      if(prior)row.firstElementChild.replaceWith(note);
      else row.replaceChildren(note);
      try{
        const member=await readUsage(revision);
        if(active(note))row.replaceChildren(summary(member));
      }catch(e){
        if(!active(note))return;
        note.classList.add("problem");
        if(e.message==="DENIED"){
          note.textContent="中继资格无效，请联系管理员。";
          if(prior){
            prior.style.visibility="hidden";
            setTimeout(()=>prior.remove(),tapped+repeatWindow-performance.now());
          }
          return;
        }
        // A usage lookup can fail while the paired computer remains reachable.
        const interrupted=networkFailure(e)||["RELAY_CONNECT","RELAY_OFFLINE","OFFLINE"].includes(e.message);
        const retry=button("重试读取用量","quiet wide",()=>active(retry)&&read(performance.now()));
        if(tapped!==undefined)guardRepeat(retry,tapped);
        note.textContent=interrupted?"暂时无法读取中继用量，请检查网络和中继状态。":failure(e);
        row.replaceChildren(note,retry);
      }
    }
    // One read per verified connection, independent of the phone's path polls.
    // Removing the loading node retires late replies from an earlier connection.
    function update(ready){
      const visible=!row.hidden;
      if(ready===visible)return;
      if(!ready&&row.contains(document.activeElement))$("dialogTitle").focus({preventScroll:true});
      row.hidden=!ready;
      if(ready)read();
      else row.replaceChildren();
    }
    update(connected);
    return update;
  }
  function page(title,back,...nodes){modal(title,...nodes);parentPage(back);}
  function loading(text){
    const note=el("p",text);
    note.setAttribute("role","status");
    return note;
  }
  // Only offer a direct retry for reads. A changed owner needs a fresh scope.
  function readError(panel,error,retry){
    if(!active(panel))return;
    const changed=error.message==="STALE_ADMIN";
    panel.replaceChildren(el("p",failure(error),"problem"),
      button(changed?"查看当前连接":"重试","border wide",changed?settings:retry));
  }
  function confirm(title,message,run,back,danger=false){
    const yes=button(title,danger?"border danger wide":"primary wide",async()=>{
      try{
        const result=await run(yes);
        if(active(yes))await result?.();
      }catch(e){
        if(e.message!=="CLAIMED")throw e;
        if(active(yes))page("邀请已兑换",()=>members(),el("p","对方已加入中继，原邀请已失效。"),
          button("查看最新成员","primary wide",()=>members()));
      }
    });
    page(title,back,el("p",message),guardRepeat(yes));
  }
  // A user can navigate back through both settings pages before a join or
  // disconnect settles. Share the next mode read, never replay the write.
  let pendingMode;
  const readMode=()=>pendingMode||rpc("about");
  async function changeConnection(op,data){
    if(pendingMode)throw Error("请等待中继连接更新完成。");
    pendingUsage=null;
    const write=rpc(op,data);
    pendingMode=write.catch(()=>{}).then(()=>rpc("about"));
    try{
      const result=await write;
      if(result?.owner)return ()=>{adminRevision=result.admin_revision;return members();};
      return settings;
    }catch(e){
      const stale=e.message==="STALE_RELAY";
      if(!stale&&!uncertain(e))throw e;
      return ()=>page(stale?"中继连接已变化":"请核对操作结果",settings,
        el("p",stale?"其他窗口已变更连接。此次未断开，请先核对当前中继。":"未收到中继的确认。请先核对当前连接，避免重复操作。"),
        button("查看当前连接","primary wide",settings));
    }finally{
      // A failed status read does not undo a successful write.
      await refreshMode().catch(()=>{});
      pendingMode=null;
    }
  }
  // Keep only local navigation cursors. Returning always rereads the ledger.
  let memberPages=[],selectedMember;
  async function settings(){
    memberPages=[];selectedMember=null;
    const panel=el("div",null,"relayPanel");
    panel.append(loading(pendingMode?"正在更新中继连接…":"正在读取中继连接…"));
    settingsReport("网络与中继",desktopSettings,panel);
    try{
      if(pendingMode){
        await pendingMode.catch(()=>{});
        if(!active(panel))return;
      }
      const info=await rpc("relay_info");
      if(!active(panel))return;
      panel.replaceChildren();
      adminRevision=info.admin_revision;
      if(info.owner)panel.append(button("中继管理","primary wide",()=>members()));
      if(info.joined){
        panel.append(el("p","已加入 · "+info.address));
        usage(panel,true,info.revision);
        panel.append(button("配对手机","quiet wide",()=>phoneAccess.start(true,settings)),
          button("断开自建中继","quiet danger wide",()=>confirm("断开自建中继",
            "这台电脑将停止使用此中继。保留手机授权和原有配对，其他成员不受影响。",
            ()=>changeConnection("relay_leave",{if_revision:info.revision}),settings,true)));
      }else if(!info.owner||info.separate_admin){
        const code=el("textarea");
        code.oninput=()=>{$("dialogError").textContent="";};
        code.placeholder="粘贴邀请码";code.setAttribute("aria-label","邀请码");code.rows=3;code.autocomplete="off";code.spellcheck=false;
        panel.append(el("p","仅使用可信来源提供的邀请码。手机仍需单独扫码并由你确认权限。"),code,
          button("查看邀请","primary wide",async()=>{
            const value=code.value.trim();
            if(!value){code.focus();throw Error("请先粘贴邀请码");}
            const current=()=>active(panel)&&code.value.trim()===value;
            let m;
            try{m=await rpc("relay_preview",{code:value,if_admin_revision:info.admin_revision});}
            catch(e){if(current())throw e;return;}
            if(!current())return;
            const message="服务地址 "+m.address+"。"+(m.owner?"将以管理员身份管理此服务。":
              plan(m)+"。"+deadlines(m)+"。");
            confirm(m.owner?"启用中继管理":"加入中继",message,
              ()=>changeConnection("relay_join",{code:value,if_admin_revision:info.admin_revision}),settings);
          }));
      }
    }catch(e){readError(panel,e,settings);}
  }
  async function members(pages=memberPages){
    if(pages!==memberPages)selectedMember=null;
    memberPages=pages;
    const after=pages.at(-1);
    const list=el("div",null,"relayPanel");
    settingsReport("中继管理",settings,list);
    try{
      if(pendingChange){
        list.textContent="正在等待上一次操作完成…";
        await pendingChange.catch(()=>{});
        if(!active(list))return;
      }
      list.replaceChildren(loading("正在读取成员…"));
      const data=await manage("overview",{after});
      if(!active(list))return;
      if(!data.members.length&&after)return members(pages.slice(0,-1));
      list.replaceChildren(button("创建邀请","primary wide",()=>form()));
      list.append(el("p","服务器已计入及预留 "+amount(data.held)+" / "+amount(data.max)));
      if(!data.members.length)list.append(el("p","暂无成员。邀请只允许朋友使用中继，不能访问你的电脑。"));
      for(const m of data.members){
        const b=button("","relayMember",()=>detail({...m,after,compare:data.compare_limits}));
        b.append(el("strong",m.label),summary(m));list.append(b);
        if(m.id===selectedMember)b.focus();
      }
      if(after)list.append(button("上一页","quiet wide",()=>members(pages.slice(0,-1))));
      if(data.next)list.append(button("下一页","quiet wide",()=>members([...pages,data.next])));
      if(pages.length>1)list.append(button("回到首页","quiet wide",()=>members([])));
    }catch(e){readError(list,e,()=>members(pages));}
  }
  function showCode(result){
    const code=el("textarea");
    code.value=result.code;code.rows=3;code.readOnly=true;code.setAttribute("aria-label","邀请码");
    const copy=copyCodeButton("复制邀请码","primary wide",result.code);
    page("邀请已创建",()=>members(),el("p","成员"+reference(result)+"。邀请码仅显示一次，请私下发送给朋友，在对方电脑的「网络与中继」中兑换。"),code,copy);
  }
  function form(m,op="invite"){
    const box=el("div",null,"relayPanel"),inputs={};
    function input(key,title,value,max,step=1){
      const f=el("input");
      f.required=true;f.value=value;f.name=key;
      if(max){f.type="number";f.step=step;f.min=step;f.max=max;}
      else{f.placeholder="例如 小林";f.maxLength=32;}
      inputs[key]=f;box.append(field(title,f));
    }
    if(!m){input("label","备注","");input("redeem_days","兑换期限（天）",7,365);}
    if(!m||op==="extend")input("days",m?"续期（天）":"使用期限（天）",30,3650);
    if(!m||op==="add"){
      const max=m?remaining(m):maxGiB;
      input("bytes",m?"增加流量（GiB）":"总流量（GiB）",Math.min(20,max),max,.25);
    }
    if(!m||op==="limits"){input("bps","双向限速（Mbit/s）",m?m.bps/1e6:5,10000,.1);input("phones","手机上限",m?.phones||3,16);}
    const title=({invite:"创建邀请码",add:"增加流量",extend:"续期",limits:"调整限制"})[op];
    const save=button(title,"primary wide",async()=>{
      const data=m?memberTarget(m):{};
      for(const [key,f] of Object.entries(inputs)){
        if(!f.reportValidity())return;
        if(key==="label"&&!f.value.trim()){f.focus();throw Error("请填写邀请备注");}
        data[key]=key==="label"?f.value.trim():Math.round(Number(f.value)*(key==="bytes"?GiB:key==="bps"?1e6:1));
      }
      for(const f of Object.values(inputs))f.readOnly=true;
      try{await apply(data);}
      finally{for(const f of Object.values(inputs))f.readOnly=false;}
    });
    async function apply(data){
      if(op==="limits"){
        if(m.compare)data.if_limits={bps:m.bps,phones:m.phones};
        else{
          // Older relays cannot make the comparison atomic. At least reject
          // changes already visible on the original page before issuing a write.
          const page=await manage("overview",{after:m.after});
          if(!active(box))return;
          const latest=page.members.find(row=>row.id===m.id);
          if(latest?.bps!==m.bps||latest.phones!==m.phones)return limitsChanged();
        }
      }
      const done=await change(op,data,box);
      if(active(box))return done?.();
    }
    if(op==="limits"){
      box.oninput=()=>{
        save.disabled=Number(inputs.phones.value)===m.phones&&Number(inputs.bps.value)===m.bps/1e6;
      };
      box.oninput();
    }else guardRepeat(save);
    if(m)box.prepend(el("p",title+reference(m)));
    page(m?m.label:title,m?()=>detail(m):()=>members(),box,save);
  }
  function memberTarget(m){
    return {id:m.id,if_binding_revision:m.binding_revision};
  }
  function detail(m){
    selectedMember=m.id;
    if(pendingChange)return members();
    const options=el("div",null,"relayPanel");
    const command=(op,title,description,danger=false)=>button(title,danger?"border danger wide":"quiet wide",()=>{
      confirm(title,m.label+reference(m)+" · "+description,yes=>change(op,memberTarget(m),yes),()=>detail(m),danger);
    });
    if(unclaimed(m)){
      if(m.can_reissue)options.append(command("reissue",m.until?"重新生成换机码":"重新生成邀请码",
        "旧码将立即失效。保留原有额度、使用期限和兑换截止时间。"));
      options.append(command("void","作废邀请","该邀请码将无法兑换。",true));
    }else{
      if(remaining(m)>0)options.append(button("增加流量","quiet wide",()=>form(m,"add")));
      else options.append(el("p","已达到单个成员的流量上限。"));
      options.append(button("续期","quiet wide",()=>form(m,"extend")),
        button("调整限制","quiet wide",()=>form(m,"limits")),
        m.state==="paused"?command("resume","恢复中继","重新允许限额内的连接。"):command("suspend","暂停中继","关闭该成员的中继连接，之后可以恢复。"));
      if(m.state==="active")options.append(command("replace","更换电脑","旧电脑和手机的中继路线将停用。生成一次性换机码，保留余额和到期日。",true));
      options.append(command("revoke","撤销成员","该成员的全部中继连接将关闭。已建立的直连和电脑任务可继续。",true));
    }
    page(m.label,()=>members(),summary(m),el("p",plan(m)),options);
  }
  return {settings,usage,readMode};
})();
