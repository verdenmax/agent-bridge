"use strict";
// Device-only interactions. Session writes still go through app.js and Host.
const phone=(()=>{
  let dictation=null;
  function indicate(){
    const mode=$("reviewer");
    const active=mode.value||mode.dataset.active;
    const auto=active==="auto_review";
    const panel=$("policy");
    panel.classList.toggle("auto",auto);
    panel.setAttribute("aria-label","权限管理 · "+(auto?"Approve for me":active?"由我审批":mode.options[0].text));
    panel.title=panel.getAttribute("aria-label");
  }
  function sync(ready,active,lock,sendable){
    const policy=$("policy"),model=$("mobileModel");
    policy.hidden=!["reviewer","observe","detach","receiving"].some(has);
    policy.disabled=!ready||lock;
    indicate();
    model.hidden=$("modelWrap").hidden;
    model.disabled=!ready||lock;
    const name=$("model").value||$("model").options[0]?.text||"模型未确认";
    const effort=$("model").value?$("effort").value:"";
    const title=name+(effort?" · "+effort:"");
    if(model.title!==title){
      model.title=title;model.replaceChildren(el("span",title),icon("chevron"));
    }
    $("mic").hidden=!sendable;
    $("mic").disabled=!ready||lock;
    $("send").disabled||=!!dictation;
    if(active&&has("interrupt")&&!$("text").value&&!selected.length)$("send").hidden=true;
    if(dictation&&(!sendable||!ready))cancel();
  }
  function permissions(){
    const items=[], mode=$("reviewer"),session=current.session;
    const valid=()=>current?.session===session&&has("reviewer")&&!mode.hidden&&!mode.disabled;
    if(valid()){
      const active=mode.value||mode.dataset.active;
      for(const [key,label,description] of [
        ["user","默认权限","需要人工审批时由你决定"],
        ["auto_review","Approve for me","交给 Codex 评估，仍可能询问你"]
      ]){
        const row=button("","pickRow",()=>{
          if(!valid())throw Error("DENIED");
          confirmReviewer(key);
        });
        const text=el("div");text.append(el("b",label),el("small",description));row.append(text);
        if(active===key)row.append(icon("check"));
        items.push(row);
      }
      if(mode.value)items.push(button("取消下一轮变更","quiet wide",()=>{mode.value="";controls();dismiss();}));
      items.push(el("p",mode.value?"下次发送时生效，可能影响电脑端后续轮次。":mode.options[0].text));
    }else if(has("reviewer"))items.push(el("p","当前轮次结束后可切换审批方式。"));
    if(has("observe")||has("detach")){
      const cmd=has("observe")?"observe":"detach";
      items.push(button(cmd==="observe"?"接收审批与提问":"停止接收审批","border wide",()=>{
        if(current?.session!==session||!has(cmd))throw Error("DENIED");
        commandMenu(cmd);
      }));
    }else if(has("receiving"))items.push(el("p","已接收审批，由发起端管理。"));
    modal("权限",...items);
  }
  function models(){
    const id=version, source=$("model"), model=el("select"),level=el("select");
    model.id="phoneModel";level.id="phoneEffort";
    for(const item of source.options)model.add(new Option(item.text,item.value));
    model.value=source.value;
    const update=()=>{
      efforts(level,modelOptions,model.value,model.value===source.value?$("effort").value:"");
      if(!model.value)level.options[0].text=sessionSettings().strength||"未记录强度";
    };
    model.onchange=update;update();
    const fields=el("section",null,"taskOptions");
    fields.append(field("模型",model),field("推理强度",level));
    modal("模型与推理强度",fields,button("完成","primary wide",()=>{
      if(id!==version||$("modelWrap").hidden||$("mobileModel").disabled)throw Error("STALE_BINDING");
      source.value=model.value;source.onchange();$("effort").value=level.value;controls();dismiss();
    }));
  }

  function stopUI(){
    dictation=null;
    $("composer").classList.remove("listening");$("dictation").hidden=true;
    $("hearing").textContent="";
    $("finishVoice").disabled=false;
    if(current)controls();
  }
  function cancel(){
    if(!dictation)return;
    const token=dictation.token;
    stopUI();
    native({action:"cancelVoice",token}).catch(()=>{});
  }
  function finish(){
    if(!dictation)return;
    $("finishVoice").disabled=true;$("voiceState").textContent="正在转写…";
    const ctx=dictation;
    ctx.finishing=true;
    native({action:"finishVoice",token:ctx.token}).catch(()=>{if(dictation===ctx)cancel();});
  }
  async function record(){
    if(dictation||!current||$("mic").disabled||$("mic").hidden)return;
    const box=$("text");
    const ctx={token:nonce(),id:version,draft:box.value,start:box.selectionStart,end:box.selectionEnd};
    dictation=ctx;
    $("composer").classList.add("listening");$("dictation").hidden=false;
    $("voiceState").textContent="正在启动麦克风…";$("finishVoice").disabled=true;
    box.blur();controls();
    try{
      const result=await native({action:"dictate",token:ctx.token});
      if(dictation!==ctx||ctx.id!==version)return;
      if(typeof result!=="string"||!result.trim())throw Error("NO_SPEECH");
      if(box.value!==ctx.draft)throw Error("输入框已改变，未覆盖原稿");
      const value=ctx.draft.slice(0,ctx.start)+result.trim()+ctx.draft.slice(ctx.end);
      if(value.length>box.maxLength||new TextEncoder().encode(value).length>32768)throw Error("内容太长，请分段听写");
      box.setRangeText(result.trim(),ctx.start,ctx.end,"end");
      resize();
    }catch(e){
      if(dictation!==ctx)return;
      if(e.message==="OFFLINE")native({action:"cancelVoice",token:ctx.token}).catch(()=>{});
      if(e.message!=="CANCELLED")modal("语音输入",el("p",failure(e)),el("p","也可以用系统键盘的麦克风输入。"));
    }finally{
      if(dictation===ctx)stopUI();
    }
  }
  function preview(token,partial){
    if(!dictation||token!==dictation.token||dictation.finishing)return;
    $("voiceState").textContent="正在听…";
    $("finishVoice").disabled=false;
    $("hearing").textContent=partial||"说完后点 ✓，转写结果可以编辑";
  }
  function init(){
    Object.assign(errors,{NO_HANDLER:"没有可用的系统应用处理此操作。",NO_SPEECH:"没有听清，请再试一次。",SPEECH_PERMISSION:"请在系统设置中允许麦克风和语音识别。",SPEECH_UNAVAILABLE:"当前设备未提供可用的系统语音识别服务。",SPEECH_FAILURE:"语音服务暂不可用，请检查网络和系统语言设置。",UPDATE_FAILED:"暂时无法连接 GitHub，请稍后重试。",BAD_UPDATE:"安装包校验失败，已停止安装。",SIGNATURE:"签名或应用标识与当前版本不同，无法覆盖安装。",INSTALL_PERMISSION:"请允许本应用安装更新，返回后再次点击安装。"});
    $("mic").onclick=record;$("policy").onclick=permissions;$("mobileModel").onclick=models;
    $("finishVoice").onclick=finish;$("cancelVoice").onclick=cancel;
    $("welcomeSettings").hidden=false;$("welcomeSettings").onclick=updates;
    window.voicePreview=preview;
    document.addEventListener("visibilitychange",()=>{if(document.hidden)cancel();});
    window.addEventListener("pagehide",cancel);
    const dialog=$("modal");
    dialog.addEventListener("click",e=>{
      if(e.target===dialog&&e.clientY<dialog.getBoundingClientRect().top)dismiss();
    });
    let start;
    const handle=dialog.querySelector(".dialogTop");
    handle.ontouchstart=e=>{start=e.touches[0].clientY;};
    handle.ontouchend=e=>{if(e.changedTouches[0].clientY-start>60)dismiss();};
  }

  // Project only already-authorized, redacted fields. Full records still require tool_detail.
  function decode(value){
    if(typeof value!=="string")return value;
    try{return JSON.parse(value);}catch{return value;}
  }
  function describe(e){
    const input=decode(e.input), args=decode(input?.arguments)??input;
    const action=input?.action||args, name=e.name||"工具调用";
    const status=({running:"正在",failed:"失败 · ",denied:"已拒绝 · ",done:"已"})[e.status]||"";
    const command=args?.cmd??args?.command??(typeof args==="string"?args:"");
    if(/^(commandExecution|exec_command|shell_command|shell|bash|run_command|terminal)$/i.test(name)){
      const value=Array.isArray(command)?command.join(" "):String(command);
      return {title:"执行一次命令",icon:"code",label:status+"运行 "+value,command:value};
    }
    if(/^(web_?search(_call)?|search_web|web_?fetch|open_url)$/i.test(name)){
      const list=[action?.query,action?.url,...(Array.isArray(action?.queries)?action.queries:[]),input?.query,typeof args==="string"?args:null];
      const queries=[...new Set(list.filter(v=>typeof v==="string"&&v.trim()))];
      return {title:"网页搜索",icon:"globe",label:status+"在网页中搜索 "+(queries[0]||""),queries};
    }
    return {title:name,icon:"tool",label:status+"调用 "+name};
  }
  function block(value,label,syntax=false){
    const row=el("div",null,"part"),code=el("pre");
    const text=typeof value==="string"?value:JSON.stringify(value,null,2);
    if(syntax){
      const tokens=text.match(/^(\s*\S+)(\s+-\S+)?([\s\S]*)$/);
      if(tokens)code.append(el("em",tokens[1]),el("strong",tokens[2]||""),tokens[3]);
      else code.textContent=text;
    }else code.textContent=text;
    row.append(code);
    const copy=button("","quiet copyPart",async()=>{
      if(navigator.clipboard?.writeText)await navigator.clipboard.writeText(text);
      else{
        const field=el("textarea");field.value=text;row.append(field);field.select();
        const copied=document.execCommand("copy");field.remove();if(!copied)throw Error("请长按选择文字复制");
      }
      copy.replaceChildren(icon("check"));setTimeout(()=>copy.replaceChildren(icon("copy")),1200);
    });
    copy.setAttribute("aria-label","复制"+label);copy.append(icon("copy"));row.append(copy);return row;
  }
  function tool(e){
    const view=describe(e),row=button("","activity",()=>details(e,view));
    row.append(icon(view.icon),el("span",view.label));
    row.classList.add(e.status||"unknown");
    row.title=view.label;
    return row;
  }
  function details(e,view){
    const parts=[],box=el("div",null,"callBox");
    if(view.queries?.length){
      for(const q of view.queries){
        const label=el("div",null,"queryText");label.append(el("b","查询"));
        let url;
        try{url=new URL(q);}catch{}
        if(url&&["https:","http:"].includes(url.protocol)&&!url.username&&!url.password){
          const link=button(q,"queryLink",()=>native({action:"openLink",url:url.href}));label.append(link);
        }else label.append(el("span",q));
        parts.push(label);box.append(block(q,"查询"));
      }
    }else if(view.command)box.append(block(view.command,"命令",true));
    else if(e.input)box.append(block(e.input,"输入"));
    if(e.output)box.append(block(e.output,"输出"));
    if(box.childElementCount)parts.push(box);
    const extraInput=!!(view.command||view.queries?.length)&&e.input;
    if(e.meta||extraInput){
      const meta=el("details",null,"callMeta");
      meta.append(el("summary","执行信息"));
      if(e.meta)meta.append(el("pre",e.meta));
      if(extraInput)meta.append(el("pre",extraInput));
      parts.push(meta);
    }
    if(e.truncated)parts.push(el("p",e.record?"当前内容已截断，请打开完整记录。":"当前内容已截断。"));
    if(e.record){
      const session=current.session,before=snapshot.pageEnd;
      parts.push(button("查看完整记录","border wide",()=>toolRecord(session,before,e.id,false)));
    }else if(!box.childElementCount)parts.push(el("p","没有可查看的详情。请检查电脑端工作区权限。"));
    modal(view.title,...parts);$("modal").classList.add("toolSheet");
  }

  // GitHub's "latest" endpoint excludes prereleases. Read only validated tags, never feed HTML.
  const releases="https://github.com/verdenmax/agent-bridge/releases";
  function numbers(tag){
    const m=/^v(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})(?:-beta\.(0|[1-9]\d{0,5}))?$/.exec(tag);
    if(!m||m[0]!==tag)return null;
    return [+m[1],+m[2],+m[3],m[4]===undefined?1000000:+m[4]];
  }
  function newer(a,b){
    const left=numbers(a),right=numbers(b);
    if(!left||!right)return false;
    for(let i=0;i<4;i++)if(left[i]!==right[i])return left[i]>right[i];
    return false;
  }
  function nextTag(xml,installed){
    if(typeof xml!=="string"||xml.length>1048576||/<!DOCTYPE/i.test(xml)||!numbers(installed))throw Error("UPDATE_FAILED");
    const doc=new DOMParser().parseFromString(xml,"application/xml");
    if(doc.documentElement.localName!=="feed"||doc.querySelector("parsererror"))throw Error("UPDATE_FAILED");
    const prefix=releases+"/tag/";
    let latest=installed,seen=false;
    for(const link of doc.querySelectorAll("entry > link[rel='alternate']")){
      const href=link.getAttribute("href")||"";
      if(!href.startsWith(prefix))continue;
      const tag=href.slice(prefix.length);
      if(!numbers(tag))continue;
      seen=true;if(newer(tag,latest))latest=tag;
    }
    if(!seen)throw Error("UPDATE_FAILED");
    return latest===installed?null:latest;
  }
  async function updates(){
    const info=el("p","正在读取版本…"),status=el("p","仅在你点检查时访问本项目的 GitHub Releases。");
    const actions=el("div");
    const visit=button("查看 GitHub 发布页","quiet wide",()=>native({action:"openLink",url:releases}));
    modal("应用更新",info,status,actions,visit);
    const active=()=>actions.isConnected&&$("modal").open;
    try{
      const app=await native({action:"appInfo"});
      if(!active())return;
      info.textContent=app.name+" · "+app.version;
      const retry=button("检查更新","primary wide",async()=>{
        status.textContent="正在检查 GitHub…";
        try{
          const tag=nextTag(await native({action:"releases"}),app.version);
          if(!active())return;
          if(!tag){status.textContent="没有发现更新的版本。";return;}
          if(ios){status.textContent="发现 "+tag+"。iPhone 需通过原签名分发渠道安装，请查看发布说明。";return;}
          const asset=await native({action:"checkAsset",tag});
          if(!active())return;
          if(!asset){status.textContent=tag+" 暂未提供适合此安装渠道的 APK。";return;}
          status.textContent="发现 "+tag+"，下载后将校验安装包和签名。";
          const install=button("确认安装","primary wide",async()=>{
            try{
              await native({action:"installUpdate",tag});status.textContent="请在系统安装界面确认更新。";
            }catch(e){status.textContent=failure(e);}
          });
          const download=button("下载更新","primary wide",async()=>{
            status.textContent="正在下载并校验 "+tag+"…";
            try{
              await native({action:"downloadUpdate",tag});
              if(!active())return;
              status.textContent=tag+" 已校验。安装会退出当前应用，请先保存草稿。";
              actions.replaceChildren(install);
            }catch(e){status.textContent=failure(e);}
          });
          actions.replaceChildren(download);
        }catch(e){status.textContent=failure(e);}
      });
      actions.append(retry);retry.click();
    }catch(e){status.textContent=failure(e);}
  }
  return {init,controls:sync,indicate,models,tool,updates,cancel,recording:()=>!!dictation,nextTag};
})();
