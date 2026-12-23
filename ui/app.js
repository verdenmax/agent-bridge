"use strict";
const $ = id => document.getElementById(id);
function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
const paths = {
  bolt:"M13 2 4 14h7l-1 8 10-12h-8z",check:"M4 12l5 5L20 6",mic:"M9 6a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0zM5 11a7 7 0 0 0 14 0M12 18v3",
  shield:"M12 2l8 3v6q0 7-8 11-8-4-8-11V5zM8.5 12l2.5 2.5L16 9",
  settings:"M8 6h13M3 6h1M15 12h6M3 12h8M10 18h11M3 18h3M8 6a2 2 0 1 1-4 0 2 2 0 0 1 4 0M15 12a2 2 0 1 1-4 0 2 2 0 0 1 4 0M10 18a2 2 0 1 1-4 0 2 2 0 0 1 4 0",
  code:"M7 7l-5 5 5 5m10-10 5 5-5 5M14 5l-4 14",
  globe:"M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M2 12h20M12 2a15 15 0 0 0 0 20 15 15 0 0 0 0-20",
  chevron:"M7 10l5 5 5-5",
  folder:"M3 5h7l2 3h9v11H3z",search:"M17 17l5 5 M18 10a8 8 0 1 1-16 0 8 8 0 1 1 16 0",
  plus:"M12 4v16M4 12h16",x:"M5 5l14 14M19 5L5 19",
  up:"M12 20V4m-7 7 7-7 7 7",down:"M12 4v16m-7-7 7 7 7-7",
  devices:"M11 17H2V4h17v3M5 21h6m-3-4v4m6-11h8v12h-8zM18 19h.1",
  scan:"M3 9V4h5m8 0h5v5m0 6v5h-5M8 20H3v-5M5 12h14",
  refresh:"M20 10a8 8 0 1 0-.8 6M20 4v6h-6",lock:"M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3m-4 4v3",
  stop:"M5 5h14v14H5z",layers:"M12 2 2 7l10 5 10-5-10-5M2 12l10 5 10-5M2 17l10 5 10-5",
  codex:"M8 5 2 12l6 7m8-14 6 7-6 7M14 4l-4 16",
  claude:"M12 2v20M2 12h20M5 5l14 14M5 19 19 5M8 3l8 18M3 8l18 8M3 16l18-8M8 21l8-18",
  antigravity:"M2 18C8 18 7 5 12 5s4 13 10 13M9 16q3-5 6 0",
  menu:"M3 6h18M3 12h13M3 18h18",more:"M4 12h.1M12 12h.1M20 12h.1",
  copy:"M8 8h12v12H8zM15 5V3H3v12h2",
  tool:"m4 6 6 6-6 6m9 0h7"
};
function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg","svg");
  for (const [k,v] of Object.entries({width:18,height:18,viewBox:"0 0 24 24",fill:"none",stroke:"currentColor","stroke-width":1.9,"stroke-linecap":"round","stroke-linejoin":"round","aria-hidden":"true"})) svg.setAttribute(k,v);
  const line = document.createElementNS(svg.namespaceURI, "path");
  line.setAttribute("d",paths[name] || paths.tool);
  svg.append(line);
  return svg;
}
for (const n of document.querySelectorAll("[data-icon]")) n.prepend(icon(n.dataset.icon));
for (const n of document.querySelectorAll(".brand")) n.append($("brand").content.cloneNode(true),"Agent Bridge");
for (const n of document.querySelectorAll(".illustration")) n.append($("art").content.cloneNode(true));
const ios = window.webkit?.messageHandlers?.bridge;
const mobile = Boolean(window.BridgeNative || ios);
document.body.classList.toggle("mobile",mobile);
let sequence = 0, target, current, snapshot, ticket, about, online=false, version=0, cycle=0;
let roster=[], lastList="", refreshing=false, pairGeneration=0;
const pending=new Map(), drafts=new Map(), attempts=new Map(), previews=new Map(), busy=new Set();
const names = {claude:"Claude Code",codex:"Codex",antigravity:"Antigravity"};
const errors={DENIED:"没有权限，或电脑已撤销授权",OFFLINE:"暂时连不上电脑",STALE_BINDING:"原会话已结束，请重新选择",EXPIRED:"二维码已失效，请在电脑上重新生成",CLAIMED:"二维码已被使用，请重新生成",BAD_TICKET:"无法识别配对信息",MISMATCH:"设备或会话不匹配",BAD_FRAME:"内容过长或格式无效",BAD_INPUT:"请检查消息长度与内容",BUSY:"当前会话正在处理请求",STALE_TURN:"这一轮已结束，请检查最新状态",NOT_FOUND:"未查到该命令，请先核对原终端",READ_ONLY:"当前仅允许查看",NETWORK_DISABLED:"请用 --network direct 或 relay 启动服务",AUTH_REQUIRED:"请先在电脑上登录 Antigravity",NO_HISTORY:"正在等待第一条消息",CAMERA:"无法访问相机，请检查权限",CANCELLED:"已取消",PEER_REFUSED:"Claude Code 拒绝接收协作消息"};
Object.assign(errors,{NOTIFICATIONS:"请在 Android 系统设置中允许 Agent Bridge 发送通知",BAD_ATTACHMENT:"请使用 PNG、JPEG、WebP、GIF 或 UTF-8 文本，并检查附件大小",STALE_REQUEST:"此请求已处理或已失效",BAD_DECISION:"请检查每个问题的答案",BAD_MODEL:"该引擎当前没有这个模型，请重新选择",BAD_EFFORT:"该模型不支持此推理强度",HARNESS_UNAVAILABLE:"电脑端未找到该引擎",UNSUPPORTED:"该引擎当前不支持此操作",NATIVE_REJECTED:"引擎拒绝了此操作"});
let catalog, modelOptions=[], decisionKey="", previous;
Object.assign(errors,{
  PROJECT_UNAVAILABLE:"原项目目录已不存在或路径已改变，无法继续。",
  CORRUPT_HISTORY:"会话记录损坏或缺少有效标识，无法继续。",
  AMBIGUOUS_HISTORY:"存在多份相同标识的记录，无法确定原会话。",
  BAD_GRANT:"请明确授权工作区后再连接。",
  OFFLINE_OR_BUSY:"引擎暂不可用，请稍后重试。"
});
const nonce=()=>Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,"0")).join("");
const failure = e => errors[e.message] || e.message || "操作失败";
const delay = ms=>new Promise(resolve=>setTimeout(resolve,ms));
const short = s=>s.slice(s.indexOf("-")+1,s.indexOf("-")+9);
const has=action=>current?.actions.includes(action);
const json = value=>JSON.stringify(value);
function native(req){
  return new Promise((resolve,reject)=>{
    const id=++sequence;
    const timer=setTimeout(()=>{pending.delete(id);reject(Error("OFFLINE"));},req.action==="downloadUpdate"?240000:["scan","dictate"].includes(req.action)?120000:39000);
    pending.set(id, result=>{clearTimeout(timer);result.ok?resolve(result.data):reject(Error(result.error));});
    const message=json({id,...req});
    if(ios) ios.postMessage(message);
    else window.BridgeNative.post(message);
  });
}
window.bridgeResult=(id,result)=>{pending.get(id)?.(result);pending.delete(id);};
let auth;
if(!mobile) {
  auth=location.hash.slice(1)||sessionStorage.getItem("auth");
  if(auth) sessionStorage.setItem("auth",auth);
  history.replaceState(null,"","/");
}
let agentClient=mobile?null:createAgentClient(async body=>{
  const res=await fetch("/rpc",{method:"POST",headers:{"X-Bridge":auth||"","Content-Type":"application/json"},body:json(body)});
  if(!res.ok) throw Error("请重新打开电脑终端打印的控制台链接");
  const data=await res.json();
  if(!data.ok) throw Error(data.error);
  return data.data;
});
function bindDevice(destination){
  target=destination;
  agentClient=destination?createAgentClient(async body=>{
    if(target!==destination)throw Error("STALE_BINDING");
    const data=await native({action:"rpc",target:destination,body});
    if(target!==destination)throw Error("STALE_BINDING");
    return data;
  }):null;
}
async function rpc(op,{session,...args}={}){
  if(!agentClient)throw Error("OFFLINE");
  const agent=session===undefined?agentClient:agentClient.session(session);
  return agent.call(op,args);
}
function badge(engine){
  const n=el("i",null,"badge "+engine);n.append(icon(engine));return n;
}
function button(label,cls,fn){
  const b=el("button",label,cls);
  b.onclick=async()=>{b.disabled=true;try{await fn();}catch(e){if($("modal").open)$("dialogError").textContent=failure(e);else banner(failure(e));}finally{b.disabled=false;}};
  return b;
}
function banner(message){
  $("banner").textContent=message;$("banner").hidden=!message;
}
function modal(title,...children) {
  pickers.close();
  $("modal").classList.remove("toolSheet");
  $("modal").scrollTop=0;
  $("dialogTitle").textContent=title;$("dialogError").textContent="";
  $("dialogBody").replaceChildren(...children);if(!$("modal").open)$("modal").showModal();
}
function dismiss(){
  pickers.close();
  if(ticket){
    const {token}=ticket;ticket=null;
    rpc("pair_cancel",{token}).catch(()=>{});
  }
  $("modal").close();
}
$("close").onclick=dismiss;
$("modal").oncancel=e=>{e.preventDefault();dismiss();};
function status(label,cls=""){
  $("live").textContent=label;$("live").className="status "+cls;
}
let sidebar;
function renderList(){
  $("count").textContent=roster.length;
  sidebar?.highlight();
  const term=$("filter").value.trim().toLowerCase();
  const items=[];
  for (const r of roster) {
    const title=names[r.engine]||r.engine, desc=previews.get(r.session)||"#"+short(r.session);
    if(![title,r.session,desc].join(" ").toLowerCase().includes(term))continue;
    const b=el("button",null,"entry"+(r.session===current?.session?" selected":""));
    const d=el("div");d.append(el("b",title),el("small",(r.pending_count?"待处理 · ":"")+desc));
    b.append(badge(r.engine),d,el("i",null,"dot "+(r.state==="offline"?"off":/active|busy/.test(r.state)?"busy":"")));
    b.title="#"+short(r.session)+" · "+desc;
    b.onclick=()=>select(r);items.push(b);
  }
  $("roster").replaceChildren(...items);
}
function header(){
  $("heading").replaceChildren();
  if(!current){$("heading").textContent="工作区";return;}
  const d=el("div");d.append(el("b",names[current.engine]),el("small",current.title||snapshot?.name||(mobile?(snapshot?.current_model||snapshot?.last_model||""):"#"+short(current.session))));
  $("heading").append(badge(current.engine),d);
}
// A deliberately small block renderer. Tool and model content never become HTML.
function inline(node,text){
  for(const part of text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/g)){
    if(part.length>1&&part.startsWith("`")&&part.endsWith("`"))node.append(el("code",part.slice(1,-1)));
    else if(part.length>3&&part.startsWith("**")&&part.endsWith("**"))node.append(el("strong",part.slice(2,-2)));
    else node.append(part);
  }
}
function renderResponse(node,text){
  const lines=text.split("\n"),cells=line=>line.trim().replace(/^\||\|$/g,"").split("|").map(s=>s.trim());
  for(let i=0;i<lines.length;i++){
    const line=lines[i],heading=line.match(/^(#{1,5})\s+(.+)/);
    if(line.startsWith("```")){
      const language=line.slice(3).trim(),code=[];
      while(++i<lines.length&&!lines[i].startsWith("```"))code.push(lines[i]);
      const block=el("div",null,"snippet"),bar=el("div",language||"代码");
      if(navigator.clipboard?.writeText){
        const copy=button("复制","quiet",async()=>{
          await navigator.clipboard.writeText(code.join("\n"));copy.textContent="已复制";
        });
        bar.append(copy);
      }
      block.append(bar,el("pre",code.join("\n")));node.append(block);continue;
    }
    if(line.includes("|")&&lines[i+1]?.includes("|")&&cells(lines[i+1]).every(s=>/^:?-{2,}:?$/.test(s))){
      const wrap=el("div",null,"markdownTable"),table=el("table");
      const add=(line,tag)=>{
        const row=el("tr");
        for(const s of cells(line)){const cell=el(tag);inline(cell,s);row.append(cell);}
        table.append(row);
      };
      add(line,"th");i++;
      while(lines[i+1]?.includes("|"))add(lines[++i],"td");
      wrap.append(table);node.append(wrap);continue;
    }
    if(heading){
      const title=el(heading[1].length<3?"h3":"h4");inline(title,heading[2]);node.append(title);continue;
    }
    if(/^\s*[-*] /.test(line)){
      const list=el("ul");
      do{const li=el("li");inline(li,lines[i].replace(/^\s*[-*] /,""));list.append(li);}
      while(/^\s*[-*] /.test(lines[i+1])&&++i);
      node.append(list);continue;
    }
    if(line.startsWith("> ")){
      const quote=el("blockquote");inline(quote,line.slice(2));node.append(quote);continue;
    }
    inline(node,line);
    if(i+1<lines.length)node.append("\n");
  }
}
function draw(view){
  const events=view.events.filter(e=>!e.streaming||!liveAssistant);
  const bottom=nearEnd();
  const out=[el("div",view.partial?"仅显示最近的部分记录":"当前会话",view.partial?"cut partial":"cut")];
  if(current.state==="history"&&view.before!=null)out.unshift(button("查看更早的消息","border earlier",()=>archive(current,view.before)));
  const expanded=new Set(Array.from($("messages").querySelectorAll("details[open]"),d=>d.dataset.id));
  const first=events.find(e=>e.role==="user"||e.role==="peer");
  if(first && !previews.has(current.session)){
    previews.set(current.session,first.text.trim().slice(0,44));renderList();
  }
  if(!events.length&&!snapshot?.active_turn)out.push(el("p",current.state==="history"?"此页没有可显示的消息":mobile?"想让 "+names[current.engine]+" 做什么？":"会话已连接，等待第一条消息。","center welcomePrompt"));
  for(let i=0;i<events.length;i++) {
    const e=events[i];
    if(e.kind==="tool"){
      const group=[e];
      while(events[i+1]?.kind==="tool")group.push(events[++i]);
      out.push(toolGroup(group,expanded));continue;
    }
    if(["system","summary","plan"].includes(e.role)){
      const note=el("details",null,"note");note.open=e.role!=="summary";
      note.append(el("summary",({system:"系统提示",summary:"思考摘要",plan:"执行计划"})[e.role]),el("pre",e.text));out.push(note);continue;
    }
    const agent=e.role==="assistant", row=el("section",null,agent?"msg":"msg me");
    if(agent)row.append(badge(current.engine));
    const wrap=el("div",null,"copy");
    const label=agent?names[current.engine]:e.role==="peer"?"协作消息":"用户";
    const bubble=el("div",null,"bubble");
    if(agent)renderResponse(bubble,e.text||"");
    else bubble.textContent=e.text||"";
    if(e.truncated)bubble.append(el("small"," … 已截断"));
    wrap.append(el("div",label,"who"),bubble);
    if(agent&&navigator.clipboard?.writeText){
      const copy=button("","quiet copyAnswer",async()=>{
        await navigator.clipboard.writeText(e.text||"");
        copy.textContent="已复制";setTimeout(()=>copy.replaceChildren(icon("copy")),1400);
      });
      copy.append(icon("copy"));copy.setAttribute("aria-label","复制回复");wrap.append(copy);
    }
    row.append(wrap);out.push(row);
  }
  $("messages").replaceChildren(...out);header();decisions(view.pending||[]);
  if(bottom)end();
  else $("latest").hidden=false;
}
function nearEnd(){const s=$("scroll");return s.scrollHeight-s.scrollTop-s.clientHeight<85;}
function end(){$("scroll").scrollTop=$("scroll").scrollHeight;$("latest").hidden=true;}
$("latest").onclick=end;
$("scroll").onscroll=()=>{$("latest").hidden=nearEnd();};
let liveAssistant=false,streamReady=false;
function renderFlow(parts){
  const bottom=nearEnd(), pane=$("flow"), was=liveAssistant;
  liveAssistant=parts.some(p=>p.role==="assistant");
  pane.hidden=!parts.length;
  pane.replaceChildren();
  if(was!==liveAssistant&&snapshot?.events.some(e=>e.streaming))draw(snapshot);
  for(const item of parts){
    const label=({assistant:"正在回复",summary:"思考摘要",command:"命令输出",patch:"文件变更",plan:"执行计划"})[item.role];
    const row=el("section",null,"delta");
    row.append(el("b",label+(item.clipped?" · 最近片段":"")),el("pre",item.text));
    pane.append(row);
  }
  if(bottom)end();
}
function mergeParts(prior,items){
  return items.map(p=>{
    if(!p.append)return p;
    const base=prior.find(item=>item.id===p.id&&item.role===p.role);
    if(!base)throw Error("BAD_CURSOR");
    return {...p,text:base.text+p.text};
  });
}
// Native observations describe the session. Only a deliberate selection becomes a write option.
let liveSettings=null, catalogModel="";
function sessionSettings(){
  const saved=snapshot?.engine_settings||{}, configured=snapshot?.settings||{};
  const native=liveSettings||saved;
  const model=native.model||snapshot?.current_model||snapshot?.last_model||configured.model||catalogModel;
  const sameModel=!model||model===configured.model;
  const effort=native.effort||(sameModel&&configured.effort)||"";
  const fallback=modelOptions.find(m=>m.id===model)?.default_effort;
  const strength=effort||(fallback?"默认 "+fallback:"");
  const modelText=[model,strength].filter(Boolean).join(" · ");
  const who=native.reviewer||configured.reviewer;
  const reviewer=who==="user"?"user":["auto_review","guardian_subagent"].includes(who)?"auto_review":"";
  const policy=({"on-request":"按需请求","on-failure":"失败时询问",untrusted:"非可信操作时询问",never:"不发起审批"})[native.approval_policy];
  const reviewText=[reviewer==="user"?"由我审批":reviewer?"Approve for me":"",policy].filter(Boolean).join(" · ");
  const permission=({default:"默认权限",auto:"自动模式",plan:"计划模式",acceptEdits:"接受编辑",bypassPermissions:"跳过权限检查",dontAsk:"不询问"})[native.permission_mode];
  return {model,effort,modelText,reviewText,reviewer,permission,strength};
}
function showSettings(){
  const {modelText,reviewText,reviewer,permission}=sessionSettings();
  const menu=$("reviewer"),model=$("model"),facts=$("sessionFacts");
  const unknown=current?.state==="history"?"未记录":"未确认";
  const label=reviewer?reviewText:["审批人"+unknown,reviewText].filter(Boolean).join(" · ");
  menu.dataset.active=reviewer;
  if(menu.options[0].text!==label)menu.options[0].text=label;
  const option=modelText||"模型"+unknown;
  if(model.options.length&&model.options[0].text!==option)model.options[0].text=option;
  const parts=[];
  if($("modelWrap").hidden&&modelText)parts.push(modelText);
  if(mobile||menu.hidden){
    const override=menu.selectedOptions[0];
    if(menu.value&&mobile&&!menu.hidden)parts.push(override.text);
    else if(reviewText)parts.push(reviewText);
  }
  if(permission)parts.push(permission);
  const text=parts.join(" · ");
  if(facts.textContent!==text)facts.textContent=text;
  facts.hidden=!text;
}
function liveOptions(frame){
  const next=frame?.model||frame?.reviewer?
    {model:frame.model,reviewer:frame.reviewer,effort:frame.effort,approval_policy:frame.approval_policy}:null;
  if(json(next)===json(liveSettings))return;
  liveSettings=next;controls();
}
function projectFiles(){
  return catalog?.files&&!current?.external&&current?.same_project!==false;
}
async function stream(session,id){
  let since,parts=[];
  while(id===version){
    if(!has("stream")&&streamReady){liveOptions(null);streamReady=false;since=undefined;parts=[];renderFlow([]);}
    if(document.hidden||!has("stream")){await delay(900);continue;}
    try{
      const frame=await rpc("stream",{session,since});
      if(id!==version)return;
      if(frame.parts){
        streamReady=true;
        liveOptions(frame);
        parts=mergeParts(parts,frame.parts);renderFlow(parts);
      }
      since=frame.cursor;
      await delay(45);
    }catch{
      if(id!==version)return;
      since=undefined;parts=[];streamReady=false;
      renderFlow([]);liveOptions(null);
      await delay(1600);
    }
  }
}
$("modelPicker").onclick=()=>{
  const id=version,rows=modelOptions;
  pickers.models($("modelPicker"),rows,$("model"),$("effort"),sessionSettings(),controls,
    ()=>version===id&&rows===modelOptions&&has("send_with_model")&&!$("modelWrap").hidden);
};
$("policy").onclick=()=>{
  const id=version,mode=$("reviewer");
  const state=()=>({edit:!mode.hidden&&!mode.disabled,subscribe:has("observe")?"observe":has("detach")?"detach":null,receiving:has("receiving")});
  const captured=state();
  pickers.permissions($("policy"),mode,captured,confirmReviewer,commandMenu,controls,
    ()=>version===id&&json(state())===json(captured));
};
function syncPickers(ready,lock){
  const policy=$("policy"),mode=$("reviewer"),trigger=$("modelPicker");
  policy.hidden=!["reviewer","observe","detach","receiving"].some(has);
  policy.disabled=trigger.disabled=!ready||lock;
  const who=mode.value||mode.dataset.active;
  const label=who==="user"?"由我审批":who==="auto_review"?"Approve for me":"审批方式";
  if(policy.title!==label){
    policy.title=label;policy.setAttribute("aria-label","权限管理 · "+label);
    policy.classList.toggle("auto",who==="auto_review");
    policy.replaceChildren(icon("shield"),el("span",label));
  }
  trigger.hidden=$("modelWrap").hidden;
  pickers.label(trigger,modelOptions,$("model"),$("effort"),sessionSettings());
  pickers.check();
}
function confirmReviewer(choice){
  const id=version;
  modal(choice==="user"?"由我审批":"Approve for me",
    el("p",choice==="user"?"让 Codex 将需要人工决定的请求交给你。已有终端请同时开启「接收审批与提问」。":"由 Codex 审查工具请求。仍可能需要人工决定。沙箱和项目权限保持不变。"),
    el("p","随下一条新消息请求切换，也可能影响电脑上这个会话的后续轮次。"),
    button("下一轮使用","primary wide",()=>{
      const menu=$("reviewer");
      if(id!==version||menu.disabled||menu.hidden||!has("reviewer"))throw Error("STALE_BINDING");
      menu.value=choice;controls();dismiss();
    }));
}
function controls(){
  $("commands").hidden=!current||current.state==="history";
  const history=current?.state==="history";
  $("pair").disabled=!online||!about||about.network==="off";
  $("pair").title=!online?"电脑服务暂不可用":about?.network==="off"?"电脑服务未开启网络连接":
    !current||history||current.state==="offline"?"配对工作区，无需启动任务":"配对当前会话";
  $("draftError").hidden=true;
  $("showSessions").hidden=!!current||(!mobile&&innerWidth>760)||!catalog?.workspace;
  if(!current){status(online?"已连接":"离线",online?"":"off");return;}
  const active=!!snapshot?.active_turn;
  const issue=history?resumeIssue(current,snapshot):"";
  const ready=online&&!!snapshot&&current.state!=="offline";
  const lock=busy.has(current.session);
  $("reviewer").hidden=!has("reviewer")||active;
  $("reviewer").disabled=!ready||lock||!!issue;
  $("attach").hidden=(!has("upload")&&!projectFiles())||!!issue;
  $("attach").disabled=lock||!ready;
  const sendable=history?!issue:has("send")||has("send_peer")||(active&&has("steer"));
  status(!ready?(online?"同步中":"离线"):active?"处理中":"已连接",!ready?"off":active?"busy":"");
  $("text").disabled=!ready||!sendable;
  $("text").placeholder=!ready?"等待连接…":!sendable?(active?"当前轮次正在运行":"此会话为只读"):active&&has("steer")?"追加到当前轮次…":has("send_peer")?"发送协作消息…":"发送消息…";
  if(history){
    status(!online?"离线":!snapshot?"检查中":issue?"仅查看":"历史会话",issue?"off":"");
    $("text").disabled=!ready||!!issue||lock;
    $("text").placeholder=!snapshot?"正在检查原会话…":issue?"暂时无法发送":lock?"正在连接原会话…":"继续对话…";
    const message=issue||attempts.get(current.session)?.problem;
    $("draftError").hidden=!snapshot||!message;$("draftError").textContent=message||"";
  }
  $("send").disabled=!ready||lock||!sendable||(!selected.length&&!$("text").value.trim());
  $("redirect").hidden=!(active&&has("redirect"));$("redirect").disabled=$("send").disabled;
  $("send").hidden=active&&has("interrupt")&&!sendable;
  $("stop").hidden=!(active&&has("interrupt"));$("stop").disabled=lock||!ready;
  $("modelWrap").hidden=!has("send_with_model")||active||$("model").options.length<2;
  $("effort").hidden=$("modelWrap").hidden||$("effort").options.length<2;
  if(snapshot?.pending?.length)status("待处理","busy");
  else if(ready&&(has("detach")||has("receiving")))status(active?"处理中 · 已订阅":"已订阅","busy");
  $("hint").textContent=has("send_peer")?(active?"发送将排队":"协作消息"):(active&&has("steer")?"追加指令":snapshot?.last_model||"");
  showSettings();syncPickers(ready,lock);
  if(mobile)phone.controls(ready,active,lock,sendable);
  receipt();
}
function receipt(){
  const r=attempts.get(current?.session);
  $("receipt").replaceChildren(r?.message||(mobile?"":"Enter 发送 · Shift + Enter 换行"));
  if(r?.check)$("receipt").append(button("查询状态","quiet",async()=>{
    try{record(r,await rpc("status",{id:r.id}));}catch(e){r.message=failure(e);}receipt();
  }));
}
function record(r,res){
  r.check=["dispatching","unknown"].includes(res.state);
  r.message=({accepted:"引擎已接收",submitted:"已提交，等待引擎更新",recorded:"已写入历史",unknown:"结果未知，请先核对",dispatching:"正在派发",rejected:errors[res.detail]||"引擎拒绝了操作"})[res.state]||"请核对原终端";
}
function select(row){
  pickers.close();
  if(mobile){
    phone.cancel();
    if($("modal").classList.contains("toolSheet")||$("dialogBody").querySelector(".source")){
      if($("modal").open)dismiss();
      $("dialogBody").replaceChildren();
    }
  }
  const id=++version;
  if(current)drafts.set(current.session,$("text").value);
  current=row;snapshot=null;modelOptions=[];$("effort").replaceChildren();
  streamReady=false;resetFiles();renderFlow([]);$("reviewer").value="";liveSettings=null;catalogModel="";
  decisions([]);$("archiveBar").hidden=true;
  $("text").value=drafts.get(row?.session)||"";
  $("messages").replaceChildren();$("latest").hidden=true;$("model").replaceChildren(new Option("默认模型",""));
  $("footer").hidden=$("scroll").hidden=!row;
  $("empty").hidden=!!row;
  $("emptyTitle").textContent=mobile&&!catalog?.workspace?"会话已结束":"继续对话，或开始新任务";
  $("emptyBody").textContent=mobile&&!catalog?.workspace?"回到电脑重新选择一个会话，生成新的配对码。":"从会话列表选择历史记录，发送下一条消息时会自动连接原任务。";
  banner("");header();renderList();controls();
  if(row&&row.state!=="history"){watch(row.session,id);models(row.session,id);if(row.engine==="codex")stream(row.session,id);}
}
async function models(session,id){
  if(!has("models"))return;
  try{
    const list=await rpc("models",{session});
    if(id!==version)return;
    catalogModel=list.current||"";modelOptions=list.models.map(id=>list.options?.find(m=>m.id===id)||{id,efforts:[]});
    const options=list.models.map(m=>new Option(m,m));
    $("model").replaceChildren(new Option("",""),...options);
    controls();
  }catch{/* The engine may not expose a catalog while busy. */}
}
async function watch(session,id){
  let since,backoff=900;
  while(id===version){
    if(document.hidden){await delay(1000);continue;}
    try{
      const data=await rpc("watch",{session,since,settled:streamReady||undefined});
      if(id!==version)return;
      if(data.snapshot){
        const changed=!!snapshot?.active_turn!==!!data.snapshot.active_turn;
        snapshot=data.snapshot;since=data.cursor;
        draw(snapshot);
        if(changed)refresh();
      }
      online=true;backoff=900;banner("");controls();
      await delay(data.snapshot?280:100);
    }catch(e){
      if(id!==version)return;
      if(mobile&&e.message==="DENIED"){
        try{await rpc("list");if(id===version){dismiss();select(null);await refresh();}}
        catch{if(id===version)landing("当前授权已失效，请重新配对。");}
        return;
      }
      if(e.message==="NO_HISTORY"){snapshot={events:[]};draw(snapshot);controls();}
      else{online=false;controls();banner(failure(e)+"，正在重新连接…");}
      await delay(backoff);backoff=Math.min(8000,backoff*2);
    }
  }
}
async function refresh(){
  if(refreshing || (mobile&&!target))return;
  const c=cycle;refreshing=true;
  try{
    const list=await rpc("list");
    if(c!==cycle)return;
    online=true;roster=list;
    if(noticeSession){
      const row=list.find(r=>r.session===noticeSession&&r.pending_count);
      noticeSession=null;
      if(row){if($("modal").open)dismiss();select(row);return;}
    }
    const next=list.find(r=>r.session===current?.session);
    if(mobile&&catalog?.workspace&&list.length&&!list[0].workspace){
      dismiss();$("dialogBody").replaceChildren();catalog=null;$("create").hidden=true;
      drafts.clear();previews.clear();attempts.clear();select(list[0]);
    }
    if(mobile&&catalog?.workspace&&list[0]?.workspace&&catalog.files!==list[0].files){
      catalog.files=!!list[0].files;
      if(!catalog.files&&$("modal").open){dismiss();$("dialogBody").replaceChildren();}
    }
    const waiting=list.reduce((n,row)=>n+(row.pending_count||0),0);
    $("switcher").classList.toggle("waiting",!!waiting);
    document.title=(waiting?"("+waiting+") ":"")+"Agent Bridge";
    if(current?.state==="history"){
      if(mobile&&!list.length&&!(await loadCatalog()).workspace){dismiss();select(null);return;}
      if(snapshot&&current?.state==="history")historyOptions(current,snapshot);
      renderList();controls();return;
    }
    if(!next && (current||list.length)) select(current?null:list[0]);
    else if(next){
      const load=!has("models")&&next.actions.includes("models");
      if(current.title)next.title=current.title;
      current=next;if(load)models(current.session,version);
    }else if(!list.length&&$("empty").hidden)select(null);
    if(lastList!==json(list)){renderList();lastList=json(list);sidebar?.redraw();}
    if(!current)banner("");
    controls();
  }catch(e){
    if(c!==cycle)return;
    if(mobile&&e.message==="DENIED")return landing("设备未获授权，请在电脑上重新配对。");
    online=false;controls();banner(failure(e)+"，正在重试…");
  }finally{refreshing=false;}
}
$("filter").oninput=()=>{renderList();sidebar?.search();};
$("refresh").onclick=()=>{refresh();sidebar?.load();};
$("new").onclick=$("create").onclick=()=>taskDialog();
$("defaults").onclick=()=>taskDialog(true);
$("showSessions").onclick=workspaceMenu;
$("switcher").onclick=workspaceMenu;
$("commands").onclick=commandMenu;
$("model").onchange=()=>{
  efforts($("effort"),modelOptions,$("model").value);controls();
};
function resize(){
  const box=$("text");box.style.height="auto";box.style.height=Math.min(140,box.scrollHeight)+"px";controls();
}
$("text").oninput=resize;
$("text").onkeydown=e=>{
  if(!mobile&&e.key==="Enter"&&!e.shiftKey&&!e.isComposing){e.preventDefault();$("send").click();}
};
document.onkeydown=e=>{
  if(!mobile&&!$("choicePanel").open&&e.key==="/"&&!$("modal").open&&!/TEXTAREA|INPUT/.test(e.target.tagName)){e.preventDefault();$("filter").focus();}
};
// Drafts keep local File handles only while this session is selected. Upload on send.
let selected=[], pickerVersion=0;
function resetFiles(){
  selected=[];$("picker").value="";$("attachments").replaceChildren();$("attachments").hidden=true;
}
function renderFiles(){
  const tray=$("attachments");tray.hidden=!selected.length;tray.replaceChildren();
  for(const file of selected){
    const chip=el("div",null,"chip");
    if(/^image\/(png|jpeg|gif|webp)$/.test(file.type)){
      const img=el("img"),reader=new FileReader();
      reader.onload=()=>{if(chip.isConnected)img.src=reader.result;};
      reader.readAsDataURL(file);chip.append(img);
    }
    const remove=button("","quiet",()=>{
      if(!busy.has(current.session)){selected=selected.filter(f=>f!==file);renderFiles();}
    });
    remove.setAttribute("aria-label","移除 "+file.name);remove.append(icon("x"));
    chip.append(el("span",file.name),remove);tray.append(chip);
  }
  controls();
}
function addFiles(files){
  const next=[...selected,...files];
  if(!has("upload")||busy.has(current.session))throw Error("BUSY");
  if(next.length>4||next.some(f=>!f.size)||next.reduce((s,f)=>s+f.size,0)>8*1024*1024)
    throw Error("最多 4 个非空附件，合计不超过 8 MiB");
  selected=next;renderFiles();
}
$("picker").onchange=()=>{
  try{if(pickerVersion===version)addFiles($("picker").files);}
  catch(e){modal("无法添加附件",el("p",failure(e)));}
  $("picker").value="";
};
$("text").onpaste=e=>{
  if(!e.clipboardData?.files.length||!has("upload"))return;
  e.preventDefault();
  try{addFiles(e.clipboardData.files);}catch(err){modal("无法添加附件",el("p",failure(err)));}
};
$("attach").onclick=()=>{
  const items=[];
  if(has("upload"))items.push(button("添加图片或文件","border wide",()=>{
    dismiss();pickerVersion=version;$("picker").click();
  }),el("p","支持常用图片和 UTF-8 文本。单个文本不超过 256 KiB，最多 4 个附件，共 8 MiB。发送后内容会交给当前模型。"));
  if(projectFiles())items.push(button("浏览项目文件","border wide",()=>browse()));
  modal("添加到对话",...items);
};
async function upload(session,file,guard){
  let token,offset=0;
  while(offset<file.size){
    const end=Math.min(offset+32768,file.size);
    const bytes=new Uint8Array(await file.slice(offset,end).arrayBuffer());
    if(guard!==version)throw Error("已切换会话");
    const data=btoa(String.fromCharCode(...bytes));
    const result=await rpc("upload",{session,name:file.name,offset,data,token,finish:end===file.size});
    if(result.offset!==end||!result.token||result.finished!==(end===file.size))throw Error("附件上传未完成");
    token=result.token;offset=end;
  }
  return token;
}
async function browse(folder=""){
  const root=el("div",null,"results"),currentVersion=version;
  modal("项目文件",el("p",folder||"当前项目"),root);
  const result=await rpc("files",{folder});
  if(!root.isConnected||currentVersion!==version)return;
  if(folder)root.append(button("‹  上一级","quiet wide",()=>browse(folder.split("/").slice(0,-1).join("/"))));
  for(const entry of result.items){
    const path=(folder?folder+"/":"")+entry.name;
    const open=button(entry.name,"entry log",async()=>{
      if(entry.directory)return browse(path);
      const data=await rpc("read_file",{path});
      if(!root.isConnected||currentVersion!==version||!$("modal").open)return;
      const node=el(data.type==="image"?"img":"pre",data.text,"filePreview");
      if(data.type==="image")node.src=data.url;
      const actions=[button("返回文件列表","quiet wide",()=>browse(folder))];
      if(!$("text").disabled)actions.push(button("引用路径","border wide",()=>{
        $("text").value+=($("text").value?" ":"")+"@"+path+" ";dismiss();resize();$("text").focus();
      }));
      if(has("upload"))actions.push(button("作为附件添加","primary wide",()=>{
        const bytes=data.type==="image"?Uint8Array.from(atob(data.url.split(",")[1]),c=>c.charCodeAt(0)):data.text;
        const type=data.type==="image"?data.url.slice(5,data.url.indexOf(";")):"text/plain";
        const file=new File([bytes],entry.name,{type});
        if(data.type==="text"&&file.size>262144)throw Error("文件较大，请引用路径");
        addFiles([file]);dismiss();
      }));
      modal(entry.name,node,...actions);
    });
    if(entry.directory)open.prepend(icon("folder"));root.append(open);
  }
  if(!result.items.length)root.append(el("p","此目录中没有可预览的文件。"));
  if(result.partial)root.append(el("p","仅列出前 500 项。"));
}

async function submit(op){
  if(!current||busy.has(current.session)||!online||!snapshot)return;
  if(mobile&&phone.recording()&&op!=="interrupt")return;
  const source=current;
  let session=source.session;
  const turn=snapshot.active_turn;
  const text=$("text").value;
  if(op!=="interrupt"&&((!text.trim()&&!selected.length)||new TextEncoder().encode(text).length>32768)){
    banner("请输入消息，长度不超过 32 KiB。");return;
  }
  if(op==="send" && /^\/(compact|review|rename|model|status|new|history|resume|help|observe|detach)(?: |$)/.test(text.trim())){
    const [name,...words]=text.trim().slice(1).split(" ");
    if(["new","history","resume","help","status"].includes(name)){$("text").value="";resize();}
    if(name==="new")return taskDialog();
    if(["history","resume"].includes(name))return library();
    if(name==="model" && !$("modelWrap").hidden){$("text").value="";resize();$("modelPicker").click();return;}
    return commandMenu(name,words.join(" "));
  }
  if(op==="send"&&/^\/[a-z][a-z0-9_-]*(?:\s|$)/i.test(text.trim())){
    banner("当前会话未开放这条命令。打开会话操作查看可用命令。");return;
  }
  if(source.state==="history"&&resumeIssue(source,snapshot))return;
  const files=op!=="interrupt"?selected.slice():[];
  const guard=version;
  const r={id:nonce(),message:"正在提交…"};
  const args={id:r.id,session};
  if(op!=="send")args.turn=turn;
  if(op!=="interrupt")args.text=text;
  if(op==="send"&&!$("modelWrap").hidden&&$("model").value)args.model=$("model").value;
  if(op==="send"&&has("reviewer")&&$("reviewer").value)args.reviewer=$("reviewer").value;
  if(args.model&&!$("effort").hidden&&$("effort").value)args.effort=$("effort").value;
  busy.add(session);attempts.set(session,r);controls();
  let linked=null;
  if(source.state==="history"){
    r.message="正在确认原会话…";receipt();
    try{
      const row=await rpc("create",{resume:source.session,id:nonce()});
      if(guard!==version)return;
      if(!row.session)throw Error(row.detail==="NO_HISTORY"?"找不到原会话，请刷新列表":row.detail||"STALE_BINDING");
      if(!row.actions.some(a=>a==="send"||a==="send_peer"))throw Error(row.state==="active"?"BUSY":"READ_ONLY");
      if(busy.has(row.session))throw Error("BUSY");
      if(files.length&&!row.actions.includes("upload"))throw Error("BAD_ATTACHMENT");
      if(args.model&&!row.actions.includes("send_with_model"))throw Error("BAD_MODEL");
      if(args.reviewer&&!row.actions.includes("reviewer"))throw Error("DENIED");
      session=args.session=row.session;linked=row;
      busy.add(session);attempts.set(session,r);
    }catch(e){
      if(version===guard){
        r.problem=failure(e)+" · 未发送，草稿已保留";r.message="";
        $("draftError").textContent=r.problem;$("draftError").hidden=false;
      }
      return;
    }finally{
      if(!linked){busy.delete(source.session);if(version===guard)controls();}
    }
  }
  if(files.length){
    try{
      args.attachments=[];
      for(const file of files){
        r.message="正在发送附件 "+(args.attachments.length+1)+" / "+files.length;
        if(version===guard)receipt();
        args.attachments.push(await upload(session,file,guard));
      }
      if(version!==guard)throw Error("会话已切换，消息未发送");
    }catch(e){
      r.message=failure(e)+" · 消息未发送";
      busy.delete(session);busy.delete(source.session);controls();return;
    }
  }
  try{
    if(guard!==version)return;
    const res=await rpc(op,args);record(r,res);
    if(linked&&res.state==="rejected")r.problem=r.message+" · 草稿已保留";
    if(linked&&["submitted","accepted","recorded"].includes(res.state)){
      if(guard===version){
        $("text").value="";select({...linked,title:source.title});resize();
      }
      if(drafts.get(source.session)===text)drafts.delete(source.session);
      sidebar?.load();
    }
    if(op!=="interrupt"&&!linked&&res.state!=="rejected"){
      if(version===guard&&files.length)resetFiles();
      if(current?.session===session&&args.reviewer)$("reviewer").value="";
      if(current?.session===session&&args.model===$("model").value){$("model").value="";$("model").onchange();}
      if(current?.session===session&&$("text").value===text){$("text").value="";resize();}
      if(drafts.get(session)===text)drafts.delete(session);
    }
  }catch(e){r.message=failure(e)+" · 请先核对";r.check=true;}
  finally{busy.delete(session);busy.delete(source.session);controls();refresh();}
}
$("send").onclick=()=>submit(snapshot?.active_turn&&has("steer")?"steer":"send");
$("stop").onclick=()=>submit("interrupt");
$("redirect").onclick=()=>{
  const turn=snapshot.active_turn,session=current.session;
  modal("打断并改方向",el("p","当前回复会被打断，并按输入框里的新指令继续。这会发起新的模型请求。"),button("提交新指令","primary wide",()=>{
    dismiss();if(snapshot?.active_turn===turn&&current?.session===session)submit("redirect");else banner(errors.STALE_TURN);
  }));
};

async function devices(show=false){
  try{
    const list=await rpc("devices");$("paired").textContent=list.length||"";
    if(!show)return;
    const lines=list.map(r=>{
      const row=el("div",null,"row");
      const info=el("div");info.append(el("b","手机 · "+r.peer.slice(0,8)),el("p",(r.session?"#"+short(r.session):"工作区")+" · "+(r.interrupt?"读写及中断":r.write?"可读写":"只读")),el("p",r.persistent?"持续授权 · 直到撤销":new Date(r.expires*1000).toLocaleString()+" 到期"));
      row.append(info,button("权限","quiet",()=>editScope(r)),button("撤销","border danger",async()=>{
        await rpc("revoke",{peer:r.peer});await devices(true);
      }));return row;
    });
    modal("已配对设备",...(lines.length?lines:[el("p","暂无已授权的设备。点击右上角的「配对手机」即可开始。")]));
  }catch(e){banner(failure(e));}
}
$("devices").onclick=()=>devices(true);
function confirmDevice(q,peer,code){
  const write=el("input"),interrupt=el("input"),workspace=check("workspace"),files=fileGrant(workspace),decide=check("decide");decide.disabled=true;
  write.type=interrupt.type="checkbox";interrupt.disabled=true;
  write.id="write";interrupt.id="canInterrupt";
  write.onchange=()=>{decide.disabled=interrupt.disabled=!write.checked;if(!write.checked)decide.checked=interrupt.checked=false;};
  const ttl=el("select");ttl.append(new Option("15 分钟","900"),new Option("1 小时","3600",true,true),new Option("8 小时","28800"),new Option("24 小时","86400"),new Option("直到手动撤销","persistent"));
  const warning=el("p","持续授权会在服务重启后保留，丢失手机请立即在「已配对设备」撤销。","problem");
  warning.hidden=true;ttl.id="duration";ttl.onchange=()=>warning.hidden=ttl.value!=="persistent";
  function item(name,field){const l=el("label",name,"row");l.append(field);return l;}
  const workspaceOnly=!q.session;
  const confirm=button("确认连接","primary wide",async()=>{
    if(workspaceOnly&&!workspace.checked)throw Error("BAD_GRANT");
    await rpc("pair_confirm",{token:q.token,session:q.session,peer,workspace:workspace.checked,files:files.checked,decide:decide.checked,write:write.checked,interrupt:interrupt.checked,persistent:ttl.value==="persistent",seconds:ttl.value==="persistent"?3600:Number(ttl.value)});
    ticket=null;devices();modal("手机已连接",el("p",workspace.checked?"已授权工作区和所有项目历史。":"此设备只能访问 "+q.label+"。你可以在「已配对设备」随时撤销。"),button("完成","primary wide",dismiss));
  });
  if(workspaceOnly){
    confirm.disabled=true;
    workspace.addEventListener("change",()=>confirm.disabled=!workspace.checked);
  }
  modal("确认是你的手机",el("p","核对手机上的六位数字。仅当两端一致时确认。"),
    el("div",code,"digits"),el("p",q.label),
    item("允许发送消息",write),item("允许停止或改方向",interrupt),item(workspaceOnly?"授权工作区和所有项目历史（必选）":"工作区和所有项目历史",workspace),item("允许查看当前项目文件",files),item("允许审批和回答问题",decide),item("授权时长",ttl),warning,
    el("p","默认只读。发送可调用本机工具。开启工作区后可读原始工具记录，写权限也将用于当前项目的全部会话、创建和设置。"),
    confirm);
}
$("pair").onclick=async()=>{
  const session=current&&!["offline","history"].includes(current.state)?current.session:undefined;
  const label=session?names[current.engine]+" · #"+short(session)+(current.external?" · "+current.project:""):"工作区 · "+about.project+" · 所有项目历史";
  const loading=el("p","正在生成一次性二维码…");
  modal("配对手机",loading);
  let q;
  try{
    q={...await rpc("pair_start",session?{session}:{workspace:true}),session,label};
    if(!loading.isConnected||!$("modal").open){rpc("pair_cancel",{token:q.token}).catch(()=>{});return;}
    ticket=q;
    const canvas=el("canvas"),n=q.size+8;
    canvas.width=canvas.height=n*5;
    const ctx=canvas.getContext("2d");ctx.fillStyle="#fff";ctx.fillRect(0,0,n*5,n*5);ctx.fillStyle="#151a31";
    for(let i=0;i<q.bits.length;i++)if(q.bits[i]==="1")ctx.fillRect((i%q.size+4)*5,(Math.floor(i/q.size)+4)*5,5,5);
    const info=el("p",null,"center");
    const copy=button("复制配对信息","quiet wide",async()=>{await navigator.clipboard.writeText(json(q.ticket));copy.textContent="已复制，请勿转发";});
    canvas.style.width="min(100%,"+n*Math.max(3,Math.floor(334/n))+"px)";
    modal("配对手机",el("p",label+" · "+(about.network==="forward"?"自有服务器转发 · 可跨网络":q.ticket.relay?"允许公共中继":"直连 · 请连接同一局域网")),
      canvas,el("p","用手机 Agent Bridge 的「扫码配对」扫描。识别失败时可粘贴下方配对信息。","center"),info,copy);
    const end=Date.now()+q.ttl*1000;
    while(ticket===q){
      const sec=Math.ceil((end-Date.now())/1000);
      if(sec<=0)throw Error("EXPIRED");
      info.textContent="等待扫码 · "+sec+" 秒后过期";
      const result=await rpc("pair_check",{token:q.token});
      if(ticket!==q)return;
      if(result.peer){confirmDevice(q,result.peer,result.code);return;}
      await delay(800);
    }
  }catch(e){if($("modal").open&&(!q||ticket===q))$("dialogError").textContent=failure(e);}
};
function landing(error=""){
  if(mobile)phone.cancel();
  ++version;++cycle;++pairGeneration;
  if($("modal").open)dismiss();
  noticeSession=null;bindDevice(null);current=null;online=false;snapshot=null;roster=[];lastList="";
  document.title="Agent Bridge";catalog=null;previous=null;decisions([]);$("dialogBody").replaceChildren();$("archiveBar").replaceChildren();
  streamReady=false;resetFiles();renderFlow([]);drafts.clear();previews.clear();attempts.clear();
  $("text").value="";$("messages").replaceChildren();$("roster").replaceChildren();
  $("shell").hidden=true;$("welcome").hidden=false;$("digits").hidden=true;
  $("welcomeTitle").textContent="连接你的电脑";
  $("welcomeText").textContent="在电脑上点击「配对手机」，扫描二维码。没有运行中的会话也可以配对工作区。";
  $("scan").hidden=false;$("paste").textContent="粘贴配对信息";$("welcomeError").textContent=error;
}
let noticeSession;
window.bridgeNotice=async()=>{
  if(!window.BridgeNative||!target)return;
  try{
    const id=cycle,session=await native({action:"noticeTarget"});
    if(id===cycle&&session){noticeSession=session;refresh();}
  }catch{/* Older shells do not have a notice inbox. */}
};
function enter(){
  $("welcome").hidden=true;$("shell").hidden=false;
  $("create").hidden=mobile;$("disconnect").hidden=!mobile;$("pair").hidden=mobile;
  if(!mobile){
    sidebar=historyPanel($("filter"));$("recent").replaceChildren(sidebar.root);sidebar.load();
  }
  refresh();loadCatalog().catch(()=>{});window.bridgeNotice();
}
async function connect(raw){
  const seq=++pairGeneration;
  try{
    let data;try{data=JSON.parse(raw);}catch{throw Error("BAD_TICKET");}
    if(!data?.to?.id||data.v!==1||!/^[0-9a-f]{32}$/.test(data.token)||typeof data.relay!=="boolean")throw Error("BAD_TICKET");
    const {to,v,token,relay}=data;
    bindDevice({to,v,relay});
    $("scan").hidden=true;$("welcomeError").textContent="";$("welcomeTitle").textContent="正在连接…";
    $("paste").textContent="取消配对";
    const {code}=await rpc("pair_claim",{token});
    if(seq!==pairGeneration)return;
    $("welcomeTitle").textContent="在电脑上确认";
    $("welcomeText").textContent="请核对两边的数字，并在电脑上选择权限。";
    $("digits").textContent=code;$("digits").hidden=false;
    const deadline=Date.now()+125000;
    while(seq===pairGeneration){
      if(Date.now()>deadline)throw Error("EXPIRED");
      await delay(900);if(seq!==pairGeneration)return;
      const result=await rpc("pair_poll",{token});
      if(seq!==pairGeneration)return;
      if(result.approved){
        await native({action:"save",target});
        if(seq===pairGeneration)enter();return;
      }
    }
  }catch(e){if(seq===pairGeneration)landing(failure(e));}
}
$("scan").onclick=async()=>{
  try{await connect(await native({action:"scan"}));}
  catch(e){$("welcomeError").textContent=failure(e);}
};
$("paste").onclick=()=>{
  if($("scan").hidden){landing();return;}
  const area=el("textarea");area.placeholder="粘贴电脑端复制的配对信息";
  modal("手动配对",el("p","仅使用自己电脑生成的内容，配对信息两分钟内有效。"),area,button("连接","primary wide",()=>{const text=area.value.trim();dismiss();connect(text);}));
};
$("disconnect").onclick=async()=>{
  const options=[button("检查更新","border wide",phone.updates)];
  if(window.BridgeNative){
    try{
      const id=cycle,enabled=await native({action:"notifications"});
      if(id!==cycle||!target)return;
      options.push(button(enabled?"停止后台提醒":"开启后台审批提醒","border wide",async()=>{
        if(!enabled)await rpc("alerts");
        await native({action:"notifications",enabled:!enabled});
        dismiss();
      }),el("p","需电脑授予审批权限。已有 Codex 终端还需开启「接收审批与提问」。运行时会显示常驻通知，系统省电或退出应用可能中断提醒。"));
    }catch{/* A previous app version can still disconnect. */}
  }
  if(!target)return;
  modal("设置",el("p","主机 "+target.to.id.slice(0,12)+" · "+(target.relay?"允许中继":"直连")),
  ...options,el("p","断开后手机将忘记这台电脑。要撤销授权，请到电脑的「已配对设备」操作。"),
  button("断开并忘记","border danger wide",async()=>{await native({action:"forget"});landing();native({action:"disconnect"}).catch(()=>{});}));
};
async function boot(){
  if(mobile){
    landing();
    try{const saved=await native({action:"load"});if(saved?.to?.id){bindDevice(saved);enter();}}
    catch(e){$("welcomeError").textContent=failure(e);}
  }else{
    $("shell").hidden=false;
    try{
      about=await rpc("about");$("project").textContent=about.project;
      $("mode").textContent=({direct:"局域网直连",forward:"自有服务器转发",relay:"跨网模式 · 允许中继",off:"仅本机"})[about.network];
      devices();enter();
    }catch(e){banner(failure(e));}
  }
  setInterval(()=>{if(!document.hidden&&!$("shell").hidden)refresh();},3500);
  document.addEventListener("visibilitychange",()=>{if(!document.hidden&&!$("shell").hidden)refresh();});
}

// Workspace actions are discovered on the host. Never infer grants from a saved device.
async function loadCatalog(){
  const id=cycle, data=await rpc("catalog");
  if(id!==cycle)throw Error("DENIED");
  catalog=data;
  if(current?.state==="history"&&snapshot)historyOptions(current,snapshot);
  controls();
  $("create").hidden=!(data.workspace&&data.write);
  $("showSessions").hidden=!!current||(!mobile&&innerWidth>760)||!data.workspace;
  if(mobile&&!current&&data.workspace){$("emptyTitle").textContent="继续对话";$("emptyBody").textContent="选择历史会话，或在当前项目新建任务。";}
  return data;
}
function check(id, enabled=false){
  const node=el("input");node.type="checkbox";node.id=id;node.checked=enabled;return node;
}
function field(label,control){
  const row=el("label",label,"row");row.append(control);return row;
}
function fileGrant(space,enabled=false){
  const files=check("fileGrant",space.checked&&enabled);
  files.disabled=!space.checked;
  space.onchange=()=>{files.disabled=!space.checked;if(!space.checked)files.checked=false;};
  return files;
}
function editScope(r){
  const space=check("scopeWorkspace",r.workspace),files=fileGrant(space,r.files), decide=check("scopeDecide",r.decide);
  decide.disabled=!r.write;space.disabled=!r.session;
  modal("设备权限",el("p","手机 · "+r.peer.slice(0,8)),
    field("工作区和所有项目历史",space),field("允许查看当前项目文件",files),
    el("p","可读本机所有项目的历史和原始工具记录，可能包含敏感数据。可写设备还可以在当前项目创建任务、操作其他会话和修改默认设置。"),
    field("允许审批和回答问题",decide),el("p",r.write?"仅能处理授权范围内仍在等待的请求。":"只读设备无法审批。重新配对可授予写权限。"),
    button("保存权限","primary wide",async()=>{
      await rpc("scope",{peer:r.peer,workspace:space.checked,files:files.checked,decide:decide.checked});
      await devices(true);
    }));
}
function efforts(select,options,model,preferred=""){
  const row=options.find(o=>o.id===model),values=row?.efforts||[];
  const label=row?.default_effort?"默认 "+row.default_effort:"默认强度";
  select.replaceChildren(new Option(label,""),...values.map(v=>new Option(v,v)));
  if(values.includes(preferred))select.value=preferred;
  select.disabled=values.length===0;
}
async function taskDialog(settings=false,source=null){
  const top=el("p","正在读取电脑上的引擎选项…");
  modal(settings?"默认设置":source?"从历史新建分支":"新建任务",top);
  try{
    const data=await loadCatalog();
    if(!top.isConnected||!$("modal").open)return;
    if(!data.workspace||!data.write)throw Error("DENIED");
    const options=data.harnesses, defaults=data.defaults;
    const h=el("select"),m=el("select"),e=el("select"),section=el("details",null,"taskOptions"),title=el("summary");
    h.id="harness";m.id="taskModel";e.id="taskEffort";section.open=settings;
    for(const key of Object.keys(names))if(options[key])h.add(new Option(names[key],key));
    h.value=source?.engine||defaults.harness;h.disabled=!!source;
    const trigger=el("button",null,"taskPicker");trigger.id="taskPicker";
    m.hidden=e.hidden=true;
    const summary=()=>{
      title.textContent=[names[h.value],m.value||"默认模型",pickers.strength(e.value)].filter(Boolean).join("  ·  ");
      trigger.disabled=m.disabled;
      pickers.label(trigger,options[h.value]||[],m,e);
    };
    trigger.onclick=()=>{
      const key=h.value;
      pickers.models(trigger,options[key],m,e,null,summary,()=>h.value===key&&$("modal").open&&section.open);
    };
    const setModels=()=>{
      const rows=options[h.value], saved=defaults.harness===h.value;
      m.replaceChildren(new Option("使用引擎默认值",""),...rows.map(x=>new Option(x.id,x.id)));
      m.disabled=!rows.length;
      if(saved&&rows.some(x=>x.id===defaults.model))m.value=defaults.model;
      efforts(e,rows,m.value,saved?defaults.effort:"");summary();
      top.textContent=source?source.title:h.value==="antigravity"&&!rows.length?"首次连接后可从会话中选择模型。":data.project;
    };
    h.onchange=setModels;m.onchange=()=>{efforts(e,options[h.value],m.value);summary();};e.onchange=summary;setModels();
    section.append(title,field("引擎",h),field("模型与强度",trigger),m,e);
    const prompt=el("textarea");prompt.placeholder="想让它完成什么？也可以稍后输入";prompt.id="prompt";prompt.maxLength=32000;
    const go=button(settings?"保存默认设置":"创建任务","primary wide",async()=>{
      const spec={harness:h.value,model:m.value,effort:e.value},text=prompt.value.trim();
      if(settings){await rpc("configure",spec);dismiss();return;}
      if(new TextEncoder().encode(text).length>32768)throw Error("BAD_INPUT");
      const row=await rpc("create",{id:nonce(),...spec,fork:source?.session});
      if(!row.session)throw Error(row.detail||row.state);
      if(!go.isConnected||!$("modal").open){await refresh();return;}
      dismiss();select(row);
      if(text){
        $("text").value=text;
        // Use the normal send path with its own command ID and draft recovery.
        const view=await rpc("history",{session:row.session});
        if(current?.session===row.session){
          snapshot=view;draw(view);controls();await submit("send");
        }
      }
      await refresh();
    });
    go.id="startTask";
    $("dialogBody").replaceChildren(top,...(settings?[]:[prompt]),section,go);
    if(!settings)prompt.focus();
  }catch(err){$("dialogError").textContent=failure(err);}
}
async function workspaceMenu(){
  const top=el("p","正在读取工作区…");modal("会话与历史",top);
  try{
    const data=await loadCatalog();
    if(!top.isConnected)return;
    const buttons=[];
    if(data.workspace){
      top.textContent=data.project;
      if(data.write)buttons.push(button("新建任务","primary wide",()=>taskDialog()));
      if(projectFiles())buttons.push(button("浏览项目文件","border wide",()=>browse()));

      if(data.write)buttons.push(button("默认设置","quiet wide",()=>taskDialog(true)));
    }else top.textContent="仅限已配对会话。可在电脑的「已配对设备」中开启工作区。";
    $("dialogBody").replaceChildren(top,...buttons,el("p","运行中 · "+roster.length),
      ...roster.map(r=>button((r.pending_count?"待处理 · ":"")+names[r.engine]+" · "+(previews.get(r.session)||short(r.session)),"entry",()=>{dismiss();select(r);})));
    if(data.workspace){
      const panel=historyPanel();$("dialogBody").append(panel.root);await panel.load();
    }
  }catch(err){top.textContent=failure(err);}
}
// One account index for the desktop rail and the phone drawer. Server sorts before pagination.
function historyPanel(search){
  const compact=!!search, root=el("section",null,"historyPanel"),filters=el("div",null,"historyFilters");
  const q=search||el("input"),project=el("select"),sort=el("select"),list=el("div",null,"results");
  const count=el("span","…"),caption=el("div","历史会话","caption");
  caption.append(count);
  if(!compact){
    q.type="search";q.placeholder="搜索会话或项目";q.maxLength=256;
    q.setAttribute("aria-label","搜索历史");root.append(q);
  }
  project.id=compact?"sideProject":"projectFilter";sort.id=compact?"sideOrder":"historyOrder";
  project.setAttribute("aria-label","按项目筛选");sort.setAttribute("aria-label","会话排序");
  project.add(new Option("所有项目",""));
  for(const [value,name] of [["recent","最近更新"],["oldest","最早更新"],["title","标题"],["project","项目"]])sort.add(new Option(name,value));
  filters.append(project,sort);root.append(caption,filters,list);
  let seq=0,timer,rows=[],next=null;
  const highlight=()=>{
    for(const b of list.querySelectorAll(".log"))b.classList.toggle("selected",b.dataset.session===current?.session);
  };
  function group(r){
    if(sort.value==="project")return r.project;
    if(sort.value==="title")return "";
    const now=new Date(),then=new Date(r.updated);
    const days=(Date.UTC(now.getFullYear(),now.getMonth(),now.getDate())-Date.UTC(then.getFullYear(),then.getMonth(),then.getDate()))/86400000;
    return days<=0?"今天":days===1?"昨天":days<7?"过去 7 天":days<30?"过去 30 天":then.getFullYear()+" 年 "+(then.getMonth()+1)+" 月";
  }
  function drawRows(){
    const nodes=[],live=new Map(roster.filter(r=>r.thread_ref).map(r=>[r.thread_ref,r]));
    for(const row of rows){
      const item=live.get(row.thread_ref);
      if(item&&!previews.has(item.session))previews.set(item.session,row.title);
    }
    if(compact)renderList();
    let previous="";
    for(const r of rows){
      if(compact&&r.session!==current?.session&&live.has(r.thread_ref)&&!q.value&&!project.value)continue;
      const label=group(r);
      if(label&&label!==previous)nodes.push(el("div",label,"period"));
      previous=label;
      const open=button("","entry log",()=>archive(r)),body=el("div");
      open.dataset.session=r.session;open.title=r.title+" · "+r.project;
      const folder=r.project.split("/").filter(Boolean).pop()||r.project;
      body.append(el("b",r.title),el("small",folder+" · "+new Date(r.updated).toLocaleDateString("zh-CN",{month:"short",day:"numeric"})));
      open.append(badge(r.engine),body);nodes.push(open);
    }
    if(next!=null)nodes.push(button("加载更多","more quiet wide",()=>load(next)));
    if(!nodes.length)nodes.push(el("p",rows.length?"已在运行中显示":q.value||project.value?"没有匹配的会话":"尚无历史会话"));
    list.replaceChildren(...nodes);highlight();
  }
  async function load(offset=0){
    const generation=++seq;
    if(!rows.length)list.replaceChildren(el("p","正在读取历史…"));
    try{
      const page=await rpc("library",{project:project.value,query:q.value.trim(),sort:sort.value,offset});
      if(seq!==generation||!root.isConnected)return;
      if(!offset){
        const value=project.value;
        project.replaceChildren(new Option("所有项目",""),...page.projects.map(path=>new Option(path,path)));
        project.value=value;
      }
      rows=offset?rows.concat(page.items):page.items;next=page.next;
      count.textContent=page.total;drawRows();
    }catch(err){
      if(seq!==generation||!root.isConnected)return;
      count.textContent="";list.replaceChildren(el("p",failure(err)),button("重试","quiet",()=>load()));
    }
  }
  function searchChanged(){
    seq++;clearTimeout(timer);timer=setTimeout(()=>load(),220);
  }
  if(!compact)q.oninput=searchChanged;
  sort.onchange=project.onchange=()=>{clearTimeout(timer);load();};
  return {root,load,highlight,search:searchChanged,redraw:drawRows};
}
function library(){
  const panel=historyPanel();modal("会话",panel.root);return panel.load();
}
function resumeIssue(row,page){
  if(!page)return "正在检查原会话…";
  if(page.resume_error==="NO_HISTORY")return "找不到原会话，请刷新列表。";
  if(page.resume_error)return errors[page.resume_error]||"无法读取原会话，请重试。";
  if(!row.can_resume)return "没有可用的原会话标识，只能查看。";
  if(mobile&&!catalog?.write)return "当前设备仅可查看，请在电脑上授予发送权限。";
  if(mobile&&!row.same_project)return "此任务属于其他项目。请先在电脑继续原任务，再单独配对该会话。";
  const live=roster.find(item=>row.thread_ref&&item.thread_ref===row.thread_ref);
  if(live?.state==="active"&&!live.actions.includes("send_peer"))return "原会话正在运行，请等待本轮结束或在运行中列表追加指令。";
  if(live&&!live.actions.some(a=>["send","send_peer","steer"].includes(a)))return "当前终端仅支持读取。";
  return "";
}
let reading=0;
async function archive(row,before){
  if(current?.state!=="history")previous=current?.session;
  if($("modal").open)dismiss();
  select({...row,actions:["transcript"]});
  const generation=++reading,id=version;
  let page;
  try{page=await rpc("transcript",{session:row.session,before});}
  catch(err){
    if(mobile&&err.message==="DENIED"){if(id===version){dismiss();select(null);refresh();}return;}
    page={events:[],resume_error:err.message||"UNAVAILABLE"};
  }
  if(id!==version||generation!==reading)return;
  snapshot={...page,pageEnd:before};
  historyOptions(row,page);
  $("archiveBar").hidden=false;
  const back=button("返回会话","quiet",()=>select(roster.find(r=>r.session===previous)||roster[0]||null));
  const location=button(row.project,"quiet logProject",()=>modal("原工作目录",el("p",row.project)));
  location.title=row.project;
  const actions=[location,back];
  if(before!=null)actions.push(button("最新","quiet",()=>archive(row)));
  if(row.can_fork&&catalog?.write&&!page.resume_error)actions.push(button("新建分支","quiet",()=>taskDialog(false,row)));
  $("archiveBar").replaceChildren(...actions);draw(snapshot);resize();end();
}
function historyOptions(row,page){
  const caps=["transcript"];
  if(!resumeIssue(row,page)&&row.engine==="codex"){
    caps.push("upload");
    if(!mobile||catalog?.decide)caps.push("reviewer");
  }
  current.actions=caps;
  const opts=catalog?.harnesses?.[row.engine]||[];
  const matching=roster.find(r=>r.thread_ref&&r.thread_ref===row.thread_ref);
  if(!resumeIssue(row,page)&&opts.length&&(!matching||matching.actions.includes("send_with_model"))){
    current.actions.push("send_with_model");
    if(modelOptions===opts||json(modelOptions)===json(opts))return;
    modelOptions=opts;
    $("model").replaceChildren(new Option("",""),...opts.map(m=>new Option(m.id,m.id)));
  }
}
// Keep original records on the host. Expanded cards request pages lazily.
function toolGroup(group,expanded){
  if(mobile&&group.length<=3){
    const stack=el("div",null,"activityLog");stack.append(...group.map(phone.tool));return stack;
  }
  if(group.length===1)return toolCard(group[0],expanded.has(group[0].id));
  const list=el("details",null,"steps"),title=el("summary");
  list.dataset.id="steps-"+group[0].id;list.open=expanded.has(list.dataset.id);
  const running=group.find(e=>e.status==="running");
  const failed=group.filter(e=>["failed","denied"].includes(e.status)).length;
  title.append(el("span",running?"正在使用 "+(running.name||"工具"):"使用了 "+group.length+" 个工具步骤"));
  if(failed)title.append(el("small",failed+" 步未成功","failed"));
  list.append(title,...group.map(e=>toolCard(e,expanded.has(e.id))));
  return list;
}
function toolCard(event,open){
  if(mobile)return phone.tool(event);
  const box=el("details",null,"record"),bar=el("summary",null,"tool");
  box.dataset.id=event.id||"";box.open=open;
  bar.append(icon("tool"),el("span",event.name||"工具调用"),el("small",({running:"执行中",done:"已完成",failed:"失败",denied:"已拒绝"})[event.status]||"未知",event.status));
  box.append(bar);
  for(const [key,label] of [["input","输入"],["output","输出"],["meta","执行信息"]]){
    if(event[key])box.append(el("small",label),el("pre",event[key]));
  }
  if(event.truncated)box.append(el("small","长内容已折叠。可查看完整记录。"));
  if(event.record){
    const session=current.session,before=snapshot.pageEnd;
    box.append(button("查看完整记录","quiet",()=>toolRecord(session,before,event.id,false)));
  }else box.append(el("small","没有可查看的详情。手机可在电脑端申请工作区权限。"));
  return box;
}
async function toolRecord(session,before,call,raw){
  const content=el("pre","", "source"),actions=el("div",null,"recordActions");
  const binding=version;
  let offset=0,revision;
  const more=button("加载更多","border",load);
  async function load(){
    if(binding!==version||session!==current?.session)throw Error("STALE_BINDING");
    const page=await rpc("tool_detail",{session,before,call,offset,raw});
    if(binding!==version||!content.isConnected||!$("modal").open)return;
    if(revision&&revision!==page.revision)throw Error("工具仍在更新，请重新打开记录");
    revision=page.revision;offset=page.next;content.append(page.text);more.hidden=offset==null;
  }
  const toggle=button(raw?"返回脱敏视图":"查看原始数据","quiet",()=>{
    if(raw)return toolRecord(session,before,call,false);
    modal("确认查看原始数据",el("p","可能含密钥、文件内容和个人信息。请确认周围环境安全。"),button("仅本次查看","primary wide",()=>toolRecord(session,before,call,true)));
  });
  more.hidden=true;actions.append(more,toggle);
  modal(raw?"原始工具记录":"工具记录",el("p",raw?"完整引擎数据":"已遮挡部分敏感字段。命令输出仍可能包含隐私。"),content,actions);
  await load();
}
function decisions(items){
  const panel=$("decisions"),key=json(items.map(q=>q.request));
  if(key===decisionKey)return;
  decisionKey=key;panel.hidden=!items.length;panel.replaceChildren();
  for(const q of items){
    const session=current.session,body=el("section",null,"decision"),answers=[];
    body.append(el("b",q.title));
    const question=q.kind==="question";
    if(question){
      for(const item of q.questions){
        const input=el("input");input.placeholder="输入回答";input.maxLength=4096;
        body.append(el("p",item.question));
        const picked=new Set();
        for(const opt of item.options||[]){
          const choice=button(opt.label,"border choice",()=>{
            if(!item.multiSelect)picked.clear();
            if(picked.has(opt.label))picked.delete(opt.label);else picked.add(opt.label);
            input.value=[...picked].join(", ");input.focus();
          });
          choice.title=opt.description||"";body.append(choice);
          if(opt.description)body.append(el("small",opt.description));
        }
        answers.push(input);body.append(input);
      }
    }else{
      if(q.reason)body.append(el("p",q.reason));
      const details={...q};for(const k of ["request","kind","title","reason"])delete details[k];
      body.append(el("pre",JSON.stringify(details,null,2)));
      const related=q.item?snapshot?.events.find(e=>e.kind==="tool"&&e.id===q.item):null;
      if(related)body.append(toolCard(related,true));
    }
    const alert=el("div","","problem");
    const reply=async decision=>{
      if(current?.session!==session||!body.isConnected)return;
      const fields=body.querySelectorAll("button,input");
      fields.forEach(f=>f.disabled=true);
      try{
        const res=await rpc("resolve",{session,request:q.request,decision,id:nonce(),answers:decision==="answer"?answers.map(a=>a.value):[]});
        if(res.state!=="submitted")throw Error(res.detail||res.state);
        alert.textContent="已提交，等待引擎确认";
      }catch(err){
        alert.textContent=failure(err);
        if(["BAD_DECISION","BAD_INPUT"].includes(err.message))fields.forEach(f=>f.disabled=false);
      }
    };
    const bar=el("div",null,"row");
    bar.append(button(question?"跳过":"拒绝","border danger",()=>reply("deny")),button(question?"提交回答":"允许本次","primary",()=>reply(question?"answer":"approve")));
    body.append(bar,alert);panel.append(body);
  }
}
function commandMenu(chosen,arg=""){
  const row=current, session=row.session;
  const commands={observe:["接收审批与提问","持续接收，直到停止订阅、原连接关闭或授权失效。仅转发引擎交给此连接的请求，电脑仍可回答。"],
    detach:["停止接收审批","断开此终端的审批订阅，保留原会话。"],
    compact:["压缩上下文","让 Codex 压缩当前对话上下文。"],
    review:["审查本地修改","检查未提交的变更。这会发起一次模型请求。"],
    rename:["重命名会话","输入新的会话名称。"]};
  if(has(chosen)&&Object.prototype.hasOwnProperty.call(commands,chosen)){
    const [name,hint]=commands[chosen], input=el("input");input.value=arg;input.maxLength=500;input.className="rename";
    modal(name,el("p",hint),...(chosen==="rename"?[input]:[]),button("确认","primary wide",async()=>{
      const res=await rpc("control",{session,id:nonce(),command:chosen,argument:chosen==="rename"?input.value.trim():undefined});
      if(!["accepted","submitted"].includes(res.state))throw Error(res.detail||res.state);
      dismiss();if(current?.session===session&&$("text").value.startsWith("/"+chosen))$("text").value="";
      await refresh();
    }));
    return;
  }
  const status=[names[row.engine],has("receiving")?"正在接收审批 · 由发起端管理":"",sessionSettings().modelText||"模型未确认",sessionSettings().reviewText,sessionSettings().permission,snapshot?.stop_reason].filter(Boolean);
  const buttons=Object.keys(commands).filter(has).map(k=>button(commands[k][0]+"  ·  /"+k,"border wide",()=>commandMenu(k)));
  if(!mobile&&/^(task|agy)-/.test(session)&&row.state!=="active")buttons.push(button("关闭受管会话","quiet wide",async()=>{
    await rpc("close",{session});dismiss();await refresh();
  }));
  modal("会话操作",el("p",status.join(" · ")),...(snapshot?.usage?[el("details",null,"usage")]:[]),...buttons,
    el("p",row.engine==="claude"&&session.startsWith("claude-")?"当前终端通过协作收件箱接收消息。请在原终端处理审批和提问。":"可使用 /status、/model、/new 和 /history。可用操作随引擎和当前状态变化。"));
  const usage=$("dialogBody").querySelector(".usage");
  if(usage)usage.append(el("summary","用量"),el("pre",JSON.stringify(snapshot.usage,null,2)));
}
pickers.init();
if(mobile)phone.init();
boot();
