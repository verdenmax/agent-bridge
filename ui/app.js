"use strict";
const $ = id => document.getElementById(id);
function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
const paths = {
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
const errors={DENIED:"没有权限，或电脑已撤销授权",OFFLINE:"暂时连不上电脑",STALE_BINDING:"原会话已结束，请重新选择",EXPIRED:"二维码已失效，请在电脑上重新生成",CLAIMED:"二维码已被使用，请重新生成",BAD_TICKET:"无法识别配对信息",MISMATCH:"设备或会话不匹配",BAD_FRAME:"内容过长或格式无效",BAD_INPUT:"请检查消息长度与内容",BUSY:"当前会话正在处理请求",STALE_TURN:"这一轮已结束，请检查最新状态",NOT_FOUND:"未查到该命令，请先核对原终端",READ_ONLY:"当前仅允许查看",NETWORK_DISABLED:"请用 --network direct 或 relay 启动服务",AUTH_REQUIRED:"请先在电脑上登录 Antigravity",NO_HISTORY:"正在等待第一条消息",CAMERA:"无法访问相机，请检查权限",CANCELLED:"已取消扫码",PEER_REFUSED:"Claude Code 拒绝接收协作消息"};
const failure = e => errors[e.message] || e.message || "操作失败";
const delay = ms=>new Promise(resolve=>setTimeout(resolve,ms));
const short = s=>s.slice(s.indexOf("-")+1,s.indexOf("-")+9);
const has=action=>current?.actions.includes(action);
const json = value=>JSON.stringify(value);
function native(req){
  return new Promise((resolve,reject)=>{
    const id=++sequence;
    const timer=setTimeout(()=>{pending.delete(id);reject(Error("OFFLINE"));},req.action==="scan"?120000:39000);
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
async function rpc(op,args={}) {
  const body={op,...args};
  if(mobile) return native({action:"rpc",target,body});
  const res=await fetch("/rpc",{method:"POST",headers:{"X-Bridge":auth||"","Content-Type":"application/json"},body:json(body)});
  if(!res.ok) throw Error("请重新打开电脑终端打印的控制台链接");
  const data=await res.json();
  if(!data.ok) throw Error(data.error);
  return data.data;
}
function badge(engine){
  const n=el("i",null,"badge "+engine);n.append(icon(engine));return n;
}
function button(label,cls,fn){
  const b=el("button",label,cls);
  b.onclick=async()=>{b.disabled=true;try{await fn();}catch(e){$("dialogError").textContent=failure(e);}finally{b.disabled=false;}};
  return b;
}
function banner(message){
  $("banner").textContent=message;$("banner").hidden=!message;
}
function modal(title,...children) {
  $("dialogTitle").textContent=title;$("dialogError").textContent="";
  $("dialogBody").replaceChildren(...children);$("modal").showModal();
}
function dismiss(){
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
function renderList(){
  $("count").textContent=roster.length;
  const term=$("filter").value.trim().toLowerCase();
  const items=[];
  for (const r of roster) {
    const title=names[r.engine]||r.engine, desc=previews.get(r.session)||"#"+short(r.session);
    if(![title,r.session,desc].join(" ").toLowerCase().includes(term))continue;
    const b=el("button",null,"entry"+(r.session===current?.session?" selected":""));
    const d=el("div");d.append(el("b",title),el("small",desc));
    b.append(badge(r.engine),d,el("i",null,"dot "+(r.state==="offline"?"off":/active|busy/.test(r.state)?"busy":"")));
    b.title="#"+short(r.session)+" · "+desc;
    b.onclick=()=>select(r);items.push(b);
  }
  $("roster").replaceChildren(...(items.length?items:[el("p",term?"没有匹配的会话":"还没有运行中的会话")]));
}
function header(){
  $("heading").replaceChildren();
  if(!current){$("heading").textContent="工作区";return;}
  const d=el("div");d.append(el("b",names[current.engine]),el("small","#"+short(current.session)));
  $("heading").append(badge(current.engine),d);
}
function draw(view){
  const events=view.events;
  const pane=$("scroll"), bottom=nearEnd();
  const out=[el("div",view.partial?"仅显示最近的部分记录":"当前会话","cut")];
  const first=events.find(e=>e.role==="user"||e.role==="peer");
  if(first && !previews.has(current.session)){
    previews.set(current.session,first.text.trim().slice(0,44));renderList();
  }
  if(!events.length)out.push(el("p","会话已连接，等待第一条消息。","center"));
  for(const e of events) {
    if(e.kind==="tool"){
      const tool=el("div",null,"tool");
      tool.append(icon("tool"),el("span",e.name||"工具调用"),el("small",({running:"执行中",done:"已完成",failed:"失败",denied:"已拒绝"})[e.status]||"未知",e.status));
      out.push(tool);continue;
    }
    const agent=e.role==="assistant", row=el("section",null,agent?"msg":"msg me");
    if(agent)row.append(badge(current.engine));
    const wrap=el("div",null,"copy");
    const label=agent?names[current.engine]:e.role==="peer"?"协作消息":"用户";
    const bubble=el("div",null,"bubble");
    // Treat every agent, tool and user string as text. No raw HTML or clickable links.
    (e.text||"").split("```").forEach((part,i)=>{
      if(i%2) bubble.append(el("pre",part.trim()));
      else part.split("`").forEach((s,j)=>bubble.append(j%2?el("code",s):s));
    });
    if(e.truncated)bubble.append(el("small"," … 已截断"));
    wrap.append(el("div",label,"who"),bubble);row.append(wrap);out.push(row);
  }
  $("messages").replaceChildren(...out);
  if(bottom)end();
  else $("latest").hidden=false;
}
function nearEnd(){const s=$("scroll");return s.scrollHeight-s.scrollTop-s.clientHeight<85;}
function end(){$("scroll").scrollTop=$("scroll").scrollHeight;$("latest").hidden=true;}
$("latest").onclick=end;
$("scroll").onscroll=()=>{$("latest").hidden=nearEnd();};
function controls(){
  $("pair").disabled=!current||!online||about?.network==="off"||current.state==="offline";
  if(!current){status(online?"已连接":"离线",online?"":"off");return;}
  const active=!!snapshot?.active_turn;
  const ready=online&&!!snapshot&&current.state!=="offline";
  const lock=busy.has(current.session);
  const sendable=has("send")||has("send_peer")||(active&&has("steer"));
  status(!ready?(online?"同步中":"离线"):active?"处理中":"已连接",!ready?"off":active?"busy":"");
  $("text").disabled=!ready||!sendable;
  $("text").placeholder=!ready?"等待连接…":!sendable?(active?"当前轮次正在运行":"此会话为只读"):active&&has("steer")?"追加到当前轮次…":has("send_peer")?"发送协作消息…":"发送消息…";
  $("send").disabled=!ready||lock||!sendable||!$("text").value.trim();
  $("redirect").hidden=!(active&&has("redirect"));$("redirect").disabled=$("send").disabled;
  $("stop").hidden=!(active&&has("interrupt"));$("stop").disabled=lock||!ready;
  $("modelWrap").hidden=!has("send_with_model")||active||$("model").options.length<2;
  $("hint").textContent=has("send_peer")?(active?"发送将排队":"协作消息"):(active&&has("steer")?"追加指令":snapshot?.last_model||"");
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
  const id=++version;
  if(current)drafts.set(current.session,$("text").value);
  current=row;snapshot=null;
  $("text").value=drafts.get(row?.session)||"";
  $("messages").replaceChildren();$("latest").hidden=true;$("model").replaceChildren(new Option("默认模型",""));
  $("footer").hidden=$("scroll").hidden=!row;
  $("empty").hidden=!!row;
  $("emptyTitle").textContent=mobile?"会话已结束":"等待会话接入";
  $("emptyBody").textContent=mobile?"回到电脑重新选择一个会话，生成新的配对码。":"在当前项目中启动 Codex 或 Claude Code，正在运行的会话会自动出现在这里。";
  banner("");header();renderList();controls();
  if(row){watch(row.session,id);models(row.session,id);}
}
async function models(session,id){
  if(!has("models"))return;
  try{
    const list=await rpc("models",{session});
    if(id!==version)return;
    const options=list.models.map(m=>new Option(m,m));
    $("model").replaceChildren(new Option(list.current?"当前 · "+(snapshot?.current_model||list.current):"默认模型",""),...options);
    controls();
  }catch{/* The engine may not expose a catalog while busy. */}
}
async function watch(session,id){
  let since,backoff=900;
  while(id===version){
    if(document.hidden){await delay(1000);continue;}
    try{
      const data=await rpc("watch",{session,since});
      if(id!==version)return;
      if(data.snapshot){
        const changed=!!snapshot?.active_turn!==!!data.snapshot.active_turn;
        snapshot=data.snapshot;since=data.cursor;
        if(snapshot.current_model&&$("model").options.length)$("model").options[0].text="当前 · "+snapshot.current_model;
        draw(snapshot);
        if(changed)refresh();
      }
      online=true;backoff=900;banner("");controls();
      await delay(data.snapshot?280:100);
    }catch(e){
      if(id!==version)return;
      if(mobile&&e.message==="DENIED")return landing("当前授权已失效，请重新配对。");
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
    const next=list.find(r=>r.session===current?.session);
    if(!next && (current||list.length)) select(current?null:list[0]);
    else if(next){
      const load=!has("models")&&next.actions.includes("models");
      current=next;if(load)models(current.session,version);
    }else if(!list.length&&$("empty").hidden)select(null);
    if(lastList!==json(list)){renderList();lastList=json(list);}
    if(!current)banner("");
    controls();
  }catch(e){
    if(c!==cycle)return;
    if(mobile&&e.message==="DENIED")return landing("设备未获授权，请在电脑上重新配对。");
    online=false;controls();banner(failure(e)+"，正在重试…");
  }finally{refreshing=false;}
}
$("filter").oninput=renderList;$("refresh").onclick=refresh;
$("new").onclick=$("create").onclick=async()=>{
  $("new").disabled=$("create").disabled=true;
  try{
    const r=await rpc("new");await refresh();select(r);
  }catch(e){banner(e.message==="AUTH_REQUIRED"?"新建 Antigravity 会话需要先在电脑上登录该引擎。连接已有 Codex 或 Claude Code 会话请点「配对手机」。":"无法新建 Antigravity 会话 · "+failure(e));}
  finally{$("new").disabled=$("create").disabled=false;}
};
function resize(){
  const box=$("text");box.style.height="auto";box.style.height=Math.min(140,box.scrollHeight)+"px";controls();
}
$("text").oninput=resize;
$("text").onkeydown=e=>{
  if(!mobile&&e.key==="Enter"&&!e.shiftKey&&!e.isComposing){e.preventDefault();$("send").click();}
};
document.onkeydown=e=>{
  if(!mobile&&e.key==="/"&&!$("modal").open&&!/TEXTAREA|INPUT/.test(e.target.tagName)){e.preventDefault();$("filter").focus();}
};
async function submit(op){
  if(!current||busy.has(current.session)||!online||!snapshot)return;
  const session=current.session, turn=snapshot.active_turn;
  const text=$("text").value;
  if(op!=="interrupt"&&(!text.trim()||new TextEncoder().encode(text).length>32768)){
    banner("请输入消息，长度不超过 32 KiB。");return;
  }
  const r={id:Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,"0")).join(""),message:"正在提交…"};
  const args={id:r.id,session};
  if(op!=="send")args.turn=turn;
  if(op!=="interrupt")args.text=text;
  if(op==="send"&&!$("modelWrap").hidden&&$("model").value)args.model=$("model").value;
  busy.add(session);attempts.set(session,r);controls();
  try{
    const res=await rpc(op,args);record(r,res);
    if(op!=="interrupt"&&res.state!=="rejected"){
      if(current?.session===session&&args.model===$("model").value)$("model").value="";
      if(current?.session===session&&$("text").value===text){$("text").value="";resize();}
      if(drafts.get(session)===text)drafts.delete(session);
    }
  }catch(e){r.message=failure(e)+" · 请先核对";r.check=true;}
  finally{busy.delete(session);controls();refresh();}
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
      const info=el("div");info.append(el("b","手机 · "+r.peer.slice(0,8)),el("p","#"+short(r.session)+" · "+(r.interrupt?"读写及中断":r.write?"可读写":"只读")),el("p",new Date(r.expires*1000).toLocaleString()+" 到期"));
      row.append(info,button("撤销","border danger",async()=>{
        await rpc("revoke",{peer:r.peer});await devices(true);
      }));return row;
    });
    modal("已配对设备",...(lines.length?lines:[el("p","暂无已授权的设备。选中一个会话后，点击右上角的「配对手机」。")]));
  }catch(e){banner(failure(e));}
}
$("devices").onclick=()=>devices(true);
function confirmDevice(q,peer,code){
  const write=el("input"),interrupt=el("input");
  write.type=interrupt.type="checkbox";interrupt.disabled=true;
  write.id="write";interrupt.id="canInterrupt";
  write.onchange=()=>{interrupt.disabled=!write.checked;if(!write.checked)interrupt.checked=false;};
  const ttl=el("select");ttl.append(new Option("15 分钟","900"),new Option("1 小时","3600",true,true),new Option("8 小时","28800"));
  function item(name,field){const l=el("label",name,"row");l.append(field);return l;}
  modal("确认是你的手机",el("p","核对手机上的六位数字。仅当两端一致时确认。"),
    el("div",code,"digits"),el("p",q.label+" · #"+short(q.session)),
    item("允许发送消息",write),item("允许停止或改方向",interrupt),item("授权时长",ttl),
    el("p","默认只读。发送消息可能触发电脑上的工具。"),
    button("确认连接","primary wide",async()=>{
      await rpc("pair_confirm",{token:q.token,session:q.session,peer,write:write.checked,interrupt:interrupt.checked,seconds:Number(ttl.value)});
      ticket=null;devices();modal("手机已连接",el("p","此设备只能访问 "+q.label+" · #"+short(q.session)+"。你可以在「已配对设备」随时撤销。"),button("完成","primary wide",dismiss));
    }));
}
$("pair").onclick=async()=>{
  const session=current.session,label=names[current.engine];
  modal("配对手机",el("p","正在生成一次性二维码…"));
  let q;
  try{
    q={...await rpc("pair_start",{session}),session,label};
    if(!$("modal").open){rpc("pair_cancel",{token:q.token}).catch(()=>{});return;}
    ticket=q;
    const canvas=el("canvas"),n=q.size+8;
    canvas.width=canvas.height=n*5;
    const ctx=canvas.getContext("2d");ctx.fillStyle="#fff";ctx.fillRect(0,0,n*5,n*5);ctx.fillStyle="#151a31";
    for(let i=0;i<q.bits.length;i++)if(q.bits[i]==="1")ctx.fillRect((i%q.size+4)*5,(Math.floor(i/q.size)+4)*5,5,5);
    const info=el("p",null,"center");
    const copy=button("复制配对信息","quiet wide",async()=>{await navigator.clipboard.writeText(json(q.ticket));copy.textContent="已复制，请勿转发";});
    canvas.style.width="min(100%,"+n*Math.max(3,Math.floor(334/n))+"px)";
    modal("配对手机",el("p",label+" · #"+short(session)+" · "+(about.network==="forward"?"自有服务器转发 · 可跨网络":q.ticket.relay?"允许公共中继":"直连 · 请连接同一局域网")),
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
  ++version;++cycle;++pairGeneration;
  if($("modal").open)dismiss();
  target=null;current=null;online=false;snapshot=null;roster=[];lastList="";
  drafts.clear();previews.clear();attempts.clear();
  $("text").value="";$("messages").replaceChildren();$("roster").replaceChildren();
  $("shell").hidden=true;$("welcome").hidden=false;$("digits").hidden=true;
  $("welcomeTitle").textContent="连接你的电脑";
  $("welcomeText").textContent="在电脑端选中一个会话，点击「配对手机」，然后扫描屏幕上的二维码。";
  $("scan").hidden=false;$("paste").textContent="粘贴配对信息";$("welcomeError").textContent=error;
}
function enter(){
  $("welcome").hidden=true;$("shell").hidden=false;
  $("disconnect").hidden=!mobile;$("pair").hidden=mobile;
  refresh();
}
async function connect(raw){
  const seq=++pairGeneration;
  try{
    let data;try{data=JSON.parse(raw);}catch{throw Error("BAD_TICKET");}
    if(!data?.to?.id||data.v!==1||!/^[0-9a-f]{32}$/.test(data.token)||typeof data.relay!=="boolean")throw Error("BAD_TICKET");
    const {to,v,token,relay}=data;
    target={to,v,relay};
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
$("disconnect").onclick=()=>modal("当前电脑",el("p","主机 "+target.to.id.slice(0,12)+" · "+(target.relay?"允许中继":"直连")),
  el("p","断开后手机将忘记这台电脑。要撤销授权，请到电脑的「已配对设备」操作。"),
  button("断开并忘记","border danger wide",async()=>{await native({action:"forget"});landing();native({action:"disconnect"}).catch(()=>{});}));
async function boot(){
  if(mobile){
    landing();
    try{const saved=await native({action:"load"});if(saved?.to?.id){target=saved;enter();}}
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
boot();
