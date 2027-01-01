"use strict";
// Some IMEs deliver the final keydown after compositionend. Leave that
// event, and any key already consumed by an editor, to its original owner.
function consumedKey(e){return e.defaultPrevented||e.isComposing||e.keyCode===229;}
const $ = id => document.getElementById(id);
function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
const shieldPath="M12 2l8 3v6q0 7-8 11-8-4-8-11V5z";
const paths = {
  filter:"M3 6h18M6 12h12M10 18h4",
  outline:"M4 6h.3M4 12h.3M4 18h.3M9 6h11M9 12h11M9 18h11",
  lastMessage:"M12 4v12m-5-5 5 5 5-5M5 20h14",
  keyboard:"M4 5h16q2 0 2 2v10q0 2-2 2H4q-2 0-2-2V7q0-2 2-2ZM6 9h.2M10 9h.2M14 9h.2M18 9h.2M6 12h.2M10 12h.2M14 12h.2M18 12h.2M8 15h8",
  external:"M14 4h6v6m0-6L10 14m0-9H5v14h14v-5",
  picture:"M3 7q0-3 3-3h12q3 0 3 3v10q0 3-3 3H6q-3 0-3-3ZM4 17l5-6 4 4 3-3 5 5M15 8h.5",
  grid:"M4 4h16v16H4zM4 9h16M4 14h16M10 9v11",
  document:"M5 3h9l5 5v13H5zM14 3v6h5M9 13h6M9 17h4",
  download:"M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4",
  bolt:"M13 2 4 14h7l-1 8 10-12h-8z",check:"M4 12l5 5L20 6",mic:"M9 6a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0zM5 11a7 7 0 0 0 14 0M12 18v3",
  shield:shieldPath+"M8.5 12l2.5 2.5L16 9",shieldAuto:shieldPath+"M13.5 6.5l-5 6h7l-5 5",
  settings:"M8 6h13M3 6h1M15 12h6M3 12h8M10 18h11M3 18h3M8 6a2 2 0 1 1-4 0 2 2 0 0 1 4 0M15 12a2 2 0 1 1-4 0 2 2 0 0 1 4 0M10 18a2 2 0 1 1-4 0 2 2 0 0 1 4 0",
  meter:"M21 12a9 9 0 1 1-9-9v9zM16 3a9 9 0 0 1 5 5h-5z",
  code:"M7 7l-5 5 5 5m10-10 5 5-5 5M14 5l-4 14",
  globe:"M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M2 12h20M12 2a15 15 0 0 0 0 20 15 15 0 0 0 0-20",
  pin:"m15 3 6 6-4 1-4 5v4l-8-8h4l5-4 1-4ZM9 15l-6 6",
  rename:"M4 16L16 4l4 4L8 20H4zM13 7l4 4",fork:"M5 7h3q4 0 6 5t6 5m-4-4 4 4-4 4M5 17h3q4 0 6-5t6-5m-4-4 4 4-4 4",
  compact:"M4 4l6 6M4 10h6V4m10 16-6-6m6 0h-6v6",info:"M12 10v7m0-10v.1M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0",
  chevron:"M7 10l5 5 5-5",back:"M20 12H4m7-7-7 7 7 7",bell:"M5 10a7 7 0 0 1 14 0v5l2 3H3l2-3zM10 21h4",
  folder:"M3 5h7l2 3h9v11H3z",search:"M17 17l5 5 M18 10a8 8 0 1 1-16 0 8 8 0 1 1 16 0",
  plus:"M12 4v16M4 12h16",x:"M5 5l14 14M19 5L5 19",
  up:"M12 20V4m-7 7 7-7 7 7",down:"M12 4v16m-7-7 7 7 7-7",
  devices:"M11 17H2V4h17v3M5 21h6m-3-4v4m6-11h8v12h-8zM18 19h.1",
  scan:"M3 9V6a3 3 0 0 1 3-3h3m6 0h3a3 3 0 0 1 3 3v3m0 6v3a3 3 0 0 1-3 3h-3m-6 0H6a3 3 0 0 1-3-3v-3m1-3h16",
  paste:"M8 5H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2M9 3h6v4H9zm0 9h6m-6 4h4",
  refresh:"M20 10a8 8 0 1 0-.8 6M20 4v6h-6",lock:"M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3m-4 4v3",
  unlink:"m3 3 3 3m6-4v3M2 12h3m16 9-3-3m-6 4v-3m10-7h-3M9 14l-1 1a4 4 0 0 0 6 6l2-2M15 10l1-1a4 4 0 0 0-6-6L8 5",
  stop:"M5 5h14v14H5z",layers:"M12 2 2 7l10 5 10-5-10-5M2 12l10 5 10-5M2 17l10 5 10-5",
  menu:"M3 6h18M3 12h13M3 18h18",more:"M4 12h.1M12 12h.1M20 12h.1",
  copy:"M8 8h12v12H8zM15 5V3H3v12h2",
  select:"M7 4h10M12 4v16M7 20h10M3 6V4h1M3 10v4m0 4v2h1M21 6V4h-1M21 10v4m0 4v2h-1",
  speaker:"M3 9h4l5-5v16l-5-5H3zM16 8q4 4 0 8M19 5q7 7 0 14",
  share:"M12 15V3m-5 5 5-5 5 5M5 12H3v9h18v-9h-2",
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
const ios = window.webkit?.messageHandlers?.bridge;
// ArkWeb has a distinct transport. Only advertise implemented OS actions.
// The host still verifies every RPC and file grant.
const harmony=window.HarmonyBridge;
const mobile=Boolean(window.BridgeNative||ios||harmony);
const handset=Object.freeze({
  alerts:!!window.BridgeNative&&!ios,
  apk:!!window.BridgeNative&&!ios,
  speech:!harmony,
  permissionPage:!harmony,
  fileShare:!harmony,
  imageCopy:!harmony,
  richShare:!harmony
});
document.body.classList.toggle("mobile",mobile);
// Keep the first phone status cheap to paint even with software rendering.
// The pairing screen already has its own artwork.
if(mobile)$("empty").querySelector(".illustration").append(icon("devices"));
else for(const n of document.querySelectorAll(".illustration"))n.append($("art").content.cloneNode(true));
let sequence = 0, target, current, snapshot, about, online=false, version=0, cycle=0;
let roster=[], lastList="", refreshing=false, pairGeneration=0, closing=null, singleSession;
const pending=new Map(), drafts=new Map(), attempts=new Map(), previews=new Map(), busy=new Set();
const unconfirmed=new Set();
const names = {claude:"Claude Code",codex:"Codex",antigravity:"Antigravity"};
const errors={
  SSH_HOST:"请输入 SSH 别名或 user@host，端口应为 1–65535",SSH_CLIENT:"请在本机安装 OpenSSH 客户端和 scp",
  SSH_AUTH:"SSH 登录失败，请先用密钥或 SSH 代理配置免交互登录。",SSH_TRUST:"主机身份尚未验证或已改变，请先在终端核对 SSH 指纹。",
  SSH_TIMEOUT:"SSH 连接超时，请检查网络后重试。",SSH_PLATFORM:"仅支持 Linux x64、ARM64 和 Windows x64。请检查远端系统及 PowerShell。",
  SSH_CONNECT:"SSH 连接失败，请检查主机、端口及 SSH 配置。",SSH_UNREACHABLE:"无法连接 SSH 主机，请检查地址和网络。",
  SSH_COPY:"传输失败，请确认两端支持 scp 和 SFTP。",SSH_INSTALL:"无法在远端安装或校验程序，请检查用户目录权限和可用空间。",
  SSH_PACKAGE:"未找到匹配的远端程序。请检查 GitHub 连接，或在本机配置 BRIDGE_WORKER_DIR。",SSH_UPDATE:"远端程序版本不匹配，请在执行设备中重新连接。",
  SSH_WORKER:"远端程序启动失败，请检查远端系统及正在运行的 Bridge 版本。",SSH_PAUSED:"SSH 已断开，请在电脑的执行设备中重新连接。",
  SSH_REMOVED:"此设备已移除，请在设置中切换执行设备。",SSH_SELF:"此连接指向本机，已取消添加。",SSH_DUPLICATE:"此设备已添加，请从设备列表选择。",
  SSH_PROTOCOL:"SSH 返回格式异常，请检查远端登录脚本。",SSH_IDENTITY:"远端身份发生变化，已停止连接。请在电脑核对设备后重新添加。",
  SSH_BUSY:"设备连接正忙，请稍后重试。",SSH_LIMIT:"最多可添加 32 台 SSH 设备。",DESTINATION_REQUIRED:"请在设置中选择获授权的执行设备。",
  STALE_ADMIN:"管理服务已变化，本次未操作。请重新打开「网络与中继」核对。",BAD_INVITE:"邀请无效、已兑换或已过期",DEVICE_LIMIT:"中继设备名额已满，请先在电脑上移除旧手机",ALREADY_JOINED:"此设备已加入其他成员，请先解除原绑定",RELAY_CONNECT:"无法建立可信的中继连接，请检查网络并从电脑重新扫码",RELAY_OFFLINE:"中继未响应或身份校验失败，请检查邀请来源和网络",RELAY_UNAVAILABLE:"中继暂不可用，请检查是否已暂停、过期或额度不足。",REQUIRES_DIRECT:"请在直连模式下配置自建中继",DIRECT_FAILED:"未能建立 P2P 直连，请尝试同一 Wi-Fi 或更换网络",DENIED:"没有权限，或电脑已撤销授权",OFFLINE:"暂时连不上电脑",STALE_BINDING:"原会话已结束，请重新选择",EXPIRED:"二维码已失效，请在电脑上重新生成",CLAIMED:"二维码已被使用，请重新生成",BAD_TICKET:"无法识别配对信息",MISMATCH:"设备或会话不匹配",BAD_FRAME:"内容过长或格式无效",BAD_INPUT:"请检查消息长度与内容",BUSY:"当前会话正在处理请求",STALE_TURN:"这一轮已结束，请检查最新状态",NOT_FOUND:"未查到该命令，请先核对原终端",READ_ONLY:"当前仅允许查看",NETWORK_DISABLED:"请用 --network direct 或 relay 启动服务",AUTH_REQUIRED:"请先在电脑上登录 Antigravity",NO_HISTORY:"正在等待第一条消息",CAMERA:"无法访问相机，请允许相机权限或粘贴配对信息。",CANCELLED:"已取消",PEER_REFUSED:"Claude Code 拒绝接收协作消息"};
Object.assign(errors,{NOTIFICATIONS:"请在 Android 系统设置中允许 Agent Bridge 发送通知",STALE_REQUEST:"此请求已处理或已失效",BAD_DECISION:"请检查每个问题的答案",BAD_MODEL:"该引擎当前没有这个模型，请重新选择",BAD_EFFORT:"该模型不支持此推理强度",HARNESS_UNAVAILABLE:"电脑未找到可启动的 CLI。请检查安装位置，安装后点「重新检测」。",
  HARNESS_DENIED:"系统拒绝启动引擎，请检查程序权限和系统安全策略。",
  HARNESS_START_FAILED:"无法启动引擎，请检查可执行文件、系统架构和运行环境。",
  HARNESS_BAD_PATH:"配置的 CLI 路径无效，请在电脑上检查程序位置。",
  HARNESS_WRAPPER_ONLY:"仅找到启动脚本或不完整的安装包，请检查原生程序是否已安装。",
  HARNESS_DESKTOP_ONLY:"已发现桌面应用，但没有找到可用的 Codex CLI。请安装独立版。",
  WSL_UNAVAILABLE:"未能列出 WSL 发行版，请在电脑上用 wsl --list --verbose 检查安装状态。",UNSUPPORTED:"该引擎当前不支持此操作",NATIVE_REJECTED:"引擎拒绝了此操作"});
let catalog, modelOptions=[],rejectedSelection=false;
Object.assign(errors,{
  SHARE_FAILED:"无法分享，请检查可用空间和分享应用。",
  IMAGE_TOO_LONG:"图片过长，请选择 PDF 或分享文本。",
  DOCUMENT_TOO_LONG:"这段内容过长，请选择部分文字后复制。",
  NO_READER:"无法朗读，请检查系统语音引擎和语言包。",
  WRITER_BUSY:"其他应用仍占用此对话，暂时无法发送。",
  CODEX_START_FAILED:"无法启动 Codex 通信服务，消息未发送。",
  CODEX_EXITED:"Codex 进程提前退出，消息未发送。请在电脑上检查 Codex 能否正常启动。",
  CODEX_OPEN_TIMEOUT:"Codex 在 18 秒内未能建立会话，消息未发送。请检查电脑上的 Codex 能否正常启动。",
  CODEX_OUTPUT_CLOSED:"Codex 在启动时关闭了输出，消息未发送。",
  CLAUDE_INIT_FAILED:"Claude Code 初始化失败，消息未发送。请检查电脑上的 CLI 和连接。",
  CLAUDE_AUTH_REQUIRED:"Claude Code 需要登录，消息未发送。请在电脑上登录后重试。",
  CLAUDE_INIT_TIMEOUT:"Claude Code 初始化超时，消息未发送。请稍后重试。",
  CLAUDE_UNSUPPORTED_PROTOCOL:"Claude Code 没有确认控制协议，消息未发送。请检查 CLI。",
  CLAUDE_INBOX_UNAVAILABLE:"无法连接 Claude Code 的消息收件箱，消息尚未发送。请检查原终端。",
  BAD_PERMISSION:"当前会话不支持所选权限模式，请重新选择。",
  AGY_MODEL_UNCONFIRMED:"Antigravity 未确认配置变更。消息尚未发送，请重新连接后核对设置。",
  AGY_MODE_CHANGED:"Antigravity 的权限模式已变化或无法确认。消息未发送，请核对权限。",
  CODEX_PREFLIGHT_FAILED:"读取 Codex 会话状态失败，本次操作尚未发送。请稍后重试。",
  CODEX_IO_FAILED:"无法与 Codex 启动进程通信，消息未发送。",
  CODEX_HISTORY_OVERSIZE:"单条历史记录过大，无法继续向前翻页。可以在原终端查看，不影响发送新消息。",
  CODEX_OVERSIZE:"Codex 启动时的单条响应超过 16 MiB，消息未发送。",
  CODEX_TRUNCATED:"Codex 启动时的响应不完整，消息未发送。",
  CODEX_INVALID_RESPONSE:"Codex 启动时返回的数据格式有误，消息未发送。请检查 CLI 版本。",
  CODEX_NO_THREAD:"Codex 没有返回会话 ID，消息未发送。请检查 CLI 版本。",
  CODEX_INVALID_THREAD:"无法核实 Codex 会话标识、目录或状态，消息未发送。",
  CODEX_INIT_REFUSED:"Codex 拒绝初始化，请检查 CLI 版本与本机配置。",
  CODEX_PERMISSION_UNCONFIRMED:"Codex 未确认所选权限，消息未发送。请检查电脑上的权限配置。",
  CODEX_THREAD_REFUSED:"Codex 拒绝打开此会话，请检查原会话和项目权限。",
  CODEX_AUTH_REQUIRED:"Codex 需要登录，请在电脑上检查登录状态。",
  CODEX_MODEL_UNAVAILABLE:"Codex 无法使用所选模型，请检查模型和账号权限。",
  CODEX_MODELS_FAILED:"Codex 没有返回有效的模型列表，无法核对所选模型。",
  CODEX_MODELS_TIMEOUT:"读取 Codex 模型列表超时，无法核对所选模型。",
  AGY_INIT_TIMEOUT:"Antigravity 在 8 秒内未能完成初始化，尚未创建会话。",
  AGY_INVALID_RESPONSE:"Antigravity 初始化时返回的数据格式有误，尚未创建会话。",
  AGY_INIT_FAILED:"Antigravity 初始化时通信中断或响应过大，尚未创建会话。",
  AGY_UNSUPPORTED_PROTOCOL:"Antigravity 的 ACP 协议不兼容，请检查 agy 版本。",
  PROJECT_UNAVAILABLE:"原项目目录已不存在或路径已改变，无法继续。",
  MISSING_HISTORY_BASE:"找不到此分支的原始对话，或原始对话不在当前项目。",
  ARCHIVED:"已归档，仅可查看。请在 Codex 中取消归档。",
  CORRUPT_HISTORY:"会话记录损坏或缺少有效标识，无法继续。",
  AMBIGUOUS_HISTORY:"存在多份相同标识的记录，无法确定原会话。",
  STALE_GRANT:"设备权限已更改或失效，请重新核对后再修改。",
  STALE_DEFAULTS:"其他窗口或设备已更改默认设置，请重新读取后再修改。",
  DEFAULTS_UNCONFIRMED:"没有收到保存确认，请核对默认设置。",
  BAD_GRANT:"请明确授权工作区后再连接。",
  INCOMPLETE_REPLY:"未收到电脑端的完整响应",
  OFFLINE_OR_BUSY:"引擎暂不可用，请稍后重试。"
});
const nonce=()=>Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,"0")).join("");
Object.assign(errors,{FILE_CHANGED:"文件已更新，请重新打开",FILE_TOO_LARGE:"文件超过 64 MiB，请在电脑查看",
  FILE_MANAGER_UNAVAILABLE:"无法打开文件管理器，请检查电脑的桌面会话和默认文件管理器。",
  ARCHIVE_LIMIT:"压缩包超过预览上限（2048 项或解压后 96 MiB）。",BAD_ARCHIVE:"压缩包损坏或格式不受支持。",
  UPLOAD_FULL:"电脑上的临时附件空间已满，请稍后重试",
  BAD_ATTACHMENT:"上次发送的附件可能已失效，请核对原附件后重试",
  BAD_FIELD:"请求参数不兼容，请核对手机和电脑上的版本",
  FRAME_TOO_LARGE:"响应过大，文件可分片读取",
  DEVICE_STORAGE:"无法读写手机上的电脑列表，请检查应用存储和可用空间。",
  FILE_EXPIRED:"附件缓存已过期，当前无法读取",SAVE_FAILED:"未能保存文件，请稍后重试。若仍失败，请检查设备空间和保存位置。"});
const networkFailure=e=>e.message==="INCOMPLETE_REPLY"||/^(Failed to fetch|Load failed|NetworkError when attempting to fetch resource\.)$/i.test(e.message);
const connectionInterrupted=e=>networkFailure(e)||["OFFLINE","DIRECT_FAILED","RELAY_OFFLINE"].includes(e.message);
const missingReceipt=e=>connectionInterrupted(e)||e.message==="FRAME_TOO_LARGE";
const failure = e => errors[e.message] || (networkFailure(e)?"连接中断，请检查网络":e.message) || "操作失败";
const readFailure="无法读取原会话，请重试。";
// A failed send remains readable after another client has finished its turn.
const busySend="上次发送时会话正忙，消息未发送";
const movedProject="原终端已切换项目，请在任务列表中重新选择并核对。";
function resumeFailure(reason){
  if(reason==="BUSY")return busySend;
  if(reason==="WRITER_BUSY")return "上次发送时对话被其他应用占用，消息未发送";
  if(reason==="ARCHIVED")return "上次发送时对话已归档，消息未发送";
  if(reason==="NO_HISTORY")return "找不到原会话，请刷新列表";
  return "接续失败 · "+(errors[reason]||reason||"消息未发送");
}
const verifyBeforeRetry="操作可能已执行，请先核对，避免重复提交。";
function checkReason(e){
  if(e.message==="OFFLINE")return "提交时连接中断。"+verifyBeforeRetry;
  if(e.message==="RECEIPT_WITHHELD")return "未能核实当前授权，操作可能已执行。请先查询状态，避免重复提交。";
  return e.message==="FRAME_TOO_LARGE"?"响应过大，请先核对操作状态":failure(e)+" · 请先核对";
}
const unsentReason=e=>e.message==="BUSY"?busySend:failure(e)+" · 消息未发送";
const inDialog=node=>node.isConnected&&$("modal").open;
const delay = ms=>new Promise(resolve=>setTimeout(resolve,ms));
const short = s=>s.slice(s.indexOf("-")+1,s.indexOf("-")+9);
const readAction=action=>["history","transcript","models"].includes(action);
const has=action=>current?.actions.includes(action)&&
  // Watch can see another client's new turn before list retires idle commands.
  !(snapshot?.active_turn&&(["compact","review","mode"].includes(action)||
    current.engine==="antigravity"&&action==="rename"))&&
  (!desktopBusy(current)||["history","transcript","models","stream","upload","send_with_model","reviewer","permission"].includes(action))&&
  !(mobile&&catalog?.write===false&&!readAction(action))&&
  !(mobile&&action==="permission"&&!catalog?.sandbox)&&
  !(mobile&&action==="mode"&&!(catalog?.workspace&&catalog.machine&&catalog.write&&catalog.decide&&catalog.sandbox))&&
  !(mobile&&catalog?.decide===false&&["reviewer","permission","observe","detach","receiving"].includes(action));
const modeCheck=()=>current?.engine==="antigravity"&&
  (current.readonly_reason==="AGY_MODE_CHANGED"||!!snapshot?.mode_confirmation_required);
const liveSendable=()=>!modeCheck()&&(has("send_peer")||has(snapshot?.active_turn?"steer":"send"));
const json = value=>JSON.stringify(value);
// A delayed device-directory reply tells us nothing about the remote computer.
const localTimeout={
  load:"暂时无法读取手机上的电脑列表。",
  save:"暂时无法确认手机是否已保存电脑列表。",
  forget:"暂时无法确认手机是否已移除这台电脑。",
  noticeTarget:"暂时无法确认通知来自哪台电脑，请手动选择。"
};
function native(req,signal){
  return new Promise((resolve,reject)=>{
    if(signal?.aborted)return reject(Error("CANCELLED"));
    // Vary the starting offset on reload and leave low native IDs unused.
    // This is a local reply number, independent of command and pairing IDs.
    if(!sequence)sequence=0x10000+Math.floor(Math.random()*0x40000000);
    const id=++sequence;
    const message=json({id,...req});
    // Permissions and system pickers wait for the user's decision. Native
    // capture still has its own limits, and the PC checks ticket expiry.
    const interactive=req.action==="scan"||req.action==="dictate"||
      ["savePart","shareFilePart"].includes(req.action)&&req.finish===true||req.action==="notifications"&&req.enabled===true;
    const share=req.action==="shareMessage";
    const error=share||req.action==="shareFilePart"?"SHARE_FAILED":req.action==="savePart"?"SAVE_FAILED":req.action==="copyImagePart"?"COPY_FAILED":"OFFLINE";
    const retire=reason=>{
      if(!pending.has(id))return;
      window.bridgeResult(id,{ok:false,error:reason});
      // Only single-message preparation uses this reply ID. File transfers
      // and dictation have independent tokens owned by their callers.
      if(share)native({action:"cancelShare",request:id}).catch(()=>{});
    };
    const cancel=()=>retire("CANCELLED");
    signal?.addEventListener("abort",cancel,{once:true});
    let timer;
    if(interactive)window.addEventListener("pagehide",cancel,{once:true});
    else timer=setTimeout(()=>retire(share?"SHARE_TIMEOUT":error),
      req.action==="downloadUpdate"?1860000:req.action==="savePart"?120000:39000);
    pending.set(id,result=>{
      signal?.removeEventListener("abort",cancel);
      if(interactive)window.removeEventListener("pagehide",cancel);else clearTimeout(timer);
      if(result.ok){resolve(result.data);return;}
      if(result.error==="OFFLINE"&&localTimeout[req.action])return reject(Error(localTimeout[req.action]));
      // Only an RPC comes from a harness. Earlier shells sometimes forwarded
      // unknown notification methods to the transport as an invalid frame.
      const absent=req.action!=="rpc"&&(result.error==="UNSUPPORTED"||
        result.error==="BAD_FRAME"&&["noticeTarget","notifications"].includes(req.action));
      reject(Error(absent?"APP_UNSUPPORTED":result.error));
    });
    try{
      if(harmony)harmony.post(message);
      else if(ios)ios.postMessage(message);
      else window.BridgeNative.post(message);
    }catch{window.bridgeResult(id,{ok:false,error});}
  });
}
window.bridgeResult=(id,result)=>{pending.get(id)?.(result);pending.delete(id);};
let auth;
const consoleHelp="请重新打开电脑终端打印的完整控制台链接";
let agentClient=mobile?null:createAgentClient(async (body,signal)=>{
  const res=await fetch("/rpc",{signal,method:"POST",headers:{"X-Bridge":auth||"","Content-Type":"application/json"},body:json(execution.route(body))});
  // A response can stop after its headers. Neither a missing body nor a
  // gateway failure says anything about task membership or write delivery.
  if(res.status===408||res.status>=500)throw Error("INCOMPLETE_REPLY");
  if(!res.ok) throw Error(consoleHelp);
  let data;
  try{data=await res.json();}catch{throw Error("INCOMPLETE_REPLY");}
  if(data?.ok===true&&"data" in data)return data.data;
  if(data?.ok===false&&typeof data.error==="string"&&data.error)throw Error(data.error);
  throw Error("INCOMPLETE_REPLY");
});
function bindDevice(destination,preferred,list){
  target=destination;
  execution.restore(destination?.to.id,list,preferred);
  // Identity belongs to this pairing. A validated route change on the same
  // device affects the next stream without invalidating an outstanding receipt.
  const client=destination?createAgentClient(async body=>{
    if(agentClient!==client)throw Error("STALE_BINDING");
    try{
      const data=await native({action:"rpc",target,body:execution.route(body)});
      if(client===agentClient&&body.op==="catalog")execution.update(data.destinations);
      return data;
    }finally{if(agentClient!==client)throw Error("STALE_BINDING");}
  }):null;
  agentClient=client;
}
function changeRoute(destination){
  if(!target||target.to.id!==destination.to.id)throw Error("STALE_BINDING");
  target=destination;
  restartObservations();
}
function sameLiveCodex(a,b){
  return a?.engine==="codex"&&b?.engine==="codex"&&a.state!=="history"&&b.state!=="history"&&
    a.session===b.session&&a.project===b.project&&threadKey(a)===threadKey(b);
}
function sameCodexLog(a,b){
  return a?.engine==="codex"&&b?.engine==="codex"&&a.state==="history"&&b.state==="history"&&
    a.session===b.session&&a.project===b.project&&a.thread_ref&&a.thread_ref===b.thread_ref;
}
async function rpc(op,{session,...args}={},signal,opening){
  if(!agentClient)throw Error("OFFLINE");
  const agent=session===undefined?agentClient:agentClient.session(session);
  if(!session||op!=="watch"&&op!=="transcript")return agent.call(op,args,signal);
  const row=opening?.row||current,id=version,seenTitle=row?.title;
  async function read(page){
    if(opening&&!opening.view())throw Error("CANCELLED");
    const data=await agent.call(op,page,signal);
    // Reconcile before saving. A delayed watch can still deliver new messages
    // with the previous name after the roster has observed a rename.
    const result=op==="watch"?data?.snapshot:data;
    const owner=opening?opening.view():id===version&&current;
    if(result&&row?.session===session&&owner?.title&&owner.title!==seenTitle&&
      (sameCodexLog(row,owner)||op==="watch"&&sameLiveCodex(row,owner))){
      // The user may even have restored the original name. Do not let
      // a conflicting cursor certify the title we keep for this paint.
      if(result.name&&result.name!==owner.title){
        delete result.observation;
        if(op==="watch")delete data.cursor;
      }
      result.name=owner.title;
    }
    return data;
  }
  return mobile?historyCache.request(op,{session,...args},({session:_,...page})=>read(page),opening):read(args);
}
function badge(engine){
  const n=el("i",null,"badge "+engine);
  n.title=names[engine]||engine;
  n.setAttribute("aria-hidden","true");
  return n;
}
function button(label,cls,fn,{keepFocus=false,anchor}={}){
  const b=el("button",label,cls);
  b.onclick=async()=>{
    if(b.getAttribute("aria-disabled")==="true")return;
    // A menu item disappears at activation. Route its result to the originating view.
    const owner=cycle,source=anchor||b,dialog=source.closest("#modal,#agentDialog");
    const child=dialog===$("agentDialog"),message=source.closest(".messageFooter,.snippet");
    if(child&&!source.fileReference)$("agentError").textContent="";
    else if(message&&!dialog)recovered("message");
    try{
      const result=fn();
      if(!result?.then)return;
      if(keepFocus)b.setAttribute("aria-disabled","true");else b.disabled=true;
      try{await result;}finally{if(keepFocus)b.removeAttribute("aria-disabled");else b.disabled=false;}
    }catch(e){
      if(e===staleCopy||owner!==cycle||dialog&&(!source.isConnected||!dialog.open)||e.message==="STALE_BINDING"&&!source.isConnected)return;
      if(child&&source.closest("[hidden]"))return;
      if(child)$("agentError").textContent=failure(e);
      else if(message&&!dialog){
        if(source.isConnected)banner(failure(e),"message");
      }else if($("modal").open)$("dialogError").textContent=failure(e);else banner(failure(e));
    }finally{
      // Showing the error footer can shrink the scrollable body. Keep
      // a focused retry or invalid field reachable without moving focus.
      const active=document.activeElement;
      if(dialog===$("modal")&&$("dialogError").textContent&&
         (keepFocus&&active===b||active?.matches('#dialogBody [aria-invalid="true"]')))
        active.scrollIntoView({block:"nearest"});
    }
  };
  return b;
}
function copyCodeButton(label,style,value,done="已复制"){
  let error;
  const copy=button(label,style,async()=>{
    copy.textContent=label;
    try{await copyText(value,copy.parentElement);}
    catch(e){error=failure(e);throw e;}
    if(!inDialog(copy))return;
    if($("dialogError").textContent===error)$("dialogError").textContent="";
    copy.textContent=done;
  },{keepFocus:true});
  return copy;
}
// A confirmation can appear underneath the finger that opened it in split view.
const repeatWindow=500;
function repeatTap(prior,{clientX:x,clientY:y,timeStamp:time}){
  if(!prior||time-prior.time>=repeatWindow)return false;
  if(prior.rects)return prior.rects.some(r=>x>=r.left&&x<r.right&&y>=r.top&&y<r.bottom);
  return Math.hypot(x-prior.x,y-prior.y)<24;
}
function guardRepeat(node,tapped=performance.now()){
  const remaining=repeatWindow-(performance.now()-tapped);
  if(remaining>0){
    node.disabled=true;
    setTimeout(()=>{node.disabled=false;},remaining);
  }
  return node;
}
function confirmation(...args){
  return guardRepeat(button(...args));
}
function banner(message,source="action"){
  const node=$("banner");
  // A single outage can interrupt both polls. Announce it once, and keep
  // the conversation error available if only the task list recovers.
  if(source==="watch"&&node.dataset.source==="list")return;
  if(node.dataset.source===source&&node.textContent===message)return;
  node.dataset.source=source;node.textContent=message;node.hidden=!message;
}
function recovered(source){
  if($("banner").dataset.source!==source)return;
  banner("");
  if(source==="list"&&watchError&&current)showWatchError();
}
// A press belongs to the original surface, enabled button and turn.
// Avoid retaining detached approval forms while the contact is pending.
let sheetPage=0,lastSurfaceTap,pressedSurface,spaceCommand,composerRevision=0,draftRevision=0;
const pressedButtons=new WeakMap();
// A file can disappear or be replaced by a namesake during a press.
// Keep only its identity here so the press cannot retain revoked copies.
const attachmentIds=new WeakMap();
let nextAttachmentId=0;
function attachmentId(file){
  if(!attachmentIds.has(file))attachmentIds.set(file,++nextAttachmentId);
  return attachmentIds.get(file);
}
function pressCommand(button){
  // One button serves both manual pairing and cancelling the current request.
  if(button?.id==="paste")return json([button.id,pairGeneration,!!pairingRequest]);
  // Both creating a task and saving defaults can outlive a list outage
  // during contact, even before any conversation has been selected.
  if(button?.id==="startTask")return json([button.id,firstSendKey()]);
  // A status lookup can turn Check Branch into a fresh create under a held press.
  if(button?.id==="forkWriter")return json([version,composerRevision,button.id,current&&pendingBranch(current)?.id]);
  // The same plus button can switch between a picker and direct browsing.
  if(button?.id==="attach")return json([version,button.id,button.onclick===attachmentOptions]);
  // Follow-up answers can stay mounted as the same turn becomes idle
  // or a different turn starts. They do not include the main draft's files.
  if(button?.matches(".replyCard .primary,.decision fieldset button")){
    const card=button.closest(".decision");
    const turn=card.classList.contains("replyCard")?[snapshot?.active_turn,sendAction()]:null;
    return json([version,composerRevision,card.dataset.request,card.decisionRevision,turn]);
  }
  if(button?.matches("#send,#stop,#redirect")){
    const mode=$("reviewer"),selectedModel=$("model").value;
    const inherited=!selectedModel&&button.id==="send"&&!snapshot?.active_turn?sessionSettings():null;
    const options=button.id==="send"&&!snapshot?.active_turn?
      [mode.dataset.intent,mode.value,mode.dataset.detail,selectedModel,$("effort").value,
        inherited?.model,inherited?.effort]:null;
    return json([version,composerRevision,snapshot?.active_turn,button.id,button.id==="send"?sendAction():null,
      button.id==="stop"?null:[draftRevision,...selected.map(attachmentId)],options]);
  }
}
// Updating a picker's hidden select belongs to the same tap. A real edit
// in a visible field immediately starts a new interaction.
document.addEventListener("input",event=>{
  if(!event.target.matches?.("select[hidden]"))lastSurfaceTap=null;
},true);
document.addEventListener("keydown",e=>{
  if(e.key==="Escape")lastSurfaceTap=null;
  if(e.key===" "&&!e.repeat)spaceCommand=pressCommand(e.target);
},true);
// Native buttons activate on Space release. A watch can advance the turn
// without moving focus or replacing the button.
document.addEventListener("keyup",e=>{
  if(e.key!==" ")return;
  if(spaceCommand&&pressCommand(e.target)!==spaceCommand)e.preventDefault();
  spaceCommand=null;
},true);
// A pending pairing replaces Scan and reuses Paste for Cancel. Distinguish
// the two screens even though neither opens a dialog.
function inputLayer(target){
  // The desktop outline floats over pending decisions and the composer.
  return target.closest?.("dialog")?.id||target.closest?.("#outlinePanel")?.id||(pairingRequest&&target.closest?.("#welcome")?"pairing":undefined);
}
document.addEventListener("pointerdown",event=>{
  if(!event.isTrusted)return;
  const button=event.target.closest?.("button");
  pressedSurface={layer:inputLayer(event.target),page:sheetPage,mouse:event.pointerType==="mouse",
    touch:event.pointerType==="touch",command:pressCommand(button)};
  if(event.isPrimary&&button&&!button.matches(":disabled")&&!button.closest('[aria-disabled="true"]')){
    pressedButtons.set(button,pressedSurface);
    if(button.closest(".decision"))
      pressedSurface.decision={pointer:event.pointerId,x:event.clientX,y:event.clientY};
  }
  if(lastSurfaceTap)lastSurfaceTap.held=repeatTap(lastSurfaceTap,event);
  if(lastSurfaceTap?.voice)lastSurfaceTap.voice.held=repeatTap(lastSurfaceTap.voice,event);
},true);
// A decision answered elsewhere can disappear during contact. The browser
// may emit no click at all, so guard the original position from release.
document.addEventListener("pointerup",event=>{
  const held=pressedSurface?.decision;
  if(!event.isTrusted||!held||held.pointer!==event.pointerId||
     pressedButtons.get(event.target.closest?.("button"))===pressedSurface)return;
  lastSurfaceTap={layer:pressedSurface.layer,decision:true,x:held.x,y:held.y,time:event.timeStamp};
},true);
// Recognition may finish automatically, or well after a tap on Finish.
// Protect the disappearing controls without retiring a recent sheet tap.
function guardVoiceResult(){
  const rects=[$("finishVoice"),$("cancelVoice")].map(b=>b.getBoundingClientRect());
  lastSurfaceTap={...lastSurfaceTap,voice:{rects,time:performance.now()}};
}
function repeatedVoiceTap(event){
  const last=lastSurfaceTap;
  return last?.composer==="cancelVoice"&&(last.held||repeatTap(last,event))||
    last?.voice?.held||repeatTap(last?.voice,event);
}
const removeAction="#attachments .chip button.quiet,.fileGrantOptions .row button.quiet";
function composerButton(control){
  return control?.matches("#send,#stop,#finishVoice,#cancelVoice,#mic")?control.id:null;
}
function repeatComposer(action,last){
  // Starting another dictation is intentional unless Send or Stop disappeared.
  return action==="mic"?["send","stop"].includes(last?.composer):action&&last?.composer;
}
// A mouse can intentionally navigate into another directory after scrolling
// the new list. Touch platforms can label both taps of a double tap as 1.
function archiveStep(event,last,press,button){
  return last?.archiveStep&&press?.mouse&&event.detail===1&&button?.closest(".archiveList");
}
document.addEventListener("mousedown",event=>{
  const button=event.target.closest?.("button"),last=lastSurfaceTap;
  // A sheet can close between pointerdown and the compatibility mouse
  // event. Reject the focus change just as we reject its retargeted click.
  if(event.isTrusted&&button&&pressedSurface&&pressedSurface.layer!==inputLayer(button))
    event.preventDefault();
  // A second press must not focus a newly uncovered button. Pressing
  // Enter on it later would bypass the click guard.
  if(!tour.active()&&last&&(last.held||repeatTap(last,event))&&
      (button&&last.layer!==inputLayer(button)||
       repeatComposer(composerButton(button),last)||last.removing&&button?.matches(removeAction)||
       last.submenu&&button?.matches(".actionRow")||
       last.layer==="fileViewer"&&last.page!==sheetPage&&button?.closest("#fileViewer")&&
         !archiveStep(event,last,pressedSurface,button)))
    event.preventDefault();
  if(!mobile&&document.activeElement===$("text")&&button?.matches("#send,#stop,#attachments .chip button.quiet"))
    event.preventDefault();
  // Suppress the native focus change as well as the click. Otherwise Enter
  // can submit the form after a rejected double click moved focus to Save.
  if(event.target.closest?.("#composer")&&repeatedVoiceTap(event)||
     (event.target.closest?.("#startTask")&&lastSurfaceTap?.editingTask||
      event.target.closest?.(".decision .row button")&&lastSurfaceTap?.decision)&&
       (lastSurfaceTap.held||repeatTap(lastSurfaceTap,event)))event.preventDefault();
});
// WebKit may synthesize a click after canceling a hidden target.
document.addEventListener("pointercancel",()=>{if(pressedSurface)pressedSurface.cancelled=true;},true);
document.addEventListener("click",event=>{
  // Keyboard activation and programmatic .click() have no tap coordinates.
  // They must not consume a touch still held in a different task.
  if(!event.detail){if(event.isTrusted)lastSurfaceTap=null;return;}
  const pressed=event.isTrusted&&pressedSurface;
  if(event.isTrusted)pressedSurface=null;
  const dialog=event.target.closest?.("dialog"),layer=inputLayer(event.target);
  const control=event.target.closest?.("button");
  // A rejected tap or double-click can still focus the row that moved
  // under the pointer. Enter must not open that row.
  function resetRowFocus(){
    if(control!==document.activeElement||!control?.matches(".entry[data-session],.agentRow,.more,.filePane .fileEntry"))return;
    if($("dialogBody").contains(control))$("dialogTitle").focus({preventScroll:true});
    else if($("agentRows").contains(control))$("agentsTitle").focus({preventScroll:true});
    else if($("sessionPane").contains(control))$("sessionPane").focus({preventScroll:true});
  }
  // A mouse or pen can also click a button that was disabled on contact,
  // including approvals inside a disabled fieldset during reconnection.
  if(pressed&&(pressed.command!==pressCommand(control)||pressed.touch&&pressed.cancelled||
      control&&pressedButtons.get(control)!==pressed)){
    if(pressed.touch)resetRowFocus();
    event.preventDefault();event.stopImmediatePropagation();return;
  }
  // Opening a long-press menu or dismissing a sheet must not activate
  // another action underneath the same finger.
  if(pressed&&(pressed.layer!==layer||(pressed.touch||layer)&&pressed.page!==sheetPage)){
    if(pressed.page===sheetPage)
      lastSurfaceTap={...pressed,x:event.clientX,y:event.clientY,time:event.timeStamp};
    event.preventDefault();event.stopImmediatePropagation();return;
  }
  // Finish can reveal Send or Stop. Cancel can reveal the attachment picker.
  if(repeatedVoiceTap(event)&&event.target.closest("#composer")){
    event.preventDefault();event.stopImmediatePropagation();return;
  }
  // Clearing long installation paths can move the WSL check under Retry.
  if(lastSurfaceTap?.checkingEngines&&control?.id==="checkWsl"&&
     (lastSurfaceTap.held||repeatTap(lastSurfaceTap,event))){
    event.preventDefault();event.stopImmediatePropagation();return;
  }
  // A fast update check can put a download or release link under Retry.
  if(lastSurfaceTap?.checkingUpdate&&event.target.closest?.(".desktopRelease a,.releaseFoot a,#phoneRecheck,#phoneReleases")&&
     (lastSurfaceTap.held||repeatTap(lastSurfaceTap,event))){
    event.preventDefault();event.stopImmediatePropagation();return;
  }
  if(!control&&event.target!==dialog){lastSurfaceTap=null;return;}
  // Acknowledging Send may immediately reveal Stop or restore a rejected draft.
  // The guide already restricts clicks to its highlighted control, which
  // may intentionally overlap the next step in a small window.
  const composer=composerButton(control),guided=tour.active();
  const last=guided?null:lastSurfaceTap;
  // Desktop forms allow consecutive navigation. File and archive folders
  // replace their rows and can put unrelated actions under the pointer.
  const back=control?.id==="dialogBack";
  // Desktop forms can put the next step at identical coordinates. A double
  // click on a folder must not open a new row that appeared in its place.
  const fileDoubleClick=event.detail>1&&control?.matches(".filePane .fileEntry");
  const navigate=(layer==="modal"||layer==="choicePanel"&&!last?.submenu)&&pressed?.mouse&&!fileDoubleClick||
    back&&last?.back||control?.matches(".cancel")||archiveStep(event,last,pressed,control);
  // "Add computer" can occupy the same spot as the read-only way back.
  // Reopening the list cannot select a device or begin pairing.
  const reopen=last?.adding&&control?.id==="savedDevices";
  const repeatCommand=repeatComposer(composer,last);
  // A deferred or incomplete answer dispatches nothing. A new approval
  // may still arrive under the same finger before the next tap.
  const deciding=control?.matches(".decision .row button");
  // Loading or retrying a page can place a task under the same finger
  // or mouse on the desktop rail, where there is no dialog to change.
  const pageRow=last?.paging&&control?.matches(".entry[data-session],.agentRow");
  // A successful retry can move Create or Save under the pointer.
  const repeatTask=last?.editingTask&&control?.id==="startTask";
  // Removing one attachment or directory can put another under the same finger.
  const removing=control?.matches(removeAction);
  // A fast rejection can put the same submission back under the finger.
  // Editing its field already clears lastSurfaceTap.
  const submission=control?.matches("#forkWriter,[data-control]");
  if(last&&!reopen&&(last.guided||last.layer!==layer||layer&&last.page!==sheetPage&&!navigate||
     pageRow||repeatCommand||repeatTask||submission&&last.submission||deciding&&last.decision||removing&&last.removing)&&
     (last.held||repeatTap(last,event))){
    resetRowFocus();
    event.preventDefault();event.stopImmediatePropagation();return;
  }
  lastSurfaceTap={layer,page:sheetPage,guided,touch:pressed?.touch,adding:control?.classList.contains("addComputer"),
    submenu:control?.matches(".actionRow[aria-haspopup]"),checkingEngines:control?.id==="recheckEngines",
    checkingUpdate:control?.matches("#desktopUpdate,#recheckUpdate,#phoneRecheck"),
    editingTask:!!control?.closest(".taskSetup,.taskDefaults,.taskReceipt,#startTask"),
    archiveStep:!!control?.closest(".archiveList .archiveRow,.archiveBar"),
    composer,back,removing,submission,paging:control?.matches(".more"),decision:!!control?.closest(".decision"),
    x:event.clientX,y:event.clientY,time:event.timeStamp};
},true);
let modalBack,editorAllowed,retireEditor,draftDialog=false,dialogSession=null,drawerVisit,desktopReturn;
function parentPage(action){
  modalBack=action;
  $("dialogBack").hidden=!action;
}
$("dialogBack").onclick=back;
function back(){leaveDialog(modalBack||dismiss,modalBack?$("dialogBack"):$("close"));}
function leaveDialog(leave,trigger){
  const picker=$("dialogBody").querySelector(".filePane")?.cancelPicker;
  if(picker)return leave===dismiss?picker():leave();
  // A pending creation owns both the text and the project, even for an
  // empty task. Forced closes on a scope change never pass through here.
  const prompt=$("prompt"),fields=$("dialogBody").querySelector(".taskDefaults,.taskSetup,.fileGrantOptions");
  if(!fields||fields.saving||$("startTask")?.hidden)return leave();
  const edited=prompt?.value.trim()&&prompt.value!==prompt.defaultValue;
  if(!edited&&!fields.changed?.())return leave();
  // Tapping Back may move focus to the button before this handler runs.
  // Keep subsequent typing in the last text field, including a manual path.
  const field=fields.resumeField?.()||(!prompt?$("harnessButton")||$("harness"):
    prompt.lastEditor?.isConnected&&!prompt.lastEditor.hidden?prompt.lastEditor:prompt);
  const {selectionStart,selectionEnd,selectionDirection}=field;
  const resume=()=>{
    if(!prompt&&field.matches(":disabled"))return $("dialogTitle").focus();
    field.focus();
    if(prompt)field.setSelectionRange(selectionStart,selectionEnd,selectionDirection);
  };
  pickers.actions(trigger,[[["rename","继续编辑",resume],["stop","放弃修改并退出",leave]]],
    ()=>inDialog(field),fields.discardPrompt||(prompt?"要放弃未保存的任务内容吗？":"要放弃未保存的默认设置吗？"));
  guardRepeat($("choicePanel").querySelector(".danger"));
}
function presentDialog(dialog){
  // The live transcript can fold or follow a new reply behind the dialog.
  const origin=document.activeElement,scroll=$("scroll");
  const action=origin?.matches(".messageMore,.fileLink,.fileOpen,.fileSave,.activity,.toolRecord,[data-agent-ref]");
  if(dialog.matches("#modal,#agentDialog,#fileViewer")&&action&&scroll.contains(origin)){
    const relativeTop=()=>origin.getBoundingClientRect().top-scroll.getBoundingClientRect().top;
    const offset=relativeTop();
    if(origin.matches(".activity,.toolRecord"))dialog.toolSource=origin;
    dialog.restoreMessage=()=>{
      if(!scroll.contains(origin)||origin.hidden||origin.disabled)return;
      const group=origin.closest(".steps");
      if(group)group.open=true;
      origin.focus({preventScroll:true});
      if(document.activeElement!==origin)return;
      scroll.scrollTop+=relativeTop()-offset;
      origin.scrollIntoView({block:"nearest",inline:"nearest"});
      // A resize can settle after Back, before any scroll event.
      trackTranscript();
    };
  }else if(dialog.matches("#modal,#fileViewer")&&
           (origin?.matches(".fileScroll .fileEntry,.cacheRows .settingsItem,.savedFileReference button")||
             action&&origin.closest("#attachments,#agentMessages,.toolSheet"))){
    // The covered list or reader may have shrunk while focus was in the dialog.
    // Let a retry, attachment or path insertion finish moving focus first.
    const directory=origin.closest(".fileScroll");
    dialog.restoreMessage=()=>queueMicrotask(()=>{
      // A fresh listing can remove the opener while the preview covers it.
      if(directory&&inDialog(directory)&&!origin.isConnected&&!dialog.open&&
         (document.activeElement===document.body||dialog.contains(document.activeElement)))
        $("dialogTitle").focus({preventScroll:true});
      if(document.activeElement!==origin)return;
      origin.scrollIntoView({block:"nearest",inline:"nearest"});
      const view=origin.closest("#agentMessages");
      if(view&&childReading)rememberReading(view,childReading,atTail(view));
    });
  }else if(!mobile&&dialog===$("modal")&&origin?.matches("aside button,#switcher,#create")){
    // A resize can hide the opener before the browser restores focus.
    dialog.restoreMessage=()=>{
      const active=document.activeElement;
      if(active!==document.body&&!dialog.contains(active))return;
      const entry=!sidebar?$("switcher"):dialog.matches(".quotaPage")?document.querySelector("aside .quotaRing"):
        dialog.matches(".taskEditor")?$("new"):dialog.querySelector(".filePane[data-locations]")?$("computerFiles"):$("settings");
      entry.focus({preventScroll:true});
    };
  }
  if(dialog===$("fileViewer")&&action){
    // Revoking a file grant disables the opener before the dialog closes.
    // Keep Tab in the same message without re-enabling any action.
    const restore=dialog.restoreMessage;
    dialog.restoreMessage=()=>{
      if(!origin.disabled&&(!origin.matches(".projectSave")||origin.getClientRects().length))return restore?.();
      const row=origin.closest(".fileCard,.bubble");
      if(row?.isConnected&&(document.activeElement===document.body||dialog.contains(document.activeElement))){
        row.tabIndex=-1;
        row.focus({preventScroll:true});
        row.scrollIntoView({block:"nearest"});
      }
    };
  }
  sheetPage++;
  cancelNotice();
  if(mobile)phone.coverComposer();
  dialog.showModal();
}
function closeReaderDialog(dialog){
  dialog.close();
  dialog.restoreMessage?.();
  delete dialog.restoreMessage;
  delete dialog.toolSource;
}
// Only editors with an explicit, still valid scope survive a narrower grant.
function editorModal(allowed,...args){
  modal(...args);
  editorAllowed=allowed;
}
function settingRow(text,symbol,action,subtitle){
  const b=button("","settingsItem",action),label=el("span");
  b.dataset.setting=symbol;
  label.append(el("b",text));
  if(subtitle)label.append(subtitle);
  b.append(icon(symbol),label,icon("chevron"));
  return b;
}
function settingGroup(title,...children){
  const section=el("section",null,"settingsGroup"),rows=el("div",null,"settingsRows");
  const heading=el("h3");heading.append(title);
  rows.append(...children);
  section.append(heading,rows);
  return section;
}
function settingsModal(...args){
  modal(...args);
  $("modal").classList.add("settingsPage");
}
// Keep the title and navigation available while a desktop report changes size.
function settingsReport(title,back,...children){
  settingsModal(title,...children);
  $("modal").classList.add("settingsReport");
  parentPage(back);
}
// A nested settings page can be taller than the keyboard viewport on return.
function restoreSetting(item,top){
  $("dialogBody").scrollTop=top;
  if(!item||item.hidden||!inDialog(item))return;
  item.focus({preventScroll:true});
  item.scrollIntoView({block:"nearest"});
}
function visibleWithin(item,container=$("dialogBody")){
  if(!item)return false;
  const row=item.getBoundingClientRect(),view=container.getBoundingClientRect();
  return row.top<view.bottom&&row.bottom>view.top;
}
function leaveEditor(){
  retireEditor?.();retireEditor=null;
  editorAllowed=null;draftDialog=false;
}
function modal(title,...children) {
  messageActions.cancelShare();
  sheetPage++;
  if(drawer)drawerVisit=saveDrawer();
  else if($("modal").classList.contains("navDrawer"))rememberPreview(drawerVisit);
  leaveEditor();
  dialogSession=null;
  parentPage(null);
  drawer=null;
  pickers.close();
  $("modal").classList.remove("toolSheet","liveTool","recordSheet","manualPair","commandSheet","textSheet","taskEditor",
    "navDrawer","settingsPage","settingsReport","quotaPage","fileBrowser");
  // A new page clears transient feedback. Live updates on this page keep it.
  $("modal").querySelectorAll(":scope > .toast").forEach(tip=>tip.remove());
  // The phone drawer owns a header action outside the replaceable body.
  $("drawerFiles")?.remove();
  $("dialogTitle").replaceChildren(title);$("dialogError").textContent="";
  $("dialogBody").replaceChildren(...children);
  if(!$("modal").open)presentDialog($("modal"));
  else{cancelNotice();$("dialogTitle").focus({preventScroll:true});}
  // Closed dialogs ignore scrollTop. Reset before callers restore a saved list position.
  $("modal").scrollTop=$("dialogBody").scrollTop=0;
}
// Controls which act on the current conversation must expire with that view.
function sessionModal(title,...children){
  modal(title,...children);dialogSession=version;
}
function sessionEditor(allowed,...args){
  editorModal(allowed,...args);dialogSession=version;
}
function composerModal(...args){
  sessionModal(...args);draftDialog=true;
}
function rememberTaskRows(){
  if(mobile&&drawer?.panel&&!drawer.local)historyCache.retain($("dialogBody").querySelectorAll(".entry"));
}
function dismiss(){
  openingTask?.cancel();
  const reading=mobile&&!current&&online&&roster.length&&$("modal").open&&
    $("dialogBody").querySelector(".copyList");
  messageActions.cancelShare();
  leaveEditor();
  rememberTaskRows();
  drawer=null;drawerVisit=null;desktopReturn=null;
  pickers.close();
  phoneAccess.cancel();
  closeReaderDialog($("modal"));
  if(dialogSession!==null||$("pairInput")||$("modal").classList.contains("fileBrowser")){
    parentPage(null);
    dialogSession=null;
    $("dialogBody").replaceChildren();
  }
  if(reading){
    const owner=cycle;
    queueMicrotask(()=>{
      if(owner===cycle&&!current&&online&&!$("modal").open)refresh();
    });
  }
}
// A preview may cover a tool sheet inside a child reader. Unwind the stack
// without selecting the same task again and rebuilding its answer fields.
function revealConversation(){
  pickers.close();
  if($("fileViewer").open)messageFiles.close();
  if($("modal").open)dismiss();
  if($("agentDialog").open)closeChild();
  if($("agents").open)closeAgents();
}
$("fileClose").onclick=messageFiles.close;
$("fileParent").onclick=messageFiles.back;
function readingOfflineFiles(){
  return $("fileViewer").open||$("modal").open&&!!$("dialogBody").querySelector(".copyList");
}
$("fileViewer").addEventListener("close",()=>{
  // Returning from a ZIP member may already have reopened the reader.
  if(mobile&&!current&&online&&pages.local&&!readingOfflineFiles())refresh();
});
$("fileViewer").oncancel=e=>{
  if(!e.cancelable)return messageFiles.close();
  e.preventDefault();messageFiles.back();
};
// Chromium can mark consecutive native cancel events non-cancelable.
// Let nested editors handle Escape before navigating up one level.
function navigateEscape(e,goBack){
  if(e.key!=="Escape"||consumedKey(e))return;
  e.preventDefault();
  if(!e.repeat)goBack();
}
$("fileViewer").addEventListener("keydown",e=>{
  if(!$("choicePanel").open||$("choicePanel").inert)navigateEscape(e,messageFiles.back);
});
$("modal").addEventListener("keydown",e=>{
  // WebKit can send Escape to the underlying form during a Tab wrap.
  if($("choicePanel").open)return;
  if(modalBack||$("modal").matches(".fileBrowser,.taskEditor"))navigateEscape(e,back);
});
window.bridgeBack=()=>{
  lastSurfaceTap=null;
  if(tour.active())return tour.stop(true);
  if($("choicePanel").open&&!$("choicePanel").inert){pickers.cancel();return true;}
  if($("fileViewer").open){messageFiles.back();return true;}
  if($("modal").open){back();return true;}
  if($("agentDialog").open){backChild();return true;}
  if($("agents").open){closeAgents();return true;}
  if(mobile&&phone.recording()){phone.cancel();return true;}
  if(cancelModelPicker())return true;
  if(conversationNav.back())return true;
  if(pairingRequest){withdrawPairing();return true;}
  if(mobile&&computers.backFromScan()){retireScan();return true;}
  return false;
};
$("agentToggle").onclick=()=>openAgents();
$("agentsClose").onclick=closeAgents;
$("agents").oncancel=e=>{e.preventDefault();closeAgents();};
$("agents").onclick=e=>{
  if(!mobile&&e.target===$("agents")&&e.clientX<e.target.getBoundingClientRect().left)closeAgents();
};
$("agentClose").onclick=closeChild;
$("agentBranch").onclick=()=>childList();
$("agentBack").onclick=backChild;
$("agentDialog").onkeydown=e=>{
  if(e.key!=="Escape"||consumedKey(e)||!childReading?.up)return;
  e.preventDefault();
  if(!e.repeat)backChild();
};
$("agentDialog").oncancel=e=>{e.preventDefault();backChild();};
function closeSheet(){leaveDialog(dismiss,$("close"));}
$("close").onclick=closeSheet;
$("modal").oncancel=e=>{e.preventDefault();if(e.cancelable)back();else dismiss();};
function status(label,cls="",compact=label){
  const live=$("live"),style="status "+cls;
  const text=mobile?compact:label;
  if(text===label)live.removeAttribute("aria-label");
  else if(live.getAttribute("aria-label")!==label)live.setAttribute("aria-label",label);
  live.toggleAttribute("hidden",!label);
  syncPlainText(live,text);
  if(live.className!==style)live.className=style;
}
let sidebar,drawer,openingFocus,openingRoster;
const isConnecting=()=>openingRoster===cycle;
// Read positions are local presentation state. Never use a read to subscribe,
// attach to another engine or fetch the transcripts of inactive tasks.
const taskReplies=(()=>{
  const storageKey=id=>"taskReplies.v1:"+(id||"console");
  const unsaved=new Map();
  let store,baseline,entries=new Map(),opening=0,frame=0;
  function merge(key,at,read=false,ref){
    if(!Number.isSafeInteger(at)||at<baseline||at===baseline&&!ref)return false;
    const old=entries.get(key);
    if(ref&&ref===old?.ref&&old.read)read=true;
    if(old&&(old.at>at||old.at===at&&(old.read||!read)))return false;
    entries.set(key,{at,read,ref});
    return true;
  }
  function save(){
    if(entries.size>1024){
      const sorted=[...entries].sort((a,b)=>b[1].at-a[1].at);
      baseline=Math.max(baseline,sorted[1024][1].at);
      entries=new Map(sorted.slice(0,1024));
    }
    const data={baseline,entries:[...entries]};
    try{localStorage.setItem(store,json(data));unsaved.delete(store);}
    catch{unsaved.set(store,data);}
  }
  function load(){
    try{
      const data=JSON.parse(localStorage.getItem(store));
      if(Number.isSafeInteger(data?.baseline)&&Array.isArray(data.entries)){
        baseline=data.baseline;
        for(const [key,value] of data.entries)merge(key,value.at,value.read,value.ref);
        return true;
      }
    }catch{}
    return false;
  }
  function start(){
    store=storageKey(execution.key(target?.to.id||"console"));
    entries.clear();baseline=Date.now();
    // Storage can still return yesterday's copy after a failed write.
    // Merge only this computer's unsaved progress, then retry persistence.
    const found=load(),prior=unsaved.get(store);
    if(prior){
      baseline=found?Math.max(baseline,prior.baseline):prior.baseline;
      for(const [key,value] of prior.entries)merge(key,value.at,value.read,value.ref);
    }
    if(prior||!found)save();
  }
  function forget(id){
    const base=storageKey(id),belongs=k=>k===base||k.startsWith(base+"@");
    for(const k of unsaved.keys())if(belongs(k))unsaved.delete(k);
    try{for(const k of Object.keys(localStorage))if(belongs(k))localStorage.removeItem(k);}catch{}
  }
  const unread=key=>entries.get(key)?.read===false;
  function repaint(){
    for(const row of document.querySelectorAll(".entry[data-thread]"))taskDot(row,row.dataset.thread);
  }
  window.addEventListener("storage",e=>{
    if(e.key===store&&e.newValue&&load())repaint();
  });
  function observe(rows){
    let changed=false;
    for(const row of rows){
      if(!row.reply_at&&!entries.has(row.session))continue;
      const key=threadKey(row);
      // A new managed task can receive its native ID after the first watch.
      const early=row.thread_ref&&entries.get(row.session);
      if(early){
        merge(key,early.at,early.read,early.ref);
        entries.delete(row.session);changed=true;
      }
      if(merge(key,row.reply_at,false,row.reply_ref))changed=true;
    }
    if(changed){save();repaint();visible();}
  }
  function opened(row){
    opening=row&&entries.get(threadKey(row))?.at||0;
  }
  function source(row){
    if(!row.managed||row.state!=="idle"||!row.thread_ref||row.pending_count)return row;
    const key=threadKey(row),entry=entries.get(key),log=namesByThread.get(key);
    // Reading the reply clears the dot, not the draft. Reselecting the
    // highlighted task must not swap in an older idle binding mid-edit.
    if(current?.state==="history"&&current.project===row.project&&
      threadKey(current)===key&&editingDraft())return current;
    // An external client can finish a newer turn while the managed timeline
    // is idle. Only a click can open the newer authorized history reader.
    return entry&&!entry.read&&entry.at>(row.reply_at||0)&&log?.reply_at===entry.at&&
      log.project===row.project?log:row;
  }
  function visible(){
    if(frame||!current||!snapshot)return;
    const key=threadKey(current),ref=snapshot.reply_ref;
    if(!unread(key)&&(!ref||ref===entries.get(key)?.ref))return;
    frame=requestAnimationFrame(()=>{
      frame=0;
      if(!current||!snapshot||snapshot.readFailed||$("scroll").inert||document.hidden||!document.hasFocus()||
        $("shell").hidden||tour.active()||document.querySelector("dialog[open]")||!nearEnd())return;
      if(!snapshot.events.some(e=>e.role==="assistant"&&!e.streaming))return;
      // A landscape keyboard can leave only the message actions at the tail.
      // Scrolling the reply into view or closing the keyboard checks again.
      const view=$("scroll"),tail=$("messages").lastElementChild;
      if(!view.clientHeight||tail?.matches(".msg:not(.me)")&&
        !visibleWithin(tail.querySelector(".bubble"),view)&&!visibleWithin(tail.querySelector(".replyFiles"),view))return;
      const key=threadKey(current),entry=entries.get(key),ref=snapshot.reply_ref;
      // An old view can still be on screen when the list gets ahead of watch.
      if(entry&&!entry.read){
        // A saved log reply can outlive its index page. A managed watch
        // confirms it by completion time, a shared CLI by the exact turn.
        // Keep the opening fallback only for legacy unreferenced replies.
        const at=snapshot.reply_at||(entry.ref?0:opening);
        const visible=entry.ref&&!ref&&Array.isArray(snapshot.visible_reply_refs)&&
          snapshot.visible_reply_refs.includes(entry.ref);
        if(!visible&&(ref&&entry.ref?ref!==entry.ref:entry.at>at))return;
      }
      // In a shared CLI the completed watch often precedes the library by
      // one poll. Remember that exact turn, never a guessed completion time.
      if(!entry&&!ref||entry?.read&&(!ref||entry.ref===ref))return;
      entries.set(key,{at:entry?.at??baseline,read:true,ref:ref||entry?.ref});
      save();repaint();
    });
  }
  window.addEventListener("focus",visible);
  document.addEventListener("visibilitychange",visible);
  document.addEventListener("close",visible,true);
  return {start,forget,observe,opened,unread,visible,source};
})();
// Desktop keeps filters across layouts. Phone remembers only the unfiltered
// page depth until the computer or workspace changes.
const railFilter={query:"",project:"",sort:"recent"};
const compactWindow=matchMedia("(max-width: 760px), (max-height: 340px)");
// The drawer and the sidebar have different headers and row heights. Keep
// one visible task, without walking the full list on every scroll.
function rememberRail(pane){
  const top=pane.scrollTop;
  if(top<=0){railFilter.position=null;return;}
  const rect=pane.getBoundingClientRect();
  const middle=rect.top+rect.height/2;
  const x=rect.left+rect.width/2;
  if(x<0)return; // The drawer is still sliding in. Keep the last visible anchor.
  const row=document.elementFromPoint(x,middle)?.closest(".entry[data-thread]");
  const visible=pane.contains(row);
  railFilter.position={top,thread:visible?row.dataset.thread:null,
    offset:visible?row.getBoundingClientRect().top-middle:0};
}
function restoreRail(pane,position){
  const row=position.thread&&pane.querySelector('.entry[data-thread="'+CSS.escape(position.thread)+'"]');
  if(!row){pane.scrollTop=position.top;return;}
  const rect=pane.getBoundingClientRect();
  pane.scrollTop+=row.getBoundingClientRect().top-rect.top-rect.height/2-position.offset;
}
$("sessionPane").onscroll=()=>{
  if(sidebar&&!compactWindow.matches)rememberRail($("sessionPane"));
};
$("dialogBody").addEventListener("scroll",()=>{
  if(mobile||!drawer?.panel||!compactWindow.matches)return;
  if(drawer.restoring)rememberPreview(drawer.restoring);
  else rememberRail($("dialogBody"));
});
// Only follow keyboard navigation. A visible focus ring may survive a wheel
// scroll or touch pan while the reader is deliberately looking elsewhere.
let taskKeys=false,dialogKeys=false;
document.addEventListener("keydown",e=>{
  if(!consumedKey(e))dialogKeys=true;
  taskKeys=!consumedKey(e)&&(["Tab","ArrowDown","ArrowUp"].includes(e.key)||
    e.target instanceof HTMLElement&&e.target.matches(".historyFilters :is(select,.fieldPicker),.historyPanel .more"));
},true);
for(const type of ["pointerdown","wheel"])document.addEventListener(type,()=>{taskKeys=dialogKeys=false;},{capture:true,passive:true});
function taskControl(pane){
  // WebKit can retain pointer focus styling even after an explicit arrow key.
  const active=document.activeElement;
  if(taskKeys&&pane.contains(active)&&active.matches(".entry[data-session],.historyPanel .more,.historyFilters :is(select,.fieldPicker)"))
    return active;
}
function taskSelector(item){
  if(!item)return;
  if(item.dataset.session)return `.entry[data-session="${CSS.escape(item.dataset.session)}"]`;
  if(item.matches(".more"))return ".historyPanel .more";
  if(item.matches(".fieldPicker"))return "#"+item.id;
  return item.matches("#sideProject,#projectFilter")?"#sideProject,#projectFilter":"#sideOrder,#historyOrder";
}
function revealDrawerSelection(){
  const body=$("dialogBody"),row=body.querySelector(".entry.selected");
  if(!row)return;
  row.scrollIntoView({block:"nearest"});
  if(drawerVisit)drawerVisit.revealed={top:body.scrollTop,width:body.clientWidth,height:body.clientHeight};
}
// WebKit can adjust scrollTop *before* delivering a viewport resize. Only
// relinquish the initial selection on a scroll in the original layout.
$("dialogBody").addEventListener("scroll",({target})=>{
  const pinned=drawerVisit?.revealed;
  if(pinned&&Math.abs(pinned.top-target.scrollTop)>2&&!reflowing(target,pinned))delete drawerVisit.revealed;
},{passive:true});
function revealTaskControl(pane){
  const field=document.activeElement;
  if(pane===$("dialogBody")&&drawerVisit?.revealed&&$("modal").classList.contains("navDrawer")&&
     (field===$("dialogTitle")||field===$("close")))return revealDrawerSelection();
  // In a very short, narrow drawer search scrolls with the results.
  if(pane.contains(field)&&field.matches(".drawerTools input")&&getComputedStyle(field.parentElement).position==="static")
    return field.scrollIntoView({block:"nearest"});
  taskControl(pane)?.scrollIntoView({block:"nearest",inline:"nearest"});
}
const taskLayout=new ResizeObserver(changes=>{
  for(const {target} of changes){
    const control=document.activeElement;
    if(dialogKeys&&target!==$("sessionPane")&&!drawer&&target.contains(control)&&control.matches("button,input,select,textarea,a,summary")){
      // The nested directory decides whether the focused row should follow a resize.
      if(!control.closest(".fileScroll"))control.scrollIntoView({block:"nearest",inline:"nearest"});
    }else revealTaskControl(target);
  }
});
taskLayout.observe($("sessionPane"));
taskLayout.observe($("dialogBody"));
taskLayout.observe($("agentRows"));
// Never transfer a press to a neighbour when the original row disappeared.
function restoreTaskControl(pane,anchor,selector,positioned=false){
  if(!taskKeys||document.activeElement!==anchor||!positioned&&pane.scrollTop)return;
  let item=pane.querySelector(selector);
  if(!item&&selector.startsWith(".entry[")){
    const boundary=pane.querySelector(".historyPanel .more");
    if(boundary?.pageOffset!=null)item=boundary;
  }
  if(!item)return;
  item.focus({preventScroll:true,focusVisible:true});
  revealTaskControl(pane);
}
function mountSidebar(selector){
  if(mobile)return;
  $("shell").classList.toggle("compact",compactWindow.matches);
  sidebar=compactWindow.matches?null:historyPanel($("filter"),railFilter);
  $("taskScope").replaceChildren(...(sidebar?[sidebar.filters]:[]),$("count"));
  $("recent").replaceChildren(...(sidebar?[sidebar.root]:[]));
  $("roster").replaceChildren();
  $("count").hidden=true;
  if(sidebar){
    const panel=sidebar,position=railFilter.position,reveal=railFilter.reveal;
    delete railFilter.reveal;
    const pane=$("sessionPane");
    if(selector){
      pane.focus({preventScroll:true});
      openingFocus={anchor:pane,selector};
    }
    panel.start(()=>{
      if(sidebar!==panel)return;
      openingFocus=null;
      if(pane.scrollTop)return;
      if(selector)return restoreTaskControl(pane,pane,selector);
      const chosen=reveal&&reveal===current?.session&&pane.querySelector(".entry.selected");
      if(chosen)chosen.scrollIntoView({block:"nearest"});
      else if(position)restoreRail(pane,position);
    });
    // Start the index before resetting a remounted rail. Setting scrollTop
    // can force the first visible layout while the request is still waiting.
    pane.scrollTop=0;
  }
}
function focusFilter(field,range){
  field.focus({preventScroll:true});
  const pane=$("dialogBody");
  if(inDialog(field)&&pane.contains(field)&&getComputedStyle(field.parentElement).position==="static"){
    const rect=field.getBoundingClientRect(),viewport=pane.getBoundingClientRect();
    if(rect.top<viewport.top||rect.bottom>viewport.bottom)pane.scrollTop=0;
  }
  if(range)field.setSelectionRange(...range);
  if(field.closest(".drawerTools"))revealTaskControl($("dialogBody"));
}
function filterRange(){
  const field=document.activeElement;
  return field?.matches("#filter,.drawerTools input")?[field.selectionStart,field.selectionEnd,field.selectionDirection]:null;
}
compactWindow.addEventListener("change",()=>{
  if(mobile||$("shell").hidden)return;
  // A fast resize back to the rail can preempt the drawer's first page.
  const waiting=openingFocus?.anchor===document.activeElement&&(!openingFocus.top||inDialog(openingFocus.top))?openingFocus:null;
  const range=filterRange();
  const item=taskControl($("sessionPane"))||(drawer&&taskControl($("dialogBody")));
  const selector=taskSelector(item)||taskKeys&&waiting?.selector;
  // Navigation buttons can disappear before the next Tab. Keep a keyboard
  // target without opening a drawer just because the sidebar was hidden.
  const focus=dialogKeys?document.activeElement:null;
  const toMenu=focus?.closest("aside .navActions,aside .railFooter,#splitter");
  const toRail=focus?.matches("#drawerQuota")?document.querySelector("aside .quotaRing"):
    focus?.matches("#disconnect")?$("settings"):focus?.matches(".drawerTools .primary")?$("new"):
    focus?.matches("#drawerFiles")?$("computerFiles"):focus?.matches("#switcher,.navDrawer #close")?$("filter"):null;
  openingFocus=null;
  if($("modal").matches("[open].navDrawer"))dismiss();
  mountSidebar(selector);controls();
  if($("resetRail"))desktopLayout.syncReset();
  if(sidebar){
    if(range)focusFilter(sidebar.search,range);
    else if(toRail)(toRail.disabled||toRail.hidden?sidebar.search:toRail).focus({preventScroll:true});
  }else if(range||selector){
    $("switcher").focus({preventScroll:true});
    workspaceMenu(!!range,range,null,selector);
  }else if(toMenu)$("switcher").focus({preventScroll:true});
});
function nearEnd(newContent=false){
  const s=$("scroll"),plan=pages.readingPlan;
  // A long plan may now fit the transcript while the reader is still
  // halfway through the final, independently scrolling note.
  if(plan&&s.contains(plan)&&visibleWithin(plan,s)&&!atTail(plan))return false;
  pages.readingPlan=null;
  // The first long reply can push selected text or a focused control
  // out of a transcript that previously fit on screen.
  const selection=getSelection();
  // A long output may still be visible after scrolling past the selection.
  const range=selection&&!selection.isCollapsed&&selection.getRangeAt(0);
  const reader=range?selection.focusNode?.parentElement:
    document.activeElement?.matches(":focus-visible")?document.activeElement:null;
  if(reader?.closest(".msg,.activityLog,.record,.steps,.note,.delta")&&s.contains(reader)&&visibleWithin(range||reader,s))return false;
  // The last text can still be in view above newly verified file cards.
  // A settings-only refresh must not pull that text out of view.
  if(s.scrollTop===pages.previewTop)return newContent;
  // A scroll event for the old layout may arrive before ResizeObserver.
  // Keep the previous follow intent until the new viewport is measured.
  return reflowing(s,pages)?$("latest").hidden:atTail(s);
}
function end(){
  const s=$("scroll");
  pages.readingPlan=null;
  pages.previewTop=undefined;
  s.scrollTop=s.scrollHeight;
  rememberReading(s,pages,true);
  $("latest").hidden=true;
  taskReplies.visible();
}
$("latest").onclick=()=>{
  if($("latest").matches(":focus-visible"))$("scroll").focus({preventScroll:true});
  end();
};
// Keep following the last line while the viewport or composer changes size.
// When the user is reading earlier messages, never pull them back down.
new ResizeObserver(()=>{
  if($("scroll").hidden)return;
  reflowReader($("scroll"),pages);
  $("latest").hidden=pages.following;
  if(pages.following)taskReplies.visible();
}).observe($("scroll"));
new ResizeObserver(()=>{
  // Back may have already placed the focused control in the new viewport.
  const view=$("agentMessages");
  if(childReading&&reflowing(view,childReading))reflowReader(view,childReading);
}).observe($("agentMessages"));
// A newly loaded formula font can grow the transcript without resizing
// its viewport. Never override a scroll that has not yet fired its event.
document.fonts?.addEventListener("loadingdone",()=>{
  for(const [view,state] of [[$("scroll"),pages],[$("agentMessages"),childReading]]){
    if(state?.following&&view.scrollTop===state.top&&view.querySelector("bridge-formula"))
      reflowReader(view,state);
  }
});
// Keep a keyboard target through reflow until the reader scrolls away.
function followFileFocus(body,selector){
  const screen={};
  const focusedRow=()=>document.activeElement?.matches(selector)&&
    body.contains(document.activeElement)?document.activeElement:null;
  let progress;
  body.addEventListener("focusin",()=>{progress=null;screen.top=null;});
  body.addEventListener("scroll",()=>{
    const row=focusedRow();
    if(!row||reflowing(body,screen)||body.scrollTop===screen.top)return;
    const span=body.scrollHeight-body.clientHeight;
    progress=span&&!visibleWithin(row,body)?body.scrollTop/span:null;
    screen.top=body.scrollTop;
  },{passive:true});
  new ResizeObserver(()=>{
    const row=focusedRow();
    if(row){
      if(progress==null)row.scrollIntoView({block:"nearest"});
      else body.scrollTop=progress*(body.scrollHeight-body.clientHeight);
    }
    screen.width=body.clientWidth;screen.height=body.clientHeight;screen.top=body.scrollTop;
  }).observe(body);
}
if(mobile)followFileFocus($("dialogBody"),".copyList .settingsItem:focus-visible");
followFileFocus($("attachments"),"button:focus-visible");
// A tap within the last line can leave a short suffix after the caret.
function caretNearEnd(field){
  const at=field.selectionEnd;
  if(at===field.value.length)return true;
  const em=parseFloat(getComputedStyle(field).fontSize);
  return (field.value.length-at)*em<field.clientWidth-em*2&&!field.value.includes("\n",at);
}
function draftView(box){
  const {width,padding,fontSize,lineHeight,fontFamily,fontWeight,letterSpacing,overflowWrap,borderWidth}=getComputedStyle(box);
  return {style:{width,padding,fontSize,lineHeight,fontFamily,fontWeight,letterSpacing,overflowWrap,borderWidth},
    width:box.clientWidth,height:box.clientHeight,top:box.scrollTop,scrollHeight:box.scrollHeight};
}
// A keyboard, rotation or a turn change can rewrap a long draft.
// Measure the active end without focusing the editor or opening the IME.
function revealDraft(box,prior,view=draftView(box)){
  if(!view.height||box.scrollHeight<=view.height)return;
  if(prior&&prior.height<=view.height&&json(prior.style)===json(view.style))return;
  const at=box.selectionDirection==="backward"?box.selectionStart:box.selectionEnd;
  if(!prior&&at===box.value.length){box.scrollTop=box.scrollHeight;return;}
  const prefix=el("textarea");
  prefix.rows=1;prefix.inert=true;
  Object.assign(prefix.style,{position:"fixed",top:"0",left:"0",visibility:"hidden",minHeight:"0"});
  prefix.value=box.value.slice(0,at);
  document.body.append(prefix);
  try{
    if(prior){
      // Do not follow a selection the user scrolled away from.
      Object.assign(prefix.style,prior.style);
      const end=prefix.scrollHeight-prior.top;
      if(end<=0||end-prefix.clientHeight>=prior.height){
        // Native reflow can jump to an offscreen caret. Keep the same
        // reading position relative to the rewrapped text instead.
        if(prior.scrollHeight>prior.height)
          view.top=box.scrollTop=prior.top*view.scrollHeight/prior.scrollHeight;
        return;
      }
    }
    Object.assign(prefix.style,view.style);
    const bottom=prefix.scrollHeight,top=bottom-prefix.clientHeight;
    view.top=box.scrollTop=Math.max(bottom-view.height,Math.min(view.top,top));
  }finally{prefix.remove();}
}
// Follow the active end across keyboard, padding and width changes.
// Keep a deliberate scroll away from the selection, even on the last line.
const watchDraft=(()=>{
  // A toolbar button or dialog can own focus while the composer rewraps.
  // Keep its previous view separate from the dialog's own editor.
  const views=new WeakMap();
  const size=new ResizeObserver(entries=>{
    for(const {target:field} of entries){
      if(!field.isConnected){size.unobserve(field);continue;}
      const prior=views.get(field);
      if(!prior||!field.clientHeight)continue;
      const view=draftView(field);
      if(prior.following&&field.selectionDirection!=="backward"&&caretNearEnd(field)){
        if(view.height<prior.height||json(view.style)!==json(prior.style))
          view.top=field.scrollTop=field.scrollHeight;
      }else revealDraft(field,prior,view);
      remember(field,view);
    }
  });
  function remember(field,view){
    view.top=field.scrollTop;
    view.scrollHeight=field.scrollHeight;
    view.following=view.scrollHeight-view.top<=view.height+(parseFloat(view.style.lineHeight)||0);
    views.set(field,view);
  }
  function watch(field){
    // A programmatic edit or restore supersedes the previous reading
    // position, even when its resize notification is still queued.
    if(!views.has(field))size.observe(field);
    remember(field,draftView(field));
  }
  document.addEventListener("focusin",({target})=>{
    if(!target.matches("textarea"))return;
    const prior=views.get(target);
    // Tab can scroll a collapsed caret back into view before focusin.
    // Leave a pointer's new insertion point and pending reflows alone.
    if(dialogKeys&&prior&&prior.width===target.clientWidth&&prior.height===target.clientHeight&&
       prior.scrollHeight===target.scrollHeight)target.scrollTop=prior.top;
    if(!prior)watch(target);
  });
  function trackScroll({target}){
    const prior=views.get(target);
    if(prior&&target.clientWidth===prior.width&&target.clientHeight===prior.height)remember(target,prior);
  }
  document.addEventListener("focusout",event=>{
    // The final arrow-key scroll can still be queued when Tab moves on.
    if(event.target.id==="text")trackScroll(event);
    else if(views.delete(event.target))size.unobserve(event.target);
  });
  document.addEventListener("scroll",trackScroll,true);
  return watch;
})();
function keyboardDecision(field){
  return dialogKeys&&field?.matches("#decisions .row button");
}
// Native tabbing can stop underneath the sticky reply actions. The keyboard
// can also shrink the panel after focus was already placed.
function revealDecisionField(){
  const field=document.activeElement;
  const group=field?.closest("#decisions .answerField");
  if(!group&&!keyboardDecision(field))return;
  const error=group?.querySelector(".answerError");
  field.scrollIntoView({block:"nearest"});
  // Options and a group's error can be a whole viewport apart.
  if(error&&!field.matches(".choice"))error.scrollIntoView({block:"nearest"});
}
$("decisions").addEventListener("focusin",e=>{
  if(e.target.matches(":focus-visible"))requestAnimationFrame(revealDecisionField);
});
// A multiline edit can grow underneath the sticky reply buttons
// without resizing the panel itself.
$("decisions").addEventListener("input",()=>requestAnimationFrame(revealDecisionField),true);
// An approval preview can reflow while the panel stays at its minimum.
const decisionLayout=new ResizeObserver(revealDecisionField);
decisionLayout.observe($("decisions"));decisionLayout.observe($("shell"));
function trackTranscript(event){
  const view=$("scroll");
  // Ignore stale scroll events during resize. A new scrollbar caused by
  // an append must record its position before ResizeObserver follows it.
  if(view.hidden||event&&reflowing(view,pages))return;
  const up=view.scrollTop<pages.top;
  rememberReading(view,pages,atTail(view));
  if(view.scrollTop!==pages.previewTop||pages.following)pages.previewTop=undefined;
  $("latest").hidden=pages.following;
  if(pages.following)taskReplies.visible();
  // Focusing the paging control can itself scroll to the top. Wait for
  // activation so a warm cache cannot remove the button before Enter.
  if(event&&up&&pages.top<240&&!pages.failed&&document.activeElement!==$("earlier"))loadEarlier();
}
$("scroll").onscroll=trackTranscript;
// Opening a long command can push the last reply below the viewport
// without changing scrollTop or the scroll container's dimensions.
function trackDetails(event){
  const {target,currentTarget}=event;
  if(!target.matches("details"))return;
  // Toggle does not bubble. Populate the first expansion during capture
  // so both readers measure the final height and retire tail-following.
  if(target.open)target.materializeTool?.();
  if(currentTarget===$("scroll"))trackTranscript(event);
  else if(childReading?.frame.contains(target))childReading.onscroll();
}
$("scroll").addEventListener("toggle",trackDetails,true);
$("agentMessages").addEventListener("toggle",trackDetails,true);
$("earlier").onclick=()=>loadEarlier();
let liveAssistant=false,streamReady=false,flowPaused=false,flowReplyTurn,flowRevision=0;
// Feed removes an assistant item independently of watch publishing its
// history row. Keep the last rendered text until that handoff, or suppress
// the item's late deltas if watch already published it.
const streamedReplies=new Map();
// One delayed stream read can outlast several watch transitions. Remember
// only confirmed turn IDs, and renew an outstanding cursor before eviction.
const endedFlowTurns=new Set();
function retireFlowTurn(turn){
  if(!turn||endedFlowTurns.has(turn))return;
  if(endedFlowTurns.size===12){endedFlowTurns.clear();++flowRevision;}
  endedFlowTurns.add(turn);
}
function finishedFlowTurn(turn,view=snapshot){
  if(!turn||turn===view?.active_turn)return false;
  const last=view?.last_turn;
  return endedFlowTurns.has(turn)||turn===last?.id&&["completed","failed","interrupted"].includes(last.status);
}
const recordedReply=(view,part)=>part.message_ref&&view?.events.find(e=>!e.streaming&&e.message_ref===part.message_ref);
function replyParts(parts){
  const seen=new Set(),visible=[];
  for(const part of parts){
    if(part.role!=="assistant"||!part.text?.trim()){visible.push(part);continue;}
    const id=part.message_ref||part.id;
    seen.add(id);
    let r=streamedReplies.get(id);
    const turn=part.turn||snapshot?.active_turn;
    if(!r||r.waiting||r.settled&&turn&&turn!==r.turn&&!part.append){
      // An interrupted turn can publish a partial without its message_ref.
      r={turn,settled:finishedFlowTurn(part.turn)||!!recordedReply(snapshot,part)};
      streamedReplies.set(id,r);
    }
    r.part=part;r.index=visible.length;
    if(!r.settled)visible.push(part);
  }
  // Share Feed's 12-part bound even if watch stays offline across many items.
  let room=12-parts.length;
  for(const [id,r] of [...streamedReplies].reverse()){
    if(seen.has(id))continue;
    if(r.settled||room<=0)streamedReplies.delete(id);
    else{r.waiting=true;room--;visible.splice(r.index,0,r.part);}
  }
  return visible;
}
function settleReplies(view,waiting){
  if(!streamedReplies.size)return;
  // On older hosts without item references, only compare newly appended
  // text. A new history position can replace at most one item.
  const tail=snapshot?.events.findLast(e=>!e.streaming&&e.position!=null);
  const at=tail?view.events.findIndex(e=>e.position===tail.position):
    view.events.findLastIndex(e=>e.role==="user"||e.role==="peer");
  const rows=tail&&at<0||!snapshot&&view.active_turn?[]:
    view.events.slice(at+1).filter(e=>e.role==="assistant"&&!e.streaming&&e.position!=null&&e.text);
  const settled=new Map(),fallback=streamReady?[]:view.events.filter(e=>e.streaming);
  const partial=current.managed&&streamedReplies.size===1&&fallback.length===1&&fallback[0];
  for(const [id,r] of streamedReplies){
    if(r.settled)continue;
    const part=r.part;
    // A delta can already belong to the next turn before watch catches up.
    const ended=finishedFlowTurn(r.turn,view)||!view.active_turn&&waiting.includes(r);
    const index=part.message_ref?-1:rows.findIndex(e=>(!r.turn||!e.turn||r.turn===e.turn)&&
      (e.text.startsWith(part.text)||e.truncated&&part.text.startsWith(e.text)||part.clipped&&e.text.endsWith(part.text)));
    const record=index>=0?rows.splice(index,1)[0]:recordedReply(view,part);
    if(!record&&!ended&&!fallback.length){r.turn??=view.active_turn;continue;}
    const key=json(["assistant",id]);
    const row=partial&&r.waiting&&Array.from($("flow").children).find(node=>node.partKey===key);
    // A managed watch may extend one matching partial while stream reconnects.
    // Keep the same reply row without treating the partial as a receipt.
    if(!record&&row&&part.turn&&part.turn===view.active_turn&&
       (!partial.turn||partial.turn===part.turn)&&(!partial.message_ref||partial.message_ref===part.message_ref)&&
       partial.role==="assistant"&&partial.text?.startsWith(part.text)){
      const follow=nearEnd();
      r.part={...part,text:partial.text};
      syncAssistantStream(row.lastElementChild,partial.text);
      if(follow)end();
      continue;
    }
    settled.set(key,record);
    if(r.waiting)streamedReplies.delete(id);
    else r.settled=true;
  }
  if(!settled.size)return;
  liveAssistant=[...streamedReplies.values()].some(r=>!r.settled);
  // Keep the old layout until draw has measured the reader's position.
  return settled;
}
// Stream and watch are independent. Whichever arrives second must remove
// duplicate output without touching other streamed text or its selection.
const toolPart=item=>item.id&&["command","patch"].includes(item.role);
// The final plan may be rewritten. Only the host's turn-scoped ID can
// identify it. Managed history does not repeat the turn on every row.
const recordedPlan=(part,events)=>part.role==="plan"&&part.turn&&part.id&&events?.find(e=>
  e.role==="plan"&&e.id===part.id&&(!e.turn||e.turn===part.turn)&&!e.streaming&&e.text?.trim());
function retiredOutput(item,events){
  // Assistant rows have their own selection-preserving handoff. A new turn
  // can stream before watch has announced it, so a mismatch is not an end.
  if(item.role==="assistant")return false;
  if(finishedFlowTurn(item.turn)||recordedPlan(item,events))return true;
  // A start row, or a result with no output yet, cannot replace the only
  // visible command output. Tool IDs already include the turn on newer hosts.
  const replied=flowReplyTurn===(item.turn??null);
  return toolPart(item)&&events?.some(e=>e.kind==="tool"&&e.id===item.id&&
    (!e.turn||!item.turn||e.turn===item.turn)&&
    (replied&&e.output===item.text||
     (replied||e.output)&&["done","failed","denied"].includes(e.status)));
}
// The stream and history are read in parallel. Keep the current flow in its
// normal bounded buffer until its first history frame can place it in context.
// A failed history read must not strand the only available live output.
function syncFlowVisibility(){
  const pane=$("flow");
  pane.hidden=!pane.childElementCount||(!snapshot&&!watchError&&has("history"));
}
// A finished command may move to a collapsed group while someone is
// copying its live output. Keep only that selected row until deselection.
let pickedOutput;
function selectedOutput(){
  const s=getSelection();
  if(!s?.rangeCount||s.isCollapsed||!has("stream"))return;
  const row=s.anchorNode?.parentElement?.closest(".delta");
  if(row?.parentNode===$("flow")&&toolPart(row.flowPart)&&row.contains(s.focusNode)&&
      visibleWithin(s.getRangeAt(0),$("scroll")))return row;
}
document.addEventListener("selectionchange",()=>{
  if(!pickedOutput||pickedOutput===selectedOutput())return;
  const row=pickedOutput;
  pickedOutput=null;
  if(!row.isConnected)return;
  const bottom=nearEnd(),restore=!bottom&&transcriptAnchor($("messages"));
  row.remove();
  syncFlowVisibility();
  if(bottom)end();else restore?.();
});
function reconcileFlow(events,selected){
  const pane=$("flow");
  for(const row of [...pane.children]){
    if(!retiredOutput(row.flowPart,events))continue;
    if(row===selected)pickedOutput=row;
    else row.remove();
  }
  syncFlowVisibility();
}
function renderFlow(parts,trackReplies=false){
  flowPaused=false;
  if(trackReplies)parts=replyParts(parts);
  else{streamedReplies.clear();endedFlowTurns.clear();++flowRevision;}
  const pane=$("flow"),was=liveAssistant;
  // Polling may skip the empty frame between turns. A reply can retire
  // only its own turn's tools. Legacy frames without a turn share null.
  const reply=parts.findLast(p=>p.role==="assistant"&&p.text?.trim());
  liveAssistant=!!reply;
  if(reply)flowReplyTurn=reply.turn??null;
  else if(!parts.length)flowReplyTurn=undefined;
  // Keep the stream's complete append baseline, but don't reinsert a command
  // already shown in history on every new chunk of the assistant's reply.
  const visible=parts.filter(p=>!retiredOutput(p,snapshot?.events));
  const bottom=nearEnd(visible.length>0),held=messageFiles.pressedAnchor(bottom&&end);
  const selected=trackReplies&&visible.length<12&&selectedOutput();
  const preview=!was&&liveAssistant&&watchHandoff(visible,bottom,true);
  if(was!==liveAssistant&&snapshot?.events.some(e=>e.streaming||e.kind==="tool"))draw(snapshot);
  const prior=new Map(Array.from(pane.children,row=>[row.partKey,row]));
  const keyOf=item=>json([item.role,item.message_ref||item.id]);
  // Resets (including lost access) and a full live window take precedence.
  pickedOutput=null;
  if(selected&&!visible.some(p=>keyOf(p)===selected.partKey)){
    pickedOutput=selected;
    // Earlier parts can retire in the same frame. Keep this row ahead
    // of surviving later parts and anything newly appended.
    const next=visible.findIndex(p=>{
      const row=prior.get(keyOf(p));
      return !row||(selected.compareDocumentPosition(row)&Node.DOCUMENT_POSITION_FOLLOWING);
    });
    visible.splice(next<0?visible.length:next,0,selected.flowPart);
  }
  const shifted=[];
  const rows=visible.map(item=>{
    const key=keyOf(item),old=prior.get(key);
    const row=old&&old.flowPart.turn===item.turn?old:deltaRow(item.role);
    if(!row.partKey){
      row.partKey=key;
      if(toolPart(item))row.dataset.tool=item.id;
    }else if(!held&&item.clipped&&!item.append&&item.turn&&(!bottom||!getSelection()?.isCollapsed)&&
        (item.role==="assistant"?item.message_ref&&item.message_ref===row.flowPart.message_ref:
          item.id&&item.id===row.flowPart.id)){
      const live=row.lastElementChild;
      const shift=clippedShift(live.replySource??row.flowPart.text,item.text);
      const apply=shift&&replyReading(live,item.text,bottom,{shift});
      if(apply)shifted.push(()=>apply(live));
    }
    row.flowPart=item;
    return row;
  });
  // A preceding command can grow or leave the feed while a later reply
  // is being read. Appending to the last row needs no extra measurement.
  const restore=!bottom&&!held&&rows.some((row,i)=>row.isConnected&&
    (row!==pane.children[i]||i+1<rows.length&&row.lastElementChild.textContent!==visible[i].text))&&readingAnchor(rows);
  const afterRows=restore?[]:null;
  rows.forEach((row,i)=>{
    const item=visible[i];
    const label=({assistant:"正在回复",summary:"思考摘要",command:"命令输出",patch:"文件变更",plan:"执行计划"})[item.role];
    syncPlainText(row.firstElementChild,label+(item.clipped?" · 最近片段":""));
    if(item.role==="assistant")syncAssistantStream(row.lastElementChild,item.text,afterRows);
    else syncPlainText(row.lastElementChild,item.text);
  });
  updateRows(pane,rows);
  syncFlowVisibility();
  if(held)held();
  else if(bottom)end();
  else if(restore){
    restore();
    // A formula can close in the same update that removes an earlier row.
    for(const apply of afterRows)apply();
  }
  for(const apply of shifted)apply();
  if(preview)preview(rows);
  // Appending below a reader can create overflow without a scroll event.
  if(!bottom&&pages.following)trackTranscript();
}
function mergeParts(prior,items){
  return items.map(p=>{
    if(!p.append)return p;
    const base=prior.find(item=>item.id===p.id&&item.role===p.role&&item.turn===p.turn&&item.message_ref===p.message_ref);
    if(!base)throw Error("BAD_CURSOR");
    return {...p,text:base.text+p.text};
  });
}
// Native observations describe the session. Only a deliberate selection becomes a write option.
let liveSettings=null, catalogModel="";
// A turn receipt acknowledges a request, not its settings. Keep this hint
// outside the form and the engine observations. A fresh read retires it.
let awaitingSettings=null;
function requestedSettings(observed){
  const sent=awaitingSettings,turn=snapshot?.active_turn;
  if(!sent)return;
  if(!online||watchError||current.state==="offline"||sent.turn&&turn&&sent.turn!==turn){
    awaitingSettings=null;return;
  }
  const before=sent.before;
  if(before.model!==observed.model||before.effort!==observed.effort)sent.model="";
  if(before.reviewText!==observed.reviewText)sent.reviewer="";
  if(!sent.model&&!sent.reviewer)awaitingSettings=null;
  return sent;
}
const acpModes={
  default:["默认模式","遵循电脑端设置，在需要授权时询问。"],
  plan:["计划模式","先制定计划再执行任务。"],
  "accept-edits":["接受编辑","允许在工作区内直接编辑文件。"],
  auto:["自动模式","由 Antigravity 判断安全操作，对高风险操作请求确认。"]
};
function catalogModels(row){
  // A provider can give the same model ID a different name in another project.
  if(row?.state==="history"&&row.engine==="codex"&&row.project&&row.project!==(catalog?.model_project??catalog?.project))return [];
  return catalog?.harnesses?.[row?.engine]??[];
}
function sessionSettings(){
  const saved=snapshot?.engine_settings||{}, configured=snapshot?.settings||{};
  const native=liveSettings?{...saved,...liveSettings}:saved;
  if(liveSettings?.model&&liveSettings.model!==saved.model)native.effort=liveSettings.effort;
  const model=native.model||snapshot?.current_model||snapshot?.last_model||configured.model||catalogModel;
  const sameModel=!model||model===configured.model;
  const effort=native.effort||(sameModel&&configured.effort)||"";
  const entry=modelOptions.find(m=>m.id===model);
  const modelName=entry?.name||catalogModels(current).find(m=>m.id===model)?.name;
  const fallback=entry?.default_effort;
  const strength=effort||(fallback?"模型默认强度 "+pickers.strength(fallback):"");
  const modelText=[model,strength].filter(Boolean).join(" · ");
  const who=native.reviewer||configured.reviewer;
  const full=["danger-full-access","dangerFullAccess"].includes(native.sandbox)&&native.approval_policy==="never";
  const reviewer=full?"full_access":who==="user"?"user":["auto_review","guardian_subagent"].includes(who)?"auto_review":"";
  const policy=({"on-request":"按需请求","on-failure":"失败时询问",untrusted:"非可信操作时询问",never:"不发起审批"})[native.approval_policy];
  const sandbox=["readOnly","read-only"].includes(native.sandbox)?"只读沙箱":"";
  const noApproval=native.approval_policy==="never"?[full?"完全访问":"",policy,sandbox].filter(Boolean).join(" · "):"";
  const reviewText=[reviewer==="full_access"?"完全访问":reviewer==="user"?"由我审批":reviewer?"Approve for me":"",policy,sandbox].filter(Boolean).join(" · ");
  const permission=current?.engine==="antigravity"?native.permission_mode&&
    (Object.hasOwn(acpModes,native.permission_mode)?acpModes[native.permission_mode][0]:"未知权限模式"):
    ({default:"默认权限",auto:"自动模式",plan:"计划模式",acceptEdits:"接受编辑",bypassPermissions:"跳过权限检查",dontAsk:"不询问"})[native.permission_mode];
  return {model,modelName,effort,modelText,reviewText,reviewer,permission,strength,sandbox,noApproval};
}
function showSettings(){
  const {modelText,reviewText,reviewer,permission}=sessionSettings();
  const menu=$("reviewer"),model=$("model");
  const unknown=current?.state==="history"?"未记录":"未确认";
  const label=permission||(reviewer?reviewText:["审批人"+unknown,reviewText].filter(Boolean).join(" · "));
  menu.dataset.active=reviewer;
  if(menu.options[0].text!==label)menu.options[0].text=label;
  const option=modelText||"模型"+unknown;
  if(model.options.length&&model.options[0].text!==option)model.options[0].text=option;
  menu.dataset.detail=permission||reviewText;
}
const sameReading=(a,b)=>["model","effort","reviewer","approval_policy","sandbox"]
  .every(k=>(a?.[k]??null)===(b?.[k]??null));
function liveOptions(frame){
  // A transport gap or delta without settings is not a model change.
  if(!frame?.model&&!frame?.reviewer&&!frame?.effort&&!frame?.approval_policy&&!frame?.sandbox)return;
  const next={...liveSettings};
  if(frame.model&&frame.model!==next.model)delete next.effort;
  for(const k of ["model","reviewer","effort"])if(frame[k])next[k]=frame[k];
  // Two partial readings must not combine into evidence of full access.
  if("sandbox" in frame||"approval_policy" in frame){
    next.sandbox=frame.sandbox||null;next.approval_policy=frame.approval_policy||null;
  }
  if(json(next)===json(liveSettings))return;
  liveSettings=next;controls();
}
function computerFiles(){
  return catalog?.files&&["machine","custom"].includes(catalog.file_policy?.mode);
}
// Match path components without changing case, significant spaces or parent segments.
function filePathKey(path){
  const value=/^[A-Za-z]:[\\/]/.test(path)?path.replaceAll("\\","/"):path;
  const prefix=value.startsWith("/")?"/":"";
  return prefix+value.split("/").filter(part=>part&&part!==".").join("/");
}
function withinFileScope(project){
  const policy=catalog?.file_policy;
  // Single-task grants may intentionally omit the absolute path.
  if(policy?.mode!=="custom")return true;
  if(!project)return policy.task_files??(current?.file_revision===policy.revision&&current?.task_files===true);
  // Older grants can contain repeated separators or a trailing “/.”.
  const path=filePathKey(project);
  return policy.roots?.some(root=>{
    const base=filePathKey(root);
    return base&&(path===base||path.startsWith(base+"/"));
  });
}
function projectFiles(){
  return catalog?.files&&withinFileScope(current?.project||catalog.project)&&
    (!current?!!catalog.workspace:catalog.machine||!current.project||current.project===catalog.project);
}
async function stream(session,active,signal){
  let since,parts=[],revision=flowRevision,checkedTurn;
  while(active()){
    if(revision!==flowRevision){revision=flowRevision;since=undefined;parts=[];}
    if(!has("stream")&&(streamReady||flowPaused)){
      streamReady=false;since=undefined;parts=[];
      // Interrupt can remove stream before the last partial is recorded.
      renderFlow([],current.state==="active"&&has("history")&&catalog?.write!==false);
    }
    if(document.hidden||!has("stream")){await delay(900);continue;}
    try{
      const priorSettings=liveSettings;
      const frame=await rpc("stream",{session,since},signal);
      if(!active())return;
      if(!has("stream")||revision!==flowRevision)continue;
      const superseded=priorSettings!==liveSettings&&!sameReading(frame,liveSettings);
      if(frame.parts){
        streamReady=true;
        // A managed watch can receive the same feed's new settings first.
        // A delayed frame with the old values still owns its text deltas.
        if(!superseded)liveOptions(frame);
        parts=mergeParts(parts,frame.parts);renderFlow(parts,true);
        // The roster may have reported an active task before turn/start
        // acknowledged its controls. Ask once on actual output. Only the
        // refreshed host capability list can enable steering.
        const turn=snapshot?.active_turn;
        if(turn&&turn!==checkedTurn&&current.managed&&current.engine==="codex"&&
          !refreshing&&online&&!document.hidden&&has("interrupt")&&!has("steer")&&
          frame.parts.some(p=>p.turn===turn&&p.text)){
          checkedTurn=turn;
          refresh();
        }
      }
      // Re-read the feed once if a concurrent watch superseded its settings.
      since=superseded?undefined:frame.cursor;
      await delay(45);
    }catch(err){
      if(!active())return;
      if(revision!==flowRevision)continue;
      since=undefined;parts=[];streamReady=false;
      // Lose the append cursor, not the last frame. A successful frame
      // or a watch handoff can retire its output, a timeout cannot.
      if(has("stream")&&(connectionInterrupted(err)||err.message==="BAD_CURSOR")){
        flowPaused=true;
        for(const reply of streamedReplies.values())if(!reply.settled)reply.waiting=true;
      }else renderFlow([]);
      await delay(1600);
    }
  }
}
// A project catalog may start a CLI. Reading a log alone never probes it.
let historyModels;
let openingModels;
function cancelModelPicker(){
  if(!historyModels?.read&&!openingModels)return false;
  if(historyModels)historyModels.read=null;
  openingModels=null;controls();return true;
}
// Returning to the original field after visiting another control does
// not restore the old request to open a menu.
document.addEventListener("focusin",({target})=>{
  const read=historyModels?.read||openingModels;
  if(read&&read.focus!==target)cancelModelPicker();
});
$("modelPicker").onclick=async()=>{
  let scope=historyModels&&!historyModels.options?historyModels:null;
  if(scope||retryModelRead()||modelRead?.id===version){
    if(scope?.read||openingModels?.id===version)return;
    const id=version,page=sheetPage,revision=observationRevision,focus=document.activeElement;
    const active=()=>version===id&&sheetPage===page&&revision===observationRevision&&focus===document.activeElement&&
      sessionReady()&&!$("modelPicker").disabled;
    // The initial catalog may have failed while the roster came online.
    // Join or retry it on demand before reading another project's models.
    if(!scope||!catalog?.harnesses){
      const opening=openingModels={id,revision,page,focus};
      controls();
      let error;
      try{await (scope?loadCatalog():retryMissingModels());}catch(err){error=err;}
      if(openingModels!==opening)return;
      cancelModelPicker();
      if(!active()||scope?.grant&&(!catalog||scope.grant!==grantKey(catalog)))return;
      if(error)return flash(failure(error));
      if(scope&&!catalog?.harnesses)return flash("仍无法读取模型，请稍后重试。");
      scope=historyModels&&!historyModels.options?historyModels:null;
    }
    if(scope){
      const read=scope.read={revision,page,focus};
      const pending=()=>historyModels===scope&&scope.read===read;
      controls();
      try{
        // Leaving the button cancels opening the menu, not a read that
        // another click on the same view can still join.
        if(scope.probe?.revision!==revision){
          const promise=projectCatalog(scope.project,viewSignal()).finally(()=>{
            if(scope.probe?.promise===promise)scope.probe=null;
          });
          scope.probe={revision,promise};
        }
        const data=await scope.probe.promise;
        if(!pending()||!active())return;
        if(!data.harnesses.codex.length)throw Error("CODEX_MODELS_FAILED");
        scope.options=data.harnesses.codex;
        historyOptions(current,snapshot);
      }catch(err){
        if(!pending()||!active())return;
        const changed=["DENIED","STALE_GRANT"].includes(err.message);
        if(mobile&&changed)recheckGrant();
        flash(failure(err));
        // A failed probe still permits explicitly removing a local override.
        // The picker has no project options and must not borrow another project's catalog.
        if(changed||!$("model").value||snapshot?.model_choice_required)return;
      }finally{if(pending())cancelModelPicker();}
    }
    // A delayed read must not take focus from a new editor.
    if(!active())return;
    if(retryModelRead()&&(!$("model").value||snapshot?.model_choice_required))
      return flash("仍无法读取模型，请稍后重试。");
  }
  const id=version,rows=modelOptions,seen=sessionSettings(),allowed=has("send_with_model");
  // If the capability disappeared, offer only the action that clears the override.
  pickers.models($("modelPicker"),allowed?rows:[],$("model"),$("effort"),seen,()=>{
    rejectedSelection=false;controls();
  },()=>{
    // A different client can change the default without changing the catalog.
    const latest=sessionSettings();
    return version===id&&rows===modelOptions&&allowed===has("send_with_model")&&!$("modelPicker").hidden&&
      !$("modelPicker").disabled&&seen.model===latest.model&&seen.effort===latest.effort;
  },modelNeedsReview(),!!snapshot?.model_choice_required);
};
// Keep only the label for an unavailable choice. Restoring a grant must
// neither reselect it nor silently send the draft with the engine's policy.
let withdrawnReview="";
// A withdrawn choice travels with its draft only as a warning. Never restore
// the permission or keep a second copy after moving or dropping the text.
function saveDraft(session,text,warning="",store=drafts){
  if(text)store.set(session,{text,warning});
  else store.delete(session);
}
// A send still owns its selector during upload and dispatch. A fork,
// disconnect or separate answer leaves the main draft's choice untouched.
function outgoingReview(){
  if(!current||!busy.has(current.session))return;
  const attempt=attempts.get(current.session);
  if(attempt?.outgoing?.reviewLabel&&!attempt.accepted)return attempt.outgoing;
}
function historyDraftFree(session){
  const r=attempts.get(session);
  // A pending resume owns the original draft. A fork (even one awaiting
  // a status check) and a refused resume never acquire that binding.
  return (!busy.has(session)||branching.has(session))&&
    (!r||r.session===session&&(r.fork||r.rejection&&!r.check&&!r.accepted)&&
    !r.resumeTarget&&!r.draftSource&&!r.outgoing&&!r.missingAttachments&&!r.unsent?.length);
}
function historyDraftProof(session,saving=false){
  // Both task and computer switches can hide a history row that another
  // reader resumes. Remember its original proof, never a writable handle.
  if(session===current.session&&current.state==="history"&&current.thread_ref&&current.can_resume&&
    ["codex","claude"].includes(current.engine)&&!connected(current)&&historyDraftFree(session)&&
    catalog?.write&&snapshot?.observation&&!snapshot.resume_error){
    const grant=grantKey(catalog),since=snapshot.observation;
    // During a foreground recheck, keep the last verified source with the
    // draft only. Recovery still re-reads this exact log under the same grant.
    if(online&&!watchError||saving&&historyContent?.session===session&&historyContent.since===since&&
      historyContent.scope===watchScopeRevision&&historyContent.grant===grant)
      return {binding:pinBinding(current),grant,since,session};
  }
}
function saveEditorDraft(session,text,store=drafts){
  const mode=$("reviewer");
  const warning=withdrawnReview||(mode.value&&text.trim()&&!outgoingReview()?mode.selectedOptions[0].text:"");
  saveDraft(session,text,warning,store);
  const box=$("text");
  if(text&&text===box.value)
    store.get(session).cursor={range:[box.selectionStart,box.selectionEnd,box.selectionDirection],view:draftView(box)};
  const proof=text&&historyDraftProof(session,true);
  if(proof)store.get(session).history=proof;
}
function withdrawReviewer(){
  const menu=$("reviewer");
  if(!menu.value)return;
  const label=menu.selectedOptions[0].text,outgoing=outgoingReview();
  if(outgoing)outgoing.warning=label;
  else withdrawnReview=label;
  menu.value="";
}
$("policy").onclick=()=>{
  const id=version,mode=$("reviewer");
  const state=()=>({edit:!mode.hidden&&!mode.disabled,presets:!!has("permission"),
    modes:has("mode")&&!mode.disabled&&!snapshot?.active_turn?snapshot?.modes:null,activeMode:snapshot?.engine_settings?.permission_mode,
    confirmMode:modeCheck(),noDecide:mobile&&catalog?.decide===false,
    subscribe:has("observe")?"observe":has("detach")?"detach":null,receiving:has("receiving"),
    reviewer:mode.dataset.active,detail:mode.options[0].text,pending:mode.value,withdrawn:withdrawnReview});
  const captured=state();
  pickers.permissions($("policy"),mode,captured,confirmReviewer,commandMenu,()=>{withdrawnReview="";controls();},
    ()=>version===id&&json(state())===json(captured));
};
function syncPickers(ready,lock){
  const policy=$("policy"),mode=$("reviewer"),trigger=$("modelPicker");
  // A verified handoff keeps the read-only labels with the retained history.
  // The new binding already has empty options and cannot submit until watch.
  if(pages.resuming&&!snapshot){
    trigger.removeAttribute("aria-busy");
    policy.disabled=trigger.disabled=true;return;
  }
  const observed=sessionSettings();
  const sent=requestedSettings(observed);
  const model=sent?.model&&(sent.sending||!$("model").value)?sent:null;
  const review=sent?.reviewer&&(sent.sending||!mode.value)?sent.reviewer:"";
  policy.hidden=!review&&!withdrawnReview&&!$("hint").classList.contains("executionHint")&&!mode.dataset.detail&&!["reviewer","mode","observe","detach","receiving"].some(has);
  policy.disabled=!ready||lock;
  const loading=modelRead?.id===version&&has("models")&&!modelOptions.length;
  const canSelect=retryModelRead()||!snapshot?.active_turn&&(!!historyModels||!!$("model").value||
    has("send_with_model")&&(modelOptions.length>0||loading));
  trigger.hidden=!model&&!observed.model&&!observed.effort&&(!canSelect||!snapshot);
  trigger.disabled=!ready||lock||!canSelect;
  const read=historyModels?.read||openingModels;
  if(read&&(trigger.disabled||read.revision!==observationRevision||read.page!==sheetPage||
     read.focus!==document.activeElement||read.id!=null&&read.id!==version)){
    if(historyModels)historyModels.read=null;
    openingModels=null;
  }
  // An override is for our next message. Another device can start a different turn first.
  const pending=!mode.hidden&&mode.value;
  // A configured reviewer does not mean the engine will ask. Only a
  // permission preset requests a new policy alongside the reviewer.
  const requested=review||pending;
  const retained=observed.noApproval&&(!requested||mode.dataset.intent==="reviewer");
  const who=retained?observed.reviewer:requested||mode.dataset.active;
  const title=who==="full_access"?(retained&&requested?"仍为完全访问":"完全访问"):
    retained?(requested?"仍不发起审批":"不发起审批"):
    who==="user"?"由我审批":who==="auto_review"?"Approve for me":"审批方式";
  const label=observed.permission||[review?"待确认":pending?"下轮":"",title,(!requested||retained)&&observed.sandbox].filter(Boolean).join(" · ");
  if(policy.title!==label){
    policy.title=label;policy.setAttribute("aria-label","权限管理 · "+label);
    const auto=!retained&&who==="auto_review";
    if(policy.classList.contains("auto")!==auto){
      policy.classList.toggle("auto",auto);
      policy.querySelector("path").setAttribute("d",auto?paths.shieldAuto:paths.shield);
    }
    policy.classList.toggle("fullAccess",who==="full_access");
    const text=policy.querySelector("span");
    if(text)syncPlainText(text,label);else policy.append(el("span",label));
  }

  policy.classList.toggle("nextReview",!!pending&&!review);
  policy.classList.toggle("awaitingSettings",!!review);
  trigger.classList.toggle("awaitingSettings",!!model);
  // A quick catalog lookup must not replace the label or move the tap target.
  const reading=historyModels?.read||openingModels;
  if(reading)trigger.setAttribute("aria-busy","true");
  else trigger.removeAttribute("aria-busy");
  if(retryModelRead()&&!$("model").value){
    trigger.title="重新读取模型";
    syncPlainText(trigger,trigger.title);
  }else pickers.label(trigger,modelOptions,model?{value:model.model}:canSelect?$("model"):{value:""},
    model?{value:model.effort}:$("effort"),observed,!!model);
  const description=(reading?"正在读取模型":model?"已请求模型":canSelect?"选择模型和推理强度":"当前模型")+" · "+trigger.title;
  if(trigger.getAttribute("aria-label")!==description)trigger.setAttribute("aria-label",description);
  pickers.check();
}
function confirmReviewer(choice,presets){
  const id=version,full=choice==="full_access";
  if(full&&!presets)return;
  const retained=!presets&&sessionSettings().noApproval;
  composerModal(full?"完全访问":choice==="user"?"由我审批":"Approve for me",
    el("p",retained?"当前权限 · "+retained:full?"Codex 将可直接联网、读取和修改电脑上的任意文件，不再请求批准。":choice==="user"?"由你决定需要审批的请求。"+(has("observe")?"要在此处回答，请开启「接收审批与提问」。":""):"由 Codex 审查工具请求，仍可能需要人工决定。"),
    ...(!full?[el("p",presets?"按需请求审批。Windows 沙箱未配置或需要更新时，仅允许只读访问，否则请求工作区写入。":retained?
      "只切换审批人，下一条消息仍按当前策略执行。如需开启审批，请在电脑上更改会话权限。":"仅切换审批人，保留现有沙箱和审批策略。")]:[]),
    el("p","随下一条新消息请求切换，也可能影响电脑上这个会话的后续轮次。"),
    confirmation("下一轮使用","primary wide",()=>{
      const menu=$("reviewer");
      if(id!==version||menu.disabled||menu.hidden||!has("reviewer")||presets!==!!has("permission"))throw Error("STALE_BINDING");
      if(!presets&&retained!==sessionSettings().noApproval)throw Error("审批策略已变化，请重新选择。");
      withdrawnReview="";menu.dataset.intent=presets?"permission":"reviewer";menu.value=choice;controls();dismiss();
    }));
}
// A managed engine can go offline before the roster catches up.
const taskOffline=(row=current)=>row?.state==="offline"||
  snapshot?.offline===true&&row?.session===current?.session;
function sessionReadable(){
  return !!(current&&online&&!watchError&&snapshot&&!taskOffline());
}
// Another client may have answered while we were away. A stale follow-up
// would dispatch as an ordinary message, without a decision ID to reject.
function needsReplyCheck(){
  return snapshot?.pending?.length||activeReply?.isConnected;
}
// The list and snapshot must cover the same grant before we resume writes.
// The foreground roster belongs to the device, even if the reader switches
// tasks (or passes through history) while that roster is in flight.
let recoveryCheck,foregroundCycle;
function awaitingRoster(){return foregroundCycle===cycle;}
function confirmRecovery(source){
  if(recoveryCheck?.version!==version)return false;
  recoveryCheck[source]=watchScopeRevision;
  if(recoveryCheck.list!==watchScopeRevision||recoveryCheck.watch!==watchScopeRevision)return false;
  recoveryCheck=null;
  return true;
}
// The managed engine has accepted Stop but the previous watch can
// still offer Steer and approvals. Fence that exact turn, not the draft.
function stopSubmitted(){
  if(!current?.managed||!snapshot?.active_turn)return false;
  return attempts.get(current.session)?.acceptedStop===snapshot.active_turn;
}
// A queued activation can outlive the click that made the old view inert.
// Keep its visuals stable, but never start an action on the departing task.
function sessionReady({display=false}={}){
  return (display||!openingTask)&&sessionReadable()&&!closingBinding(current.session)&&!awaitingRoster()&&recoveryCheck?.version!==version&&!stopSubmitted();
}
function syncPairButtons(){
  const pair=$("pair"),computer=$("pairComputer");
  pair.disabled=(!online&&!execution.remote())||!about||about.network==="off";
  pair.title=execution.remote()&&!pair.disabled?"配对手机，选择可访问的设备":isConnecting()?"正在同步任务列表":!online?"电脑服务暂不可用":about?.network==="off"?"电脑服务未开启网络连接":
    !current||current.state==="history"||current.state==="offline"?"配对手机，可选择整台电脑或单个项目":"配对当前会话";
  if(!computer||!inDialog(computer))return;
  computer.disabled=pair.disabled;
  computer.title=pair.disabled?pair.title:"所有项目与历史，默认只读";
  const reason=$("pairUnavailable");
  if(reason){
    reason.hidden=!pair.disabled;
    if(pair.disabled)reason.textContent=pair.title;
  }
  const mode=$("desktopMode");
  if(!mode)return;
  const state=isConnecting()?"pending":String(online);
  if(mode.dataset.online===state)return;
  mode.dataset.online=state;
  // Replacing the label also retires a slow read from the previous connection.
  const label=el("span",state==="false"?"连接方式 · 电脑服务暂不可用":"连接方式 · 正在读取…");
  mode.replaceChildren(label);
  if(online)refreshMode(label).then(syncPairButtons,()=>{label.textContent="连接方式 · 暂时无法读取";});
}
// Dictation blurs the editor and can open a retry sheet. Keep this phone's
// editable draft through transport retries, never the authority to send.
let typingOffline,editableDraft;
function interruptedDraft(error){
  // A watch can be refused while the phone still has write access, e.g.
  // during a file grant update. Keep only local typing until scope is known.
  const checking=mobile&&["DENIED","STALE_GRANT"].includes(error.message);
  if(checking||connectionInterrupted(error))keepEditingDraft();
  else typingOffline=null;
}
function keepEditingDraft(){
  const box=$("text");
  // A second failed poll can arrive while Settings or a file reader has
  // focus. The draft stays editable only for the same view and prior access.
  // Clicking Send clears the field before a refusal can restore the text.
  const sent=attempts.get(current?.session);
  const editing=mobile||box===document.activeElement||typingOffline===version||!!box.value||
    selected.length||fileCheck||$("picker").onchange||sent?.outgoing&&!sent.accepted&&!sent.followup;
  typingOffline=editableDraft===version&&editing?version:null;
}
function controls(){
  if(mobile&&$("modal").open)computers.syncSwitch();
  if($("modal").open)$("startTask")?.syncConnection();
  $("taskFolder").hidden=!current||!projectFiles();
  $("taskFolder").disabled=!online;
  $("sessionMeta").classList.toggle("folderLink",!mobile&&!$("taskFolder").hidden&&online);
  $("computerFiles").hidden=!computerFiles();
  $("computerFiles").disabled=!online;
  const history=current?.state==="history";
  syncPairButtons();
  $("showSessions").hidden=!!current||!!sidebar||!catalog?.workspace;
  if(mobile)$("create").hidden=!online||!catalog?.workspace||!catalog.write;
  if(!current){
    $("draftError").hidden=$("writerNotice").hidden=true;
    if(pages.local&&!pages.local.prompt)status(!online?"离线只读":pages.local.missing?"本机只读":"同步中","off");
    else status(online?"":isConnecting()?"同步中":"离线",online?"":"off");
    if(mobile&&historyCache.refresh())return;
    const missingTask=mobile&&catalog&&!catalog.workspace;
    if(missingTask&&roster.length){
      $("emptyTitle").textContent="正在打开已配对的任务…";
      $("emptyBody").textContent=computers.title();
      return;
    }
    const readOnly=catalog&&!catalog.write;
    $("emptyTitle").textContent=missingTask?"暂未找到已配对的任务":readOnly?"当前设备仅可查看":"继续对话，或开始新任务";
    $("emptyBody").textContent=missingTask?"正在自动重试。若任务已结束，请在电脑上重新选择会话并配对。":
      readOnly?"已有对话可从任务菜单打开。新任务请在电脑上创建。":
      mobile||!sidebar?"从左上角选择任务，或新建一个任务。":"点击左侧「新建任务」开始，或选择已有会话继续对话。";
    return;
  }
  const active=!!snapshot?.active_turn;
  const lock=busy.has(current.session);
  // A log watch can see the lock from our own resume before the list or
  // send receipt catches up. Defer attribution only for that exact write.
  const write=attempts.get(current.session);
  const sending=lock&&current.engine==="codex"&&write?.op==="send"&&dispatching.has(write);
  // Waiting for the desktop writer permits drafting only on writable devices.
  const external=desktopBusy(current)&&(!mobile||catalog?.write);
  const issue=sending?"":history?resumeIssue(current,snapshot):
    writerBusy(current,snapshot)?errors.WRITER_BUSY:
    external?"Codex 正在执行，请在任务列表查看本轮进度。":"";
  const occupied=!!snapshot&&issue===errors.WRITER_BUSY;
  const waiting=occupied||!!snapshot&&!!issue&&(history?!resumeIssue(current,snapshot,true):external);
  const blockedIssue=waiting?"":issue;
  $("composer").classList.toggle("blocked",!!blockedIssue&&!!snapshot);
  const ready=sessionReady({display:true}),readable=sessionReadable();
  // A subscription changes the action list even when the terminal is
  // waiting on exactly the same question and watch has no new snapshot.
  if(snapshot?.waiting_on&&!snapshot.pending?.length)decisions([],null,snapshot.waiting_on);
  // A keyboard submission can finish and restore the same text under a
  // held pointer. Retire that press as soon as this session locks.
  if(lock||!ready||!occupied&&!$("writerNotice").hidden)++composerRevision;
  // A connection lock is independent of each request's submission lock.
  for(const group of $("decisions").querySelectorAll("fieldset,.terminalWait button"))
    group.toggleAttribute("disabled",!ready);
  $("writerNotice").toggleAttribute("hidden",!occupied);
  if(occupied){
    const running=desktopBusy(current)||history&&snapshot.desktop_running;
    const observed=history&&current.engine==="antigravity"?snapshot.history_state:"";
    const title=observed==="waiting_confirmation"?"其他应用正在等待确认":
      observed==="running_tool"?"其他应用正在执行工具":
      observed==="failed"?"其他应用上一轮失败":
      observed==="completed"?"其他应用已完成本轮":
      running?"其他应用正在执行此对话":"其他应用仍占用此对话";
    syncPlainText($("writerTitle"),title);
    const state=running?"":rechecked===version?"仍被占用，未检测到执行。":"未检测到执行。";
    const checking=checkingWriter===version;
    const observedText=observed==="waiting_confirmation"?"当前记录显示原终端正在等待工具确认。":
      observed==="running_tool"?"当前记录显示原终端正在运行工具。":
      observed==="failed"?"当前记录显示上一轮未完成，原终端返回了失败状态。":
      observed==="completed"?"当前记录显示上一轮已经完成，原终端仍保留写入权。":"";
    const message=current.engine==="antigravity"?
      (rechecked===version?"仍被占用。":"")+"请在原 Antigravity 客户端关闭此对话后重试。"+
        (observedText?" "+observedText:"")+
        (snapshot.history_source==="local"?(snapshot.history_unrecognized?"本地只读记录中有无法解析的步骤。":snapshot.history_incomplete?"本地只读记录可能不完整。":"正在显示本地只读记录。"):
          snapshot.events?.length?"当前显示上次读取的记录。":"暂时没有可核对的本地记录。"):
      "请在原客户端关闭此对话后重试。"+state;
    syncPlainText($("writerMessage"),checking?"正在核对原会话…":message);
    $("retryWriter").disabled=lock;
    $("retryWriter").setAttribute("aria-disabled",String(checking||lock));
    $("forkWriter").hidden=!canBranch(current);
    $("forkWriter").disabled=!ready||branchBlocked(current);
    const pending=pendingBranch(current);
    syncPlainText($("forkWriter"),branching.has(current.session)?"正在创建…":pending?"核对分支":"分支对话");
    $("forkWriter").title=pending?"核对上一次创建分支的结果":"复制已保存的对话，原会话保持不变";
  }else if(!writerBusy(current,snapshot))rechecked=null;
  $("reviewer").hidden=!has("reviewer")||active;
  $("reviewer").disabled=!ready||lock||!!blockedIssue;
  // A read-only archive can still belong to an authorized project.
  const attach=$("attach"),canBrowse=projectFiles(),canUpload=has("upload")&&!blockedIssue;
  const projectChoice=$("browseAttachment");
  if(projectChoice)projectChoice.hidden=!canBrowse;
  attach.hidden=!canUpload&&!canBrowse;
  // A turn can lose upload while opening or stopping. Keep the
  // adjacent policy target in place without keeping a file action alive.
  $("composer").classList.toggle("reserveAttachment",attach.hidden&&(!mobile||catalog?.write)&&executing(current)&&
    (current.engine==="codex"||current.managed&&current.engine==="claude"));
  attach.disabled=attach.hidden||lock||!!fileCheck||!readable;
  attach.onclick=canUpload?attachmentOptions:()=>browse();
  attach.setAttribute("aria-busy",String(!!fileCheck));
  attach.title=fileCheck?"正在检查附件…":canUpload?(canBrowse?"添加附件或浏览项目":"添加附件"):"浏览项目文件";
  syncFileRemoval();
  const count=!$("attachments").hidden&&selected.length;
  attach.setAttribute("aria-label",attach.title+(count?"，已选 "+count+" 个附件":""));
  const sendable=!waiting&&(history?!issue:liveSendable());
  const canStop=active&&has("interrupt");
  // The roster and the turn snapshot arrive independently. Between them keep
  // the disabled send target in place. Neither read alone authorizes a write.
  const syncingTurn=readable&&!history&&!issue&&!sendable&&!canStop&&
    active!==executing(current)&&(has("send")||has("steer")||has("interrupt"));
  if(activeReply?.isConnected){
    const q=snapshot&&latestFollowup(snapshot.events||[]);
    const reason=followupBlock(q,sendable);
    syncFollowup(activeReply,reason,lock||reason===awaitingAnswer);
  }
  // Completion can reach the transcript before the list restores send.
  // Keep typing uninterrupted while either source still reports a turn.
  const draftOnly=syncingTurn||(active||executing(current))&&!sendable&&catalog?.write&&
    current.readonly_reason!=="READ_ONLY"&&(current.managed||canBranch(current));
  const blocked=errors[current.readonly_reason]||(active||executing(current)?"当前轮次正在运行":"此会话为只读");
  // Never briefly disable a focused draft while reconciling a read-only turn.
  const localDraft=typingOffline===version&&snapshot&&!taskOffline()&&(!mobile||catalog?.write);
  // Resuming or forking temporarily locks an otherwise editable draft.
  // A lost connection can outlive that lock, including a late refusal.
  editableDraft=(readable||localDraft)&&(history||issue?!blockedIssue:sendable||draftOnly)?version:null;
  $("text").disabled=editableDraft!==version||(history||issue)&&lock;
  if(readable||editableDraft!==version)typingOffline=null;
  let message="";
  if(history||issue){
    $("text").placeholder=!snapshot?"正在检查原会话…":blockedIssue?"":lock?"正在连接原会话…":"继续对话…";
    message=ready&&!lock&&issue===bindingPending?issue:blockedIssue||attempts.get(current.session)?.problem||"";
  }else{
    $("text").placeholder=taskOffline()?"会话已离线":!readable?"等待连接…":stopSubmitted()?"正在停止，可继续写草稿…":syncingTurn?"发送消息…":
      draftOnly?"写下草稿，本轮结束后可发送…":!sendable?blocked:
      active&&has("steer")?"追加到当前轮次…":has("send_peer")?(active?"协作消息将排队发送…":"发送协作消息…"):"发送消息…";
    if(ready&&!sendable&&current.readonly_reason==="ARCHIVED"&&($("text").value||count))message=errors.ARCHIVED;
    else if(ready&&mobile&&catalog?.write===false&&!sendable&&($("text").value||count))
      message="当前设备仅可查看，草稿已保留。请在电脑上授予发送权限。";
    else if(ready&&modeCheck())message=active?"权限模式已变化，请等待本轮结束或停止后重新确认。":has("mode")?
      "权限模式已变化，请点权限按钮重新确认后再发送。":"权限模式已变化，请在电脑上核对权限。若无法切换模式，请重新连接。";
  }
  if(typingOffline===version&&!$("text").disabled)$("text").placeholder="正在重连，可继续写草稿…";
  if(ready&&!active&&sendable&&(snapshot.last_turn?.status==="failed"||snapshot.stop_reason==="error")){
    message="上一轮未完成，可以继续发送。";
  }
  const reviewModel=!active&&modelNeedsReview()&&!commandLine($("text").value);
  const reviewPolicy=withdrawnReview&&!commandLine($("text").value);
  // In landscape the detailed notice can scroll out above the draft.
  $("policy").classList.toggle("reviewRequired",!!(ready&&sendable&&reviewPolicy));
  const verifyProject=ready&&sendable&&reviewModel&&historyModels&&!historyModels.options&&!snapshot?.model_choice_required;
  const verifyingModel=ready&&sendable&&reviewModel&&!modelOptions.length&&
    (openingModels||modelRead?.id===version&&!retryModelRead());
  if(ready&&sendable&&reviewModel)message=verifyProject?
    (historyModels.read?"正在核对此项目的模型选项…":"请点模型按钮，核对此项目的草稿选项。"):
    verifyingModel?"正在核对草稿的模型选项…":
    retryModelRead()?"请点模型按钮，重新读取可用选项。":
    snapshot?.model_choice_required?"当前模型或推理强度已不可用，请重新选择。":"所选模型或推理强度暂不可用，请重新选择或使用默认设置。";
  if(ready&&sendable&&reviewPolicy)message="下轮「"+withdrawnReview+"」已失效，请点权限按钮重新选择或沿用当前权限。";
  // The transcript already offers retry. Keep only a more specific cause here.
  if(snapshot?.readFailed&&message===readFailure)message="";
  if(projectFilesRemoved)message+=(message?" ":"")+"文件权限已变更，草稿中的项目附件已移除。";
  // Watch can replace the local bubble while the write still owns Send
  // and Stop. Explain the pause without moving an empty composer.
  const awaitingReceipt=ready&&lock&&!message&&!$("text").disabled&&write?.outgoing?.visible&&
    !write.followup&&!echoAboveFlow(write.outgoing);
  if(awaitingReceipt){
    if($("text").value)message="正在等待上一条消息的回执…";
    else $("text").placeholder="等待发送回执，可继续写草稿…";
  }
  // Replacing an unchanged alert on each keystroke also clears a text selection.
  const role=(awaitingReceipt||verifyProject||verifyingModel||message===bindingPending)&&!reviewPolicy&&!projectFilesRemoved?"status":"alert";
  if($("draftError").getAttribute("role")!==role)$("draftError").setAttribute("role",role);
  syncPlainText($("draftError"),message);
  $("draftError").toggleAttribute("hidden",!snapshot||!message);
  $("send").disabled=!ready||lock||!!fileCheck||!sendable||reviewModel||reviewPolicy||(!selected.length&&!$("text").value.trim());
  $("redirect").hidden=!(active&&has("redirect"));$("redirect").disabled=$("send").disabled;
  const hasInput=!!($("text").value.trim()||selected.length);
  // An accepted stop can withdraw both actions before either read goes idle.
  // Keep the disabled draft target in place until a real action replaces it.
  const reserveSend=draftOnly&&!canStop;
  $("send").hidden=(!sendable&&readable&&!waiting&&!reserveSend)||(canStop&&!hasInput);
  const action=active&&has("steer")?"追加指令":has("send_peer")?(active?"排队发送协作消息":"发送协作消息"):"发送";
  $("send").setAttribute("aria-label",action);
  if(mobile)$("send").title=action;else sendKeys.updateTitle();
  $("stop").hidden=!canStop;$("stop").disabled=lock||!ready;

  if(isConnecting())status("同步中","off");
  else if(!online||taskOffline())status("离线","off");
  else if(stopSubmitted())status("正在停止","busy");
  else if(ready&&snapshot.pending?.length)status(snapshot.pending.length>1?snapshot.pending.length+" 项待处理":"待处理","busy");
  else if(ready&&(has("detach")||has("receiving")))
    status(active?"处理中 · 已订阅":"已订阅",active?"busy subscribed working":"busy subscribed","已订阅");
  else if(history||issue)status(watchError||awaitingRoster()?"同步中":!snapshot?"检查中":"",!ready||issue?"off":"");
  else if(!ready)status("同步中",pages.resuming&&!watchError?"off resuming":"off");
  else status(active?"处理中":"",active?"busy working":"");
  const running=waiting&&!occupied&&issue!==bindingPending;
  $("hint").classList.toggle("executionHint",running);
  $("hint").title=running?"Codex 正在执行，本轮结束后可发送。":"";
  syncPlainText($("hint"),running?"执行中":has("send_peer")?(active?"发送将排队":"协作消息"):(active&&has("steer")?"追加指令":""));
  showSettings();syncPickers(ready,lock);
  if(dialogSession===version)$("dialogBody").querySelector(".sessionInfo")?.sync();
  if(mobile)phone.controls(sendable||waiting||draftOnly,lock&&!write?.outgoing);
  messageFiles.sync();receipt();focusOpenedTask();
}
const missingFilesNote=count=>"原消息的 "+count+" 个附件未保留，重发前请重新选择。";
function unsentRow({text,missing},label){
  if(!missing)return messageRow({role:"user",text},null,label);
  // Keep the warning out of the copyable text. File-only sends have no
  // original message to copy and must not produce a blank bubble.
  const notice=missing.reason+" · "+missingFilesNote(missing.count);
  if(!text.trim())return el("p",[label,notice].filter(Boolean).join(" · "),"problem");
  const row=messageRow({role:"user",text},null,label);
  row.querySelector(".messageFooter").before(el("p",notice,"problem"));
  return row;
}
let receiptKey;
// A managed first turn can acquire its native thread after dispatch.
// The association is for receipt lookup only. Never change the destination
// or command ID, and never replace a known thread with another thread.
function receiptThread(row){
  const thread=threadKey(row);
  return row.managed&&!row.thread_ref?{thread,awaitingThread:{engine:row.engine,project:row.project}}:{thread};
}
function observeReceiptThreads(list){
  for(const r of [...unconfirmed,...dispatching.keys()]){
    const origin=r.awaitingThread;
    if(!origin||r.thread!==r.session)continue;
    const row=list.find(item=>item.session===r.session);
    if(row?.managed&&row.thread_ref&&row.engine===origin.engine&&row.project===origin.project){
      r.thread=threadKey(row);
      delete r.awaitingThread;
    }
  }
}
function receiptCaption(r){
  if(r.op==="interrupt"&&r.turn&&snapshot?.active_turn&&
     (r.session!==current?.session||r.turn!==snapshot.active_turn))return "先前轮次的停止请求";
  return r.outgoing?.caption||r.label;
}
function receipt(){
  const r=attempts.get(current?.session);
  const out=$("receipt");
  // Before the first turn has a native thread_ref the binding ID already exists.
  const prior=current&&unconfirmed.size?[...unconfirmed].filter(a=>a.check&&a!==r&&
    (a.session===current.session||a.thread===threadKey(current))&&
    !(a.request&&snapshot?.pending?.some(q=>q.request===a.request))):[];
  // A watch tick must not replace a focused button, even mid-click.
  // A manual query can finish before watch. Show its result immediately.
  const occupied=r?.rejection==="WRITER_BUSY"&&!$("writerNotice").hidden;
  // Suppress only the duplicate lock message. A lost attachment still needs a warning.
  const shown=occupied?{...r,message:""}:r?.outgoing&&!r.check&&!r.accepted&&!echoAboveFlow(r.outgoing)?null:r;
  const key=json([version,r?.id,r?.op==="interrupt"&&receiptCaption(r),shown?.message,shown?.failed,shown?.check,
    shown?.missingAttachments,shown?.removedProjects,r?.unsent?.length,!!r?.firstUnsent,prior.map(a=>a.id)]);
  if(receiptKey===key)return;
  receiptKey=key;
  showReceipt(out,shown);
  if(r?.unsent)out.append(button("查看未发送的消息","quiet",()=>{
    r.unsentViewed=true;
    sessionModal("未发送的消息",...r.unsent.map(item=>unsentRow(item)));
  }));
  if(r?.firstUnsent)out.append(button("查看未发送的首条消息","quiet",()=>{
    r.firstViewed=true;
    sessionModal("未发送的首条消息",messageRow({role:"user",text:r.firstUnsent},null));
  }));
  if(!prior.length)return;
  out.append(button("此前 "+prior.length+" 项待核对 · 查询状态","quiet",()=>{
    sessionModal("待核对的操作",...prior.map(a=>{
      const caption=receiptCaption(a);
      const item=el("section"),report=el("div");
      item.append(el("p",caption),report);
      showReceipt(report,a);
      return item;
    }));
  }));
}
// A task path can start a new draft from the directory or the conversation.
// A preview of the outgoing attachment still belongs to the in-flight one.
function startedNextDraft(){
  return !!$("text").value||draftDialog&&$("modal").open||messageFiles.choosingPath()||
    mobile&&phone.recording();
}
function editingDraft({recoveringUpload=false}={}){
  // A picker can already belong to the next message before it returns a value.
  // A read-only preview cannot start one. Task paths are checked above.
  return firstDraft||startedNextDraft()||selected.length||$("model").value||$("reviewer").value||
    fileCheck||$("picker").onchange||(!recoveringUpload&&$("fileViewer").open)||$("choicePanel").open;
}
function setAttempt(session,r){
  // Keep unread text available without adding it to the next action's payload.
  const prior=attempts.get(session);
  // A stop or another manual send can overtake the previous echo. These
  // confirmed bubbles belong only to this reader, never to a write queue.
  if(current?.session===session&&prior?.accepted&&prior.outgoing&&prior.session===session){
    const submitted=pages.submitted??=[];
    // Keep local previews for at most one previous batch.
    // Older messages retain their captions and echo keys, never upload bytes.
    if(prior.outgoing.local?.length){
      for(const item of submitted)if(item.local?.length)delete item.local;
    }
    submitted.push(prior.outgoing);
    if(submitted.length>12)submitted.shift();
    delete prior.outgoing;
  }
  if(prior?.unsent&&!prior.unsentViewed){
    // A retry owns the latest answer. Preserve every unrelated unsent message.
    const saved=r.followup?prior.unsent.filter(item=>item.followup!==r.followup):prior.unsent;
    if(saved.length)r.unsent=saved;
  }
  if(prior?.firstUnsent&&!prior.firstViewed)r.firstUnsent=prior.firstUnsent;
  attempts.set(session,r);
}
// A task can appear in the roster before the editor gets its creation receipt.
// Keep the original prompt apart from any draft or send started in the meantime.
function keepFirstDraft(session,text){
  if(!session||!text)return;
  const here=current?.session===session;
  if(attempts.has(session)||(here?editingDraft():drafts.get(session))){
    const r=attempts.get(session)||{};
    r.firstUnsent=text;attempts.set(session,r);
    if(here)receipt();
  }else if(here){$("text").value=text;resize();}
  else saveDraft(session,text);
}
// Only the client that closed a binding receives the verified history
// destination. Offer a copy, never guess from a title.
const closedDrafts=new Map(),pendingBindings=new Map();
// A lost Close still owns this binding until a fresh roster resolves it.
function closingBinding(session){
  return session===closing||!!pendingBindings.get(session)?.closing;
}
function unviewedDrafts(record,includeReplies=true){
  const items=new Map();
  // Two file batches may both have empty text. Their notices identify
  // distinct failures, even when the log and binding share the same receipt.
  if(record?.unsent&&!record.unsentViewed)
    for(const {text,missing,followup} of record.unsent)
      if(includeReplies||!followup)items.set(missing||text,{text,missing});
  if(record?.firstUnsent&&!record.firstViewed)items.set(record.firstUnsent,{text:record.firstUnsent});
  return items;
}
function preserveClosedDrafts(row,history,saved=closedDrafts,read=session=>
  current?.session===session?firstDraft||$("text").value:drafts.get(session)?.text){
  const {session,title,engine}=row,record=attempts.get(session);
  const items=unviewedDrafts(record,!!history);
  if(history){
    // Transfer no files, commands or interactive answers.
    for(const key of unviewedDrafts(attempts.get(history.session)).keys())items.delete(key);
    for(const {text,missing} of items.values())keepUnsentForSession(history.session,text,undefined,missing);
    return;
  }
  // An edited answer replaces only its own rejected copy.
  if(!record?.unsentViewed)for(const item of record?.unsent||[]){
    if(!item.followup)continue;
    recoverAnswer(session,{key:item.followup,text:item.text},(_,text,key)=>{
      const label="未发送的回答 · "+(title||"未命名任务")+" · "+short(session);
      saved.set(key,{session,items:new Map([[key,{text}]]),label});
    });
  }
  const draft=read(session);
  if(draft)items.set(draft,{text:draft});
  const label=names[engine]+" · "+(title||"未命名任务")+" · "+short(session);
  const closed={label,items};
  // A different tab can close an idle binding before a rejection reaches us.
  // The in-flight message becomes recoverable only after definite failure.
  function detach(r){
    if(!r||r.session!==session||r.accepted)return;
    if(r.outgoing)r.outgoing.closed=closed;
    // A lost Stop or decision has no outgoing message. Retain just
    // enough context to check the original ID, never the answer.
    else if(r.request||r.op==="interrupt")r.closedAction=label;
  }
  detach(record);
  for(const prior of unconfirmed)detach(prior);
  if(items.size)saved.set(session,closed);
}
function rememberManagedDrafts(saved,remaining,read){
  function remember(row){
    if(row.session!==closing&&!remaining?.has(row.session))preserveClosedDrafts(row,null,saved,read);
  }
  // A running binding can become idle and close between two reads.
  for(const row of roster)if(row.managed&&!pendingBindings.get(row.session)?.closing)remember(row);
  // A create can be acknowledged after close, and a close can disappear
  // from the roster before its receipt is lost. In either case only a list
  // started after that outcome can independently confirm absence.
  for(const [session,row] of pendingBindings){
    if(remaining&&row.after>=rosterRead&&(row.closing||!remaining.has(session)))continue;
    remember(row);
    if(remaining)pendingBindings.delete(session);
  }
}
function observeClosedDrafts(list){
  if(mobile&&(!catalog?.workspace||!catalog.write||computers.sealed()))return;
  if(!roster.length&&!closedDrafts.size&&!questionDrafts.size&&!pendingBindings.size)return;
  const remaining=new Set(list.map(row=>row.session));
  const before=closedDrafts.size;
  for(const [key,item] of closedDrafts)if(remaining.has(item.session||key))closedDrafts.delete(key);
  rememberManagedDrafts(closedDrafts,remaining,session=>current?.session===session?
    firstDraft||$("text").value:drafts.get(session)?.text);
  if(current?.managed&&!remaining.has(current.session)&&!closingBinding(current.session))keepAnswers();
  for(const [key,draft] of questionDrafts){
    if(!draft.managed||remaining.has(draft.managed))continue;
    questionDrafts.delete(key);
    if(draft.reply)recoverAnswer(draft.managed,draft.reply,(session,text,id)=>{
      const label="未发送的回答 · "+(draft.title||"未命名任务")+" · "+short(session);
      closedDrafts.set(id,{session,items:new Map([[id,{text}]]),label});
    });
  }
  if(before!==closedDrafts.size)updateTaskChecks();
}
const projectError="请检查电脑上的项目绝对路径，确认目录存在且可访问。";
// A different window can close an empty task before its sender learns
// whether the first message was delivered. Keep only the original status
// action until the host confirms rejection. Never offer a resend here.
function closedReceipt(r){
  return r.check&&(r.closedAction||r.outgoing?.closed&&r.outgoing.dispatched)&&
    (!mobile||catalog?.workspace&&catalog.write&&(!r.request||catalog.decide)&&!computers.sealed())&&
    !roster.some(row=>row.session===r.session);
}
function taskCheckList(){
  const records=[...unconfirmed].filter(r=>r.creation&&(r.check||r.failed)||closedReceipt(r));
  const detached=records.some(r=>!r.creation);
  const title=closedDrafts.size?(records.length?"核对任务与草稿":"已断开任务的草稿"):
    !detached?"核对新任务":records.some(r=>r.creation)?"核对任务":"核对已断开任务";
  return {records,title};
}
function updateTaskChecks(){
  const {records,title}=taskCheckList(),entry=$("taskCheck");
  entry.hidden=!records.length&&!closedDrafts.size;
  if(entry.hidden)return;
  const failedOnly=!closedDrafts.size&&records.every(r=>r.creation&&!r.check);
  syncPlainText(entry,failedOnly?"新任务创建失败 · 查看草稿":records.length?title:"查看"+title);
}
function releaseCreation(r){
  unconfirmed.delete(r);updateTaskChecks();
}
function creationSummary({project,label,text}){
  const group=el("div",null,"creationSummary");
  const path=catalog?.workspace&&(catalog.machine||catalog.project===project)?project:"";
  group.setAttribute("role","group");
  group.setAttribute("aria-label",[label,path].filter(Boolean).join(" · "));
  if(path)group.append(el("b",path,"fixedProject"));
  if(label)group.append(el("p",label));
  group.append(el("p",text||"空任务","creationText"));
  return group;
}
function taskChecks(){
  const entries=[],{records,title}=taskCheckList();
  for(const r of records){
    const summary=r.creation||(r.closedAction?{label:r.closedAction,text:r.label}:
      {label:r.outgoing.closed.label,text:r.outgoing.text||"附件消息"});
    const group=creationSummary(summary),report=el("div",null,"problem");
    group.append(report);entries.push(group);
    showReceipt(report,r);
  }
  if(closedDrafts.size)entries.push(el("p",mobile?"请在退出应用前复制断开任务的草稿。":
    "断开的任务仅在本页保留文字。刷新或关闭页面前，请复制需要的内容。"));
  for(const [key,draft] of closedDrafts)for(const [id,item] of draft.items){
    entries.push(unsentRow(item,draft.label),
      button("丢弃草稿","quiet danger",()=>{
        modal("丢弃这份草稿？",item.missing?unsentRow(item):el("p",item.text),button("取消","quiet",taskChecks),
          confirmation("确认丢弃","border danger",()=>{
            if(closedDrafts.get(key)===draft){
              draft.items.delete(id);
              if(!draft.items.size)closedDrafts.delete(key);
              if(!item.missing&&drafts.get(key)?.text===item.text)drafts.delete(key);
            }
            updateTaskChecks();taskChecks();
          }));
      }));
  }
  // Rechecking access before opening a confirmed task can also report
  // unrelated file or approval changes. Keep the original receipt visible.
  if(entries.length)editorModal(scope=>scope.workspace&&scope.write&&
    (!mobile||scope.decide||!records.some(r=>r.request)),title,...entries);
  else{
    dismiss();
    // Release the discarded text and confirmation handler with the last draft.
    $("dialogBody").replaceChildren();
  }
}
$("taskCheck").onclick=taskChecks;
function recoverCreation(r,out){
  const {text,origin}=r.creation;
  if(catalog?.workspace&&catalog.write)
    out.append(button("重新编辑","quiet",()=>taskDialog(false,text,origin,r)));
  out.append(button("丢弃草稿","quiet danger",()=>{
      modal("丢弃这份新任务草稿？",creationSummary(r.creation),button("取消","quiet",taskChecks),
        confirmation("确认丢弃","border danger",()=>{releaseCreation(r);taskChecks();}));
    }));
}
function showReceipt(out,r,onSettled,retry){
  const inCard=out.classList.contains("replyStatus"),footer=out===$("receipt");
  const keepFocus=inCard||!!r?.creation||footer;
  const refocus=footer?document.activeElement===out.querySelector("button[data-query]"):
    keepFocus&&out.contains(document.activeElement);
  // An in-flight operation may have neither flag. An undefined force would toggle the warning.
  out.classList.toggle("receiptIssue",!!(r?.message&&(r.failed||r.check)));
  if(r?.createdSession){
    // The visible rail may be filtered to a different project. Only the
    // confirmed binding can hold this draft, never another row with its title.
    const generation=cycle,active=()=>generation===cycle&&inDialog(open);
    const open=button("打开新任务","primary wide",async()=>{
      if(mobile)await readScope();
      if(!active())return;
      // Verify the binding and publish the same list to the sidebar.
      // Opening a recovered draft must leave a way back after switching.
      const verified=await refresh({writerCheck:true});
      if(!active())return;
      if(!verified)throw Error(online?"任务列表已变化，请重新打开任务。":"OFFLINE");
      const row=roster.find(item=>item.session===r.createdSession);
      if(!row)throw Error("STALE_BINDING");
      if(mobile&&!row.workspace)throw Error("STALE_GRANT");
      dismiss();
      // Do not reset an existing draft or dispatch the recovered first turn.
      if(current?.session!==row.session)select(row);
    });
    out.classList.remove("problem");
    out.replaceChildren(el("p","任务已创建，消息尚未发送。"),open);
    if(refocus)open.focus();
    return;
  }
  // Interrupt has no outgoing bubble. Name the request even after changing turns.
  const prefix=out===$("receipt")&&r?.op==="interrupt"?receiptCaption(r)+" · ":"";
  const message=r?.message?prefix+r.message:"";
  const missing=r?.missingAttachments&&!r.check?missingFilesNote(r.missingAttachments):"";
  const removed=!missing&&r?.removedProjects&&!r.check&&!r.accepted?
    "上次发送时已移除 "+r.removedProjects+" 个项目附件。":"";
  out.replaceChildren([message,missing,removed].filter(Boolean).join(" · "));
  if(r?.creation&&r.failed&&!onSettled){
    recoverCreation(r,out);
    if(refocus)out.querySelector("button").focus();
  }
  if(!r?.check)return;
  const query=button("查询状态","quiet",follow,{keepFocus});
  if(footer)query.dataset.query="";
  if(r.control==="rename")query.setAttribute("aria-description",r.label);
  out.append(query);
  // A newly opened view joins the read. The original control stays
  // focused through a keyboard check unless the user has moved on.
  if(r.checking){query.disabled=true;follow();}
  else if(refocus)query.focus({preventScroll:!r.creation});
  async function follow(){
    const generation=cycle,detached=closedReceipt(r);
    if(r.check&&!r.checking)r.checking=checkReceipt(r,onSettled);
    if(r.checking){
      query.textContent="正在查询…";
      // A retry guard and a receipt check can overlap. Keep the native
      // repeat-tap guard independent from this longer wait.
      retry?.setAttribute("aria-disabled","true");
      try{await r.checking;}finally{retry?.removeAttribute("aria-disabled");}
    }
    if(generation!==cycle||!query.isConnected)return;
    query.disabled=false;query.textContent="查询状态";
    if(detached&&!r.closedAction&&!r.check&&r.failed&&inDialog(query)){taskChecks();return;}
    if(!r.check&&(r.control||r.fork))onSettled?.(r);
    if(out!==$("receipt")&&out.isConnected&&!inCard)showReceipt(out,r,onSettled,retry);
  }
}
// A receipt can be open in multiple views. Apply the result once; views
// opened mid-query join the same read and never restore a draft twice.
async function checkReceipt(r,onSettled){
  const generation=cycle;
  let status;
  try{
    const result=await rpc("status",{id:r.id});
    if(generation!==cycle)return;
    record(r,result,true);
    status=result.state;
    if(!r.check){
      unconfirmed.delete(r);
      if(r.accepted&&r.commandDraft)consumeCommandDraft(r.session,r.commandDraft);
      if(r.accepted&&r.resume&&result.detail){
        r.resumeTarget=result.detail;
        matchResume(r);
      }
      if(r.creation){
        if(r.accepted){
          confirmCreation(result.detail,r.creation);
          r.createdSession=result.detail;
          keepFirstDraft(result.detail,r.creation.text);
        }else if(r.failed&&!onSettled?.(r))unconfirmed.add(r);
        updateTaskChecks();
      }
    }
    if(r.outgoing){
      const detached=r.outgoing.closed;
      finishOutgoing(r,true);
      if(detached)updateTaskChecks();
      // A different draft can keep its text while losing the offered menu.
      if(current&&attempts.get(current.session)===r)controls();
    }
  }catch(e){
    if(generation!==cycle)return;
    status=e.message;
    // A failed lookup says nothing about delivery of the original command.
    r.message=missingReceipt(e)?"查询状态失败 · "+failure(e).replace(/。$/,"")+"。"+verifyBeforeRetry:failure(e);
  }finally{r.checking=null;}
  if(r.request)finishDecision(r);
  if(r.closedAction)updateTaskChecks();
  if(r.fork||r.op==="interrupt"&&current?.session===r.session)controls();
  if(currentFollowup(r)){
    if(r.accepted)draw(snapshot);
    controls();
  }
  receipt();
  return status;
}
// Creation returns the session row directly, but a later status lookup
// returns its ID in the receipt. Neither form can stand in for the other.
function acceptedReceipt(op,res,direct=false){
  if(op==="create"){
    if(direct)return typeof res?.session==="string"&&!!res.session&&Array.isArray(res.actions);
    return res?.state==="accepted"&&typeof res.detail==="string"&&!!res.detail;
  }
  if(op==="resolve")return res?.state==="submitted";
  if(op==="control")return ["accepted","submitted"].includes(res?.state);
  return ["accepted","recorded","submitted"].includes(res?.state);
}
// Keep the original command ID even when there is no live session yet.
const dispatching=new Map();
// Preserve only IDs of in-flight writes and their manual status actions.
// A detached editor must not be able to send its unfinished upload later.
function interruptDelivery(){
  const message=checkReason(Error("OFFLINE"));
  for(const [r,uncertain] of dispatching)uncertain({...r,check:true,message});
  for(const r of new Set(attempts.values())){
    if(!r.outgoing||r.outgoing.dispatched)continue;
    // History resume can be uncertain even though its message never left.
    if(r.check)unconfirmed.add(r);
    else r.message="消息未发送，草稿已保留。";
    // The connection is being sealed. Neither local files nor an approval
    // selector will be available to the recovered upload or the next draft.
    if(r.outgoing.files)r.missingAttachments=r.outgoing.files;
    if(r.outgoing.reviewLabel){
      r.outgoing.warning=r.outgoing.reviewLabel;
      if(attempts.get(current?.session)===r)$("reviewer").value="";
    }
    finishOutgoing(r);
  }
}
async function command(op,args,uncertain,id=nonce()){
  const r={id,op};
  if(op==="control")Object.assign(r,{session:args.session,control:args.command});
  dispatching.set(r,uncertain);
  try{
    const result=await rpc(op,{...args,id:r.id});
    if(!["dispatching","unknown"].includes(result?.state)){
      if(result?.state==="rejected"||acceptedReceipt(op,result,true))return result;
      throw Error("INCOMPLETE_REPLY");
    }
    record(r,result);
  }catch(e){
    if(errors[e.message]&&!missingReceipt(e))throw e;
    r.message=checkReason(e);r.check=true;
  }finally{dispatching.delete(r);}
  uncertain(r);
  return null;
}
// The view collects answers. Only the controller can issue the single
// decision for a live request and keep its receipt across view changes.
async function resolveDecision(session,{request,kind},decision,answers){
  if(!sessionReady()||mobile&&catalog?.decide===false)return;
  if(current?.session!==session||[...unconfirmed].some(r=>r.session===session&&r.request===request))return;
  const generation=cycle;
  const r={session,request,...receiptThread(current),label:kind==="question"?"回答问题":"审批操作",message:"正在提交…"};
  if(decision==="answer"){
    r.answerKey=json([session,request]);
    r.answerScope=catalog?.grant_revision;
    refusedAnswers.delete(r.answerKey);
  }
  unconfirmed.add(r);syncReply(r);
  try{
    const result=await command("resolve",{session,request,decision,answers},receipt=>Object.assign(r,receipt));
    if(result){
      if(result.state!=="submitted")throw Error(result.detail||result.state);
      r.accepted=true;r.message="已提交，等待引擎确认";
    }
  }catch(err){
    r.message=failure(err);r.rejection=err.message;
  }
  if(generation!==cycle)return;
  finishDecision(r);receipt();
  if(r.closedAction)updateTaskChecks();
}
function finishDecision(r){
  if(r.answerKey&&!r.check&&["BAD_DECISION","BAD_INPUT"].includes(r.rejection)&&
      r.answerScope===catalog?.grant_revision&&(!mobile||catalog?.write&&catalog.decide)){
    refusedAnswers.add(r.answerKey);
    if(refusedAnswers.size>16)refusedAnswers.delete(refusedAnswers.values().next().value);
  }
  // A changed grant can reject the queued command before dispatch. Keep the
  // card locked until a new grant and a later watch both confirm this request.
  if(mobile&&!r.check&&r.rejection==="DENIED"){
    r.deniedAt=scopeRead;
    r.message="正在重新核对审批权限…";
    unconfirmed.add(r);
    recheckGrant();
  }else if(!r.check)unconfirmed.delete(r);
  syncReply(r);
  // Do not depend on the next watch: the reader can leave immediately
  // after a decision. A newer snapshot may already have retired the card.
  if(r.accepted&&(!r.closedAction||roster.some(row=>row.session===r.session))&&
     (current?.session!==r.session||snapshot?.pending?.some(q=>q.request===r.request)))
    refresh({afterMutation:true});
}
function rememberAction(row,label,r){
  Object.assign(r,{session:row.session,...receiptThread(row),label});
  unconfirmed.add(r);receipt();
}
const uncertainReason={
  TIMEOUT:"等待操作回执超时",
  DISPATCH_RESTARTED:"电脑端 Bridge 在保存回执前重启",
  DISCONNECTED:"引擎连接中断，未收到完整回执",
  UNKNOWN_RESULT:"引擎未确认本次操作",
  INVALID_RESPONSE:"引擎返回的回执格式有误",
  VERIFY_BRANCH:"无法确认分支是否已建立，请检查任务列表",
  BAD_ACP:"Antigravity 未返回有效回执",
  BAD_ACP_FRAME:"Antigravity 的响应中断或过大",
  PEER_UNCONFIRMED:"Claude Code 尚未确认收到协作消息",
  VERIFY_STATUS:"电脑端未能确认操作结果"
};
function record(r,res,queried=false){
  // An unreadable receipt leaves the original ID unresolved. Do not
  // unlock a draft or a decision until a recognized result arrives.
  const check=["dispatching","unknown"].includes(res?.state);
  const accepted=acceptedReceipt(r.op,res);
  if(!check&&!accepted&&res?.state!=="rejected")throw Error("INCOMPLETE_REPLY");
  r.failed=res.state==="rejected";
  r.rejection=r.failed?res.detail:null;
  retireRejectedCatalog(r.rejection);
  r.check=check;r.accepted=accepted;
  if(accepted&&r.op==="interrupt"&&r.turn){
    // A manual status check may confirm Stop after a rejected Steer
    // replaced its receipt in the footer. Only the same binding is affected.
    const latest=attempts.get(r.session);
    if(latest?.session===r.session&&latest.turn===r.turn)latest.acceptedStop=r.turn;
  }
  if(r.accepted&&r.followup&&!r.resume){
    // The user may have left the form before its receipt arrived.
    for(const [key,{reply}] of questionDrafts)if(reply?.key===r.followup)questionDrafts.delete(key);
    answeredFollowups.add(r.followup);
    if(answeredFollowups.size>64)answeredFollowups.delete(answeredFollowups.values().next().value);
  }
  if(r.accepted&&r.outgoing&&!queried){
    // The conversation already conveys successful delivery. No transient footer reflow.
    r.message="";return;
  }
  if(r.accepted){
    // Successful transport receipts are transient. Uncertain commands retain their status action.
    setTimeout(()=>{if(!r.check){r.message="";if(attempts.get(current?.session)===r)receipt();}},3200);
  }
  r.message=({accepted:"引擎已接收",submitted:r.op==="interrupt"?"已提交":"已提交，等待引擎更新",recorded:"已写入历史",dispatching:"正在派发",rejected:errors[res.detail]||"引擎拒绝了操作"})[res.state]||"请核对原终端";
  if(r.failed&&(r.resume||r.outgoing&&["BUSY","WRITER_BUSY","ARCHIVED"].includes(r.rejection)))
    r.message=resumeFailure(r.rejection);
  if(r.creation&&r.rejection==="PROJECT_UNAVAILABLE")r.message=projectError;
  if(r.failed&&r.rejection==="STALE_TURN"){
    // A status query for an earlier turn may arrive while another is running.
    if(r.op==="steer")r.message="原轮次状态已变，未追加消息。请核对最新回复。";
    if(r.op==="redirect")r.message="原轮次状态已变，新指令未发送。";
    if(r.op==="interrupt")r.message="原轮次状态已变，操作未执行。";
  }
  if(res.state==="unknown"){
    const why=Object.hasOwn(uncertainReason,res.detail)?uncertainReason[res.detail]:uncertainReason.VERIFY_STATUS;
    r.message=(queried?"尚无新回执。":"")+why+"。"+verifyBeforeRetry;
  }
  if(r.op==="create"&&res.state==="accepted")r.message=r.fork?
    "分支已创建，请在任务列表查看。":"任务已连接，消息尚未发送。请在任务列表核对。";
}
let firstDraft="",watchError="",awaitingResume=false;
function showWatchError(){
  banner(watchError.replace(/。$/,"")+"，正在重新读取会话…","watch");
}
function failedWatch(err){
  interruptedDraft(err);
  watchError=current?.state==="history"&&err.message==="NO_HISTORY"?
    "找不到原会话，请刷新任务列表":failure(err);
  showWatchError();
  if(!snapshot&&$("flow").hidden&&$("flow").childElementCount){
    const follow=nearEnd();
    syncFlowVisibility();
    if(follow)end();
  }
}
// Reading a newer external reply swaps the idle binding for its log.
// The next visit to that row opens the binding again, even via another task.
function historyDraftBinding(row){
  if(row?.state!=="history")return;
  const live=connected(row);
  if(live?.managed&&!closingBinding(live.session)&&live.project===row.project)return live;
}
// Keep explicit model overrides with the exact unsent message. Never move
// an override to a resumed task, a different project or a new grant.
const draftModels=new Map();
// A managed task receives its thread reference asynchronously. The session
// and project must already match, and a known reference may never change.
function sameDraftThread(ref,row){
  return ref===(row.thread_ref||null)||(!ref&&row.managed&&!!row.thread_ref);
}
function mainDraftBusy(session){
  if(!busy.has(session))return false;
  // An independent reply or stop never consumes the draft. A stale receipt
  // must not exempt a subsequent upload or fork on the same session.
  const pending=attempts.get(session);
  return !(dispatching.has(pending)&&(pending.followup||pending.op==="interrupt"));
}
// A fork locks edits while we wait, but never submits the source draft.
function submittingDraft(session){
  return mainDraftBusy(session)&&!branching.has(session);
}
function draftModel(row,text){
  const model=$("model").value,effort=$("effort").value;
  if(text&&model&&catalog?.write!==false)
    return draftChoice(row,text,{model,effort,rejectedSelection});
}
function draftChoice(row,text,{model,effort,rejectedSelection}){
  return {text,model,effort,rejectedSelection,ref:row.thread_ref||null,engine:row.engine,project:row.project};
}
function keepDraftModel(row,text){
  saveDraftModel(row.session,!submittingDraft(row.session)&&draftModel(row,text));
}
function saveDraftModel(session,choice){
  draftModels.delete(session);
  if(!choice)return;
  draftModels.set(session,choice);
  if(draftModels.size>16)draftModels.delete(draftModels.keys().next().value);
}
function restoreDraftModel(row,text,choice=draftModels.get(row.session)){
  draftModels.delete(row.session);
  if(!choice||choice.text!==text||choice.engine!==row.engine||choice.project!==row.project||
     !sameDraftThread(choice.ref,row)||catalog?.write===false)return;
  // installModels reconciles these values against the new catalog.
  // Until that succeeds modelNeedsReview keeps Send disabled.
  showDraftChoice(choice);
}
function showDraftChoice(choice){
  const {model,effort}=choice,menu=$("model"),level=$("effort");
  rejectedSelection=!!choice.rejectedSelection;
  menu.value=model;
  if(!menu.value)menu.add(new Option(model,model,false,true));
  efforts(level,modelOptions,model,effort);
  if(effort&&!level.value)level.add(new Option(effort,effort,false,true));
}
function select(row,{initialText="",initialModels,createdChoice,createdAtRevision,resuming=false,browsing=false,rejoining=false,forked=false,closedHistory,firstRead}={}){
  $("sentNotice")?.remove();
  noticeSession=null;
  messageActions.stop();
  if(!rejoining)conversationNav.reset();
  // A first background selection does not own the new-task model menu.
  if(!$("modal").querySelector(':is(#taskPicker,.fieldPicker)[aria-expanded="true"]'))pickers.close();
  clearChildren();
  if(rejoining&&conversationNav.sheetOpen())dialogSession=version+1;
  else if(dialogSession===version)dismiss();
  if(mobile){
    phone.cancel();
    if($("modal").classList.contains("toolSheet")||$("dialogBody").querySelector(".source")){
      if($("modal").open)dismiss();
      $("dialogBody").replaceChildren();
    }
  }
  // The next visit to the same task may reuse its version-checked bytes.
  // Landing, a workspace replacement and a changed file grant purge them.
  messageFiles.reset({keepFiles:!!row});
  retireReaders();
  const id=++version;
  const forkFiles=forked&&row.actions.includes("upload")&&selected.length?selected:null;
  if(current){
    if((row||browsing)&&catalog?.write!==false)keepAnswers();
    const draft=firstDraft||$("text").value;
    if((row||browsing)&&!resuming)keepDraftModel(current,draft);
    if((row||browsing)&&row?.session!==current.session&&selected.length&&!forkFiles&&!submittingDraft(current.session))
      flash("返回时请重选附件",$("shell"));
    saveEditorDraft(current.session,draft);
    const linked=current.state==="history"&&attempts.get(current.session);
    if(linked?.draftSource===current.session&&!closingBinding(linked.session))moveHistoryDraft(linked);
    else if(draft&&!(linked?.resume&&(linked.check||linked.resumeTarget))){
      // History-to-history migration requires the host to have verified
      // the file transition and retained its key. A matching UUID alone
      // cannot transfer a draft to a replacement transcript.
      const sameThread=row&&threadKey(row)===threadKey(current);
      // The roster can already show a log or a replacement binding while
      // Close is in flight. Only its receipt can name the destination.
      const next=closingBinding(current.session)?closedHistory:
        sameThread?(current.state==="history"&&row.state==="history"?null:row):historyDraftBinding(current);
      if(next&&!closingBinding(next.session)&&next.project===current.project&&next.session!==current.session){
        // A late rejection may already have restored the older text there.
        // Keep that message in the receipt, even if another send is pending.
        const earlier=drafts.get(next.session)?.text;
        if(earlier&&earlier!==draft)keepUnsentForSession(next.session,earlier);
        drafts.delete(current.session);
        saveEditorDraft(next.session,draft);
      }
    }
  }
  const live=historyDraftBinding(row);
  if(live&&row.session!==current?.session)moveDraft(live.session,row.session);
  awaitingSettings=null;
  // Retiring the old page on an error does not constitute a successful read.
  awaitingResume=resuming;
  rejectedSelection=false;
  const changeEditor=current?.session!==row?.session;
  current=row;snapshot=null;observing=null;watchError="";historyModels=null;modelOptions=[];$("effort").replaceChildren();
  taskReplies.opened(row);
  streamReady=false;resetFiles();renderFlow([]);$("reviewer").value="";withdrawnReview="";liveSettings=null;catalogModel="";
  decisions([]);
  if(resuming)holdHistory();
  else if(!rejoining){
    resetPages();$("messages").replaceChildren();$("latest").hidden=true;
  }
  // The first observation confirms the applied model. Until then the
  // choice sent on create is display-only and scoped to this binding.
  if(createdChoice?.model&&row?.engine===createdChoice.harness&&createdAtRevision===firstSendKey())
    awaitingSettings={model:createdChoice.model,effort:createdChoice.effort,before:sessionSettings()};
  firstDraft=initialText;
  const saved=firstDraft?null:drafts.get(row?.session);
  const editor=changeEditor?fitDraft.renew():$("text");
  editor.value=saved?.text||"";
  withdrawnReview=saved?.warning||"";
  $("model").replaceChildren(new Option("默认模型",""));
  if(row&&!initialText&&!resuming)restoreDraftModel(row,$("text").value);
  if(forkFiles){selected=forkFiles;renderFiles();}
  syncOutgoing();
  $("footer").removeAttribute("inert");
  $("footer").hidden=$("scroll").hidden=!row;
  $("empty").hidden=!!row;
  drawer?.syncAccess?.();
  banner(branchErrors.get(row?.session)||"");branchErrors.delete(row?.session);
  header();renderList();resize();subagents();quota.sync();
  if(saved?.cursor){
    editor.setSelectionRange(...saved.cursor.range);
    editor.scrollTop=saved.cursor.view.top;
    revealDraft(editor,saved.cursor.view);
    watchDraft(editor);
  }
  if(row&&row.state!=="history"){
    // Reuse the form’s confirmed project models, even for an empty task.
    // A second app-server can race the first turn on a cold Windows host.
    // Claude starts with the same aliases. The first negotiated
    // model_revision still replaces them on watch.
    const fromForm=row.engine!=="antigravity"&&initialModels?.length&&createdAtRevision===firstSendKey();
    if(fromForm||row.engine==="codex"&&initialText){
      if(initialModels?.length)installModels(initialModels);
      else modelReadFailed=id; // No confirmed list for this project. Allow a manual retry.
    }else if(row.engine!=="antigravity"&&!(row.managed&&row.engine==="codex")){
      models(row.session,id,!mobile&&row.engine==="codex"&&!$("model").value);
    }
    // Managed Codex and ACP both publish negotiated revisions on the
    // first watch. Starting earlier can force a second serial probe.
    // A background/foreground round trip invalidates the initial send even
    // when the create acknowledgement arrives after the page is visible again.
    observeSession(row,{initialText:createdAtRevision===firstSendKey()?initialText:"",firstRead});
  }
  if(row&&createdAtRevision===undefined&&(awaitingRoster()||refreshing?.afterMutation)&&!document.hidden){
    // Selecting a task cancels the previous list. Carry a pending grant
    // check, decision or newly created row into the replacement. The create caller
    // itself always starts a fresh read immediately after select().
    refresh({afterMutation:refreshing?.afterMutation});
  }
}
let observationRevision=0,rosterInterruptions=0;
// Consent to send a new task's first prompt belongs to the uninterrupted
// creation flow. A list outage need not cancel unrelated session watches.
const firstSendKey=()=>[observationRevision,writeRevision,rosterInterruptions].join("/");
// Replacing a stalled watch need not invalidate the stream, grant or route.
let watchSequence=0,watchRetry;
// A stale-result guard cannot release a browser connection. Scope only
// foreground reads to the view, never commands or receipt recovery.
let viewReader,watchReader;
function retireReaders(){
  openingTask?.cancel();
  if(!mobile&&modelRead){
    clearTimeout(modelRead.timer);
    modelRead={id:modelRead.id,paused:true};
  }
  watchReader?.abort();
  viewReader?.abort();
  watchReader=viewReader=undefined;
}
function viewSignal(){
  if(!mobile)return (viewReader??=new AbortController()).signal;
}
function observeSession(row,{initialText="",watchOnly=false,firstRead}={}){
  const id=version,revision=observationRevision,sequence=++watchSequence;
  const active=()=>id===version&&revision===observationRevision;
  watchReader?.abort();
  if(!mobile)watchReader=firstRead?.controller||new AbortController();
  watchRetry=watchOnly?sequence:undefined;
  watch(row.session,()=>sequence===watchSequence&&active(),initialText,watchReader?.signal,firstRead?.page);
  // A route restart will own the stream for this selection.
  if(watchOnly||firstRead?.restarting)return;
  if((row.engine==="codex"||row.engine==="antigravity")&&!document.hidden)stream(row.session,active,viewSignal());
}
function clearModelChoice(){
  rejectedSelection=false;
  $("model").value="";efforts($("effort"),modelOptions,"");
}
function modelNeedsReview(){
  const id=$("model").value,level=$("effort").value;
  if(!id)return !!snapshot?.model_choice_required;
  const row=modelOptions.find(m=>m.id===id);
  return rejectedSelection||!has("send_with_model")||!row||!!level&&!row.efforts?.includes(level);
}
function installModels(rows){
  if(modelOptions===rows||json(modelOptions)===json(rows))return;
  const menu=$("model"),choice=menu.value,level=$("effort").value;
  modelOptions=rows;
  menu.replaceChildren(new Option("",""),...rows.map(m=>new Option(m.id,m.id)));
  // Keep draft intent in the hidden fields, even across a partial discovery.
  // Only the current rows are offered for selection or eligible for dispatch.
  if(choice&&!rows.some(m=>m.id===choice))menu.add(new Option(choice,choice));
  menu.value=choice;
  efforts($("effort"),rows,menu.value,level);
  if(level&&!$("effort").value)$("effort").add(new Option(level,level,false,true));
}
// A cold catalog probe can start a CLI. Retry only on an explicit user action.
function retryModelRead(){
  return modelReadFailed===version&&has("models")&&has("send_with_model")&&!modelOptions.length&&
    current.state!=="history"&&!snapshot?.active_turn;
}
function retryMissingModels(){
  if(has("models")&&current.state!=="history"&&!modelOptions.length&&!firstDraft)
    return models(current.session,version);
}
let modelRead,modelReadFailed;
function models(session,id,defer=false){
  if(id!==version||!has("models"))return;
  if(modelRead?.id===id&&modelRead.promise)return modelRead.promise;
  clearTimeout(modelRead?.timer);
  const pending=modelRead={id};
  if(!mobile&&document.hidden){pending.paused=true;return;}
  if(defer){
    pending.timer=setTimeout(()=>models(session,id),180);
    return;
  }
  pending.promise=readModels(session,id,pending);
  return pending.promise;
}
async function readModels(session,id,pending){
  const requested=snapshot?.model_revision;
  try{
    const list=await rpc("models",{session},viewSignal());
    if(modelRead!==pending||id!==version||!has("models")||requested!==snapshot?.model_revision)return;
    // A failed native Codex enumeration may return an empty model list.
    // Let the user retry without reselecting or losing the draft.
    modelReadFailed=!list.models.length&&current.engine==="codex"?id:undefined;
    catalogModel=list.current||"";
    installModels(list.models.map(id=>list.options?.find(m=>m.id===id)||{id,efforts:[]}));
    controls();
  }catch{
    if(modelRead===pending&&id===version&&requested===snapshot?.model_revision&&!modelOptions.length){
      modelReadFailed=id;
      controls();
    }
  }
  finally{
    if(modelRead===pending){
      modelRead=undefined;
      if(id===version&&requested!==snapshot?.model_revision)return models(session,id);
    }
  }
}
async function watch(session,active,initialText="",signal,firstPage){
  let since,backoff=900,permission=watchScopeRevision;
  const initialWrite=firstSendKey();
  function releaseDraft(){
    if(!firstDraft||!active())return;
    if(!$("text").value)$("text").value=firstDraft;
    firstDraft="";syncOutgoing();resize();
  }
  while(active()){
    if(document.hidden){releaseDraft();return;}
    const history=pages.resuming&&pages;
    // Only the very first read may release the prompt confirmed in the create dialog.
    // A retry, intervening edit, or session switch leaves a draft for manual review.
    const first=initialText,client=agentClient;initialText="";
    try{
      if(permission!==watchScopeRevision){permission=watchScopeRevision;since=undefined;}
      // A short turn may start and end between watches. The first read
      // started after the empty frame can confirm there is no active turn.
      const waiting=snapshot?.active_turn?[]:[...streamedReplies.values()].filter(r=>r.waiting);
      // Managed tasks publish their active turn before any delta. Only an
      // idle read begun after a dropped frame can retire a missed short turn.
      const pausedTurn=current.managed&&flowPaused&&!snapshot?.active_turn&&
        Array.from($("flow").children,row=>row.flowPart).find(p=>p.turn)?.turn;
      const checking=awaitingSettings&&!awaitingSettings.sending?awaitingSettings:null;
      const priorSettings=liveSettings,interruptions=rosterInterruptions;
      const offlinePoll=!online&&recoveryCheck?.version!==version;
      // Returning to a task can start a read before resolve or status
      // confirms submission. Do not recreate an actionable card from that read.
      const resolving=unconfirmed.size?[...unconfirmed].filter(r=>r.session===session&&r.request):null;
      const pending=firstPage;
      firstPage=null;
      const data=await (pending||rpc("watch",{session,since:waiting.length||pausedTurn?undefined:since,settled:streamReady||undefined},signal));
      if(!active())return;
      releaseDraft();
      // Re-read the authorized snapshot even when a grant was removed and
      // restored between two watches and the pending request ID is unchanged.
      if(permission!==watchScopeRevision||history&&history!==pages)continue;
      // A poll from before or during an outage can introduce a question
      // that was not visible at reconnect. Verify it before offering a reply.
      if((interruptions!==rosterInterruptions||offlinePoll&&online)&&data.snapshot&&
         (data.snapshot.pending?.length||latestFollowup(data.snapshot.events||[]))){
        since=undefined;continue;
      }
      // Only a poll started after acceptance can confirm unchanged settings.
      if(checking&&checking===awaitingSettings)awaitingSettings=null;
      if(data.snapshot){
        const oldPending=snapshot?.pending?.length??current.pending_count??0;
        const changed=!!snapshot?.active_turn!==!!data.snapshot.active_turn;
        const availability=!!snapshot?.offline!==!!data.snapshot.offline;
        if(snapshot?.active_turn&&snapshot.active_turn!==data.snapshot.active_turn)retireFlowTurn(snapshot.active_turn);
        else if(pausedTurn&&!data.snapshot.active_turn)retireFlowTurn(pausedTurn);
        // Preserve a short shared turn before the next snapshot replaces last_turn.
        if(finishedFlowTurn(snapshot?.last_turn?.id))retireFlowTurn(snapshot.last_turn.id);
        const settled=settleReplies(data.snapshot,waiting);
        // For managed Codex both channels read the same engine feed.
        // The feed can change and revert between two snapshots. Compare
        // with the latest reading unless the stream changed during this poll.
        const observed=data.snapshot.engine_settings;
        if(current.managed&&current.engine==="codex"&&priorSettings===liveSettings&&observed?.model&&
          !sameReading(observed,liveSettings||snapshot?.engine_settings))
          liveSettings={...observed};
        const firstCodex=!snapshot&&current.managed&&current.engine==="codex"&&
          !modelOptions.length&&modelReadFailed!==version;
        const changedCatalog=data.snapshot.model_revision!==snapshot?.model_revision;
        const acpChange=current.engine==="antigravity"&&snapshot&&
          (changedCatalog||data.snapshot.mode_confirmation_required!==snapshot.mode_confirmation_required);
        const changedOptions=changedCatalog||current.engine==="antigravity"&&
          (!snapshot||observed?.model&&
            (observed.model!==snapshot.engine_settings?.model||observed.effort!==snapshot.engine_settings?.effort));
        snapshot=data.snapshot;since=data.cursor;awaitingResume=false;
        // Publish a watch rename to the same live row immediately. The
        // header, drawer and rename confirmation must refer to one name.
        if(snapshot.name&&current.title!==snapshot.name&&current.engine==="codex"&&current.state!=="history"){
          const entry=roster.find(row=>sameLiveCodex(row,current));
          current.title=snapshot.name;
          if(entry){entry.title=snapshot.name;lastList="";redrawTaskLists();}
        }
        // An outdated list cannot validate a draft. Keep the requested value
        // until the new catalog confirms it or the user explicitly clears it.
        if(changedCatalog){catalogModel="";installModels([]);}
        if(changedOptions||firstCodex)models(session,version,firstCodex&&!mobile&&!$("model").value);
        if(mobile&&catalog?.decide===false)delete snapshot.pending;
        else if(resolving?.length&&snapshot.pending?.length)
          snapshot.pending=snapshot.pending.filter(q=>!resolving.some(r=>r.accepted&&r.request===q.request));
        draw(snapshot,settled);
        if(resolving)for(const r of resolving)if(r.verifyPending){
          unconfirmed.delete(r);
          if(catalog?.write&&catalog.decide&&snapshot.pending?.some(q=>q.request===r.request))
            syncReply({...r,editable:true,message:"已重新核对权限，请确认后再提交。"});
        }
        if(availability)renderList();
        // A fast turn can start and finish between two idle snapshots.
        const count=snapshot.pending?.length||0;
        // A second decision can arrive from another client during the
        // first one's refresh. Re-read only if the result proves stale.
        if(oldPending!==count&&refreshing?.afterMutation)refreshing.expectedPending=count;
        const pendingChanged=oldPending!==count&&count!==(current.pending_count||0)&&!refreshing?.afterMutation;
        if(pendingChanged||changed||availability||acpChange||current.managed&&current.state==="active"&&!snapshot.active_turn)
          refresh({afterWatch:true,afterMutation:pendingChanged});
      }
      // A delayed watch cannot clear a list outage or enable writes offline.
      watchRetry=undefined;backoff=900;
      const confirmed=confirmRecovery("watch");
      if(data.snapshot||watchError||checking||confirmed){watchError="";recovered("watch");controls();}
      if(mobile&&data.snapshot)tour.ready();
      if(first&&initialWrite===firstSendKey()&&!document.hidden&&data.snapshot&&!snapshot.active_turn&&
        has("send")&&!$("send").disabled&&$("text").value===first&&!selected.length)submit("send");
      await delay(data.snapshot?280:100);
    }catch(e){
      if(!active())return;
      releaseDraft();
      // A read started under the previous grant can fail after a newer
      // scope has been confirmed. Retry the read under the current grant.
      if(permission!==watchScopeRevision||history&&history!==pages)continue;
      if(history&&!connectionInterrupted(e))resetPages();
      if(client!==agentClient){since=undefined;continue;}
      if(["DENIED","NO_HISTORY","STALE_BINDING"].includes(e.message)){
        // A slow first read can already have painted a saved preview.
        if(pages.local)historyCache.clearView();
        streamReady=false;renderFlow([]);
      }
      if(mobile&&e.message==="DENIED"){
        interruptedDraft(e);watchError=errors.DENIED;controls();
        await recheckGrant();
        if(!active())return;
        since=undefined;await refresh();await delay(backoff);continue;
      }
      // A single engine read cannot describe the connection to the whole host.
      since=undefined;
      if(e.message==="NO_HISTORY"&&!awaitingResume){
        watchError="";snapshot={events:[]};draw(snapshot);recovered("watch");confirmRecovery("watch");
      }
      else failedWatch(e);
      watchRetry=undefined;controls();
      if(mobile&&e.message==="NO_HISTORY")tour.ready();
      await delay(backoff);backoff=Math.min(8000,backoff*2);
    }
  }
}
function reconcileReviewer(row,binding=row){
  const menu=$("reviewer");
  if(!menu.value||row.actions.includes(menu.dataset.intent||"reviewer"))return;
  // The log lists authorized actions. Its binding explains why input paused.
  // Device grant changes still withdraw the choice in applyScope.
  const paused=binding.state==="active"||binding.readonly_reason==="WRITER_BUSY"||
    binding.engine==="codex"&&binding.actions.includes("stream");
  if(paused&&!binding.actions.some(a=>["steer","reviewer","send"].includes(a)))return;
  withdrawReviewer();
}
async function refresh({writerCheck=false,verifyScope=false,retryGrant=true,afterWatch=false,afterMutation=false}={}){
  // Coalesce only reads that can still commit. Selecting a new task
  // retires the old list before its promise has reached finally.
  const pending=refreshing?.client===agentClient&&refreshing.version===version;
  if(document.hidden||mobile&&!target)return;
  if(!writerCheck&&!afterMutation&&pending){
    if(afterWatch)refreshing.afterWatch=true;
    return;
  }
  const today=refreshCalendar(),seenName=snapshot?.name||current?.title;
  verifyScope=verifyScope||awaitingRoster();
  const initialWatch=watchSequence,initialScope=watchScopeRevision,initialView=snapshot;
  const noticedPending=noticeSession&&noticeSession===current?.session&&snapshot?.pending?.length;
  const c=cycle,id=version,client=agentClient,request={client,version,afterMutation,read:++activityRead};
  const resumed=current?.state==="history"&&attempts.get(current.session);
  const draftTarget=resumed?.draftSource&&resumed.session;
  refreshing=request;
  const stale=()=>c!==cycle||id!==version||client!==agentClient||refreshing!==request;
  try{
    // Opening or waking a phone always needs both reads. Start them on
    // the same connection, but publish neither roster nor controls until
    // their grant revisions agree. A sealed device needs a fresh check.
    const [list,initialGrant]=await Promise.all([
      rpc("list",{},viewSignal()),
      mobile&&(verifyScope||!online)&&!computers.sealed()?readScope():null
    ]);
    if(stale())return;
    // On the desktop the same managed binding timestamps the running
    // row and final reply. A pre-reply roster cannot supersede that reply.
    // Re-read it before changing controls. A newer turn, grant check or
    // writer restriction always follows the normal reconciliation path.
    if(!mobile&&!writerCheck&&!verifyScope&&online&&current?.managed&&!snapshot?.active_turn&&
       snapshot?.reply_at>(initialView?.reply_at||0)){
      const item=list.find(row=>row.session===current.session);
      if(item?.managed&&item.state==="active"&&!item.readonly_reason&&
         item.turn_started_at<=snapshot.reply_at&&(item.reply_at||0)<snapshot.reply_at){
        refreshing=false;
        return refresh();
      }
    }
    let grant;
    const retryDrawer=mobile&&$("modal").open&&$("dialogBody").querySelector(".navScopeRetry");
    if(mobile&&(initialGrant||verifyScope||retryDrawer||!online||computers.sealed()||needsScope(list))){
      // The drawer may still be waiting for an older grant. Verify independently
      // before restoring pending work, even on hosts without revisions.
      const revision=list[0]?.grant_revision;
      const changed=revision&&revision!==catalog?.grant_revision;
      if(online&&changed&&catalog?.grant_revision&&!awaitingRoster()){
        // This list already rules out the old grant. Keep the draft editable
        // while checking the new scope and its matching session snapshot.
        foregroundCycle=cycle;
        controls();
      }
      grant=initialGrant&&!computers.sealed()?initialGrant:await (changed||computers.sealed()?queryScope():readScope());
      if(stale())return;
      if(revision&&catalog?.grant_revision&&revision!==catalog.grant_revision){
        // A grant change can overtake an already authorized list. Re-read
        // just the roster once before reporting an interrupted connection.
        if(!retryGrant)throw Error("STALE_GRANT");
        refreshing=false;
        return refresh({writerCheck,verifyScope,afterMutation,retryGrant:false});
      }
      if(list.length&&!!list[0].workspace!==catalog.workspace)return;
    }
    // A single-task catalog omits the binding. Only a nonempty roster can
    // confirm that the owner chose a different task, even after a gap.
    if(mobile&&list.length&&!list[0].workspace){
      if(singleSession&&singleSession!==list[0].session)replaceWorkspace();
      singleSession=list[0].session;
    }
    if(mobile&&catalog?.decide===false)for(const row of list)delete row.pending_count;
    // A watch retired the last request while the notification's list was
    // in flight. Check once more before closing the reader. A new request
    // can legitimately appear on the roster ahead of its watch.
    const retiredDecision=request.expectedPending!=null&&list.some(row=>
      row.session===current?.session&&(row.pending_count||0)!==request.expectedPending);
    if(retiredDecision||noticedPending&&noticeSession&&!snapshot?.pending?.length&&list.some(r=>r.session===noticeSession&&r.pending_count)){
      refreshing=false;
      return refresh({writerCheck,verifyScope,afterMutation,retryGrant});
    }
    request.afterMutation=false;
    if(mobile)computers.verified(list);
    if(unconfirmed.size||dispatching.size)observeReceiptThreads(list);
    // Another client can close a resumed binding after a rejected send.
    // Do not move the restored draft to a session that no longer exists.
    if(draftTarget&&!list.some(row=>row.session===draftTarget))
      delete resumed.draftSource;
    const reconnect=!online||verifyScope;
    const changedGrant=awaitingRoster()&&initialScope!==watchScopeRevision;
    foregroundCycle=undefined;
    if(current&&current.state!=="history"&&
      (changedGrant||!online&&initialWatch===watchSequence&&(watchError||needsReplyCheck()))){
      // Replace a poll that is backing off or waiting on the old grant.
      // Do not disturb the stream or restart an interrupted submission.
      recoveryCheck={version};
      observeSession(current,{watchOnly:true});
    }
    openingRoster=null;
    // The list may have read pins before a newer index or pin receipt.
    // Retain the new pin alone. State, actions and grants belong to this list.
    rosterRead=request.read;
    if(request.pins)applyRosterPins(list,request.pins);
    observeClosedDrafts(list);
    online=true;recovered("list");roster=trackRunning(list,roster);subagents();
    if(unconfirmed.size)updateTaskChecks();
    if(reconnect){
      conversationNav.sync();
      quota.reconnect();
      messageFiles.reconnect();
      // A project picker and its draft can each have an interrupted read.
      for(const reader of document.querySelectorAll("#modal[open] :is(.filePane .readRetry,.taskSetup,.taskDefaults)"))
        reader.dispatchEvent(new Event("reconnect"));
      if(!mobile&&$("modal").open){
        const error=$("dialogError");
        if(error.textContent===$("refresh")?.dataset.interrupted)error.textContent="";
        $("retryDrawer")?.dispatchEvent(new Event("reconnect"));
      }
      if(pages.needsConnection){pages.needsConnection=false;pages.failed=false;pageControl();}
    }
    // Finish this roster's automatic task selection before asking for the
    // ring's account. The default and the first live task can differ.
    queueMicrotask(quota.tick);
    // A failed startup catalog can leave desktop file controls hidden.
    // Recheck scope with the ordinary roster, without repeating model discovery.
    if(!mobile&&!writerCheck&&!catalog&&!catalogRequest)readScope().catch(()=>{});
    if(mobile&&!computers.sealed())$("pendingRoster")?.dispatchEvent(new CustomEvent("verified",{detail:grant}));
    if((reconnect||retryDrawer)&&grant)phone.syncConnection(grant);
    if(mobile&&drawer?.local)syncLocalDrawer();
    taskReplies.observe(list);
    const next=list.find(r=>r.session===current?.session);
    // A watch can report a rename while the preceding roster is in flight.
    // Keep the title only for the same binding, never its older controls.
    // A delayed read may contain an intermediate name, not just the
    // original. A subsequent read can still observe a deliberate rename back.
    if(id===version&&snapshot?.name&&sameLiveCodex(next,current)){
      if(snapshot.name!==seenName)next.title=snapshot.name;
      else if(next.title)snapshot.name=next.title;
    }
    if(mobile)historyCache.titles(list,"roster");
    if(pages.resuming&&next&&(!next.actions.includes("history")||next.project!==current.project||threadKey(next)!==threadKey(current))){
      select(null);return;
    }
    if(next?.can_pin)recovered("pin:"+next.pinned);
    const waiting=list.reduce((n,row)=>n+(row.pending_count||0),0);
    $("switcher").classList.toggle("waiting",!!waiting);
    document.title=(waiting?"("+waiting+") ":"")+"Agent Bridge";
    if(noticeSession){
      const row=list.find(r=>r.session===noticeSession&&r.pending_count);
      noticeSession=null;
      if(row&&row.session!==current?.session&&hasAnswerDraft()){
        flash("当前回答尚未提交，可从任务菜单查看其他待办。");
      }else if(row){
        tour.interrupt();
        if(row.session===current?.session)revealConversation();
        else{
          if($("modal").open)dismiss();
          select(row);return;
        }
      }
    }
    const key=today+json(list);
    if(lastList!==key){
      lastList=key;
      for(const r of attempts.values())if(r.resumeTarget)matchResume(r);
      redrawTaskLists();
    }
    // An explicit selection takes precedence over switching readers automatically.
    if(openingTask?.reconcile(list,next))return;
    if(current&&!next&&(current.state==="history"||terminal(current))){
      const live=connected(current);
      if(terminal(live)&&(terminal(current)||live.project===current.project)&&
        !busy.has(current.session)&&!attempts.get(current.session)?.check&&!selected.length){
        select(live);return;
      }
    }
    if(current?.state==="history"){
      selectedHistoryPin();
      if(!snapshot&&watchError&&(reconnect||pages.local)||reconnect&&snapshot?.retryRead){
        watchError="";readHistory();
      }
      // An explicit writer check reads the selected log itself after this list.
      if(!writerCheck)refreshDesktop();
      if(snapshot)historyOptions(current,snapshot);
      controls();return true;
    }
    // close can finish before the refresh that raced it. Let its reply restore the log.
    if(!next&&current&&closingBinding(current.session))return;
    // A single-task grant opens its only conversation directly. The workspace
    // must not acknowledge the first unread task merely by restoring the list.
    const single=mobile&&catalog?.workspace===false;
    const reading=!current&&mobile&&readingOfflineFiles();
    // A cold-start reader has no writer. Resolve that exact source before
    // the default first task can take its place or restore another draft.
    if(mobile&&!current&&pages.local){
      if(!reading)historyCache.reconnect(list);
      if(!writerCheck)refreshDesktop();
      controls();return true;
    }
    if(!next&&current)select(null);
    else if(!current&&!reading&&list.length&&(single||!taskReplies.unread(threadKey(list[0]))))select(list[0]);
    else if(next){
      confirmRecovery("list");
      const load=!has("models")&&next.actions.includes("models");
      reconcileReviewer(next);
      if(!next.title&&current.title)next.title=current.title;
      current=next;header();
      if(load||modelRead?.paused&&modelRead.id===version)models(current.session,version,!load);
    }else if(!reading&&$("empty").hidden)select(null);
    // Start with the final selection. Selecting the first live task changes
    // version and would immediately retire this initial activity read.
    if(!writerCheck)refreshDesktop();
    // A list taken mid-turn can arrive after the final watch. Coalesce
    // invalidations into one fresh read. Only the host may grant send again.
    if(!stale()&&(request.afterWatch||initialView!==snapshot&&current?.managed&&
        current.state==="active"&&snapshot&&!snapshot.active_turn)){
      refreshing=false;
      refresh();
    }
    controls();return true;
  }catch(e){
    if(stale())return;
    if(pages.resuming&&!connectionInterrupted(e))resetPages();
    const denied=mobile&&["DENIED","DESTINATION_REQUIRED"].includes(e.message);
    // A second scope change waits for the next poll with writes paused.
    // It does not establish a network failure.
    const pending=denied||e.message==="STALE_GRANT";
    openingRoster=pending?cycle:null;
    if(online)++rosterInterruptions;
    interruptedDraft(e);
    if(current?.state==="history"&&!snapshot?.readFailed){
      // A recovered roster cannot tell whether the selected log was archived.
      // Retire earlier probes while keeping the visible page and focused draft.
      ++historyRevision;observing=checkingWriter=null;
      watchError="正在重新核对原会话";
    }
    if(online)conversationNav.sync();
    online=false;lastList="";
    if(mobile&&!pending&&suspendExpiredReader())return;
    renderList();
    // controls() refreshes the local drawer once. A failed poll should
    // not rebuild a large offline directory at every step of recovery.
    for(const panel of historyPanels())if(!drawer?.local||drawer.panel!==panel)panel.redraw();
    quota.tick();
    if(mobile){scopeRequest=null;phone.syncConnection();if(current)syncLocalDrawer();}
    controls();
    if(pending||!mobile||current||!pages.local)
      banner(pending?"正在核对新的设备权限…":failure(e).replace(/。$/,"")+"，正在重试…","list");
    if(denied){
      await recheckGrant();
      if(!stale()&&retryGrant){
        refreshing=false;
        return refresh({writerCheck,verifyScope,afterMutation,retryGrant:false});
      }
    }
  }finally{if(refreshing===request){refreshing=false;tour.ready();}}
}

$("new").onclick=$("create").onclick=()=>taskDialog();

$("showSessions").onclick=$("switcher").onclick=()=>workspaceMenu();
$("commands").onclick=()=>commandMenu();
$("model").onchange=()=>{
  rejectedSelection=false;
  efforts($("effort"),modelOptions,$("model").value);controls();
};
const fitDraft=(()=>{
  let box=$("text");
  const nativeSize=CSS.supports("field-sizing:content");
  function followCaret(){
    if(box===document.activeElement&&box.selectionStart===box.value.length)
      box.scrollTop=box.scrollHeight;
  }
  function fit(){
    if(!nativeSize&&box.clientWidth){
      // Older WebViews measure at two rows. Freeze the composer so a temporary
      // expansion of the conversation cannot clamp its scroll position.
      const composer=$("composer");
      composer.style.height=composer.getBoundingClientRect().height+"px";
      box.style.height="auto";
      box.style.height=Math.min(140,box.scrollHeight)+"px";
      composer.style.height="";
    }
    followCaret();
  }
  let width;
  const observer=new ResizeObserver(([entry])=>{
    // The shared textarea observer owns keyboard-only resizes. Leave a
    // reader who has deliberately scrolled away from the caret in place.
    const next=entry.contentRect.width;
    if(!nativeSize&&next&&next!==width)requestAnimationFrame(fit);
    width=next;
  });
  observer.observe(box);
  // Assigning the same string does not reset native undo. A different
  // conversation must not inherit edits from the previous editor.
  fit.renew=()=>{
    const old=box;
    observer.unobserve(old);
    box=old.cloneNode(false);
    box.oninput=old.oninput;
    box.onkeydown=old.onkeydown;
    box.onpaste=old.onpaste;
    old.replaceWith(box);
    width=undefined;
    observer.observe(box);
    return box;
  };
  return fit;
})();
function resize(){
  controls();fitDraft();
}
// A withdrawn choice protects this draft. Partial edits, IME composition
// and an attachment still in the tray do not discard the original intent.
function clearEmptyDraftWarnings(){
  if(!$("text").value&&!selected.length){
    projectFilesRemoved=false;
    withdrawnReview="";
  }
}
let editedBindingVersion;
$("text").oninput=event=>{
  ++draftRevision;
  // Backspacing a new message to empty is still an edit. A late refusal
  // belongs in Unsent even if the editor is now blank or has been closed.
  const prior=attempts.get(current?.session);
  if($("text").value&&prior?.outgoing&&!prior.followup&&!prior.accepted&&!fileOnly(prior.outgoing))
    prior.outgoing.edited=true;
  // /model leaves focus in the editor. Subsequent typing revokes only
  // the delayed menu, not the catalog shared with the current draft.
  cancelModelPicker();
  if(current?.state==="history"&&current.engine==="antigravity")writerInterest=performance.now()+activityInterval;
  // An automatically selected live task may be edited before its first
  // explicit visit. Clearing that new edit must not revive an older log draft.
  if(drafts.size&&current?.thread_ref&&current.state!=="history"&&editedBindingVersion!==version){
    editedBindingVersion=version;
    const binding=pinBinding(current);
    for(const saved of drafts.values())if(saved.history?.binding===binding)delete saved.history;
  }
  if(!event?.isComposing)clearEmptyDraftWarnings();
  recovered("action");recovered("voice");resize();
};
$("text").onkeydown=e=>{
  if(!mobile&&e.key==="Enter"&&!e.shiftKey&&!e.altKey&&!consumedKey(e)&&sendKeys.matches(e)){
    e.preventDefault();
    if(!e.repeat&&sessionReady())$("send").click();
  }
};
// The reader is a stable focus target while a keyboard selection loads.
// Any subsequent navigation takes precedence over moving into the editor.
let keyboardTask;
function focusOpenedTask(){
  if(keyboardTask!==version||!snapshot)return;
  keyboardTask=null;
  if(document.activeElement===$("scroll")&&!document.hidden&&!snapshot.pending?.length&&!$("text").disabled)
    $("text").focus({preventScroll:true});
}
function focusTaskReader(){
  $("scroll").focus({preventScroll:true});
  if(!mobile){keyboardTask=version;focusOpenedTask();}
}
function focusNewDraft(focus,...origins){
  if(focus&&!document.hidden&&!document.querySelector("dialog[open]")&&
      (document.activeElement===document.body||origins.includes(document.activeElement)))focusTaskReader();
}
function taskNavigation(){
  if(!$("modal").open)return {list:$("sessionPane"),search:sidebar?.search};
  if(drawer)return {list:drawer.panel?.root||drawer.list,search:drawer.panel?.search};
  // /history opens its own history panel, even when the rail is visible.
  const list=$("dialogBody").querySelector(".historyPanel");
  return {list,search:list?.querySelector("input[type=search]")};
}
function navigateTasks(e){
  if(!["ArrowDown","ArrowUp","Enter"].includes(e.key)||e.shiftKey||e.ctrlKey||e.metaKey||e.altKey)return;
  const {list,search}=taskNavigation();
  if(!list)return;
  const selector=".entry[data-session]:enabled,.results .more:enabled";
  const row=e.target.matches(selector)&&list.contains(e.target);
  if(!row&&e.target!==search)return;
  if(e.key==="Enter"){
    if(!row||!e.target.dataset.session)return;
    e.preventDefault();
    e.target.click();
    if(current&&e.target.dataset.thread===threadKey(current))focusTaskReader();
    return;
  }
  if(!row&&e.key==="ArrowUp")return;
  const rows=[...list.querySelectorAll(selector)];
  const i=rows.indexOf(e.target)+(e.key==="ArrowDown"?1:-1);
  const next=i<0?search:rows[i];
  if(next){e.preventDefault();next.focus({focusVisible:true});}
}
document.onkeydown=e=>{
  if(consumedKey(e)||!(e.target instanceof HTMLElement))return;
  if(e.key==="Escape"&&!e.target.closest("dialog[open]")&&cancelModelPicker())return e.preventDefault();
  // A held key can follow focus into a new menu, or back to an approval
  // button when a dialog closes. Only a fresh press can activate it.
  if(e.repeat&&(e.key==="Enter"&&e.target instanceof HTMLButtonElement||
    e.key==="Escape"&&e.target.closest("dialog[open]")))return e.preventDefault();
  if(e.key!=="/")return navigateTasks(e);
  if(e.ctrlKey||e.metaKey||e.altKey||$("shell").hidden||
     $("choicePanel").open||$("agents").open||$("agentDialog").open||$("fileViewer").open||/TEXTAREA|INPUT|SELECT/.test(e.target.tagName))return;
  const {search}=taskNavigation();
  if($("modal").open&&!search)return;
  e.preventDefault();
  if(search?.closest(".drawerTools"))focusFilter(search);
  else if(search)search.focus();
  else workspaceMenu(true);
};
// Drafts keep local File handles only while this session is selected. Upload on send.
let selected=[],fileCheck,projectFilesRemoved=false;
// Membership marks a restricted copy even for files at the root. The relative
// folder is only a draft label, never part of the File name or upload.
const fromProject=new WeakMap();

function resetFiles(){
  projectFilesRemoved=false;
  selected=[];fileCheck=null;clearPicker();$("attachments").replaceChildren();$("attachments").hidden=true;
}
// Receipts outlive the draft. Match a failed selection by identity without
// retaining its bytes. Removing a sibling can change the displayed number.
function syncUploadError(r,items){
  if(!r?.failedFile)return;
  const item=items.find(f=>r.failedFile.has(f.local));
  if(!item){delete r.failedFile;r.message="";return;}
  r.message=[messageFiles.copyLabel(item)?.folder,r.failedFile.get(item.local)].filter(Boolean).join(" · ");
}
function syncFileRemoval(){
  if(!selected.length)return;
  const locked=mainDraftBusy(current.session);
  for(const remove of $("attachments").querySelectorAll(".chip button.quiet"))
    remove.toggleAttribute("disabled",locked);
}
function renderFiles(){
  const tray=$("attachments"),session=current?.session;
  tray.hidden=!selected.length||busy.has(session)&&!!attempts.get(session)?.outgoing?.files;
  if($("deviceDraftHint"))$("deviceDraftHint").hidden=tray.hidden;
  // Preserve active previews and decoded thumbnails for unchanged files.
  const prior=new Map(Array.from(tray.children,row=>[row.draftFile,row]));
  $("attach").dataset.count=selected.length;
  const folderFor=messageFiles.folderHints(selected.filter(f=>fromProject.has(f)).map(f=>fromProject.get(f)+f.name));
  const similar=messageFiles.similarNames(selected);
  const items=messageFiles.localAttachments(selected);
  syncUploadError(attempts.get(session),items);
  const rows=items.map(item=>{
    const file=item.local,path=fromProject.get(file);
    const folder=path===undefined?null:folderFor(path+file.name);
    const display=json([item.copyNumber,folder,similar.has(file.name)]);
    const previous=prior.get(file);
    prior.delete(file);
    if(previous?.draftDisplay===display)return previous;
    const chip=messageFiles.card(item,{draft:true,folder,similar:similar.has(file.name),previous});
    chip.draftFile=file;chip.draftDisplay=display;
    const remove=el("button",null,"quiet");
    remove.onclick=event=>{
      if(!remove.isConnected||remove.disabled)return;
      const index=selected.indexOf(file);
      projectFilesRemoved=false;
      selected=selected.filter(f=>f!==file);
      clearEmptyDraftWarnings();renderFiles();
      // Keyboard and accessibility activations have no pointer click count.
      if(!event.detail){
        const neighbor=tray.children[index]||tray.lastElementChild;
        (neighbor?.querySelector(".fileOpen")||$("text")).focus();
      }
    };
    remove.setAttribute("aria-label","移除 "+chip.querySelector(".fileOpen").title);remove.append(icon("x"));
    chip.append(remove);return chip;
  });
  updateRows(tray,rows);
  controls();
}
function checkedSelection(files){
  const next=[...selected,...files];
  if(!has("upload")||busy.has(current.session))throw Error("BUSY");
  if(next.length>uploadLimits.count)throw Error("每条消息最多添加 8 个附件");
  if(next.some(f=>!f.size))throw Error("不能添加空文件");
  if(next.some(f=>f.size>uploadLimits.file))throw Error("单个附件不能超过 4 MiB");
  if(next.reduce((s,f)=>s+f.size,0)>uploadLimits.total)throw Error("附件合计不能超过 32 MiB");
  for(const {name} of next){
    if(!name.trim()||/[\/\\\x00-\x1f\x7f-\x9f]/.test(name))throw Error("附件名称无效，请先重命名");
    if(!fitsBytes(name,255))throw Error("附件名称过长，请缩短至 255 个 UTF-8 字节以内");
  }
  return next;
}
function addFiles(files){
  selected=checkedSelection(files);projectFilesRemoved=false;renderFiles();
  // Scroll only the tray. Showing the latest choice must not move the conversation.
  const tray=$("attachments");
  tray.scrollTop=tray.scrollHeight;
}
// Copy the transient FileList synchronously. Validate bytes locally before any
// upload, and recheck the current queue after the user may have removed a file.
async function addLocalFiles(files){
  const batch=Array.from(files),queue=fileCheck||[];
  if(!batch.length)return;
  function report(e){
    const reason=e instanceof DOMException?"无法读取文件，请重新选择":failure(e);
    if($("modal").open||$("fileViewer").open)banner(reason);
    else sessionModal("无法添加附件",el("p",reason));
  }
  // Preview-only documents must never silently enter a message or split a batch.
  const documentFile=batch.find(f=>filePreview.officeName.test(f.name)||/\.(pdf|zip|tar|gz|tgz)$/i.test(f.name)||/^application\/(pdf|zip|x-zip-compressed)$/.test(f.type)||
    f.size>uploadLimits.file&&(/^text\//i.test(f.type)||/\.(html?|md|markdown|mdown|mkd|txt|csv|tsv|json|xml|svg|ya?ml|toml|ini|log|css|[cm]?js|jsx|tsx?|py|rs|go|java|kt|swift|cpp|c|h|sh|sql)$/i.test(f.name)));
  if(documentFile){
    const kind=/\.pdf$/i.test(documentFile.name)||documentFile.type==="application/pdf"?"PDF":"此文件";
    if(batch.length>1)return report(Error(kind+" 仅支持预览，请单独选择。此次未添加任何附件。"));
    messageFiles.open({name:documentFile.name,local:documentFile,size:documentFile.size,previewOnly:true});
    return;
  }
  // Consecutive pastes share the same attachment budget and retain their order.
  try{checkedSelection([...queue.flat(),...batch]);}catch(e){report(e);return;}
  if(queue.push(batch)>1)return;
  fileCheck=queue;controls();
  while(queue.length&&fileCheck===queue){
    try{
      await Promise.all(queue[0].map(messageFiles.checkUpload));
      if(fileCheck===queue)addFiles(queue[0]);
    }catch(e){if(fileCheck===queue)report(e);}
    queue.shift();
  }
  if(fileCheck===queue){fileCheck=null;controls();}
}
// A system chooser can finish after another one has opened. Never reuse
// its input or let a late reply borrow the next binding's event listener.
function clearPicker(picker=$("picker")){
  if(!picker.onchange)return;
  picker.onchange=picker.oncancel=null;
  picker.value="";
  picker.replaceWith(picker.cloneNode());
}
function chooseFiles(id){
  clearPicker();
  const picker=$("picker");
  picker.oncancel=()=>clearPicker(picker);
  picker.onchange=()=>{
    if(picker.isConnected&&id===version){
      if(!mobile&&document.activeElement===$("attach")&&!document.querySelector("dialog[open]"))
        $("text").focus({preventScroll:true});
      addLocalFiles(picker.files);
    }
    clearPicker(picker);
  };
  picker.click();
}
window.addEventListener("pagehide",()=>clearPicker());
// The protocol counts UTF-8 bytes. HTML maxlength silently cuts a paste in
// UTF-16 code units, so check the complete replacement before accepting it.
const byteEncoder=new TextEncoder();
const fitsBytes=(text,limit)=>text.length<=limit&&byteEncoder.encode(text).length<=limit;
const fitsMessage=text=>fitsBytes(text,32768);
const pasteWarning="粘贴后会超过 32 KiB，原内容已保留。请分段粘贴。";
function pasteMessage(e){
  const box=e.currentTarget,data=e.clipboardData;
  if(!data)return;
  if(box===$("text")&&data.files.length&&has("upload")){
    e.preventDefault();
    if(!sessionReady())return flash("附件未添加，请在会话恢复后重新粘贴。");
    addLocalFiles(data.files);
    return;
  }
  const paste=data.getData("text/plain").replace(/\r\n?/g,"\n");
  if(fitsMessage(box.value.slice(0,box.selectionStart)+paste+box.value.slice(box.selectionEnd)))return;
  e.preventDefault();
  if(box===$("text"))banner(pasteWarning);else $("dialogError").textContent=pasteWarning;
}
$("text").onpaste=pasteMessage;
// Consume file drops across the page so the browser cannot navigate away
// from a draft. Only the original, still writable composer accepts files.
{
  const composer=$("composer");
  let owner,indicator;
  function clearDrop(){
    clearTimeout(indicator);
    owner=undefined;
    composer.classList.remove("fileDrop");
  }
  function dragFiles(e){
    const data=e.dataTransfer;
    if(!data?.types.includes("Files"))return;
    e.preventDefault();
    const ready=sessionReady()&&has("upload")&&!$("text").disabled&&!$("attach").disabled&&
      $("attach").onclick===attachmentOptions&&!document.querySelector("dialog[open]")&&!(mobile&&phone.recording());
    if(owner===undefined||e.type==="dragenter"&&!e.relatedTarget)owner=ready?{version,composerRevision}:null;
    const inside=composer.contains(e.target);
    const allowed=inside&&ready&&owner?.version===version&&owner.composerRevision===composerRevision;
    if(e.type!=="drop"){
      data.dropEffect=allowed?"copy":"none";
      composer.classList.toggle("fileDrop",allowed);
      // Native cancellation can stop dragover without sending dragleave.
      clearTimeout(indicator);
      if(allowed)indicator=setTimeout(()=>composer.classList.remove("fileDrop"),1000);
      return;
    }
    clearDrop();
    if(!allowed){
      if(inside)flash("附件未添加，请核对当前会话后重新拖入。");
      return;
    }
    const files=Array.from(data.items).filter(item=>item.kind==="file");
    if(!data.files.length||files.length>data.files.length||files.some(item=>item.webkitGetAsEntry?.()?.isDirectory))
      return sessionModal("无法添加附件",el("p","请拖入文件，不支持文件夹。此次未添加任何附件。"));
    if(!mobile)$("text").focus({preventScroll:true});
    addLocalFiles(data.files);
  }
  for(const type of ["dragenter","dragover","drop"])document.addEventListener(type,dragFiles);
  document.addEventListener("dragleave",e=>{if(!e.relatedTarget)clearDrop();});
  document.addEventListener("dragend",clearDrop);
  window.addEventListener("pagehide",clearDrop);
}
function attachmentOptions(){
  // The upload action or the connection can disappear before Back is pressed.
  if($("attach").disabled||!has("upload"))return dismiss();
  const id=version;
  const items=[button("添加图片或文件","border wide",()=>{
    if(id!==version||!has("upload"))throw Error("STALE_BINDING");
    dismiss();chooseFiles(id);
  }),el("p","支持常用图片和 UTF-8 文本。每条消息最多 8 个附件，单个不超过 4 MiB，合计不超过 32 MiB。发送后内容会交给当前模型。单选 PDF、Word、PPT、XLSX、ZIP、TAR 或 GZ 仅在本机预览，不会添加到消息。")];
  const projectChoice=button("浏览项目文件","border wide",()=>browse({fromAttach:true},id));
  projectChoice.id="browseAttachment";projectChoice.hidden=!projectFiles();
  composerModal("添加到对话",...items,projectChoice);
}
async function upload(session,file,checkDraft,prior,progress){
  let reported=0;
  let token,offset=0;
  while(offset<file.size){
    const end=Math.min(offset+32768,file.size);
    const bytes=new Uint8Array(await file.slice(offset,end).arrayBuffer());
    checkDraft();
    const data=bytes.toBase64?.()??btoa(String.fromCharCode(...bytes));
    const result=await rpc("upload",{session,name:file.name,offset,data,token,finish:end===file.size});
    // A new file starts its own reference. Every later chunk must confirm it.
    if(result?.offset!==end||result.finished!==(end===file.size)||typeof result.token!=="string"||
       !result.token||(offset?result.token!==token:prior.includes(result.token)))throw Error("附件上传未完成");
    token=result.token;offset=end;
    // Use acknowledged bytes, with at most twenty paints per file.
    const percent=Math.floor(end*100/file.size);
    if(end<file.size&&percent>=reported+5){reported=percent;progress?.(percent);}
  }
  return token;
}
function browse({fromAttach=false}={},id=version){
  if(id!==version||!projectFiles())return;
  // A single-task grant identifies files by session and omits the path.
  const filtered=catalog.machine&&drawer?.panel?.project();
  const project=current?current.project:filtered||catalog.project;
  const back=fromAttach?()=>{
    attachmentOptions();$("browseAttachment")?.focus();
  }:drawer?drawerBack(".drawerFiles"):null;
  fileBrowser({project,session:current?.session,back,explainScope:mobile&&!!drawer&&!fromAttach});
}
$("taskFolder").onclick=()=>browse();
$("sessionMeta").onclick=e=>{
  if(!e.currentTarget.classList.contains("folderLink"))return;
  e.stopPropagation();browse();
};
$("computerFiles").onclick=()=>fileBrowser();

function fileOnly(draft){
  return draft.files&&!/\P{White_Space}/u.test(draft.text);
}
// Match only a new user/peer event. Existing identical turns, tool output and
// assistant quotations are not an echo. A visual match is never a write receipt.
function echoKeys(events,draft){
  const keys=[];
  // Match files::outgoing and wire::clean without changing the submitted or recoverable text.
  const onlyFiles=fileOnly(draft);
  const projected=onlyFiles?"":draft.text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g,"");
  for(const e of events){
    if(e.role!=="user"&&e.role!=="peer")continue;
    const sameCount=(e.attachments?.length??0)===draft.files;
    // A plain-text reply with this caption is not a file echo. Older hosts
    // can instead project the attachment as an explicit text placeholder.
    if(!sameCount){
      if(e.attachments||e.text!==draft.caption&&!(onlyFiles&&(e.text==="[图片附件]"||e.text?.startsWith("附件 "))))continue;
    }else if(e.text!==draft.caption&&e.text!==draft.text&&e.text!==projected&&
      !(e.truncated&&e.text&&projected.startsWith(e.text)))continue;
    const key=json([e.role,e.turn,e.position??e.id??[e.timestamp,keys.length]]);
    keys.push({key,event:e,stamp:json([e.role,e.turn,e.timestamp])});
  }
  return keys;
}
function newEcho(events,draft){
  const matches=echoKeys(events,draft);
  // Resume imports the same log rows under new positions. Match the old
  // occurrences once, then track only the positions of the live binding.
  if(draft.history&&current.state!=="history"&&matches.length){
    const counts=new Map();
    for(const stamp of draft.history)counts.set(stamp,(counts.get(stamp)||0)+1);
    delete draft.history;
    for(const {key,stamp} of matches){
      const n=counts.get(stamp);
      if(n){draft.before.add(key);counts.set(stamp,n-1);}
    }
  }
  const match=matches.find(({key})=>!draft.before.has(key));
  if(match)handoffInteraction(draft,match.event);
  return match?.key;
}
// The transcript owns the final order. A prompt that followed a long live
// reply locally can land above it when watch and the receipt catch up.
function echoAboveFlow(draft){
  return draft.visible&&draft.afterFlow&&pages.following&&$("flow").offsetHeight>=$("scroll").clientHeight;
}
function releaseEcho(r){
  if(!r.accepted||!r.outgoing?.visible)return;
  if(!r.message&&attempts.get(current?.session)===r&&echoAboveFlow(r.outgoing)&&!document.querySelector("dialog[open]"))
    flash("消息已提交",$("shell")).id="sentNotice";
  delete r.outgoing;
}
function syncOutgoing(events){
  if(firstDraft)return showOutgoing(firstDraft,"正在连接…");
  const r=attempts.get(current?.session),draft=r?.outgoing;
  if(events){
    // Consume each new position once, including across identical submissions.
    const claimed=[];
    function matched(d){
      if(!d.dispatched||d.visible)return false;
      for(const key of claimed)d.before.add(key);
      const key=newEcho(events,d);
      if(key)claimed.push(key);
      return !!key;
    }
    if(pages.submitted?.length)pages.submitted=pages.submitted.filter(d=>!matched(d));
    if(draft&&matched(draft)){
      draft.visible=true;
      releaseEcho(r);
    }
  }
  if(!draft||draft.visible)return showOutgoing();
  showOutgoing(draft,r.check?"待核对":r.accepted?"已提交，正在同步…":r.message);
}
function keepUnsent(r,text,followup,missing){
  if(!text&&!missing)return;
  // Editing a rejected answer supersedes its own copy, never a sibling
  // question or a separate draft containing the same words.
  const saved=r.unsentViewed?[]:r.unsent||[];
  r.unsent=[...(followup?saved.filter(item=>item.followup!==followup):saved),{text,followup,missing}];
  r.unsentViewed=false;
}
function keepUnsentForSession(session,text,followup,missing){
  const record=attempts.get(session)||{};
  keepUnsent(record,text,followup,missing);
  attempts.set(session,record);
  if(current?.session===session)receipt();
}
// Status gives only the binding ID. Wait for the authorized project before
// transferring a draft, even when the receipt beats the first matching list.
function matchResume(r){
  const row=roster.find(item=>item.session===r.resumeTarget);
  if(!row)return;
  delete r.resumeTarget;
  if(row.project===r.resumeProject)linkResume(r,row.session);
}
// A resume receipt identifies the exact binding. It never authorizes a resend.
function linkResume(r,session){
  const source=r.session;
  r.session=session;
  if(!attempts.has(session))attempts.set(session,r);
  if(attempts.get(source)!==r)return;
  // The receipt survives a disconnect. Its draft transfer is for this resume only.
  r.draftSource=source;
  if(current?.session!==source)moveHistoryDraft(r);
}
function moveHistoryDraft(r){
  const source=r.draftSource;
  delete r.draftSource;
  // An older receipt on the same managed binding can survive a failed
  // preflight. The visible editor is newer. A late background transfer
  // must still own the receipt, and neither may replace a live draft.
  const fromEditor=current?.session===source&&historyDraftBinding(current)?.session===r.session;
  moveDraft(source,r.session,fromEditor?undefined:r);
}
function moveDraft(source,session,owner){
  const saved=drafts.get(source);
  if(!saved||source===session)return;
  drafts.delete(source);
  restoreDraft(session,saved,owner);
}
function restoreDraft(session,saved,owner){
  const {text,warning}=saved;
  const here=current?.session===session,latest=attempts.get(session);
  if(text===(here?$("text").value:drafts.get(session)?.text))return;
  if((owner&&latest!==owner)||busy.has(session)||(here?editingDraft():drafts.get(session))){
    keepUnsentForSession(session,text);
  }else if(here){$("text").value=text;withdrawnReview=warning;resize();}
  else drafts.set(session,saved);
}
const rejectsChoice=code=>code==="BAD_MODEL"||code==="BAD_EFFORT";
function retireRejectedCatalog(code){
  if(code?.startsWith("HARNESS_")||rejectsChoice(code))invalidateTaskCatalog();
}
function retireOfferedModels(offered){
  // A fresher watch or another binding may have replaced this catalog.
  if(offered!==modelOptions||!has("models"))return false;
  installModels([]);modelReadFailed=version;
  return true;
}
function finishOutgoing(r,late=false,lockedChoice){
  const draft=r.outgoing;
  if(!draft||r.generation!==cycle)return;
  const here=attempts.get(current?.session)===r;
  if(!draft.dispatched||!r.accepted&&!r.check){
    // A receipt can remain while a valid replacement is already selected.
    if(rejectsChoice(r.rejection))r.message=r.rejection==="BAD_EFFORT"?
      "上次消息未发送，当时的模型不支持所选推理强度。":"上次消息未发送，当时所选的模型不可用。";
    // A failed resume or upload never dispatched the text. A later draft wins.
    if((late||!here)&&draft.reviewLabel)draft.warning=draft.reviewLabel;
    delete r.outgoing;
    // On an immediate rejection the file and options still belong to this
    // message. After switching views or checking status they can belong to a new one.
    const editing=draft.edited||(late?editingDraft({recoveringUpload:!!draft.local?.length}):startedNextDraft());
    // A resume receipt can replace the status later. Keep only the count
    // with the receipt, without retaining files or inspecting a new draft.
    if(draft.files&&(late||editing||!here))r.missingAttachments=draft.files;
    // Invalidate the refused menu even if a new draft owns the editor.
    // The earlier choice may only return with its own text and authority.
    const choice=draft.pendingChoice;
    const refusedChoice=choice&&rejectsChoice(r.rejection)&&choice.writeAtStart===writeRevision&&
      choice.grant===catalog?.grant_revision&&catalog?.write!==false&&
      (!choice.resumeGrant||catalog&&choice.resumeGrant===grantKey(catalog));
    const origin=choice?.origin;
    const returning=origin&&current?.session===r.session&&current.engine===origin.engine&&
      current.project===origin.project&&sameDraftThread(origin.thread_ref,current);
    // A task can temporarily lose send_with_model while opening. Keep
    // the rejected choice visible and blocked even in that interval.
    const refused=here&&refusedChoice&&(choice.guard===version||returning&&!editing);
    if(refused&&choice.offered===modelOptions){
      retireOfferedModels(choice.offered);
      if(editing&&$("model").value===choice.model&&
         (r.rejection==="BAD_MODEL"||$("effort").value===(choice.effort||"")))rejectedSelection=true;
    }
    const missing=r.missingAttachments?{count:r.missingAttachments,reason:r.failed&&r.message||"消息未发送"}:null;
    if(draft.closed&&(draft.text||missing)&&(!mobile||catalog?.workspace&&catalog.write&&!computers.sealed())&&
       !roster.some(row=>row.session===r.session)){
      if(r.followup){
        const label="未发送的回答 · "+draft.closed.label;
        closedDrafts.set(r.followup,{session:r.session,items:new Map([[r.followup,{text:draft.text}]]),label});
      }else{
        draft.closed.items.set(missing||draft.text,{text:draft.text,missing});
        closedDrafts.set(r.session,draft.closed);
      }
      updateTaskChecks();
    }else if(r.followup){
      // The next watch may retire this form after rejection. Keep its answer
      // with the original receipt, independent of the main draft.
      keepUnsent(attempts.get(r.session)||r,draft.text,r.followup);
    }else if(here&&!editing){
      if(refused)showDraftChoice({...choice,rejectedSelection:true});
      else if(lockedChoice)restoreDraftModel(current,draft.text,lockedChoice);
      if(draft.warning&&(draft.text||selected.length))withdrawnReview=draft.warning;
      $("text").value=draft.text;resize();
      // An archive can still list the model the resumed engine refused.
      // Reuse the verified live binding, only for this untouched draft.
      if(refused&&choice.binding&&current.state==="history"&&r.draftSource===current.session&&
         !document.querySelector("dialog[open]:not(#fileViewer)")&&attempts.get(r.session)===r){
        // The resume response itself verifies this binding until the first
        // newer roster. A newer list that omits the row always wins.
        const live=roster.find(row=>row.session===r.session)||
          (choice.listed===rosterRead&&choice.binding);
        if(live?.managed&&live.session===r.session&&live.engine===current.engine&&live.project===current.project&&
           sameDraftThread(current.thread_ref||null,live)&&live.actions.includes("models"))
          openRejectedResume(live,current,true);
      }
    }else if(!here&&editing&&historyDraftBinding(current)?.session===r.session){
      // The history editor owns this thread's draft even before leaving it.
      keepUnsentForSession(r.session,draft.text,undefined,missing);
    }else if(!here&&!draft.edited&&attempts.get(r.session)===r&&!drafts.get(r.session)){
      saveDraft(r.session,draft.text,draft.warning);
      if(lockedChoice)saveDraftModel(r.session,lockedChoice);
      else if(refusedChoice&&origin&&draft.text)
        saveDraftModel(origin.session,draftChoice(origin,draft.text,{...choice,rejectedSelection:true}));
      // A definite refusal may arrive after leaving the original editor.
      if(draft.proof?.session===r.session&&historyDraftFree(r.session))
        drafts.get(r.session).history=draft.proof;
    }else{
      // A late status result can belong to a receipt that is no longer shown.
      keepUnsent(attempts.get(r.session)||r,draft.text,undefined,missing);
    }
  }else releaseEcho(r);
  if(here){
    if(selected.length)$("attachments").hidden=false;
    syncOutgoing();
  }
}
function confirmCreation(session,{origin,spec,text}){
  // Keep only draft provenance. This receipt never supplies a writable row.
  if(text&&!roster.some(row=>row.session===session))
    pendingBindings.set(session,{session,engine:spec.harness,title:"新任务",after:activityRead});
  // The next form checks the ACP revision via scope. Older hosts lack
  // that signal, so they still need full discovery after a new connection.
  if(spec?.harness==="antigravity"&&!catalog?.acp_revision)invalidateTaskCatalog();
  if(origin)consumeCommandDraft(origin.session,origin.draft);
}
// Local commands never enter a turn, including steering and redirection.
function taskText(raw){
  // Remove only the command and one separator. Leading spaces can be code.
  const text=raw.replace(/^\s*\/new(?:\s|$)/i,"");
  return text.trim()?text:"";
}
function commandLine(text){
  const line=text.trim();
  if(line==="/"||line==="/?")return {hint:true};
  const match=line.match(/^\/([a-z][a-z0-9_-]*)(?:\s+([\s\S]*)|([:：])[\s\S]*)?$/i);
  if(!match)return;
  let [,name,arg="",colon]=match;
  name=name.toLowerCase();
  if(name==="resume")name="history";
  // Catch a mistyped separator even when this task lacks the command.
  // Other colons (e.g. /notes:12) can be ordinary file references.
  if(colon&&!commandNames(true).includes(name))return;
  return {name,arg,colon};
}
function localCommand(text){
  const match=commandLine(text);
  if(!match)return false;
  let {name,arg}=match;
  const clear=()=>{$("text").value="";clearEmptyDraftWarnings();resize();};
  if(match.hint){
    commandMenu("help");
  }else if(match.colon){
    banner("命令后不能使用冒号。需要参数时，请用空格分隔。");
  }else if(arg&&name!=="new"&&name!=="rename"){
    banner("这条命令不接受参数，请单独使用 /"+name+"。");
  }else if(name==="new"&&catalog?.workspace&&catalog.write){
    const session=current.session;
    arg=taskText(text);
    const prior=arg&&[...unconfirmed].find(({creation})=>
      creation?.origin?.session===session&&creation.origin.draft===text);
    if(prior?.check||prior?.failed)$("taskCheck").click();
    else if(prior)flash("任务正在创建，请稍候。");
    else{
      if(!arg)clear();
      taskDialog(false,arg,arg?{session,draft:text}:null);
    }
  }else if(name==="history"&&catalog?.workspace){
    clear();library();
  }else if(name==="model"&&!$("modelPicker").hidden&&!$("modelPicker").disabled){
    clear();$("modelPicker").click();
  }else if(name==="help"||name==="status"){
    clear();commandMenu(name);
  }else if(Object.hasOwn(controlCommands,name)&&has(name)){
    commandMenu(name,arg,text);
  }else{
    banner("当前会话未开放这条命令。使用 /help 查看可用命令。");
  }
  return true;
}
const answeredFollowups=new Set();
function followupKey(row,q){
  if(!q)return;
  // The first answer can already be in flight when the roster learns the
  // native thread. Use the original receipt across that transition.
  if(row.managed){
    const early=json([row.session,row.engine,row.project,q.id]);
    if(!row.thread_ref||answeredFollowups.has(early))return early;
    const prior=attempts.get(row.session);
    if(prior?.followup===early||prior?.unsent?.some(item=>item.followup===early)||
       [...unconfirmed].some(item=>item.followup===early))return early;
  }
  return json([threadKey(row),q.id]);
}
const currentFollowup=r=>r.followup&&current&&r.followup===followupKey(current,latestFollowup(snapshot?.events||[]));
const awaitingAnswer="回答结果待核对，请先查询状态。";
function followupBlock(q,sendable){
  const key=followupKey(current,q);
  if(key&&[...unconfirmed].some(r=>r.followup===key))return awaitingAnswer;
  if(!q||!sessionReady()||catalog?.write===false)return "当前无法发送回答。";
  if(snapshot.pending?.length||snapshot.waiting_on)return "请先处理当前请求。";
  if(busy.has(current.session))return "正在提交…";
  if(!sendable||desktopBusy(current)||writerBusy(current,snapshot))return "当前无法发送，请等待会话可写。";
  if(fileCheck||mobile&&phone.recording())return "请先结束附件选择或语音输入。";
  if(current.state==="history"&&(selected.length||$("model").value||$("reviewer").value))
    return "请先处理草稿中的附件或下轮设置，再接续历史。";
  return "";
}
function sendFollowup(q,text){
  if(!current||json(latestFollowup(snapshot?.events||[]))!==json(q))return;
  const key=followupKey(current,q);
  const active=!!snapshot.active_turn;
  const sendable=current.state==="history"?!resumeIssue(current,snapshot):liveSendable();
  if(answeredFollowups.has(key)||followupBlock(q,sendable))return;
  return submit(active&&has("steer")?"steer":"send",{key,text});
}
async function submit(op,reply){
  if(!sessionReady()||busy.has(current.session)||desktopBusy(current)||writerBusy(current,snapshot))return;
  if(op!=="interrupt"&&(modeCheck()||fileCheck||mobile&&phone.recording()))return;
  const source=current;
  let session=source.session;
  const turn=snapshot.active_turn;
  const text=reply?.text??$("text").value;
  if(op!=="interrupt"&&((!text.trim()&&!selected.length)||!fitsMessage(text))){
    banner("请输入消息，长度不超过 32 KiB。");return;
  }
  if(!mobile&&!reply&&document.activeElement?.matches("#send,#stop")&&!$("text").disabled)
    $("text").focus({preventScroll:true});
  if(!reply&&op!=="interrupt"&&localCommand(text))return;
  if(!reply&&op!=="interrupt"&&withdrawnReview)return;
  if(!reply&&op==="send"&&!turn&&modelNeedsReview())return;
  if(source.state==="history"&&resumeIssue(source,snapshot))return;
  const files=!reply&&op!=="interrupt"?selected.slice():[];
  const guard=version,writeAtStart=writeRevision,grant=catalog?.grant_revision;
  const resumeGrant=source.state==="history"&&mobile&&grantKey(catalog);
  const r={id:nonce(),op,generation:cycle,message:"正在提交…",session,...receiptThread(source),
    label:op==="interrupt"?"停止请求":text||"附件消息"};
  const args={id:r.id,session};
  if(reply)r.followup=reply.key;
  if(op!=="send")args.turn=r.turn=turn;
  if(op!=="interrupt")args.text=text;
  if(!reply&&op==="send"&&has("send_with_model")&&!snapshot?.active_turn&&$("model").value)args.model=$("model").value;
  if(!reply&&op==="send"&&!snapshot?.active_turn&&$("reviewer").value){
    const key=$("reviewer").dataset.intent==="permission"?"permission":"reviewer";
    if(!has(key))return banner("设备权限已变更，请重新选择审批方式。");
    args[key]=$("reviewer").value;
  }
  if(args.model&&$("effort").value)args.effort=$("effort").value;
  const sentChoice=args.model&&draftModel(source,text);
  // Desktop Enter temporarily disables this editor. Keep keyboard focus on
  // the reader unless the user moves elsewhere before the watch or rejection.
  const returnToDraft=!mobile&&source.state==="history"&&document.activeElement===$("text");
  if(returnToDraft)$("scroll").focus({preventScroll:true});
  $("sentNotice")?.remove();
  const proof=!reply&&op==="send"&&!files.length&&historyDraftProof(session);
  busy.add(session);setAttempt(session,r);
  if(op!=="interrupt"){
    conversationNav.sent();
    if(files.length)r.message="正在检查附件…";
    const caption=files.length?"["+files.length+" 个附件] "+text:text;
    r.outgoing={text,caption,files:files.length,local:files,proof,afterFlow:!$("flow").hidden};
    if(args.permission||args.reviewer)r.outgoing.reviewLabel=$("reviewer").selectedOptions[0].text;
    if(!reply){projectFilesRemoved=false;drafts.delete(session);$("text").value="";$("attachments").hidden=true;}
    syncOutgoing();resize();end();
  }else{syncOutgoing();controls();}
  function finish(){
    if(r.generation!==cycle)return;
    busy.delete(session);busy.delete(source.session);
    if(r.check){
      unconfirmed.add(r);
      if(closedReceipt(r))updateTaskChecks();
    }
    // Once dispatched, a lost acknowledgement must not replay an attachment
    // or an explicit permission on the next message. Keep definite failures editable.
    if(op==="send"&&guard===version&&!r.accepted)awaitingSettings=null;
    const newerDraft=r.outgoing?.edited||startedNextDraft();
    if(!reply&&guard===version&&r.outgoing&&(newerDraft||r.outgoing.dispatched&&(r.accepted||r.check))){
      if(files.length)resetFiles();
      if(args.permission||args.reviewer){$("reviewer").value="";withdrawnReview="";}
      if(args.model===$("model").value)clearModelChoice();
    }
    // A late writer refusal leaves the original message unsent. Never move
    // its model onto a resumed binding or a draft under a different grant.
    const late=guard!==version;
    const lockedChoice=late&&r.rejection==="WRITER_BUSY"&&source.session===r.session&&
      writeAtStart===writeRevision&&grant===catalog?.grant_revision&&sentChoice;
    finishOutgoing(r,late,lockedChoice);
    if(r.accepted&&currentFollowup(r))draw(snapshot);
    if(returnToDraft&&guard===version)keyboardTask=version;
    controls();
    return newerDraft;
  }
  let linked=null,listed;
  // Validation, binding and uploading yield to other clients. A removed project
  // file or permission must not silently return after the grant is restored.
  function checkDraft(){
    if(version!==guard)throw Error("会话已切换");
    if(writeAtStart!==writeRevision||mobile&&catalog?.write===false)throw Error("上次发送时写入权限已变更");
    if(files.some(file=>fromProject.has(file)&&(!projectFiles()||!selected.includes(file))))
      throw Error("上次发送时项目文件权限已变更");
    if(resumeGrant&&resumeGrant!==grantKey(catalog))throw Error("STALE_GRANT");
    if(!sessionReady())throw Error(online?"会话正在同步":"OFFLINE");
    if(op!=="send"&&(snapshot.active_turn!==turn||!has(op)))throw Error("STALE_TURN");
    if(source.state==="history"&&!linked){
      const issue=resumeIssue(current,snapshot);
      if(issue)throw Error(issue);
    }else if(op==="send"&&!linked&&!has("send_peer")&&(snapshot.active_turn||!has("send")))throw Error("BUSY");
    if(args.model&&(modelNeedsReview()||$("model").value!==args.model||$("effort").value!==(args.effort||"")))
      throw Error("上次发送时模型选项已变更");
    const permission=args.permission||args.reviewer;
    if(permission&&(!has(args.permission?"permission":"reviewer")||$("reviewer").value!==permission))
      throw Error("上次发送时审批选项已变更");
    if(files.length&&!has("upload"))throw Error("上次发送时无法上传附件");
  }
  // Check the whole batch locally before binding history or uploading a first byte.
  const uploads=[];
  if(files.length){
    let checking;
    try{
      for(const file of files){
        checking=file;
        const copy=await messageFiles.prepareUpload(file);
        checking=null;
        checkDraft();
        if(fromProject.has(file))fromProject.set(copy,fromProject.get(file));
        uploads.push(copy);
      }
      r.outgoing.local=uploads;
    }catch(e){
      r.message=unsentReason(e);
      if(checking&&guard===version&&selected.includes(checking)){
        r.failedFile=new WeakMap([[checking,r.message]]);
        syncUploadError(r,messageFiles.localAttachments(selected));
      }
      finish();return;
    }
  }
  if(source.state==="history"){
    r.message="正在确认原会话…";syncOutgoing();
    try{
      const row=await command("create",{resume:source.session},pending=>
        Object.assign(r,pending,{resume:true,resumeProject:source.project}));
      if(!row||r.generation!==cycle)return;
      // The binding can replace the log in the rail before its reply arrives.
      // Associate the draft with that binding even when dispatch was cancelled.
      if(!row.session||!row.actions)throw Error(row.detail||"STALE_BINDING");
      // A machine grant can legitimately resolve a moved terminal. The user
      // composed for the original directory, before seeing this new target.
      if(row.project!==source.project){
        r.problem=movedProject;r.message="消息未发送，草稿已保留。";r.failed=true;
        refresh();return;
      }
      if(row.engine!==source.engine||source.thread_ref&&row.thread_ref!==source.thread_ref)throw Error("STALE_BINDING");
      linkResume(r,row.session);
      if(guard!==version){r.message="已切换会话，消息未发送";return;}
      if(!row.actions.some(a=>a==="send"||a==="send_peer"))throw Error(row.readonly_reason||(row.state==="active"?"BUSY":"READ_ONLY"));
      if(busy.has(row.session))throw Error("BUSY");
      if(files.length&&!row.actions.includes("upload"))throw Error("原会话当前不支持上传附件");
      if(args.model&&!row.actions.includes("send_with_model"))throw Error("BAD_MODEL");
      if((args.reviewer&&!row.actions.includes("reviewer"))||(args.permission&&!row.actions.includes("permission")))throw Error("DENIED");
      session=args.session=row.session;linked=row;listed=rosterRead;
      busy.add(session);setAttempt(session,r);
    }catch(e){
      if(r.generation!==cycle)return;
      if(e.message==="WRITER_BUSY"){markOccupied(r,guard);return;}
      // Keep the outcome on the originating attempt even after the user leaves.
      // Only controls() for that task may display it.
      r.rejection=e.message;
      r.problem=resumeFailure(e.message);
      r.message="";
      return;
    }finally{
      if(!linked)finish();
    }
  }
  if(files.length||linked){
    try{
      if(files.length)args.attachments=[];
      for(const file of uploads){
        const label="正在上传附件 "+(args.attachments.length+1)+" / "+files.length;
        const progress=percent=>{
          r.message=percent?label+" · "+percent+"%":label;
          if(version===guard)syncOutgoing();
        };
        progress(0);
        args.attachments.push(await upload(session,file,checkDraft,args.attachments,progress));
      }
      checkDraft();
    }catch(e){
      r.message=unsentReason(e);
      finish();return;
    }
  }
  const offered=modelOptions;
  try{
    if(guard!==version)return;
    if(desktopBusy(current)){r.message="本轮正在执行，未发送，草稿已保留";return;}
    if(r.outgoing){
      // A matching message may have arrived during upload, before this write.
      const previous=echoKeys(snapshot.events,r.outgoing);
      r.outgoing.before=new Set(previous.map(e=>e.key));
      if(source.state==="history"&&source.thread_ref&&previous.length)r.outgoing.history=previous.map(e=>e.stamp);
      r.outgoing.dispatched=true;r.message="发送中…";syncOutgoing();
    }
    if(op==="send"&&(awaitingSettings||args.model||args.permission||args.reviewer)){
      awaitingSettings=args.model||args.permission||args.reviewer?
        {model:args.model,effort:args.effort,reviewer:args.permission||args.reviewer,
          before:sessionSettings(),sending:true}:null;
      syncPickers(sessionReady(),true);
    }
    dispatching.set(r,saved=>{Object.assign(r,saved);unconfirmed.add(r);});
    // Only now can the tray distinguish this write from an older receipt.
    if(reply||op==="interrupt")syncFileRemoval();
    const res=await rpc(op,args);
    if(r.generation!==cycle)return;
    record(r,res);
    if(op==="send"&&guard===version&&awaitingSettings&&r.accepted){
      awaitingSettings.sending=false;awaitingSettings.turn=res.detail;
    }
    if(res.state==="rejected"&&res.detail==="WRITER_BUSY"){markOccupied(r,guard);return;}
    if(linked&&res.state==="rejected")r.message+=" · 草稿已保留";
    if(linked&&r.accepted){
      if(guard===version&&writeAtStart===writeRevision&&(!resumeGrant||resumeGrant===grantKey(catalog))){
        const resuming=!!source.thread_ref&&linked.actions.includes("history")&&!!snapshot?.events.length;
        select({...linked,title:linked.title||source.title},{resuming});
        if(returnToDraft)keyboardTask=version;
      }
      sidebar?.load();
    }
  }catch(e){
    if(["DENIED","BAD_INPUT","BAD_FIELD","BAD_ATTACHMENT","BAD_MODEL","BAD_EFFORT","BAD_PERMISSION","ID_CONFLICT","READ_ONLY","BUSY"].includes(e.message)){
      if(r.generation===cycle)retireRejectedCatalog(e.message);
      r.message=r.outgoing&&e.message==="BUSY"?busySend:failure(e);r.failed=true;r.rejection=e.message;
    }else{r.message=checkReason(e);r.check=true;}
  }finally{
    dispatching.delete(r);
    const sameDraft=guard===version&&writeAtStart===writeRevision&&r.generation===cycle;
    const rejectedModel=sameDraft&&rejectsChoice(r.rejection);
    if(args.model&&grant===catalog?.grant_revision&&writeAtStart===writeRevision){
      if(!linked&&rejectedModel&&retireOfferedModels(offered))rejectedSelection=true;
      else if(r.outgoing&&(r.check||!sameDraft&&rejectsChoice(r.rejection))){
        // Preserve a rejected choice only for the binding that received
        // this send. After a resume that is the verified live session.
        const recipient=linked||source;
        const origin={session:recipient.session,engine:recipient.engine,
          project:recipient.project,thread_ref:recipient.thread_ref||null};
        r.outgoing.pendingChoice={model:args.model,effort:args.effort,offered,guard,
          writeAtStart,grant,origin,binding:linked,listed,resumeGrant};
      }
    }
    const newDraft=finish();
    // A refused ACP request may still announce a new permission mode.
    // Only the resumed binding can show or confirm it. Never resubmit.
    const rejectedAcp=linked?.engine==="antigravity"&&sameDraft&&r.failed&&!r.check&&
      !["DENIED","WRITER_BUSY","STALE_BINDING"].includes(r.rejection);
    if(linked&&!newDraft&&(rejectedModel||rejectedAcp)&&(!resumeGrant||resumeGrant===grantKey(catalog))){
      openRejectedResume(linked,source,rejectedModel,returnToDraft);
    }
    if(r.generation===cycle)refresh();
  }
}
function openRejectedResume(linked,source,rejectedModel,returnToDraft=false){
  const viewer=$("fileViewer");
  if(viewer.open){
    // select() disposes the preview. Keep the choice blocked on the log
    // until the reader exits the entire preview, including nested files.
    if(rejectedModel){rejectedSelection=true;controls();}
    const id=version,scope=watchScopeRevision,listed=rosterRead,text=$("text").value;
    const record=attempts.get(source.session);
    viewer.addEventListener("close",function afterPreview(){
      if(viewer.open)return;
      viewer.removeEventListener("close",afterPreview);
      if(id!==version||scope!==watchScopeRevision||!sessionReady()||document.querySelector("dialog[open]")||
         record?.draftSource!==current.session||attempts.get(current.session)!==record||
         attempts.get(linked.session)!==record||$("text").value!==text)return;
      const live=roster.find(row=>row.session===linked.session)||(listed===rosterRead&&linked);
      if(live?.managed&&pinBinding(live)===pinBinding(linked)&&(!rejectedModel||live.actions.includes("models")))
        openRejectedResume(live,current,rejectedModel);
    });
    return;
  }
  const files=selected,choice=$("model").value,level=$("effort").value,policy=$("reviewer").value;
  selected=[];
  select({...linked,title:linked.title||source.title},{resuming:!!source.thread_ref&&!!snapshot?.events.length});
  if(files.length&&has("upload")){selected=files;renderFiles();}
  if(choice)showDraftChoice({model:choice,effort:level,rejectedSelection:rejectedModel});
  if(policy){$("reviewer").value=policy;withdrawnReview="";}
  if(returnToDraft)keyboardTask=version;
  controls();
}
function sendAction(){return snapshot?.active_turn&&has("steer")?"steer":"send";}
$("send").onclick=()=>submit(sendAction());
$("stop").onclick=async()=>{
  const turn=snapshot?.active_turn;
  if(!turn||!sessionReady()||!has("interrupt"))return;
  // A later message can replace the footer. Only this binding and turn
  // share a stop request, even when another task uses the same turn ID.
  const prior=[...unconfirmed].findLast(r=>r.op==="interrupt"&&r.check&&r.session===current.session&&r.turn===turn);
  if(!prior)return submit("interrupt");
  const report=el("p","正在查询…");
  report.setAttribute("role","status");
  sessionModal("核对原轮次的停止请求",report);
  const status=await (prior.checking||=checkReceipt(prior));
  if(!inDialog(report))return;
  report.textContent=prior.message;
  // A missing entry can still be queued. Never replay it automatically.
  if(!prior.check||!["unknown","NOT_FOUND"].includes(status)||!sessionReady()||
     snapshot.active_turn!==turn||!has("interrupt"))return;
  if(status==="NOT_FOUND")report.textContent+="。上次请求仍可能在排队。";
  report.after(confirmation("再次请求停止本轮","border danger wide",()=>{
    if(prior.checking||!prior.check)return;
    if(!sessionReady())throw Error(online?"会话正在同步，请稍后再试。":"OFFLINE");
    if(current.session!==prior.session||snapshot.active_turn!==turn||!has("interrupt"))throw Error("STALE_TURN");
    dismiss();submit("interrupt");
  }));
};
$("redirect").onclick=()=>{
  if(localCommand($("text").value))return;
  const turn=snapshot.active_turn,session=current.session;
  composerModal("打断并改方向",el("p","请求 Claude Code 打断当前回复，按新指令继续。这可能发起新的模型请求，已启动的工具也可能继续运行。若本轮已结束，指令可能进入下一轮。"),confirmation("提交新指令","primary wide",()=>{
    if(!sessionReady())throw Error(online?"会话正在同步，请稍后再试。":"OFFLINE");
    if(snapshot.active_turn!==turn||current.session!==session||!has("redirect"))throw Error("STALE_TURN");
    dismiss();submit("redirect");
  }));
};

function layout(){
  const bar=$("splitter"),shell=$("shell");
  // Resize and media-query changes can arrive in separate frames. Even a
  // hidden rail must keep a valid grid track when the window expands again.
  const min=220,max=()=>Math.max(min,Math.min(680,innerWidth-455));
  const key="railWidth";
  let width=0,temporary=false,drag;
  function syncReset(){
    const reset=$("resetRail");
    if(!reset)return;
    const hide=!sidebar||!width&&!temporary;
    if(hide&&document.activeElement===reset)$("sendKey")?.focus();
    reset.hidden=hide;
  }
  function restore(){
    if(drag?.moved)return;
    let value;
    try{value=Number(localStorage.getItem(key));}catch{return;}
    temporary=false;
    apply(Number.isFinite(value)&&value>0?value:0,false);
    syncReset();
  }
  window.addEventListener("storage",event=>{
    if(event.key===key||event.key===null)restore();
  });
  function apply(value,save=true){
    width=value;
    const actual=Math.round(Math.min(max(),Math.max(min,width||Math.max(245,Math.min(315,innerWidth*.22)))));
    // The child reader is a sibling of #shell and shares the same track.
    document.body.style.setProperty("--rail",actual+"px");
    bar.setAttribute("aria-valuemin",min);bar.setAttribute("aria-valuemax",max());bar.setAttribute("aria-valuenow",actual);
    if(!save)return;
    try{localStorage.setItem(key,String(width));temporary=false;}
    catch{temporary=true;flash("侧栏宽度仅本页生效，未能保存。");}
    syncReset();
    return !temporary;
  }
  // WebKit can deliver the last scroll after the first resize. Capture
  // that position in the old layout once, before the gesture rewraps it.
  function captureReader(){
    const view=$("scroll");
    if(!view.hidden&&pages.top!==view.scrollTop&&!reflowing(view,pages))trackTranscript();
  }
  bar.onpointerdown=e=>{
    if(e.button!==0)return;
    captureReader();
    drag={x:e.clientX,moved:false};
    bar.setPointerCapture(e.pointerId);shell.classList.add("dragging");
  };
  bar.onpointermove=e=>{
    if(!drag||!bar.hasPointerCapture(e.pointerId)||!drag.moved&&Math.abs(e.clientX-drag.x)<2)return;
    drag.moved=true;
    apply(Math.max(min,Math.min(max(),e.clientX)),false);
  };
  bar.onlostpointercapture=()=>{
    shell.classList.remove("dragging");
    if(drag?.moved)apply(width);
    drag=null;
  };
  bar.ondblclick=()=>apply(0);
  bar.onkeydown=e=>{
    if(consumedKey(e))return;
    const x=Number(bar.getAttribute("aria-valuenow"));
    const positions={ArrowLeft:x-16,ArrowRight:x+16,Home:min,End:max(),Enter:0};
    if(Object.hasOwn(positions,e.key)){
      e.preventDefault();
      captureReader();
      apply(positions[e.key]===0?0:Math.max(min,Math.min(max(),positions[e.key])));
    }
  };
  // WebKit can remount the sidebar a frame before its window resize. Set
  // the final width in that frame, before the reader restores its position.
  const sync=()=>apply(width,false);
  compactWindow.addEventListener("change",sync);
  window.addEventListener("resize",sync);
  sync();restore();
  return {syncReset,reset:()=>apply(0)};
}
const installSources={path:"系统路径",native:"Windows 原生",npm:"npm",desktop:"桌面应用",configured:"指定路径",wrapper:"启动脚本"};
function installationText(name,info,standalone=true){
  if(info.selected)return "已找到 CLI · "+installSources[info.selected];
  if(info.status==="denied")return errors.HARNESS_DENIED;
  if(info.sources.includes("configured"))return errors.HARNESS_BAD_PATH;
  if(info.sources.includes("desktop"))return errors.HARNESS_DESKTOP_ONLY;
  if(info.status==="incomplete")return errors.HARNESS_WRAPPER_ONLY;
  if(info.platform==="unix"){
    const cli=name==="antigravity"?"agy":name;
    return "电脑上未找到 "+cli+"。请安装 "+names[name]+" CLI。";
  }
  const cli={codex:"codex.exe",claude:"claude.exe",antigravity:"agy.exe"}[name];
  return "未找到 "+cli+"。请安装 Windows 版 "+names[name]+" CLI。"+(standalone?"若装在 WSL 中，请在对应发行版内启动 Bridge。":"");
}
// A page can be closed before the owner-only scans finish. Reopening observes
// the same reads. Only an explicit WSL request may start a distribution.
let checkingInstallations,checkingWsl;
function engineSettings(){
  const list=el("div",null,"cliReport"),wsl=el("div");
  const active=()=>$("modal").open&&list.isConnected;
  async function inspect(){
    checkingInstallations??=rpc("engine_check").then(result=>{
      // A reinstall can leave the next catalog identical to the one before
      // this scan. Compare with what we just saw, without retaining local paths.
      if(catalog){
        const installations={...catalog.installations};
        for(const [key,{path,...info}] of Object.entries(result))installations[key]=info;
        catalog={...catalog,installations};
      }
      quota.recheckInstallations();
      return result;
    }).finally(()=>{
      checkingInstallations=null;
      invalidateTaskCatalog();
    });
    const result=await checkingInstallations;
    if(!active())return;
    // The reader may already be several rows into the WSL report.
    // Follow a focused button or report only while it's still in view.
    const focused=document.activeElement,body=$("dialogBody");
    const offset=(focused===scan||focused===wsl)&&visibleWithin(focused)?body.scrollTop-list.offsetHeight:null;
    list.replaceChildren();
    for(const [name,info] of Object.entries(result).sort(([,a],[,b])=>Number(!!b.selected)-Number(!!a.selected))){
      const item=el("section",null,"detectedEngine"),title=el("b",names[name]);
      title.prepend(badge(name));
      item.append(title,el("p",installationText(name,info,false)));
      if(info.path)item.append(el("code",info.path));
      const extra=info.sources.filter(k=>k!==info.selected&&k!=="wrapper").map(k=>installSources[k]);
      if(extra.length&&info.selected)item.append(el("p","同时检测到"+extra.join("、")));
      list.append(item);
    }
    if(offset!==null)body.scrollTop=offset+list.offsetHeight;
  }
  const scan=button("检查 WSL","border",async()=>{
    wsl.textContent="正在检查 WSL…";
    wsl.tabIndex=0;
    if(document.activeElement===scan){
      wsl.focus({preventScroll:true});
      wsl.scrollIntoView({block:"nearest"});
    }
    try{
      checkingWsl??=rpc("check_wsl").finally(()=>{checkingWsl=null;});
      const report=await checkingWsl;
      if(!active())return;
      wsl.replaceChildren();
      for(const row of report.items){
        const engines=row.harnesses;
        wsl.append(el("p",row.distribution+" · "+(engines===null?"未能检查":engines.map(key=>names[key]).join("、")||"常用目录未发现 CLI")));
      }
      if(!report.items.length)wsl.textContent="未发现可检查的 WSL 发行版。";
      if(report.partial)wsl.append(el("p","仅检查前 8 个发行版。"));
      if(report.items.some(r=>r.harnesses?.length))wsl.append(el("p","以上是候选程序。请在对应发行版内启动 Bridge，重新检测后使用 Linux 项目路径。"));
    }catch(e){wsl.textContent=failure(e);}
    // A reopened page can share this request. Don't move its reader or
    // a user who has tabbed or scrolled back to the installation results.
    if(active()&&document.activeElement===wsl&&visibleWithin(wsl))wsl.scrollIntoView({block:"start"});
  });
  list.setAttribute("aria-live","polite");list.tabIndex=0;
  list.setAttribute("role","region");list.setAttribute("aria-labelledby","dialogTitle");
  wsl.setAttribute("role","status");wsl.setAttribute("aria-label","WSL 检测结果");
  const retry=button("重新检测","border wide",async()=>{
    list.textContent="正在读取 CLI 安装位置…";
    // A disabled button loses focus. Keep the next result in view even when
    // the previous long paths had pushed this control several screens down.
    if(document.activeElement===retry)list.focus({preventScroll:true});
    $("dialogBody").scrollTop=0;
    try{await inspect();}catch(e){if(active())list.textContent=failure(e);}
  });
  retry.id="recheckEngines";scan.id="checkWsl";
  settingsReport("引擎检测",desktopSettings,el("p","仅检查这台电脑上的 CLI 安装位置。登录状态和模型可用性在使用时确认。"),list,retry,
    ...(about?.windows&&!execution.remote()?[el("p","也可检查 WSL 中的 CLI。检查可能启动已停止的发行版。","wslNotice"),scan,wsl]:[]));
  retry.click();
  if(checkingWsl&&about?.windows&&!execution.remote())scan.click();
}
const desktopLayout=mobile?null:layout();
// Presentation belongs to this viewer, even when switching computers.
// WKWebView uses a nonpersistent store. Its host seeds the mode before first paint.
const fileDisplay=(()=>{
  const body=$("dialogBody");
  function revealRetry(panel){
    panel.querySelector("small").scrollIntoView({block:"nearest",inline:"nearest"});
    panel.retry={width:body.clientWidth,height:body.clientHeight,top:body.scrollTop};
  }
  // Rotation can clamp scrollTop before the new layout has settled. Only
  // relinquish the anchor for a scroll within an unchanged viewport.
  body.addEventListener("scroll",()=>{
    if(!temporary)return;
    const panel=body.querySelector(".fileDisplayOptions"),at=panel?.retry;
    if(at&&at.width===body.clientWidth&&at.height===body.clientHeight&&at.top!==body.scrollTop)
      panel.retry=null;
  });
  // Keep the current control or retry hint in view across rotation.
  // A new panel or a user who scrolled away has no such anchor.
  new ResizeObserver(()=>{
    const panel=body.querySelector(".fileDisplayOptions"),control=document.activeElement;
    if(!panel)return;
    const focused=body.contains(control)&&control.matches("button:focus-visible");
    if(temporary&&panel.retry&&(!focused||panel.contains(control)))revealRetry(panel);
  }).observe(body);
  const key=mobile?"phone.fileDisplay":"console.fileDisplay";
  const modes={large:"大图预览",compact:"紧凑列表",inline:"仅正文"};
  let mode=stored()||"large",temporary=false,revision=0;
  function stored(){
    try{
      const value=ios?window.bridgeFileMode:localStorage.getItem(key);
      return Object.hasOwn(modes,value)?value:"large";
    }catch{return null;}
  }
  function reflect(panel=$("dialogBody").querySelector(".fileDisplayOptions")){
    if(!panel)return;
    for(const b of panel.querySelectorAll("button"))
      b.setAttribute("aria-pressed",String(mode===b.dataset.fileMode));
    const detail=mode==="inline"?"保留正文链接和你上传的附件，不生成引用卡片。":
      mode==="compact"?"显示文件类型和名称，点击可预览。":"图片、表格和代码片段直接显示在消息里。";
    const hint=temporary?"无法保存偏好，仅本页生效。再点当前选项可重试。":"默认使用大图预览，仅在本机生效。";
    const help=panel.querySelector("small");
    syncPlainText(help,detail+"\n"+hint);
    if(temporary&&panel.isConnected)revealRetry(panel);
  }
  function apply(value){
    const previous=mode;
    mode=value;temporary=false;reflect();
    if(previous!==mode)messageFiles.syncDisplay({rebuildCitations:previous==="inline"||mode==="inline"});
  }
  function select(value){
    if(value===mode&&!temporary)return;
    const id=++revision;
    apply(value);
    function failed(){
      if(revision===id){temporary=true;reflect();}
    }
    if(ios)native({action:"fileDisplay",mode}).catch(failed);
    else try{localStorage.setItem(key,mode);}catch{failed();}
  }
  if(!ios)window.addEventListener("storage",e=>{
    if(e.key!==key&&e.key!==null)return;
    const next=stored();
    if(next!==null)apply(next);
  });
  function sample(value){
    const svg=document.createElementNS("http://www.w3.org/2000/svg","svg");
    svg.setAttribute("viewBox","0 0 108 60");svg.setAttribute("aria-hidden","true");
    function stroke(d,color,width){
      const path=document.createElementNS(svg.namespaceURI,"path");
      path.setAttribute("d",d);path.setAttribute("fill","none");path.setAttribute("stroke",color);
      path.setAttribute("stroke-width",width);path.setAttribute("stroke-linecap","round");
      svg.append(path);
    }
    if(value==="large")stroke("M7 20 25 11 46 15 68 6 87 10 101 4","var(--file-choice)",2.5);
    const colors=["var(--file-choice)","#e45a56","#189876"];
    if(value==="inline"){
      stroke("M11 27h26m38 0h20M11 40h56","var(--secondary)",3);
      stroke("M45 27h22m-22 5h22","var(--file-choice)",2);
      return svg;
    }
    for(const [i,y] of (value==="compact"?[10,30,50]:[33,51]).entries()){
      stroke("M11 "+y+"h1",colors[i],10);
      stroke("M23 "+(y-2)+"h45","var(--secondary)",3);
      stroke("M23 "+(y+3)+"h27","var(--stroke)",2);
      stroke("M97 "+(y-4)+"v6m-3-3 3 3 3-3m-6 6h6","var(--secondary)",1.4);
    }
    return svg;
  }
  function options(){
    const panel=el("section",null,"settingsGroup fileDisplayOptions"),heading=el("h3","会话文件预览");
    const choices=el("div"),help=el("small");
    choices.setAttribute("role","group");choices.setAttribute("aria-label",heading.textContent);
    help.setAttribute("role","status");
    for(const [value,title] of Object.entries(modes)){
      const b=button("","",()=>select(value)),label=el("span",title);
      b.dataset.fileMode=value;
      label.append(icon("check"));b.append(sample(value),label);choices.append(b);
    }
    panel.append(heading,choices,help);reflect(panel);return panel;
  }
  return {compact:()=>mode!=="large",inline:()=>mode==="inline",options};
})();
// The browser owns keyboard preferences. Commands still go through the same
// composer button, including its pending, read-only and permission checks.
const sendKeys=(()=>{
  const key="console.sendKey";
  function read(){
    try{return localStorage.getItem(key)==="modifier";}catch{return null;}
  }
  let modifier=!mobile&&!!read(),temporary=false;
  function reflect(select){
    select.value=modifier?"modifier":"enter";
    select.closest("label").querySelector("small").textContent=temporary?"未能保存，仅本页生效。":"";
  }
  const shortcut=/Mac|iPhone|iPad/.test(navigator.platform)?"⌘ + Enter":"Ctrl + Enter";
  function updateTitle(){
    const send=$("send"),title=(send.getAttribute("aria-label")||"发送")+" · "+(modifier?shortcut:"Enter");
    if(send.title!==title)send.title=title;
  }
  function sync(){
    const select=$("sendKey");
    if(select)reflect(select);
    $("send").setAttribute("aria-keyshortcuts",modifier?"Control+Enter Meta+Enter":"Enter");
    updateTitle();
  }
  if(!mobile){
    sync();
    window.addEventListener("storage",event=>{
      if(event.key!==key&&event.key!==null)return;
      const next=read();
      if(next===null)return;
      modifier=next;temporary=false;sync();
    });
  }
  function row(){
    const label=el("label",null,"settingSelect"),select=el("select"),hint=el("small");
    const text=el("span");text.append(el("b","发送快捷键"),hint);
    hint.setAttribute("role","status");
    select.id="sendKey";select.setAttribute("aria-label","发送快捷键");
    select.add(new Option("Enter","enter"));
    select.add(new Option(shortcut,"modifier"));
    hint.id="sendKeyHint";select.setAttribute("aria-describedby",hint.id);
    label.append(icon("keyboard"),text,select);
    reflect(select);
    select.onchange=()=>{
      modifier=select.value==="modifier";
      try{localStorage.setItem(key,select.value);temporary=false;}
      catch{temporary=true;}
      sync();
      label.scrollIntoView({block:"nearest"});
    };
    return label;
  }
  return {row,updateTitle,matches:event=>!modifier||event.ctrlKey||event.metaKey};
})();

function githubLink(label,url,cls=""){
  const link=el("a",label,cls);
  link.href=url;link.target="_blank";link.rel="noopener noreferrer";
  return link;
}
function buildLabel(){
  const platform=({windows:"Windows",macos:"macOS",linux:"Linux",wsl2:"Windows WSL2"})[about?.platform];
  const arch=({x86_64:"x64",aarch64:"ARM64"})[about?.arch]||about?.arch;
  return [about?.version||"版本未知",[platform,arch].filter(Boolean).join(" ")].filter(Boolean).join(" · ");
}
const updateProblems={
  UPDATE_NETWORK:"无法连接 GitHub，请检查网络后重试。",
  UPDATE_SERVICE:"GitHub 暂时不可用，请稍后重试。",
  UPDATE_LIMIT:"GitHub 暂时限制了请求，请稍后重试或直接查看发布页。",
  UPDATE_DENIED:"GitHub 拒绝了请求，请稍后重试或直接查看发布页。",
  UPDATE_INVALID:"无法核对 GitHub 发布信息，请直接查看发布页。",
  UPDATE_EMPTY:"发布列表中还没有可识别的版本，请直接查看 GitHub 发布页。",
  UPDATE_MANIFEST:"该版本暂未提供校验清单。请稍后重试或查看 GitHub 发布页。",
  UPDATE_PLATFORM:"此系统或处理器架构暂无对应的电脑端安装包。",
  UPDATE_PACKAGE:"此版本的电脑端安装包缺失或无法核对，请稍后重试或查看发布页。",
  UPDATE_VERSION:"无法识别本机版本，请手动核对发布页。"
};
// One in-flight lookup per tab. A closed dialog is never replaced by a late response.
const desktopUpdates=(()=>{
  const releases="https://github.com/verdenmax/agent-bridge/releases";
  let pending,last;
  function header(open){
    const row=el("div",null,"desktopVersion"),info=el("span");
    const version=el("small",buildLabel());
    info.append(el("b","Agent Bridge"),version);
    const action=button(last?.available?"查看新版本":"检查更新","border",open);
    action.id="desktopUpdate";
    row.append($("brand").content.cloneNode(true),info,action);
    return row;
  }
  function open(){
    const card=el("section",null,"desktopRelease"),heading=el("h3"),mark=el("i");
    const status=el("p"),details=el("div",null,"releaseLinks");
    heading.setAttribute("role","status");heading.tabIndex=-1;
    status.id="releaseStatus";heading.setAttribute("aria-describedby",status.id);
    readingBlock(card,"版本与检查结果");
    const again=button("重新检查","border",()=>lookup(performance.now()),{keepFocus:true});
    again.id="recheckUpdate";
    const visit=githubLink("GitHub 发布页",releases);
    const foot=el("div",null,"releaseFoot");foot.append(visit,again);
    card.append(mark,heading,el("p","当前版本 · "+buildLabel()),status,details);
    settingsReport("应用更新",desktopSettings,card,foot);
    function show(result){
      const {available,latest,download,release,size,checksums}=result;
      heading.textContent=available?"发现新版本 "+latest:latest===result.version?"已是最新版本":"当前版本高于已发布版本";
      mark.replaceChildren(icon(available?"download":"check"));
      if(!available){
        status.textContent="已检查 GitHub 上的正式版和 Beta 版。";
      }else if(!download){
        status.textContent=updateProblems[result.issue]||"暂未找到适合这台电脑的完整更新包。";
      }else{
        status.textContent="下载后请核对校验值。等受管任务结束，再退出并替换电脑端程序，保留原状态目录。";
        const link=githubLink("下载更新 · "+(size/1048576).toFixed(1)+" MiB",download,"primary");
        link.prepend(icon("download"));
        details.append(link,el("small",result.package),githubLink("SHA256 校验清单",checksums));
      }
      if(available)status.append(" ",githubLink("查看发布说明",release));
    }
    async function lookup(tapped){
      again.disabled=true;
      details.replaceChildren();mark.replaceChildren(icon("refresh"));
      heading.textContent="正在检查更新…";status.textContent="正在读取 GitHub 发布列表。";
      last=null;
      pending??=rpc("check_update").finally(()=>{pending=null;});
      try{
        const result=await pending;
        if(!inDialog(card))return;
        last=result;show(result);
      }catch(error){
        if(!inDialog(card))return;
        mark.replaceChildren(icon("info"));
        heading.textContent="未能检查更新";
        status.textContent=updateProblems[error.message]||"请确认电脑端服务仍在运行，然后重试。";
      }finally{
        again.disabled=false;
        if(inDialog(card)){
          readingBlock(card);
          if(tapped!==undefined)guardRepeat(again,tapped);
          if([document.body,$("dialogTitle"),again].includes(document.activeElement))heading.focus();
        }
      }
    }
    if(last?.available)show(last);else lookup();
  }
  return {header,open};
})();

function desktopSettings(event){
  const restore=event?null:desktopReturn;
  desktopReturn=null;
  function subpage(id,action){
    return ()=>{
      desktopReturn={id,top:$("dialogBody").scrollTop};
      return action();
    };
  }
  function entry(id,label,symbol,open,subtitle){
    const row=settingRow(label,symbol,subpage(id,open),subtitle);
    row.id=id;
    return row;
  }
  const defaults=entry("defaults","新任务默认设置","layers",()=>taskDialog(true));
  const checks=entry("engineCheck","引擎检测","code",engineSettings);
  const computer=entry("pairComputer","全局配对手机","scan",()=>phoneAccess.start(true,desktopSettings));
  const executions=entry("executionSettings","执行设备","devices",execution.manage,el("small",execution.label()));
  const devicesButton=entry("devices","已配对设备","devices",phoneAccess.devices);
  const refreshButton=button("刷新任务列表","settingsItem",async()=>{
    const id=version;
    // A roster refresh does not need a CLI scan. Revalidate options on
    // the next new task and retry any missing list in the current editor.
    invalidateTaskCatalog();
    try{await reloadTaskLists();}
    catch(err){
      if(connectionInterrupted(err))refreshButton.dataset.interrupted=failure(err);
      throw err;
    }
    if(id===version)retryMissingModels();
    if(refreshButton.isConnected)dismiss();
  });refreshButton.id="refresh";refreshButton.prepend(icon("refresh"));
  const reset=button("恢复默认侧栏宽度","settingsItem",()=>{if(desktopLayout.reset())dismiss();});
  reset.id="resetRail";
  reset.prepend(icon("menu"));
  const mode=el("small");mode.id="desktopMode";
  const network=el("span");network.append("设备与连接",mode);
  const service=entry("relaySettings","网络与中继","globe",relayUI.settings);
  const guide=githubLink("使用指南","https://github.com/verdenmax/agent-bridge#readme","settingsItem");
  guide.prepend(icon("info"));guide.append(icon("external"));
  settingsModal("设置",
    desktopUpdates.header(subpage("desktopUpdate",desktopUpdates.open)),
    settingGroup("任务与引擎",defaults,checks,refreshButton),
    settingGroup(network,executions,computer,devicesButton,...(["off","relay"].includes(about?.network)?[]:[service])),
    settingGroup("此浏览器",quotaDisplay.row(desktopSettings),sendKeys.row(),reset),
    fileDisplay.options(),guide);
  desktopLayout.syncReset();
  drawerParent("#disconnect");
  syncPairButtons();
  if(restore)restoreSetting($(restore.id),restore.top);
}
$("settings").onclick=desktopSettings;
$("executionDevice").onclick=()=>execution.manage();
$("pair").onclick=()=>{
  // From the toolbar, only "View devices" leads into Settings.
  desktopReturn={id:"devices",top:0};
  return phoneAccess.start(false);
};
if(!mobile)$("disconnect").onclick=desktopSettings;
// Neither a device change nor a workspace replacement may inherit the
// previous binding's drafts, prompts or unconfirmed command identities.
function clearWorkspaceMemory(){
  messageActions.stop();
  dispatching.clear();branching.clear();branchErrors.clear();
  singleSession=null;
  railFilter.depth=0;
  closedDrafts.clear();pendingBindings.clear();$("taskCheck").hidden=true;
  drafts.clear();draftModels.clear();questionDrafts.clear();refusedAnswers.clear();deferredQuestions.clear();answeredFollowups.clear();previews.clear();namesByThread.clear();
  attempts.clear();unconfirmed.clear();desktopEnds.clear();desktopRefs.clear();desktopStarts.clear();
}
function replaceWorkspace(){
  tour.stop();dismiss();$("dialogBody").replaceChildren();
  ++cycle;busy.clear();quota.reset();refreshing=false;roster=[];lastList="";select(null);
  clearWorkspaceMemory();
}
let pairingRequest;
if(mobile)document.addEventListener("keydown",e=>{
  if(pairingRequest&&!document.querySelector("dialog[open]"))navigateEscape(e,withdrawPairing);
});
// Short or enlarged screens can place the result below the scan buttons.
// Reveal new feedback once without moving focus or following later scrolls.
function revealPairingError(){
  const note=$("welcomeError");
  if(note.textContent)note.scrollIntoView({block:"nearest"});
}
function pairingControls(disconnecting){
  $("welcomeTitle").textContent=disconnecting?"正在断开旧连接…":"连接你的电脑";
  $("scan").disabled=$("paste").disabled=$("savedDevices").disabled=disconnecting;
}
function landing(error=""){
  offlineFiles.detach();
  historyCache.detach();
  tour.stop();
  pairingRequest=null;
  if(mobile)phone.cancel();
  retireReaders();
  messageFiles.reset();++version;++cycle;++pairGeneration;busy.clear();quota.reset();
  refreshing=false;awaitingSettings=null;liveSettings=null;catalogModel="";historyModels=null;modelOptions=[];catalogAt=0;
  $("switcher").classList.remove("waiting");
  $("footer").hidden=$("scroll").hidden=$("empty").hidden=true;
  $("reviewer").value="";withdrawnReview="";$("receipt").replaceChildren();
  banner("");status("");
  if($("modal").open)dismiss();
  conversationNav.reset();
  nextActivity=0;drawer=null;noticeSession=null;bindDevice(null);current=null;online=false;snapshot=null;roster=[];lastList="";
  document.title="Agent Bridge";catalog=null;pickers.close();clearChildren();decisions([]);$("dialogBody").replaceChildren();resetPages();header();
  streamReady=false;resetFiles();renderFlow([]);clearWorkspaceMemory();
  firstDraft="";showOutgoing();$("text").value="";$("messages").replaceChildren();$("roster").replaceChildren();
  $("shell").hidden=true;$("welcome").hidden=false;$("digits").hidden=true;
  pairingControls(false);
  $("welcomeText").textContent="在电脑上点「配对手机」，再扫描二维码";
  $("savedDevices").hidden=!computers.hasEntries();
  $("scan").hidden=$("paste").hidden=false;
  $("paste").querySelector("span").textContent="粘贴配对信息";$("welcomeError").textContent=error;
  revealPairingError();
}
// An abandoned target can still own queued native dials. Wait for their reset
// before opening another route, without changing the saved host or its alerts.
async function leaveForPairing(error){
  const connected=!!target;
  landing(error);
  if(!connected)return;
  const seq=pairGeneration;
  pairingControls(true);
  await computers.disconnectForPairing();
  if(seq===pairGeneration)pairingControls(false);
}
let noticeSession,noticeIntent;
// Both live requests and deferred questions can hold unsent answers. An
// untouched array has a hidden value of "[]", so check the visible choices.
function hasAnswerDraft(){
  // An unrelated send temporarily disables the editable follow-up too.
  const sending=busy.has(current?.session)&&!attempts.get(current.session)?.followup;
  const fields=$("shell").querySelectorAll('.answerField textarea,.answerField .choice[aria-pressed="true"]');
  return [...fields].some(field=>(field.value||field.matches(".choice"))&&
    (!field.disabled||sending&&activeReply?.contains(field)));
}
// Preserve offscreen fields for correction after rejection. A pending
// receipt already owns those answers, so switching computers needs no warning.
function editableSavedAnswers(){
  const pending=[...unconfirmed,...dispatching.keys()];
  return [...questionDrafts.values()].filter(({reply})=>!reply||!pending.some(r=>r.followup===reply.key));
}
function cancelNotice(){
  noticeIntent=null;noticeSession=null;
}
// The OS can deliver the target late, or the refreshed list can be slow.
// A newer interaction in the current task wins during either wait.
if(mobile){
  for(const event of ["pointerdown","input","click"]){
    $("shell").addEventListener(event,e=>{
      if(noticeIntent&&e.target.closest("#composer,.decision"))cancelNotice();
    },true);
  }
}
window.bridgeNotice=async()=>{
  // Pairing binds a transport before the grant exists. enter() drains the
  // inbox once the computer approves and the phone saves that grant.
  if(execution.remote()||!handset.alerts||!target||$("shell").hidden)return;
  const intent=noticeIntent={};
  noticeSession=null;
  try{
    // The first list may select its default task while the inbox is opening.
    // Any later choice takes precedence over that pending notice.
    const id=cycle,latestChoice=version+(!current&&!online?1:0);
    const session=await native({action:"noticeTarget",peer:target.to.id});
    if(id!==cycle||intent!==noticeIntent||!session||version>latestChoice)return;
    if(editorAllowed&&$("modal").open)return;
    // Only a list requested after the tap can confirm this task is pending.
    noticeSession=session;refreshing=false;refresh();
  }catch{/* Older shells do not have a notice inbox. */}
};
function enter(){
  if(mobile&&!execution.remote()){
    historyCache.mount(target.to.id);
    offlineFiles.mount(target.to.id);
  }
  pairingRequest=null;
  taskReplies.start();
  $("taskFolder").hidden=$("computerFiles").hidden=true;
  $("welcome").hidden=true;$("shell").hidden=false;
  $("create").hidden=mobile;$("disconnect").hidden=false;$("pair").hidden=mobile;
  // The catalog may finish before the first roster. Keep actions gated
  // without reporting a connection failure during this initial read.
  execution.paint();
  openingRoster=cycle;
  status("同步中","off");
  mountSidebar();
  refresh();loadCatalog().catch(()=>{});window.bridgeNotice();
}
function pairTicket(raw){
  let data;try{data=JSON.parse(raw);}catch{throw Error("BAD_TICKET");}
  const present=s=>typeof s==="string"&&s.trim();
  if(!present(data?.to?.id)||!Array.isArray(data.to.addrs)||![1,2,3,4].includes(data.v)||
     typeof data.token!=="string"||!/^[0-9a-f]{32}$/.test(data.token)||typeof data.relay!=="boolean")throw Error("BAD_TICKET");
  if(data.v===2&&(data.relay||!present(data.rendezvous)))throw Error("BAD_TICKET");
  if(data.fallback!==undefined&&(data.v!==2||data.fallback!=="forward"))throw Error("BAD_TICKET");
  if(hostedVersion(data.v)){
    const service=data.service;
    if(!present(service?.addr)||Object.keys(service).length!==2||data.relay||data.rendezvous!==undefined||
       typeof data.entry!=="string"||!/^[0-9a-f]{64}$/.test(data.entry))throw Error("BAD_TICKET");
    if(data.v===3?!present(service.ca):typeof service.ca_sha256!=="string"||
       !/^[A-Za-z0-9_-]{43}$/.test(service.ca_sha256))throw Error("BAD_TICKET");
  }else if(data.service!==undefined||data.entry!==undefined)throw Error("BAD_TICKET");
  return data;
}
async function connect(data,manualInput){
  const seq=++pairGeneration;
  try{
    const {to,v,token,relay}=data;
    bindDevice(hostedVersion(v)?{v,to,relay,service:data.service}:v===2?{to,v,relay,rendezvous:data.rendezvous,fallback:data.fallback}:{to,v,relay});
    $("scan").hidden=true;$("welcomeError").textContent="";$("welcomeTitle").textContent="正在连接…";
    $("savedDevices").hidden=true;
    $("paste").querySelector("span").textContent="取消配对";
    $("welcomeText").textContent="正在向电脑请求配对，请保持电脑在线。";
    // A lost reply is ambiguous. A definitive rejection must never trigger
    // withdrawal, even if the user cancelled while waiting for the code.
    let reason="未收到核对码。";
    const claim=rpc("pair_claim",{token,...(hostedVersion(v)?{entry:data.entry}:{})}).catch(e=>{
      if(!connectionInterrupted(e))throw e;
      // Keep the claim's failure distinct from the later withdrawal result.
      reason=e.message==="RELAY_OFFLINE"?"暂时无法通过中继配对，请检查网络。":failure(e)+"。";
      return null;
    });
    pairingRequest={token,claim};
    const reply=await claim;
    manualInput=null;
    if(seq!==pairGeneration)return;
    const code=reply?.code;
    if(typeof code!=="string"||!/^\d{6}$/.test(code))return withdrawPairing(reason);
    $("welcomeTitle").textContent="在电脑上确认";
    // The computer can still approve while the phone retries a lost poll.
    const known=computers.known(to.id);
    const warning=el("span",known?"重新配对会清除手机上与这台电脑相关的草稿、待核对回执和离线记录。":"");
    const help=known?"请核对数字。":"请核对两边的数字，并在电脑上选择权限。";
    const prompt=el("span",help),label=localPhoneLabel();
    prompt.setAttribute("role","status");
    // Reserve a real line at the user's text scale before the ID arrives.
    label.append(el("br"));
    $("welcomeText").replaceChildren(prompt,warning,label);
    $("digits").setAttribute("aria-describedby","welcomeText");
    $("digits").textContent=code;$("digits").hidden=false;
    // Keep Cancel nearby when possible, prioritizing the six-digit code.
    $("paste").scrollIntoView({block:"nearest"});
    $("digits").scrollIntoView({block:"nearest"});
    const deadline=Date.now()+125000;
    let wait=900;
    while(seq===pairGeneration){
      await delay(wait);
      if(seq!==pairGeneration)return;
      if(Date.now()>deadline)throw Error("EXPIRED");
      // Only the poll is repeatable. The host holds a separate receipt per peer.
      let result;
      try{result=await rpc("pair_poll",{token});}
      catch(e){
        if(seq!==pairGeneration)return;
        if(!["OFFLINE","RELAY_OFFLINE","DIRECT_FAILED"].includes(e.message))throw e;
        syncPlainText(prompt,"连接中断，正在重新查询配对结果。");
        wait=Math.min(wait*2,3600);
        continue;
      }
      if(seq!==pairGeneration)return;
      wait=900;
      if(result.approved){
        $("paste").disabled=$("paste").hidden=$("digits").hidden=true;
        $("welcomeTitle").textContent="电脑已确认";
        warning.remove();
        prompt.textContent="授权已生效，正在保存配对信息…";
        const first=!computers.hasEntries();
        try{await computers.remember(target);}
        catch(e){
          const device=label.textContent?"「"+label.textContent+"」":"";
          const reason=e.message===localTimeout.save?"":failure(e)+" ";
          if(seq===pairGeneration)await leaveForPairing(reason+"电脑已授权"+device+"，手机未能确认保存。若不再连接，请在电脑的「已配对设备」中撤销授权。");
          return;
        }
        if(seq===pairGeneration){
          execution.paired(result);
          if(first)tour.paired();
          enter();
        }
        return;
      }
      syncPlainText(prompt,help);
    }
  }catch(e){
    if(seq!==pairGeneration)return;
    const verify=pairingRequest&&e.message==="EXPIRED"?
      " 若已在电脑上确认，请先核对「已配对设备」，不再使用的授权可在那里撤销。":"";
    // Let the native endpoint parser decide which address formats are valid.
    // Restore only an explicitly rejected paste, never a scan or a lost claim.
    const page=sheetPage;
    await leaveForPairing(failure(e)+verify);
    if(manualInput&&e.message==="BAD_TICKET"&&page===sheetPage&&!$("welcome").hidden)
      manualPairing(manualInput);
  }
}
// A camera callback can reach the page after the native view has closed.
// Another welcome action or Back to the saved list supersedes the scan,
// even if the user dismisses that page before the result arrives.
let scanning;
function retireScan(){
  if(scanning!==pairGeneration)return;
  ++pairGeneration;scanning=null;$("scan").disabled=false;
}
for(const id of ["paste","savedDevices","welcomeSettings"])$(id).addEventListener("click",retireScan);
$("scan").onclick=async()=>{
  const seq=++pairGeneration;
  $("welcomeError").textContent="";
  scanning=seq;$("scan").disabled=true;
  try{
    const value=await native({action:"scan"});
    if(seq!==pairGeneration)return;
    if(value?.manual===true)$("paste").click();
    else await connect(pairTicket(value));
  }catch(e){
    if(seq!==pairGeneration||e.message==="CANCELLED")return;
    if(e.message.startsWith("CAMERA_"))phone.cameraProblem(e.message);
    else{$("welcomeError").textContent=failure(e);revealPairingError();}
  }finally{
    if(scanning===seq)scanning=null;
    if(seq===pairGeneration)$("scan").disabled=false;
  }
};
async function withdrawPairing(reason=""){
  // Back and Escape also arrive while withdrawing or saving an approved grant.
  if(!pairingRequest||$("paste").disabled)return;
  const request=pairingRequest,seq=++pairGeneration;
  $("paste").disabled=true;$("digits").hidden=true;
  $("welcomeTitle").textContent="正在取消配对…";
  $("welcomeText").textContent=reason+"请勿在电脑上确认。";
  try{await request.claim;}
  catch(e){
    if(seq===pairGeneration)await leaveForPairing(failure(e));
    return;
  }
  if(seq!==pairGeneration)return;
  let result;
  try{result=await rpc("pair_withdraw",{token:request.token});}
  catch(e){if(e.message==="CLAIMED")result={confirming:true};}
  if(seq!==pairGeneration)return;
  if(result?.withdrawn)return leaveForPairing(reason?reason+"电脑已取消本次配对。请重新生成二维码。":"");
  return leaveForPairing(reason+(result?.approved||result?.confirming?
    "电脑已开始确认，请在电脑的「已配对设备」中检查并撤销。":
    "未收到电脑的取消确认。请关闭电脑配对窗口并检查「已配对设备」。"));
}
$("paste").onclick=()=>{
  if(pairingRequest){withdrawPairing();return;}
  manualPairing();
};
function manualPairing(previous){
  $("welcomeError").textContent="";
  const area=el("textarea");area.placeholder="粘贴电脑端复制的配对信息";area.setAttribute("aria-label","配对信息");area.spellcheck=false;area.autocomplete="off";
  const hint=el("p","仅使用自己电脑生成的内容，配对信息两分钟内有效。");hint.id="pairHint";
  area.id="pairInput";area.setAttribute("aria-describedby","pairHint dialogError");
  area.oninput=()=>{area.removeAttribute("aria-invalid");$("dialogError").textContent="";};
  function invalid(reason){
    area.setAttribute("aria-invalid","true");
    $("dialogError").textContent=reason+"请在电脑上点「复制配对信息」，再粘贴完整内容。";
    area.focus();area.scrollIntoView({block:"nearest"});
  }
  const submit=button("连接","primary wide",()=>{
    const raw=area.value.trim();
    let data;
    try{data=pairTicket(raw);}
    catch{
      const link=/^https?:\/\//i.test(raw);
      if(link)area.value="";
      return invalid(link?"控制台链接仅供电脑使用。":raw?"配对信息无效。":"");
    }
    const input=area.value;
    area.value="";dismiss();return connect(data,input);
  });
  modal("手动配对",area,submit,hint);
  $("modal").classList.add("manualPair");
  if(previous){area.value=previous;invalid("配对信息无效。");}
}
async function refreshMode(mode){
  const key=auth,info=await relayUI.readMode();
  if(auth!==key||mode&&!inDialog(mode))return;
  about=info;
  if(mode)mode.textContent="连接方式 · "+({member:"自建中继 · P2P 优先",auto:"P2P 优先 · 自动转发及恢复",p2p:"P2P 直连 · 公网仅协助建连",direct:"局域网直连",forward:"自有服务器转发",relay:"跨网模式 · 允许中继",off:"仅本机"})[about.network];
}
// Pasting the full link into a tab already at "/" only changes the hash.
// Consume it before any asynchronous work. Never replace an open console.
async function openConsole(retryKey){
  let key=location.hash.slice(1)||retryKey;
  if(location.hash)history.replaceState(null,"","/");
  if(about)return;
  if(!key)try{key=sessionStorage.getItem("auth");}catch{}
  $("welcomeTitle").textContent="打开电脑控制台";
  $("scan").hidden=$("paste").hidden=true;
  $("welcomeError").replaceChildren();
  const message=$("welcomeText"),help=consoleHelp+"。链接仅供本人使用。";
  message.setAttribute("role","status");
  $("welcome").hidden=false;
  if(!/^[a-f0-9]{32}$/.test(key||"")){message.textContent=help;return;}
  message.textContent="正在连接电脑服务…";
  auth=key;
  try{await refreshMode();}
  catch(e){
    if(key!==auth||about)return;
    if(e.message===consoleHelp){message.textContent=help;return;}
    message.textContent=failure(e);
    $("welcomeError").append(button("重新连接","border",()=>openConsole(key)));
    revealPairingError();
    return;
  }
  if(key!==auth||!$("shell").hidden)return;
  execution.restore(null,about.destinations);
  try{
    if(sessionStorage.getItem("auth")!==key){
      sessionStorage.removeItem("execution.v1:console");
      execution.restore(null,about.destinations,"local");
    }
    sessionStorage.setItem("auth",key);
  }catch{}
  enter();
}
async function openComputers(){
  landing();$("welcome").hidden=true;
  try{await computers.boot();}
  catch(e){
    $("welcomeError").textContent=failure(e);
    if(!computers.loaded()){
      $("scan").disabled=$("paste").disabled=true;
      $("welcomeText").textContent="为保留已有配对，请先重新读取电脑列表。";
      $("welcomeError").append(button("重试读取电脑列表","border wide",openComputers));
    }
  }
  if($("shell").hidden){$("welcome").hidden=false;revealPairingError();}
}
async function boot(){
  if(mobile){
    await openComputers();
  }else{
    window.addEventListener("hashchange",()=>openConsole());
    await openConsole();
  }
  setInterval(()=>{if(!document.hidden&&!$("shell").hidden)refresh();},3500);
  let hidden=document.hidden;
  document.addEventListener("visibilitychange",()=>{
    if(hidden===document.hidden)return;
    hidden=document.hidden;
    restartObservations();
  });
}
// A route change and a return from the background both supersede old reads.
// Never restart a command or auto-send a first draft on this path.
function pauseObservations(){
  retireReaders();
  ++observationRevision;refreshing=false;observing=null;checkingWriter=null;scopeRequest=null;
  retireChildReads();
}
function restartObservations(){
  // A visibility or route change retires the read, not the task that
  // the user just chose. Commit its selection before replacing readers.
  openingTask?.show({restarting:true});
  pauseObservations();
  // Ignore late grants from the previous foreground or route.
  if(mobile)appliedScope=++scopeRead;
  if(document.hidden||$("shell").hidden)return;
  // The first watch on a new route may introduce a question before the
  // roster confirms whether this device can still answer it.
  foregroundCycle=cycle;
  $("startTask")?.syncConnection();
  if(current&&current.state!=="history"){
    recoveryCheck={version};
    controls();
  }
  if(current?.state==="history"&&snapshot&&!snapshot.readFailed){
    keepEditingDraft();
    watchError="正在重新核对原会话";
    controls();
  }
  nextActivity=0;
  // A first index held for the roster can predate a foreground or route
  // change. Refresh its own filters before publishing the new roster.
  for(const panel of historyPanels())panel.resume();
  // Non-Codex tasks may have no capability that reflects approval changes.
  refresh({verifyScope:true});
  if(current?.state==="history"){
    if(online&&!snapshot&&!watchError)readHistory();
  }else if(current)observeSession(current);
}

// Workspace actions are discovered on the host. Never infer grants from a saved device.
let catalogRequest,catalogAt=0,catalogDefaults,catalogAcp,defaultsRevision=0,defaultsWrite;
function invalidateTaskCatalog(){
  // Keep the last model list for open history drafts. A new editor must
  // wait for discovery started after the installation check.
  catalogAt=null;
  if(catalogRequest)catalogRequest.expired=true;
}
let scopeRead=0,appliedScope=0,watchScopeRevision=0,writeRevision=0;
function matchesDefaults(spec,value){
  return !!value&&["harness","model","effort"].every(key=>(value[key]||"")===spec[key]);
}
function reportDefaultsError(error){
  const message=(error.message==="DEFAULTS_UNCONFIRMED"?"":"默认设置未保存。")+failure(error);
  const editor=$("modal").open&&$("dialogBody").querySelector(".taskSetup,.taskDefaults");
  if(editor){
    const warning=el("p",message,"problem");
    warning.setAttribute("role","alert");editor.before(warning);
  }else if($("modal").open)flash(message);
  else banner(message,"defaults");
}
async function writeDefaults(spec,generation){
  try{return await rpc("configure",spec);}
  catch(error){
    if(generation!==cycle)return;
    if(error.message==="STALE_DEFAULTS"){
      // Keep the editor's draft, but let other surfaces follow the winner.
      await queryScope().catch(()=>{});
      throw error;
    }
    if(!connectionInterrupted(error)&&error.name!=="SyntaxError")throw error;
    // Even after the editor closes, verify delivery before allowing a new
    // form to use these defaults. A lost reply never causes a second write.
    const verified=await queryScope().catch(()=>null);
    if(generation!==cycle)return;
    if(matchesDefaults(spec,verified?.defaults))return verified.defaults;
    if(verified?.defaults?.revision&&spec.if_revision&&verified.defaults.revision!==spec.if_revision)
      throw Error("STALE_DEFAULTS");
    throw Error("DEFAULTS_UNCONFIRMED");
  }
}
async function saveDefaults(spec){
  if(defaultsWrite?.generation===cycle)throw Error("BUSY");
  const previous=catalog?.defaults?.revision;
  const generation=cycle,promise=writeDefaults(spec,generation);
  defaultsWrite={generation,promise};
  let saved;
  try{saved=await promise;}
  finally{
    if(defaultsWrite?.promise===promise)defaultsWrite=null;
    if(generation===cycle){
      // Retire older discoveries without erasing the last confirmed
      // default (including a read-back following a lost response).
      ++defaultsRevision;
      // A scope read may already have seen another client's later commit.
      if(saved&&catalog?.workspace&&catalog.defaults?.revision===previous)
        catalog={...catalog,defaults:saved};
      quota.sync();
    }
  }
}
// A form owns a snapshot. Only refresh future forms in the background,
// never replace this draft or a user-selected project while they type.
async function taskCatalog(verified=false){
  const cold=catalogAt===null||!catalog?.workspace||!catalog.write||!catalog.harnesses||!catalog.defaults;
  if(cold&&!reusableCatalog())return loadCatalog();
  // Reuse model discovery, but a scope read started before this editor
  // opened may predate a save on another client. Read both in parallel.
  const generation=cycle;
  await Promise.all([cold&&catalogRequest.promise,!verified&&queryScope()]);
  if(generation!==cycle||!catalog?.workspace||!catalog.write)throw Error("DENIED");
  if(catalogAt===null||!catalog.harnesses||!catalog.defaults)return loadCatalog();
  if(catalog.acp_revision!==catalogAcp)return loadCatalog(false);
  const saved=catalog.defaults;
  if(catalog.deferred_models?.includes(saved.harness))return loadCatalog(false);
  if(saved.model&&!matchesDefaults(saved,catalogDefaults)){
    const row=catalog.harnesses[saved.harness]?.find(m=>m.id===saved.model);
    if(!row||saved.effort&&!row.efforts?.includes(saved.effort))return loadCatalog(false);
  }
  return catalog;
}
function reusableCatalog(){
  return catalogRequest?.generation===cycle&&!catalogRequest.expired&&catalogRequest.revision===defaultsRevision&&
    catalogRequest.observation===observationRevision;
}
function loadCatalog(share=true,eager=false){
  if(share&&reusableCatalog()&&(!eager||catalogRequest.eager))return catalogRequest.promise;
  const request={generation:cycle,revision:defaultsRevision,observation:observationRevision,eager};
  request.promise=readCatalog(request).finally(()=>{
    if(catalogRequest===request)catalogRequest=null;
  });
  // A full read started before a new scope check can resolve last.
  // Older callers share the replacement and cannot republish old options.
  if(catalogRequest?.generation===cycle)catalogRequest.replacement=request.promise;
  catalogRequest=request;
  return request.promise;
}
// Approval changes rotate location IDs, but do not invalidate a task draft
// when the actual set of authorized folders is unchanged.
function fileScopeKey(data){
  if(!data?.files)return "";
  const policy=data.file_policy;
  const roots=policy?.mode==="custom"?(Array.isArray(policy.roots)?
    policy.roots.map(filePathKey).sort():policy.revision):null;
  return json([policy?.mode||"project",!!policy?.hidden,!!policy?.preview_only,
    roots]);
}
function grantKey(data){
  return json([data.grant_revision,!!data.workspace,!!data.machine,data.project,!!data.write,!!data.decide,!!data.files,data.file_policy,!!data.sandbox]);
}
function applyScope(data,full=false,request=++scopeRead){
  const previous=mobile&&catalog;
  // A slow engine catalog can race the lightweight grant check in either
  // direction. Keep its models only if the newer read permits the same scope.
  if(!catalog&&request<appliedScope)throw Error("CANCELLED");
  if(catalog&&request<appliedScope){
    if(!full||grantKey(catalog)!==grantKey(data))return catalog;
    if(catalog.defaults)data.defaults=catalog.defaults;
    if(catalog.acp_revision)data.acp_revision=catalog.acp_revision;
  }
  appliedScope=Math.max(appliedScope,request);
  // A reopened drawer must not join a lookup superseded by this grant.
  if(scopeRequest?.request<request)scopeRequest=null;
  if(previous&&grantKey(previous)!==grantKey(data)){
    conversationNav.reset();
    if(pages.resuming)resetPages();
    ++watchScopeRevision;
  }
  if(mobile&&request===appliedScope)for(const r of unconfirmed){
    if(r.deniedAt==null||request<=r.deniedAt)continue;
    if(!data.write||!data.decide||current?.session!==r.session){unconfirmed.delete(r);continue;}
    // Retire an older watch even when only an unrelated permission changed.
    delete r.deniedAt;
    r.verifyPending=true;
    ++watchScopeRevision;
  }
  const replaced=previous&&(previous.workspace!==data.workspace||!!previous.machine!==!!data.machine||
    (data.workspace&&previous.project!==data.project));
  // Both clients keep file previews. Re-reading unchanged engine options
  // must not discard cached bytes or schedule all visible cards again.
  const filesChanged=!catalog||fileScopeKey(catalog)!==fileScopeKey(data);
  const lostFiles=catalog?.files&&filesChanged;
  const staleRoots=catalog?.files&&catalog.file_policy?.revision!==data.file_policy?.revision&&
    $("modal").open&&!!$("modal").querySelector(".filePane[data-locations]");
  const lostDecide=mobile&&!data.decide&&(previous?.decide||snapshot?.pending?.length);
  if(full&&data.installations)quota.recheckInstallations(data.installations,catalog?.installations);
  // A lightweight reply can supply the base path before full discovery.
  if(!mobile&&(!catalog||full&&!catalog.projects))$("pairScope")?.showProjects(data);
  catalog=full||replaced?data:{...catalog,...data};
  if(mobile)historyCache.scope(data);
  if(!catalog.files)delete catalog.file_policy;
  document.body.classList.toggle("noFileExport",!data.files||!!data.file_policy?.preview_only);
  if(filesChanged)messageFiles.syncReferences();
  const lostSandbox=previous?.sandbox&&!data.sandbox;
  const lostWrite=previous?.write&&!data.write;
  if(lostWrite||lostDecide||replaced||previous&&previous.grant_revision!==data.grant_revision){
    // A normal follow-up only needs write access. A blocking question
    // additionally needs decision access. Neither depends on file/sandbox.
    if(lostWrite||replaced){
      questionDrafts.clear();++answerRevision;
      closedDrafts.clear();updateTaskChecks();
    }
    else if(lostDecide){
      updateTaskChecks();
      for(const [key,draft] of questionDrafts)if(draft.blocking)questionDrafts.delete(key);
    }
    refusedAnswers.clear();
    draftModels.clear();branchErrors.clear();
  }
  // A later grant cannot revive an earlier first send, resume or upload.
  if(lostWrite){
    recovered("rename");
    for(const action of unconfirmed)if(action.control==="rename")action.label="重命名会话";
    ++writeRevision;fileCheck=null;clearPicker();clearModelChoice();
    streamReady=false;renderFlow([]);
  }
  // Losing access to project paths must not detach lazy thumbnails from
  // an otherwise readable conversation. select() resets them on replacement.
  const closedPreview=(lostFiles||staleRoots)&&messageFiles.closeProject();
  const closingBrowser=lostFiles&&$("modal").matches("[open].fileBrowser");
  if((lostFiles||staleRoots)&&!replaced&&!lostWrite)
    $("dialogBody").querySelector(".filePane")?.cancelPicker?.();
  if(replaced||lostWrite||lostFiles||staleRoots||lostDecide||lostSandbox){
    // Navigation stays useful when a capability disappears. Its actions
    // follow the grant; an actual change of workspace still clears the view.
    // A task directory is still readable after an unrelated grant change.
    // Computer locations use revision-bound root IDs and must be reopened.
    const taskFiles=dialogSession===version&&$("modal").matches("[open].fileBrowser")&&!lostFiles&&projectFiles();
    if(taskFiles&&lostWrite)pickers.close();
    // Transcript details are readable independently of approval and write access.
    const navigation=mobile&&(taskFiles||dialogSession===version&&!lostFiles&&phone.readingTool()||
      $("modal").matches("[open]:is(.navDrawer,.settingsPage,.quotaPage)"));
    if(replaced){
      replaceWorkspace();
      // Replacing the workspace retires its in-flight list as well.
      $("switcher").classList.remove("waiting");document.title="Agent Bridge";
      $("empty").hidden=true;openingRoster=cycle;online=false;
      refresh();
    }else if(!navigation&&!editorAllowed?.(data)){
      dismiss();$("dialogBody").replaceChildren();
    }
    if(lostFiles){
      for(const attempt of new Set([...attempts.values(),...unconfirmed])){
        const draft=attempt.outgoing;
        if(!draft?.local)continue;
        const before=draft.local.length;
        draft.local=draft.local.filter(file=>!fromProject.has(file));
        if(before>draft.local.length)attempt.removedProjects=before-draft.local.length;
      }
      for(const d of pages.submitted||[])if(d.local)d.local=d.local.filter(file=>!fromProject.has(file));
      if(selected.some(file=>fromProject.has(file))){
        // A hidden tray belongs to an in-flight message with its own receipt.
        projectFilesRemoved=!$("attachments").hidden;
        selected=selected.filter(file=>!fromProject.has(file));renderFiles();
      }
      syncOutgoing();
    }
    if(lostWrite||lostSandbox||lostDecide){
      // A pending upload may belong to a different editor by now. Keep
      // only the display label on drafts that have not reached the engine.
      for(const {outgoing} of attempts.values()){
        if(outgoing?.reviewLabel&&!outgoing.dispatched)outgoing.warning=outgoing.reviewLabel;
      }
      withdrawReviewer();awaitingSettings=null;
    }
    // Remove privileged requests without discarding an ordinary message
    // answer that is still writable under the new grant.
    if(lostDecide){
      if(snapshot)delete snapshot.pending;
      for(const row of roster)delete row.pending_count;
      if(current)delete current.pending_count;
      $("switcher").classList.remove("waiting");document.title="Agent Bridge";
      lastList="";
    }
  }
  if(lostDecide||previous&&previous.write!==data.write){
    renderList();drawer?.panel?.redraw();
  }
  $("create").hidden=!(data.workspace&&data.write);
  drawer?.syncAccess?.();
  // A grant edit can invalidate both the drawer's scope lookup and a
  // filtered index read. Keep the current search, never the old response.
  if(previous&&!replaced&&previous.grant_revision!==data.grant_revision&&online&&!document.hidden){
    if(!drawer&&$("modal").matches("[open].navDrawer"))phone.syncConnection(data);
    for(const panel of historyPanels())panel.resume(true);
  }
  if(previous&&$("modal").matches("[open].settingsPage")&&grantKey(previous)!==grantKey(data))
    phone.syncSettings(previous,data);
  quota.sync();
  if(current?.state==="history"&&snapshot)historyOptions(current,snapshot);
  if(snapshot&&(lostDecide||previous&&previous.write!==data.write))draw(snapshot);
  controls();
  // Changing approval alone rotates computer locations. Explain why a
  // visible file view closed without implying that file access was revoked.
  if(filesChanged||staleRoots||replaced)$("fileAccessNotice")?.remove();
  if(previous&&!replaced&&(closedPreview||closingBrowser||staleRoots)){
    const focus=document.activeElement;
    if(focus===document.body||focus?.hidden)
      $(current&&!staleRoots?"commands":"switcher").focus({preventScroll:true});
    const message=!data.files?"电脑已关闭文件浏览权限":
      !lostFiles?"授权已更新，请重新打开「电脑文件」":
      staleRoots&&!computerFiles()?"文件浏览范围已改为仅任务目录":
      !staleRoots&&current&&!projectFiles()?"当前任务目录已不在授权范围内":
      "文件权限已更改，请重新打开"+(staleRoots?"「电脑文件」":closedPreview?"文件":"目录");
    flash(message).id="fileAccessNotice";
  }
  tour.ready();
  return data;
}
function fillBaseModels(data,rows){
  return {deferred_models:data.deferred_models.filter(h=>h!=="codex"),harnesses:{...data.harnesses,codex:rows}};
}
async function readCatalog(pending){
  // The console already knows the host capability. Old hosts and phone
  // clients keep the original full request, as does an explicit recheck.
  const deferred=catalog?.deferred_models?.includes("codex");
  const options=!mobile&&about?.defer_models&&!pending.eager?{defer_models:true}:undefined;
  const id=cycle, revision=defaultsRevision, request=++scopeRead, data=await rpc("catalog",options);
  if(id!==cycle)throw Error("DENIED");
  if(pending.replacement)return pending.replacement;
  // A project probe can verify an installation while this reply is in
  // transit. Resolve a disagreement once, before publishing either model list.
  const checked=pending.projectRead;
  if(checked&&grantKey(checked)===grantKey(data)&&json(checked.installations)!==json(data.installations))
    pending.expired=true;
  if(pending.expired)return loadCatalog(true,pending.eager);
  // Scope reads can update defaults without updating model discovery.
  const discovered=data.defaults,acp=data.acp_revision;
  if(revision!==defaultsRevision&&data.workspace){
    if(!catalog?.defaults)return loadCatalog(true,pending.eager);
    data.defaults=catalog.defaults;
  }
  // A warm refresh can finish after this form has already fetched the
  // base project's models. Carry forward just that newly completed list.
  if(deferred&&data.deferred_models?.includes("codex")&&catalog?.deferred_models?.includes("codex")===false&&
      grantKey(data)===grantKey(catalog)&&json(data.installations?.codex)===json(catalog.installations?.codex)){
    Object.assign(data,fillBaseModels(data,catalog.harnesses.codex));
  }
  const latest=applyScope(data,true,request);
  if(latest===data){catalogAt=performance.now();catalogDefaults=discovered;catalogAcp=acp;subagents();}
  else if(latest.workspace&&latest.write&&!latest.harnesses)throw Error("STALE_GRANT");
  return latest;
}
async function projectCatalog(project,signal){
  const result=await rpc("catalog",{project},signal);
  if(!catalog||grantKey(result)!==grantKey(catalog))throw Error("STALE_GRANT");
  if(result.model_project!==project||!Array.isArray(result.harnesses?.codex))throw Error("BAD_FIELD");
  return result;
}
function field(label,control){
  const row=el("label",label,"row");row.append(control);return row;
}
function efforts(select,options,model,preferred=""){
  const row=options.find(o=>o.id===model),values=row?.efforts||[];
  const label=row?.default_effort?"默认 "+row.default_effort:"默认强度";
  select.replaceChildren(new Option(label,""),...values.map(v=>new Option(v,v)));
  if(values.includes(preferred))select.value=preferred;
  select.disabled=values.length===0;
}
function knownProjects(data,preferred,visible=[]){
  return [...new Set([preferred,...(data?.projects||[]),...visible,...roster.map(r=>r.project),data?.project].filter(Boolean))];
}
// Native option labels collapse spaces. Keep the path value literal.
function projectOptionLabel(label){
  return label.replace(/^ +| {2,}| $/g,spaces=>"\u00a0".repeat(spaces.length));
}
// Keep the live editor mounted while navigating folders. In particular, a
// folder Back must not retire model discovery or discard the task draft.
function pickTaskFolder(trigger,select){
  const modal=$("modal"),body=$("dialogBody"),heading=$("dialogTitle");
  const parent=modalBack,title=heading.textContent,top=body.scrollTop;
  const editor=Array.from(body.children).filter(node=>!node.hidden);
  let picker;
  function restore(){
    if(!inDialog(picker))return;
    ++sheetPage;
    pickers.close();
    picker.remove();
    modal.classList.replace("fileBrowser","taskEditor");
    parentPage(parent);heading.textContent=title;
    for(const node of editor)node.hidden=false;
    body.scrollTop=top;
    // The new grant is already known, but controls() has yet to hide Browse.
    const focus=computerFiles()&&online&&!trigger.hidden&&!trigger.disabled?trigger:
      body.querySelector("#taskProjectButton:enabled")||heading;
    focus.focus({preventScroll:true});
    focus.scrollIntoView({block:"nearest"});
  }
  fileBrowser({
    back:restore,
    choose:path=>{restore();select(path);},
    mount:pane=>{
      picker=pane;
      pane.cancelPicker=restore;
      for(const node of editor)node.hidden=true;
      modal.classList.remove("taskEditor");
      heading.textContent="选择项目文件夹";
      body.append(pane);
    }
  });
}
function projectField(data,preferred,manual=false,visible=[]){
  if(!data.machine)return {nodes:[el("p",data.project,"fixedProject")],value:()=>data.project};
  const paths=knownProjects(data,!manual&&preferred||data.project,visible);
  const control=el("select");control.id="taskProject";
  // Native selects clip long common prefixes. Use the rail's distinguishing
  // names and leave the exact destination visible outside the select.
  const path=el("p",null,"fixedProject");path.id="selectedProject";
  control.setAttribute("aria-describedby",path.id);
  function projects(values){
    const labels=projectLabels(values);
    control.replaceChildren();
    for(const value of values){
      const option=new Option(projectOptionLabel(labels.get(value)),value);
      option.title=value;
      control.add(option);
    }
    control.add(new Option("其他目录…",""));
  }
  projects(paths);
  const other=el("input");other.placeholder="输入电脑上的绝对路径";other.id="projectPath";other.setAttribute("aria-label","电脑上的项目绝对路径");other.hidden=true;
  // Keep a rejected manual path editable instead of promoting it to a project.
  if(manual){control.value="";other.value=preferred;}
  control.onchange=()=>{
    path.textContent=control.value;
    path.hidden=!control.value;
    other.hidden=!!control.value;
    if(!other.hidden)other.focus();
  };
  control.onchange();
  const picker=pickers.field(control,"项目"),row=field("项目",picker.node);
  let destination=row,browse;
  if(mobile){
    destination=el("div",null,"taskDestination");
    browse=button("","quiet",()=>pickTaskFolder(browse,value=>{
      // Re-selecting a previously unavailable directory is also a retry.
      if(control.value===value&&!picker.trigger.matches('[aria-invalid="true"]'))return;
      // A browsed directory belongs to this draft only. Keep the regular
      // project change path, including validation and model discovery.
      if(!paths.includes(value))projects([value,...paths]);
      control.value=value;
      picker.sync();
      control.dispatchEvent(new Event("input",{bubbles:true}));
      control.dispatchEvent(new Event("change",{bubbles:true}));
    }));
    browse.type="button";browse.id="browseProject";
    browse.setAttribute("aria-label","浏览电脑文件夹");
    browse.append(icon("folder"));
    destination.append(row,browse);
  }
  const value=()=>control.value||other.value;
  return {nodes:[destination,path,other],value,manual:()=>!control.value,
    syncAccess(){
      if(!browse)return;
      const hidden=!(catalog?.machine&&catalog.workspace&&catalog.write&&computerFiles());
      if((hidden||!online)&&document.activeElement===browse)picker.trigger.focus({preventScroll:true});
      browse.hidden=hidden;
      browse.disabled=!online;
    },
    // A listed destination or the original failed draft can be reopened.
    changed:saved=>value().trim()&&value()!==saved&&!paths.includes(value()),
    watch(update){
      control.addEventListener("change",()=>update({settle:true}));
      let editing=false;
      other.oninput=()=>{editing=true;update({editing:true});};
      // Editing back to the original path suppresses the change event,
      // even though the in-flight model read was invalidated by input.
      other.onchange=()=>{editing=false;update();};
      other.onblur=()=>{if(editing){editing=false;update();}};
    }};
}
// Resolve the destination once. A retry may outlive both the drawer and the
// previously selected task. The fresh catalog still decides the allowed scope.
async function taskDialog(settings=false,initialText="",origin=null,recovery=null,
  projectHint=recovery?.creation.project||(drawer?.panel?.project()??sidebar?.project())||current?.project||null){
  const top=el("p"),prompt=el("textarea");
  const fields=el("fieldset",null,"dialogFields "+(settings?"taskDefaults":"taskSetup"));
  // The activity list may know newer projects than a warm model catalog.
  const visibleProjects=(drawer?.panel||sidebar)?.projects?.()||[],projectScope=catalog&&grantKey(catalog);
  const loading=el("p",null,"taskLoading");
  loading.setAttribute("role","status");
  const form=el("fieldset",null,"dialogFields");
  // This is the copy still available outside the editor. A catalog retry
  // must not turn unsaved typing into a new baseline.
  prompt.defaultValue=recovery?.creation.text||(origin?taskText(origin.draft):"");
  prompt.value=initialText;
  prompt.placeholder="想让它完成什么？也可以稍后输入";prompt.id="prompt";prompt.onpaste=pasteMessage;
  prompt.oninput=()=>{if($("dialogError").textContent===pasteWarning)$("dialogError").textContent="";};
  prompt.setAttribute("aria-label","任务内容");
  const pending=el("button",settings?"保存默认设置":"创建任务","primary wide");
  pending.disabled=true;
  const open=()=>form.isConnected&&$("modal").open;
  // Only reuse a phone's reconnect check if it began after this form opened.
  const openingScope=scopeRead;
  const resumeOptions=()=>readOptions(mobile&&appliedScope>openingScope);
  // Each read replaces the last retry. A failure arriving after reconnect
  // can use the new connection once without waiting for another outage.
  let resumeRead,connection=0;
  fields.addEventListener("reconnect",()=>{
    ++connection;
    if(!form.disabled)resumeRead?.();
  });
  // A long project path arriving above a focused prompt could push it
  // behind the keyboard. Keep discovery and retries below the same editor.
  if(!settings)form.append(prompt);
  form.append(fields,pending);
  editorModal(scope=>scope.workspace&&scope.write,settings?"默认设置":"新建任务",form);
  if(settings)parentPage(mobile?phone.settings:desktopSettings);
  else{
    drawerParent(".drawerTools .primary");
    $("modal").classList.add("taskEditor");
    // A keyboard that is already open may not trigger another viewport
    // resize. Reveal the newly focused field inside the sheet on WebKit.
    form.addEventListener("focusin",({target})=>{
      if(target!==prompt&&target.id!=="projectPath")return;
      prompt.lastEditor=target;
      if(mobile)target.scrollIntoView({block:"nearest"});
    });
    prompt.focus();
  }
  return readOptions();
  async function readOptions(verified=false){
    const started=connection;
    resumeRead=null;
    fields.replaceChildren(loading);
    try{
      if(defaultsWrite?.generation===cycle){
        loading.textContent="正在保存默认设置…";
        // The prompt remains editable. An uncertain write forces a fresh read.
        await defaultsWrite.promise.catch(()=>{});
        if(!open())return;
      }
      if(checkingInstallations){
        loading.textContent="正在核对引擎安装…";
        // A failed installation read still needs a fresh catalog.
        await checkingInstallations.catch(()=>{});
        if(!open())return;
      }
      if(!online&&!isConnecting()){
        loading.textContent="等待连接后读取任务选项…";
        resumeRead=resumeOptions;
        return;
      }
      loading.textContent="正在读取任务选项…";
      const data=await taskCatalog(verified);
      if(!open())return;
      const update=populate(data);
      // Display warm options immediately. If a background check discovers
      // a change, keep the prompt, project and actual selection in this form.
      if(catalogAt!==null&&performance.now()-catalogAt>=30000){
        loadCatalog().then(update).catch(err=>{if(mobile&&open()&&err.message==="DENIED")recheckGrant();});
      }
    }catch(err){
      if(!open())return;
      if(connectionInterrupted(err)){
        if(online&&started!==connection)return resumeOptions();
        resumeRead=resumeOptions;
      }
      const error=el("div",failure(err),"problem");
      error.setAttribute("role","alert");
      fields.replaceChildren(error,button("重新读取任务选项","border wide",()=>{
        // A repeat tap must not activate a newly available control.
        ++sheetPage;
        const focus=settings?$("dialogTitle"):prompt;
        focus.focus({preventScroll:true});
        focus.scrollIntoView({block:"nearest"});
        return readOptions();
      }));
    }
  }
  function populate(data){
    if(!data.workspace||!data.write)throw Error("DENIED");
    let options=data.harnesses,installed=data.installations;
    const defaults=recovery?.creation.spec||data.defaults;
    const project=settings?null:projectField(data,projectHint,recovery?.creation.manual,
      projectScope===grantKey(data)?visibleProjects:[]);
    const h=el("select"),m=el("select"),e=el("select"),section=el("details",null,"taskOptions"),title=el("summary");
    h.id="harness";m.id="taskModel";e.id="taskEffort";section.open=settings;
    for(const key of Object.keys(names))if(options[key])h.add(new Option(names[key],key));
    h.value=defaults.harness;
    if(!h.value)throw Error("默认引擎已不可用，请重新检测电脑上的引擎。");
    const trigger=el("button",null,"taskPicker");trigger.type="button";trigger.id="taskPicker";
    m.hidden=e.hidden=true;
    const modelRow=field("模型与强度",trigger);
    const modelLabel=()=>names[h.value]+" · "+trigger.title;
    const summary=()=>{
      trigger.disabled=m.disabled;
      const checking=probe&&preferred().model?preferred():null;
      pickers.label(trigger,options[h.value]||[],m,e,checking,!!checking);
      title.textContent=section.open?"引擎与模型":modelLabel();
    };
    // A summary is not disabled by its enclosing fieldset.
    title.onclick=event=>{if(form.disabled)event.preventDefault();};
    section.ontoggle=()=>{
      summary();
      if(section.open&&probe==="deferred")syncModels();
    };
    const missing=el("div",null,"defaultWarning");
    missing.setAttribute("role","alert");
    const selection=()=>({harness:h.value,model:m.value,effort:e.value});
    if(settings)fields.changed=()=>!matchesDefaults(unavailable||selection(),defaults);
    else fields.changed=()=>project.changed?.(unconfirmed.has(recovery)?recovery.creation.project:null);
    const installationErrors=new Map(),modelErrors=new Map();
    const relativePath=path=>project?.manual?.()&&path.trim()&&!/^(?:\/|[a-z]:[\\/]|\\\\)/i.test(path);
    let unavailable,lastModelError,scoped,probe="",probeError="",read=0,conflict=false;
    const updateAction=()=>{
      project?.syncAccess?.();
      const info=installed?.[h.value];
      missing.hidden=!unavailable;
      // Blurring the manual path starts discovery just before a tap lands.
      // The engine default can be submitted while its catalog is loading.
      const checking=probe==="loading"||probe==="editing"||probe==="offline";
      const wait=checking&&(preferred().model||!differentProject());
      const verifying=!settings&&online&&awaitingRoster();
      go.disabled=fields.disabled||!online||verifying||conflict||!missing.hidden||settings&&!fields.changed()||!!rejectedChoice()||
        wait||probeError===projectError&&!!preferred().model||
        (!settings&&(installationErrors.has(h.value)||!!info&&!info.selected));
      const label=online&&checking?(wait?"等待读取模型":"使用引擎默认值创建"):pending.textContent;
      if(!form.disabled)syncPlainText(go,verifying?"正在同步任务列表…":label+(online?"":"（等待连接）"));
      const detect=installHint.querySelector("button");
      if(detect)detect.disabled=!online;
    };
    // Remember explicit choices only inside this form, including a return
    // to engine defaults. setModels rechecks them against the latest catalog.
    const choices=new Map();
    const preferred=()=>choices.get(h.value)||(defaults.harness===h.value?defaults:{});
    const differentProject=()=>project&&h.value==="codex"&&project.value()!==data.project;
    // Remember refusals only in this form. A rejected model stays unavailable
    // at every effort, while a rejected effort blocks only that exact pair.
    const rejectedChoices=new Map();
    const modelScope=()=>json([h.value,h.value==="codex"?project?.value():null]);
    const modelKey=wholeModel=>json([preferred().model||"",wholeModel?null:preferred().effort||""]);
    const rejectedChoice=()=>{
      const rejected=rejectedChoices.get(modelScope());
      return rejected?.get(modelKey(true))||rejected?.get(modelKey(false));
    };
    const chosen=()=>{
      choices.set(h.value,selection());unavailable=null;modelErrors.delete(h.value);
      explainOptions(options[h.value]||[]);showAvailability();summary();
    };
    // Disabling the fieldset or rebuilding its controls can drop focus onto
    // the page. The title stays put unless the user moves on during the read.
    function holdFocus(){
      const heading=$("dialogTitle"),inside=form.contains(document.activeElement);
      if(inside)heading.focus({preventScroll:true});
      return target=>{
        if(inside&&open()&&!document.hidden&&document.activeElement===heading)target?.focus();
      };
    }
    trigger.onclick=()=>{
      const key=h.value,rows=options[key];
      pickers.models(trigger,rows,m,e,null,chosen,()=>h.value===key&&rows===options[key]&&open()&&section.open&&!form.disabled);
    };
    const installHint=el("div",null,"installHint");
    const showAvailability=(checkError="")=>{
      const info=installed?.[h.value],issue=installationErrors.get(h.value);
      // Follow the rejected choice across engine switches without replacing
      // unrelated feedback about the project, prompt or connection.
      const rejected=errors[rejectedChoice()||modelErrors.get(h.value)],error=$("dialogError");
      if(!error.textContent||error.textContent===lastModelError)error.textContent=rejected||"";
      lastModelError=rejected;
      if(probe){
        installHint.hidden=probe==="deferred"||probe==="loading";
        installHint.textContent=probe==="offline"?"连接恢复后将核对该项目的 Codex 模型。":
          probe==="editing"?"填好目录后，移出输入框即可读取模型。":"";
        updateAction();return;
      }
      // Discovery can succeed with an empty Codex list. An empty ACP
      // catalog before the first connection is normal.
      const empty=h.value==="codex"&&m.disabled;
      const retry=issue||empty||unavailable||rejected||probeError===projectError||info&&!info.selected;
      installHint.replaceChildren();
      if(issue||info&&!info.selected)section.open=true;
      const explain=info&&(!info.selected||info.platform!=="unix");
      let text=probeError===projectError?"":probeError||issue||(explain?installationText(h.value,info):"");
      if(empty&&!probeError&&!issue&&(!info||info.selected)){
        text+=(text?"。":"")+"未读到 Codex 模型列表"+(unavailable?"。":"，可使用引擎默认值。");
      }
      if(issue||info&&!info.selected){
        const available=Object.keys(options).filter(key=>key!==h.value&&installed?.[key]?.selected&&!installationErrors.has(key));
        if(available.length)text+=" 也可切换到 "+available.map(key=>names[key]).join("、")+"。";
      }
      if(checkError)text="重新检测失败。"+checkError;
      if(text){
        const hint=el("span",text);
        if(issue||checkError)hint.setAttribute("role","alert");
        installHint.append(hint);
      }
      installHint.hidden=!text&&!retry;
      if(retry&&(!differentProject()||data.model_project)){
        installHint.append(button("重新检测","quiet",async()=>{
          if(!online)return;
          if(differentProject()&&relativePath(project.value())){
            rejectedOption("PROJECT_UNAVAILABLE");invalid?.focus();return;
          }
          if(invalid===projectInput())markInvalid(null);
          if(!invalid)$("dialogError").textContent="";
          const restore=holdFocus(),byProject=differentProject()&&project.value().trim();
          let failed;
          try{
            if(byProject)return await syncModels({force:true});
            fields.disabled=true;updateAction();
            loading.textContent="正在重新检测引擎和模型…";
            installHint.hidden=true;fields.append(loading);
            invalidateTaskCatalog();
            const latest=await loadCatalog(false,true);
            if(!open()||!latest.workspace||!latest.write)return;
            data=latest;installed=data.installations;scoped=null;installationErrors.clear();
            modelErrors.delete(h.value);
            // An older ACP process may still advertise a rejected choice.
            if(h.value!=="antigravity")rejectedChoices.delete(modelScope());
            syncModels();
            checkConflict(latest);
          }catch(e){
            // Redrawing replaces the retry button. Its generic handler
            // ignores failures from detached controls.
            if(byProject)throw e;
            failed=failure(e);
          }finally{
            if(!byProject){
              fields.disabled=false;loading.remove();
              if(open())showAvailability(failed);
            }
            restore(installHint.querySelector("button")||(section.open&&!trigger.disabled?trigger:title));
          }
        },{keepFocus:true}));
      }
      updateAction();
    };
    const setModels=saved=>{
      const rows=options[h.value]||[];
      m.replaceChildren(new Option("使用引擎默认值",""),...rows.map(x=>new Option(x.id,x.id)));
      m.disabled=!rows.length;
      if(rows.some(x=>x.id===saved.model))m.value=saved.model;
      efforts(e,rows,m.value,saved.effort);summary();
      unavailable=(saved.model&&!m.value)||(saved.effort&&!e.value)?saved:null;
      if(unavailable){
        section.open=true;
        const old=[saved.model,pickers.strength(saved.effort)].filter(Boolean).join(" · ");
        missing.replaceChildren(el("span",old+(resumeRead?" 尚未核对，请重新检测。":" 暂不可用，请重新选择。")),
          button("使用引擎默认值","quiet",()=>{
            const focused=missing.contains(document.activeElement);
            m.value="";m.onchange();
            if(focused)(!section.open?title:trigger.disabled?h:trigger).focus();
          }));
      }
      // A project change must invalidate the previous options immediately,
      // but the picker row can keep its place while discovery is pending.
      modelRow.hidden=!rows.length&&probe!=="loading";
      modelRow.firstChild.textContent=probe==="loading"?"读取模型…":"模型与强度";
      explainOptions(rows);showAvailability();
    };
    function explainOptions(rows){
      const scope=settings?(data.machine?"应用于这台电脑上新建的任务。":"仅应用于已授权的项目。"):"";
      const tip=h.value!=="antigravity"?"":rows[0]?.saved?"当前只显示已保存的选项，创建时由引擎核对。":
        rows.some(row=>row.id===m.value&&row.saved_effort&&e.value)?"已保存的推理强度将在创建时由引擎核对。":
        !rows.length?"首次连接后可从会话中选择模型。":"";
      top.textContent=scope+tip;
      top.hidden=!top.textContent;
    }
    // Project probes belong to this form. Never install a target project's
    // options as the computer's defaults or reuse the previous path's models.
    let lookup;
    function cancelLookup(){
      lookup?.controller?.abort();
      lookup=null;
    }
    retireEditor=()=>{++read;cancelLookup();};
    function probeProject(path,force){
      const key=json([path,connection,grantKey(catalog)]);
      if(!force&&lookup?.key===key)return lookup.promise;
      cancelLookup();
      const controller=mobile?null:new AbortController();
      const pending=lookup={key,path,controller};
      const discover=()=>projectCatalog(path,controller?.signal);
      pending.promise=discover().then(result=>{
        // A global refresh can arrive while this project's older report is
        // in transit. Resolve a conflict once, before exposing stale options.
        if(lookup===pending&&h.value==="codex"&&pending.installations&&result.installations&&
            json(pending.installations)!==json(result.installations)){
          if(!online)throw Error("OFFLINE");
          return discover();
        }
        return result;
      }).finally(()=>{
        if(lookup===pending)lookup=null;
      });
      return pending.promise;
    }
    async function syncModels({editing=false,force=false,settle=false}={}){
      const request=++read,saved=preferred();
      resumeRead=null;
      options=data.harnesses;probe=probeError="";
      const path=project?.value()??data.project;
      if(lookup&&path!==lookup.path)cancelLookup();
      const base=!differentProject()&&h.value==="codex"&&data.deferred_models?.includes("codex");
      if(!base&&!differentProject())return setModels(saved);
      options={...options,codex:[]};
      if(force||scoped?.model_project!==path||grantKey(scoped)!==grantKey(catalog)){
        // Keep installation failures visible even before a model list is needed.
        if(!force&&installationErrors.has("codex"))return setModels({});
        if(!force&&installed?.codex&&!installed.codex.selected)return setModels(saved);
        if(relativePath(path)){probe="deferred";return setModels({});}
        if(!path.trim()||editing||!force&&!section.open&&!saved.model){
          probe=editing&&path.trim()&&(saved.model||section.open)?"editing":"deferred";
          return setModels({});
        }
        if(!data.model_project){
          probeError="电脑端暂不支持按项目读取模型，可使用引擎默认值。";
          return setModels(saved);
        }
        const retry=()=>syncModels({force});
        if(!online){resumeRead=retry;probe="offline";return setModels({});}
        probe="loading";setModels({});
        const started=connection;
        const generation=cycle;
        const active=()=>request===read&&generation===cycle&&open();
        try{
          // Native selects commit every arrow key. Clear the prior choices
          // immediately but launch only for the destination that settles.
          if(settle){
            await delay(120);
            if(!active()||form.disabled)return;
            if(!online||started!==connection)return retry();
          }
          const result=await probeProject(path,force);
          if(!active())return;
          if(started!==connection)return retry();
          if(base){
            // The project probe is not an authorization or defaults refresh.
            // Only fill this discovery's missing list for its own project.
            const filled=fillBaseModels(data,result.harnesses.codex);
            if(catalogAt!==null&&catalog.harnesses===data.harnesses&&
               json(catalog.installations?.codex)===json(result.installations?.codex))catalog={...catalog,...filled};
            data={...data,...filled};
          }else scoped=result;
          if(invalid===projectInput()&&$("dialogError").textContent===projectError){
            markInvalid(null);$("dialogError").textContent="";
          }
          // Installation is machine-wide. Only the model list is project-specific.
          if(result.installations){
            const keys=Object.keys(result.installations);
            if(catalogRequest)catalogRequest.projectRead=result;
            const changed=keys.some(key=>json(installed?.[key])!==json(result.installations[key]));
            // An install change seen here invalidates the other project's
            // menu too. Fetch it on return, using the existing deferred lookup.
            if(result.installations.codex&&(installed?.codex?.selected!==result.installations.codex.selected||
                force&&installationErrors.has("codex"))){
              if(base)scoped=null;
              else if(!data.deferred_models?.includes("codex"))
                data={...data,deferred_models:[...(data.deferred_models||[]),"codex"],harnesses:{...data.harnesses,codex:[]}};
            }
            quota.recheckInstallations(result.installations,installed);
            installed={...installed,...result.installations};
            if(changed){
              catalogAt=null;
              catalog={...catalog,installations:installed};
            }
            for(const key of keys)if(force||key==="codex")installationErrors.delete(key);
          }
          if(force){
            modelErrors.delete("codex");
            rejectedChoices.delete(modelScope());
          }
        }catch(err){
          if(!active())return;
          scoped=null;probe="";probeError=failure(err);
          if(connectionInterrupted(err)){
            if(online&&started!==connection)return retry();
            resumeRead=retry;
            if(!online){probe="offline";return setModels({});}
          }
          if(err.message==="PROJECT_UNAVAILABLE"){
            probeError=projectError;
            if(!invalid||invalid===projectInput())rejectedOption(err.message);
            return setModels({});
          }
          if(mobile&&["DENIED","STALE_GRANT"].includes(err.message))recheckGrant();
          return setModels(saved);
        }
        probe="";
      }
      options.codex=(base?data:scoped).harnesses.codex;
      setModels(saved);
    }
    h.onchange=()=>syncModels();
    project?.watch?.(change=>{
      // Clear transient errors. Refused options still belong to the old project.
      modelErrors.delete("codex");
      syncModels(change);
    });
    m.onchange=()=>{efforts(e,options[h.value],m.value);chosen();};e.onchange=chosen;
    const choice=el("span",null,"harnessChoice");
    choice.append(pickers.field(h,"引擎").node);
    section.append(title,field("引擎",choice),modelRow,m,e);
    const report=el("div",null,"problem taskReceipt");
    function showConflict(){
      conflict=true;
      const retry=button("重新读取","quiet",()=>taskDialog(true));
      report.replaceChildren(el("p",errors.STALE_DEFAULTS),retry);
      updateAction();
      return retry;
    }
    function checkConflict(latest){
      if(settings&&defaults.revision&&latest.defaults?.revision!==defaults.revision&&!conflict)showConflict();
    }
    // Retire feedback only for the field that changed. An interrupted
    // request or another field's error still needs attention.
    const projectInput=()=>form.querySelector("#projectPath:not([hidden])")||form.querySelector("#taskProjectButton,#taskProject");
    let validation="",invalid;
    function markInvalid(field){
      if(invalid===field)return;
      invalid?.removeAttribute("aria-invalid");
      invalid?.removeAttribute("aria-errormessage");
      invalid=field;
      field?.setAttribute("aria-invalid","true");
      field?.setAttribute("aria-errormessage","dialogError");
    }
    function rejectedOption(code){
      if(code==="PROJECT_UNAVAILABLE"&&projectInput()){
        markInvalid(projectInput());
        $("dialogError").textContent=projectError;
        if(differentProject()){
          scoped=null;probeError=projectError;
          showAvailability();
        }
        return true;
      }
      if(code?.startsWith("HARNESS_")&&errors[code]){
        installationErrors.set(h.value,errors[code]);
      }else if(rejectsChoice(code)){
        const scope=modelScope();
        if(!rejectedChoices.has(scope))rejectedChoices.set(scope,new Map());
        rejectedChoices.get(scope).set(modelKey(code==="BAD_MODEL"),code);
      }else if(errors[code]&&(/^(AGY|CODEX|CLAUDE)_/.test(code)||["AUTH_REQUIRED","NATIVE_REJECTED"].includes(code))){
        modelErrors.set(h.value,code);
      }else return false;
      section.open=true;
      showAvailability();
      return true;
    }
    function validate(text,path){
      const message=commandLine(text)?"请在会话中使用命令。也可以清空内容，先创建空任务。":
        !fitsMessage(text)?"任务内容超过 32 KiB，请分段发送。":"";
      validation=message||(!path.trim()?"请选择项目目录":relativePath(path)?projectError:"");
      markInvalid(message?prompt:validation?projectInput():null);
      syncPlainText($("dialogError"),validation);
      return validation;
    }
    form.oninput=({target})=>{
      if(validation&&$("dialogError").textContent===validation)validate(taskText(prompt.value),project.value());
      else if(invalid&&(target===invalid||target.id==="taskProject")){
        if($("dialogError").textContent===projectError)$("dialogError").textContent="";
        markInvalid(null);
      }
    };
    async function commit(text,path){
      const focusDraft=!mobile&&!lastSurfaceTap?.touch;
      if(!online)throw Error("OFFLINE");
      const generation=cycle,spec=selection();
      fields.saving=true;
      if(settings){
        if(defaults.revision)spec.if_revision=defaults.revision;
        try{await saveDefaults(spec);}
        catch(error){
          if(generation!==cycle)return;
          retireRejectedCatalog(error.message);
          if(open())throw error;
          return reportDefaultsError(error);
        }
        if(generation===cycle){recovered("defaults");if(open())dismiss();}
        return;
      }
      // Keep the source draft until creation is confirmed, even if the form closes.
      const revision=firstSendKey();
      const creation={text,project:path,manual:project.manual?.(),origin,spec,label:modelLabel()};
      const attempt={id:nonce(),op:"create",creation};
      if(recovery){releaseCreation(recovery);prompt.defaultValue="";}
      unconfirmed.add(attempt);
      const preview=text&&messageRow({role:"user",text},null);
      const promptTop=prompt.scrollTop;
      if(preview)prompt.replaceWith(preview);
      let row;
      try{
        row=await command("create",{project:path,...spec},r=>{
          if(generation!==cycle)return;
          Object.assign(attempt,r);
          updateTaskChecks();
          if(!open())return;
          go.hidden=true;
          showReceipt(report,attempt,receipt=>{
            if(!open())return false;
            if(rejectedOption(receipt.rejection))receipt.message="";
            form.disabled=false;go.hidden=false;updateAction();
            if(report.contains(document.activeElement)&&!document.hidden)
              (invalid||installHint.querySelector("button")||go).focus();
            return true;
          });
        },attempt.id);
        if(!row||generation!==cycle)return;
        if(!row.session||!row.actions)throw Error(row.detail||row.state);
      }catch(e){
        if(generation!==cycle)return;
        retireRejectedCatalog(e.message);
        if(open())throw e;
        attempt.failed=true;attempt.rejection=e.message;
        attempt.message=e.message==="PROJECT_UNAVAILABLE"?projectError:failure(e);
        updateTaskChecks();return;
      }finally{
        if(!attempt.check&&!attempt.failed)unconfirmed.delete(attempt);
        if(preview){
          preview.replaceWith(prompt);
          if(promptTop)prompt.scrollTop=promptTop;
        }
      }
      confirmCreation(row.session,attempt.creation);
      if(!open()){
        // Closing the editor stops the automatic first send, even if create succeeded.
        keepFirstDraft(row.session,text);
      }else{
        dismiss();select(row,{initialText:text,initialModels:options[row.engine],createdChoice:spec,createdAtRevision:revision});
        focusNewDraft(focusDraft,$("new"),$("create"));
      }
      // A list already in flight may predate the creation receipt.
      await refresh({afterMutation:true});
    }
    const go=button(pending.textContent,"primary wide",async()=>{
      // A known outage must not turn a local draft into an uncertain write.
      if(!online||rejectedChoice())return;
      const text=taskText(prompt.value),path=project?.value();
      if(!settings&&validate(text,path)){invalid?.focus();return;}
      // The preview and submit button can each scroll out of view.
      // Keep a single progress label in the pinned task heading.
      const heading=$("dialogTitle"),original=heading.textContent;
      if(!settings)heading.textContent="正在创建任务…";
      const restore=holdFocus();
      // Submitting with the engine default retires any pending project
      // probe. A late catalog must not hide the actual creation error.
      cancelLookup();
      if(probe){
        ++read;resumeRead=null;probe="";
        installHint.hidden=true;
      }
      let retry;
      form.disabled=true;
      report.replaceChildren();
      if(settings)go.textContent="正在保存…";
      $("dialogError").textContent="";
      if(modelErrors.delete(h.value))showAvailability();
      try{await commit(text,path);}
      catch(e){
        if(!open())return;
        if(settings&&e.message==="STALE_DEFAULTS"){
          retry=showConflict();
          return;
        }
        if(rejectedOption(e.message)){
          retry=invalid||installHint.querySelector("button")||go;
          return;
        }
        retry=invalid||go;
        throw e;
      }
      finally{
        if(!settings&&open())heading.textContent=original;
        fields.saving=false;form.disabled=go.hidden;updateAction();
        // On a lost receipt, the status action replaces Create below the explanation.
        restore(go.hidden?report.querySelector("button"):retry);
      }
    },{keepFocus:true});
    go.id="startTask";
    go.syncConnection=updateAction;
    go.setAttribute("aria-live","polite");
    fields.replaceChildren(...(project?.nodes||[]),top,section,missing,installHint);
    pending.replaceWith(go);
    form.after(report);
    if(recovery?.failed)rejectedOption(recovery.rejection);
    syncModels();
    return latest=>{
      if(!open()||form.disabled||fields.disabled||!latest.workspace||!latest.write||grantKey(data)!==grantKey(latest))return;
      checkConflict(latest);
      if(latest===data)return;
      if(lookup)lookup.installations=latest.installations;
      const base=h.value==="codex"&&!differentProject();
      // A deferred response did not inspect this model list. Preserve a
      // warm base picker only in this form, never in the next discovery.
      if(base&&!data.deferred_models?.includes("codex")&&latest.deferred_models?.includes("codex")&&
          data.model_project===latest.model_project&&json(installed?.codex)===json(latest.installations?.codex))
        latest={...latest,...fillBaseModels(latest,data.harnesses.codex)};
      const completed=data.deferred_models?.includes("codex")&&!latest.deferred_models?.includes("codex");
      if(!completed&&json([data.harnesses,installed])===json([latest.harnesses,latest.installations])){
        data=latest;return;
      }
      // Keep the base catalog fresh without touching another project's
      // current choices or cancelling its own in-flight discovery.
      const installsChanged=json(installed)!==json(latest.installations);
      const codexChanged=installed?.codex?.selected!==latest.installations?.codex?.selected;
      data=latest;installed=data.installations;
      if(codexChanged)scoped=null;
      const ready=completed&&base;
      if(completed&&lookup?.path===data.project)cancelLookup();
      if(probe&&!ready){
        // A collapsed picker or an unfinished path has no project reply
        // coming. Apply a missing CLI immediately without starting a probe.
        if((probe==="deferred"||probe==="editing")&&installed?.codex&&!installed.codex.selected)
          syncModels();
        else if(installsChanged)updateAction();
        return;
      }
      // An open picker owns its rows. Another engine's update must not
      // invalidate the next tap, even if the response contains fresh arrays.
      const modelsChanged=differentProject()?codexChanged:json(options[h.value])!==json(data.harnesses[h.value]);
      if(!ready&&!modelsChanged){
        if(installsChanged)showAvailability();
        return;
      }
      const choosing=trigger.matches('[aria-expanded="true"]');
      if(choosing)pickers.close();
      syncModels();
      if(choosing&&!document.hidden)(trigger.disabled?title:trigger).focus();
    };
  }
}
function needsScope(list){
  // A failed initial catalog must not permanently hide workspace actions.
  // Recheck grants without re-enumerating engines on every list refresh.
  if(!catalog)return computers.sealed()||catalogRequest?.generation!==cycle;
  // New hosts project every row under one grant. Older ones may expose
  // only per-action changes or the file policy revision.
  if(catalog.grant_revision&&list[0]?.grant_revision)
    return catalog.grant_revision!==list[0].grant_revision;
  const menu=$("reviewer");
  const writeHint=row=>row.can_pin||row.actions.some(a=>!readAction(a));
  return !online||!list.length||singleSession&&singleSession!==list[0].session||
    current?.state==="history"||snapshot?.pending?.length||
    list.some(r=>typeof r.can_pin==="boolean"&&r.can_pin!==catalog.write)||
    menu.value&&list.some(r=>r.session===current?.session&&!r.actions.includes(menu.dataset.intent||"reviewer"))||
    $("model").value&&list.some(r=>r.session===current?.session&&!r.actions.includes("send_with_model"))||
    catalog.decide===false&&list.some(r=>r.pending_count)||
    // Single-task grants and new bindings can lack can_pin. If all write
    // actions disappear, distinguish a grant change from a busy engine.
    catalog.write&&(editorAllowed||current&&writeHint(current))&&!list.some(writeHint)||
    catalog.write===false&&list.some(writeHint)||
    !!list[0].workspace!==catalog.workspace||!!list[0].files!==!!catalog.files||
    list[0].file_revision!==catalog.file_policy?.revision||
    list.some(r=>r.engine==="codex"&&r.actions.includes("stream")&&(r.actions.includes("reviewer")!==catalog.decide||
      r.actions.includes("permission")!==!!catalog.sandbox));
}
// The drawer, settings and roster may ask for the same live grant together.
// Share only the in-flight read, never a cached authorization decision.
let scopeRequest;
function readScope(){
  if(scopeRequest?.client===agentClient&&scopeRequest.generation===cycle)return scopeRequest.promise;
  const request=++scopeRead;
  const promise=queryScope(request,true).finally(()=>{
    if(scopeRequest?.promise===promise)scopeRequest=null;
  });
  scopeRequest={client:agentClient,generation:cycle,request,promise};
  return promise;
}
async function queryScope(request=++scopeRead,share=false){
  const id=cycle,revision=defaultsRevision;
  let data;
  try{data=await rpc("catalog",{scope_only:true});}
  catch(e){
    if(id!==cycle||!["BAD_FRAME","BAD_INPUT","UNSUPPORTED"].includes(e.message))throw e;
    // A legacy host may need a full catalog. Preserve the original call's
    // freshness requirement when restoring drafts or rechecking a denial.
    if(request<appliedScope){
      if(!catalog)throw Error("CANCELLED");
      return catalog;
    }
    return loadCatalog(share);
  }
  if(id!==cycle)throw Error("DENIED");
  if(revision!==defaultsRevision)delete data.defaults;
  return applyScope(data,false,request);
}
// A live reader can outlast the saved index, even when saving is disabled.
// The phone clock limits offline reading. An answering host decides online.
function suspendExpiredReader(){
  const policy=catalog?.event_cache;
  if(online||!current||!target||policy?.version!==1||!Number.isFinite(policy.expires)||
     policy.expires*1000>Date.now())return false;
  const peer=target.to.id,computer=computers.title(false,peer);
  historyCache.erase(peer).catch(()=>{});
  // A local clock cannot prove revocation. Preserve uncertain deliveries
  // and drafts behind the usual grant and task checks on reconnect.
  try{computers.suspended(true);}
  finally{leaveForPairing("「"+computer+"」的离线阅读期限已到，请从「已配对的电脑」重新连接。");}
  return true;
}
// Updating a grant invalidates in-flight reads. A fresh request distinguishes
// a changed scope from a revoked device without retrying a write.
async function recheckGrant(){
  const id=cycle,client=agentClient;
  for(let attempt=0;attempt<2;attempt++){
    const request=++scopeRead;
    try{await queryScope(request);return;}
    catch(e){
      if(request<appliedScope||id!==cycle||client!==agentClient)return;
      // A second grant edit can invalidate even this read at the host's
      // final revision check. Confirm only membership, never replay a write.
      if(!attempt&&e.message==="DENIED")continue;
      if((e.message==="DESTINATION_REQUIRED"||e.message==="DENIED"&&execution.remote())&&await execution.recover())return;
      if(id!==cycle||client!==agentClient)return;
      if(e.message==="DENIED"&&!execution.remote())historyCache.erase(target.to.id).catch(()=>{});
      try{computers.suspended(connectionInterrupted(e));}
      finally{
        const peer=target.to.id,computer=computers.title(false,peer);
        const help=computers.offlineReading(peer)?" 如已保存离线文件，可从「已配对的电脑」中该电脑右侧的菜单打开。":"";
        await leaveForPairing(e.message==="DENIED"?"「"+computer+"」的授权已失效，请重新配对。"+help:
          "无法确认当前权限，请稍后从「已配对的电脑」重新连接「"+computer+"」。");
      }
    }
  }
}
// Returning within the same drawer visit restores the search, not an old
// authorization or cached DOM. A fresh open on a phone starts unfiltered.
function drawerBack(trigger){
  return ()=>sidebar||!drawerVisit?dismiss():workspaceMenu(false,null,{...drawerVisit,trigger});
}
function drawerParent(trigger){
  if(drawerVisit)parentPage(drawerBack(trigger));
}
function drawerPosition(body){
  const top=body.scrollTop;
  return {top,anchor:top>0?readingAnchor(body.querySelectorAll(".entry"),body,true,drawerReadingRef):null};
}
// Sample before replacing the preview. Browser scroll anchoring can change
// scrollTop during the paint even when the reader hasn't moved.
function rememberPreview(visit){
  if(visit?.previewTop==null||visit!==drawerVisit)return;
  const body=$("dialogBody");
  if(body.scrollTop===visit.previewTop)return;
  // Allow rounding only when a taller viewport clamps the pending list.
  // Slow wheels can move one pixel per event across the entire preview.
  const limit=body.scrollHeight-body.clientHeight;
  if(visit.previewTop<=limit||Math.abs(body.scrollTop-limit)>1){
    openingFocus=null;
    Object.assign(visit,drawerPosition(body),{trigger:null});
  }
  visit.previewTop=body.scrollTop;
}
// A second outage can preempt the same pending return as a footer tap.
// The preview has no pagination cursor. Keep the depth of the original list.
function saveDrawer(){
  const body=$("dialogBody"),pending=drawer.restoring;
  rememberPreview(pending);
  const {top,anchor}=pending||drawerPosition(body);
  rememberTaskRows();
  return {cycle,filter:pending?.filter||drawer.panel?.filter(),top,anchor};
}
// Position the read-only preview too. A scroll or a new focus during the
// wait wins over the old position. A sticky search can keep its selection.
function restoreDrawer(visit,search,preview=false){
  const body=$("dialogBody"),focus=document.activeElement;
  if(!visit||visit!==drawerVisit||visit.previewTop==null&&body.scrollTop)return;
  if(focus!==$("dialogTitle")&&(focus!==search||getComputedStyle(search.parentElement).position==="static"))return;
  body.scrollTop=visit.top;
  visit.anchor?.();
  if(preview)visit.previewTop=body.scrollTop;
  else if(visit.trigger&&focus===$("dialogTitle"))$("modal").querySelector(visit.trigger)?.focus({preventScroll:true});
}
// Reuse the same search, filters and task rows across an outage. Never
// consult the last live roster for actions in a local-only drawer.
function syncLocalDrawer(){
  if(!$("modal").matches("[open].navDrawer"))return;
  if(!online&&drawer?.local)return drawer.panel.redraw();
  if(online&&!drawer?.local||!online&&!historyCache.tasks().length)return;
  const body=$("dialogBody"),range=filterRange();
  const visit=drawer?saveDrawer():drawerVisit;
  if(drawer&&(drawer.restoring||document.activeElement?.matches("#disconnect,.quotaRing")))visit.trigger=drawerVisit?.trigger;
  const waiting=taskKeys&&openingFocus?.top&&openingFocus.anchor===document.activeElement&&inDialog(openingFocus.top);
  const selector=taskSelector(taskControl(body))||waiting&&openingFocus.selector;
  workspaceMenu(!!range,range,visit,selector,online?catalog:null);
}
async function workspaceMenu(focusSearch=false,range=null,visit=null,selector=null,verifiedGrant=null){
  if(visit?.cycle!==cycle)visit=null;
  // Mount the real search box immediately, including its selection and IME.
  // Only start() publishes the panel to polls and allows index reads.
  const local=!!(mobile&&!online&&historyCache.tasks().length);
  const panel=historyPanel(null,railFilter,visit?.filter,local);
  const tools=el("div",null,"drawerTools");
  tools.hidden=!local&&catalog?.workspace===false;
  tools.append(panel.search);
  const top=el("p","正在读取工作区…","drawerHint");
  const offline=offlineFiles.shortcut(drawerBack(".offlineCopies"));
  panel.root.prepend(tools,top,offline);
  modal(mobile?computers.drawerTitle():"会话与历史",panel.root);
  // The footer is interactive before the scope and task list arrive. A fast
  // tap on usage or settings must still have a valid route back to the drawer.
  drawerVisit=visit||{cycle,top:0};
  delete drawerVisit.previewTop;
  $("modal").classList.add("navDrawer");quota.sync();
  openingFocus=selector?{top,selector,anchor:$("dialogTitle")}:null;
  if(focusSearch)focusFilter(panel.search,range);
  const search=focusSearch&&panel.search;
  const fill=grant=>fillDrawer({top,tools,offline,panel,visit,local,search},grant);
  if(local||verifiedGrant)return fill(verifiedGrant);
  // Keep device settings available, but don't let a new task or history
  // draft enter a workspace whose previous receipts are still locked.
  if(mobile&&computers.sealed()){
    top.id="pendingRoster";top.textContent=emptyRosterLabel(true);
    // Resume this same drawer. Opening it again would cancel an incoming notice.
    const verified=await new Promise(resolve=>top.addEventListener("verified",resolve,{once:true}));
    if(!inDialog(top))return;
    top.removeAttribute("id");
    // The list already verified the grant before releasing this draft.
    if(verified.detail)return fill(verified.detail);
  }
  // A foreground or reconnect check already read the current grant. Only
  // the still-visible placeholder may consume it, even if the old read hangs.
  if(mobile){
    top.classList.add("connectionPath");
    if(online&&!isConnecting()){
      panel.preview();
      // A fresh drawer can already show the current task from the last
      // authorized index. Anchor that row before the first paint. A scroll
      // during verification replaces this anchor through rememberPreview.
      if(!visit&&!focusSearch){
        visit=drawerVisit;
        visit.anchor=revealDrawerSelection;
      }
      restoreDrawer(visit,search,true);
    }
    top.addEventListener("connectionchange",e=>{
      if(e.detail&&inDialog(top))fill(e.detail);
    });
  }
  return fill();
}
async function fillDrawer({top,tools,offline,panel,visit,local,search},grant){
  try{
    const data=local?null:await (grant||readScope());
    if(!inDialog(top)||drawer)return;
    rememberPreview(visit);
    top.classList.remove("connectionPath","drawerHint","navScopeRetry");
    const body=$("dialogBody");
    body.querySelector(".readRetry")?.remove();
    if(!local&&!data.workspace)panel=null;
    if(!panel&&body.contains(document.activeElement))$("dialogTitle").focus({preventScroll:true});
    if(visit!==drawerVisit)visit=null;
    const count=el("p"),list=el("div",null,"liveTasks");
    const position=!mobile&&railFilter.position;
    drawer={count,list,panel,local,restoring:panel&&visit};
    const files=button("",mobile?"quiet drawerFiles":"sideButton drawerFiles",()=>{
      if(computerFiles())fileBrowser({back:drawerBack(".drawerFiles")});
      else browse();
    });
    files.id="drawerFiles";
    files.append(icon("folder"));
    if(mobile)$("close").before(files);
    else files.append(el("span"));
    // Keep keyboard focus in the drawer without raising the soft keyboard.
    function hideAction(action,hidden){
      if(hidden&&document.activeElement===action)$("close").focus({preventScroll:true});
      action.hidden=hidden;
    }
    drawer.syncAccess=()=>{
      const locations=computerFiles();
      const label=locations?"电脑文件":"浏览项目文件";
      hideAction(files,local||!locations&&(!projectFiles()||!mobile&&!!current));
      if(mobile){
        files.title=label;
        files.setAttribute("aria-label",label);
      }else files.lastChild.textContent=label;
    };
    drawer.syncAccess();
    if(!panel){
      renderList();
      top.textContent="仅限已配对的任务。需要更多项目时请在电脑端重新配对。";
      body.replaceChildren(top,offline,count,list);
      if(!mobile)top.after(files);
      restoreDrawer(visit,search);
      return;
    }
    tools.hidden=false;
    const create=button("新建任务","primary",()=>taskDialog());
    const syncFiles=drawer.syncAccess;
    top.textContent=local?(computers.sealed()?"连接中断，正在核实权限。":"暂时连不上电脑，当前只读。"):
      data.machine?"":data.project;
    top.hidden=!top.textContent;
    if(local){
      top.classList.add("drawerHint","localNotice");
      top.append(button("重试","quiet readRetry",()=>refresh({verifyScope:true})));
    }
    const scope=el("div",null,"taskScope");
    if(mobile){
      panel.inlineProject(tools);
      create.prepend(icon("plus"));
    }else scope.append(panel.filters);
    tools.append(create);
    scope.append(count);
    if(!mobile)top.after(files);
    offline.after(scope,list);
    drawer.syncAccess=()=>{
      hideAction(create,local||!catalog?.write);
      syncFiles();
    };
    drawer.syncAccess();
    const ready=panel.start(()=>{
      if(drawer?.panel!==panel)return;
      const selector=openingFocus?.top===top&&openingFocus.selector;
      openingFocus=null;
      if(visit){
        if(drawer.restoring)restoreDrawer(visit,search);
        drawer.restoring=null;
      }
      if(selector)return restoreTaskControl(body,$("dialogTitle"),selector,mobile&&!!visit);
      if(!visit&&!body.scrollTop){
        const active=document.activeElement;
        const sticky=active===search&&getComputedStyle(search.parentElement).position==="sticky";
        if(position&&(!body.contains(active)||sticky))restoreRail(body,position);
        else if(!body.contains(active))revealDrawerSelection();
      }
    });
    if(mobile&&!local)restoreDrawer(visit,search,true);
    return ready;
  }catch(err){
    if(!inDialog(top)||drawer)return;
    top.classList.remove("drawerHint");
    if(!connectionInterrupted(err)){
      if(!["DENIED","STALE_GRANT"].includes(err.message))top.classList.remove("connectionPath");
      panel.preview(false);
    }else if(mobile)top.classList.add("navScopeRetry");
    top.textContent=failure(err);
    const retry=button("重试","quiet readRetry",()=>workspaceMenu(false,null,drawerVisit));
    top.after(retry);
    if(!mobile&&connectionInterrupted(err)){
      retry.id="retryDrawer";
      retry.addEventListener("reconnect",()=>{
        if(!inDialog(top)||drawer)return;
        if(document.activeElement===retry)$("dialogTitle").focus({preventScroll:true});
        retry.remove();
        fillDrawer({top,tools,offline,panel,visit,local});
      },{once:true});
    }
  }
}
// A live binding wins over its log, but they share an explicit pin within
// the same project. A missing reference cannot link two different sessions.
let rosterRead=0;
const pinBinding=row=>json([row.project,row.engine,row.thread_ref||null,row.thread_ref?null:row.session]);
function applyRosterPins(list,pins,binding=pinBinding){
  let changed=false;
  for(const row of list){
    const value=pins.get(binding(row));
    if(typeof value!=="boolean"||row.pinned===value)continue;
    row.pinned=value;changed=true;
  }
  return changed;
}
function syncRosterPins(items,read){
  if(read<rosterRead||read<appliedActivity)return;
  const pins=new Map();
  for(const row of items){
    if(typeof row.pinned!=="boolean")continue;
    const key=pinBinding(row);
    pins.set(key,row.pinned);
    // Only overlay a read already in flight. Later lists can unpin again.
    if(refreshing?.read<read)(refreshing.pins??=new Map()).set(key,row.pinned);
  }
  if(applyRosterPins(roster,pins)){
    lastList="";pickers.check();renderList();
  }
}
function selectedHistoryPin(pinned,read=0){
  if(current?.state!=="history")return;
  // An open log can have a newer pin on its matching live binding.
  if(read<rosterRead){
    const key=pinBinding(current),live=roster.find(r=>pinBinding(r)===key);
    if(typeof live?.pinned==="boolean")pinned=live.pinned;
  }
  if(typeof pinned!=="boolean")return;
  // A confirmed unpin can move the selected log beyond the first page.
  if(read>=rosterRead)syncRosterPins([{...current,pinned}],read);
  current.pinned=pinned;
  recovered("pin:"+pinned);
  pickers.check();
}
// A recent, unfiltered page starts with all pins unless the pins themselves
// fill the page. An unpinned old conversation can fall outside this page.
function recentPins(page,read){
  const values=new Map(page.items.map(row=>[row.session,row.pinned]));
  const complete=page.next===null||page.items.some(row=>row.pinned===false);
  const value=session=>values.has(session)?values.get(session):complete?false:undefined;
  return {read,value,pinned:page.items.filter(row=>row.pinned)};
}
const aliasVersions=new WeakMap();
// /history can cover a still-mounted rail. Both consume the same activity
// poll, but each owns its filters and cursor. Dismissed dialogs retain DOM.
function historyPanels(){
  const dialog=$("modal").open&&$("dialogBody").querySelector(".historyPanel");
  return [sidebar,dialog?.panel].filter(Boolean);
}
async function reloadTaskLists(){
  const panels=historyPanels();
  // A fresh recent page already feeds the desktop activity index. Avoid
  // scheduling the same read again from the simultaneous roster refresh.
  if(panels.some(panel=>{
    const {query,project,sort}=panel.filter();
    return !query.trim()&&!project&&sort==="recent";
  }))nextActivity=Date.now()+activityInterval;
  await Promise.all([refresh(),...panels.map(panel=>panel.load())]);
}
// Measure before either section changes. The visible history panel paints
// both lists with one set of title markers and one reading anchor.
function redrawTaskLists(){
  let painted=false;
  for(const panel of historyPanels())if(panel.redraw(true))painted=true;
  if(!painted)renderList();
}
// One account index for the rail, drawer and /history. Server sorts before pagination.
function historyPanel(search,filtersState,initial=filtersState,local=false){
  const compact=!!search, root=el("section",null,"historyPanel"),filters=el("div",null,"historyFilters");
  const q=search||el("input"),project=el("select"),sort=el("select"),list=el("div",null,"results");
  const count=el("span","…"),caption=el("div","历史会话","caption");
  caption.append(count);
  if(!compact){
    q.type="search";q.placeholder="搜索会话或项目";q.maxLength=256;
    q.setAttribute("aria-label","搜索会话或项目");root.append(q);
  }
  project.id=compact?"sideProject":"projectFilter";sort.id=compact?"sideOrder":"historyOrder";
  project.setAttribute("aria-label","按项目筛选");sort.setAttribute("aria-label","会话排序");
  project.add(new Option("所有项目",""));
  for(const [value,name] of [["recent","最近更新"],["oldest","最早更新"],["title","标题"],["project","项目"]])sort.add(new Option(name,value));
  if(initial){
    q.value=initial.query;
    if(initial.project){
      const selected=new Option(initial.projectName||projectOptionLabel(initial.project),initial.project,true,true);
      selected.title=initial.project;
      project.add(selected);
    }
    sort.value=initial.sort;
  }
  // Project applies to the entire list. Only history follows the chosen sort.
  const projectPicker=pickers.field(project);
  filters.append(projectPicker.node);
  caption.classList.add("historyFilters");caption.append(pickers.field(sort).node);
  root.append(filters,caption,list);
  let acpStatus;
  let seq=0,timer,rows=[],next=null,activeRows=[],total,loading=false,loadError="",firstRead=0;
  let projects=[],projectList="",labels=new Map(),pinPoll,groupBy=sort.value,namesRevision,itemsRevision;
  const pane=compact?$("sessionPane"):$("dialogBody");
  const folder=path=>labels.get(path)||folderName(path);
  const atTop=()=>!local&&(compact||drawer?.panel?.root===root);
  const mounted=()=>compact?root.isConnected:inDialog(root);
  // Pending is a preview of the last published result. Keep matching rows
  // under the pointer, never insert a new binding ahead of an unknown pin.
  let pendingKeys,afterFirstPage,retry,filterSource,opening=false,previewAllowed=false;
  // A partial restore has no painted rows. Its retry must still reach the
  // saved position before a foreground poll can consume that position.
  const pageDepth=()=>retry?.depth||rows.length;
  let initialDepth=initial?.depth??filtersState?.depth??0,requestedDepth=0;
  if(!compact)caption.hidden=filters.hidden=true;
  function start(restore){
    root.panel=panel;
    opening=true;afterFirstPage=restore;
    pendingKeys=new Set();
    if(!local&&mobile&&drawer?.panel===panel)preview();
    return load(0,initialDepth);
  }
  // A history page keeps its previous rows under the pointer while a new
  // index read is in flight. Live roster bindings are already authoritative
  // from the host and must stay visible during that transition. Applying the
  // pending page gate to them can hide the entire roster when the selected
  // history row has a different thread key.
  const visible=row=>(!pendingKeys||row.state!=="history"||row.desktop_running||pendingKeys.has(threadKey(row)))&&matches(row);
  function matches(row,aliases=true){
    if(local)aliases=false;
    if(project.value&&project.value!==row.project)return false;
    const term=q.value.trim().toLowerCase();
    if(!term)return true;
    const log=aliases?namesByThread.get(threadKey(row)):null;
    const ids=row.local?[row.session,...(row.searchIds||[])]:[row.session,log?.session];
    if(term.startsWith("#")&&term.length>=9){
      const id=term.slice(1);
      if(ids.some(s=>s&&(s.startsWith(id)||s.startsWith(id,s.lastIndexOf("-")+1))))return true;
    }
    // A moved log remains searchable by its separate archive title. Within
    // one Codex project, an explicit live title supersedes the cached name.
    const stale=row.engine==="codex"&&log&&namesRevision!=null&&aliasVersions.get(log)!==namesRevision;
    const alias=stale||row.engine==="codex"&&log?.project===row.project?null:log?.title;
    if([row.engine,names[row.engine],...ids,aliases&&!stale?taskTitle(row):row.title,alias,row.project]
      .some(s=>s?.toLowerCase().includes(term)))return true;
    const live=aliases&&row.desktop_running&&connected(row);
    return idleTask(live)&&live.project===row.project&&matches(live,false);
  }
  function changedPins(items,previous){
    if(!pinPoll)return false;
    const loaded=new Set();
    for(const row of items){
      const pinned=pinPoll.value(row.session);
      if(typeof pinned==="boolean"&&pinned!==!!row.pinned)return true;
      loaded.add(row.session);
    }
    // A new pin may be beyond the loaded pages. A log must match the host
    // query itself, not a title or session alias from a different binding.
    return (!items.length||items.some(row=>!row.pinned))&&
      pinPoll.pinned.some(row=>!loaded.has(row.session)&&!previous?.value(row.session)&&matches(row,false));
  }
  function pins(){
    if(!atTop())return [];
    return rows.filter(r=>r.pinned&&matches(r)).map(historyRow);
  }
  function observed(){
    if(!atTop())return [];
    const tasks=activeRows.map(historyRow).filter(r=>r.desktop_running&&matches(r));
    // A task-ID search cannot return its log from the host. Keep the
    // running reader while this exact log is still confirmed active.
    if(q.value.trim())for(const live of roster){
      if(!idleTask(live)||!matches(live,false))continue;
      const log=namesByThread.get(threadKey(live));
      if(!log||log.project!==live.project||desktopRefs.get(live.thread_ref)!==log.session)continue;
      if(historyRow(log).desktop_running&&!tasks.some(r=>r.session===log.session))tasks.push(log);
    }
    if(!tasks.length||!roster.length)return tasks;
    // An external running log wins over an idle managed binding. Its
    // activity can still predate the binding's last confirmed pin.
    const pins=new Map(roster.map(r=>[pinBinding(r),r.pinned]));
    return tasks.map(row=>{
      const pinned=pins.get(pinBinding(row));
      return typeof pinned==="boolean"&&row.pinned!==pinned?{...row,pinned}:row;
    });
  }
  let supplemental,localSelection;
  const highlight=()=>{
    // A selected task beyond this page is temporary. Retire its row and
    // disambiguation labels together when the user selects another task.
    const id=current?.session||pages.local?.row.session;
    if(supplemental&&supplemental!==id)return drawRows();
    const previous=list.querySelector(".log.selected");
    const next=id&&list.querySelector('.log[data-session="'+CSS.escape(id)+'"]');
    if(previous&&previous!==next)highlightTask(previous,false);
    if(next)highlightTask(next,true);
  };
  function group(row,binding,order){
    if(order==="project")return binding.project;
    if(order==="title")return "";
    // History pages follow the indexed date even when the terminal has moved.
    const now=new Date(),then=clockInstant(row.updated);
    if(!Number.isFinite(then.valueOf()))return "";
    const days=(Date.UTC(now.getFullYear(),now.getMonth(),now.getDate())-Date.UTC(then.getFullYear(),then.getMonth(),then.getDate()))/86400000;
    return days<=0?"今天":days===1?"昨天":days<7?"过去 7 天":days<30?"过去 30 天":then.getFullYear()+" 年 "+(then.getMonth()+1)+" 月";
  }
  // Keep the same group labels and row positions while the host confirms
  // the directory. A supplementary current row sits above the groups.
  function headingsFor(nodes,order,folder){
    const headings=list.querySelectorAll(".period");
    let previous="",period=0;
    return (row,r)=>{
      const label=group(row,r,order);
      if(label&&label!==previous){
        const heading=headings[period++]||el("div",null,"period");
        const path=order==="project"?label:"";
        syncPlainText(heading,path?folder(path):label);
        if(heading.title!==path)heading.title=path;
        nodes.push(heading);
      }
      previous=label;
    };
  }
  function rememberLogs(items,revision){
    // Recent activity can advance a reply while search or paging keeps
    // older rows on screen. Redrawing those rows must not undo the update.
    for(const row of items){
      if(!row.thread_ref)continue;
      const key=threadKey(row),prior=namesByThread.get(key);
      if(prior&&(prior.updated>row.updated||
        prior.updated===row.updated&&prior.reply_at>(row.reply_at||0)))continue;
      namesByThread.set(key,row);
      if(revision!=null)aliasVersions.set(row,revision);
    }
  }
  // The selected project belongs to the live binding. Its archived alias
  // can still be indexed under the original directory. Check one search page
  // across authorized projects without importing pins, activity or controls.
  let aliasRead=0,moreAliases;
  async function movedAliases(offset=0){
    const query=q.value.trim(),revision=namesRevision,view=observationRevision,read=++aliasRead;
    if(!query||!project.value||revision==null)return;
    const pending=row=>{
      if(row.engine!=="codex"||row.project!==project.value||!row.thread_ref||matches(row,false))return false;
      const log=namesByThread.get(threadKey(row));
      return !log||log.project!==row.project&&aliasVersions.get(log)!==revision;
    };
    if(!roster.some(pending))return;
    let page;
    try{page=await rpc("library",{query,offset});}
    catch{return;}
    if(read!==aliasRead||!mounted()||view!==observationRevision||
      page.names_revision!==revision||namesRevision!==revision)return;
    const keys=new Set(roster.filter(pending).map(threadKey));
    rememberLogs(page.items.filter(r=>keys.has(threadKey(r))&&!r.subagent),revision);
    const next=page.next;
    moreAliases=next>offset&&roster.some(pending)?
      pageButton("继续按历史名称查找",()=>movedAliases(next),true):null;
    paint(true);
  }
  // Move the existing project picker so filter state survives redraws.
  let projectLabel;
  function inlineProject(tools){
    projectLabel=el("span",null,"projectLabel");
    projectLabel.setAttribute("aria-hidden","true");
    projectPicker.trigger.querySelector("svg").replaceWith(icon("filter"));
    tools.append(filters,projectLabel);
    // The drawer already verified the scope. Let the reader clear a
    // restored project even if the first index page is still in flight.
    filters.hidden=!project.value;
    syncProjectLabel();
  }
  function syncProjectLabel(){
    if(!projectLabel)return;
    const name=project.value?project.selectedOptions[0].label:"";
    if(projectLabel.textContent===name)return;
    projectLabel.textContent=name;
    q.placeholder=name?"搜索会话":q.getAttribute("aria-label");
  }
  let markers=new Map();
  // The host promotes active logs from the entire filtered result. Only
  // the same response can prove how many of them are in the unread tail.
  let tailActivity=[];
  function pagination(page){
    next=page.next;total=page.total;
    tailActivity=[];
    if(next==null||page.mixed||!page.desktop_tasks?.length)return;
    const loaded=new Set(rows.map(r=>r.session));
    tailActivity=page.desktop_tasks.filter(r=>!loaded.has(r.session)).map(threadKey);
  }
  function drawRows(){
    if(opening){
      if(!list.firstChild)list.append(el("p","正在读取任务…","drawerHint"));
      return;
    }
    const nodes=[],live=bindings(local?[]:roster);
    const paths=[...new Set([...projects,...(local?[]:roster.map(r=>r.project).filter(Boolean)),...(project.value?[project.value]:[])])].sort();
    if(projectList!==json(paths)){
      projectList=json(paths);labels=projectLabels(paths);
      const value=project.value;
      project.replaceChildren(new Option("所有项目",""),...paths.map(path=>{
        const option=new Option(projectOptionLabel(folder(path)),path);
        option.title=path;
        return option;
      }));
      project.value=paths.includes(value)?value:"";
      projectPicker.sync();
    }
    if(project.title!==project.value)project.title=project.value;
    syncProjectLabel();
    if(compact){header();}
    const leading=atTop()?topTasks({observed,matches:visible,pins}):[];
    const promoted=new Set(leading.map(threadKey));
    const ahead=next==null?0:tailActivity.filter(key=>promoted.has(key)).length;
    // Opening an old search result can put the current task beyond page one.
    // Show it once while an unfiltered task list has not reached its row.
    const selected=current?.session||pages.local?.row.session;
    let extra=localSelection?.session===selected?localSelection:null;
    if(!local&&next!=null&&!q.value.trim()&&!project.value&&sort.value==="recent"&&
      current?.state==="history"&&snapshot&&!snapshot.readFailed){
      const key=threadKey(current);
      if(!promoted.has(key)&&!rows.some(row=>threadKey(row)===key))extra=current;
    }
    supplemental=extra?.session;
    const prefix=extra?[extra]:[],entries=[];
    let shown=total-ahead;
    // The live title can precede the Codex search index. A history search
    // may supplement a finished page only with the actual live binding.
    const renamed=(binding,log)=>binding?.engine==="codex"&&binding.title&&log&&
      log.project===binding.project&&!log.desktop_running&&!log.archived&&binding.title!==log.title;
    if(!atTop()&&q.value.trim()&&!loading&&!loadError&&next==null){
      const found=new Set(rows.map(threadKey));
      for(const [key,binding] of live){
        const alias=namesByThread.get(key);
        if(found.has(key)||!alias||!matches(binding))continue;
        if(alias.project===binding.project&&!renamed(binding,alias))continue;
        prefix.push(binding);shown++;
      }
    }
    for(const row of rows){
      const key=threadKey(row),binding=live.get(key);
      if(promoted.has(key)){shown--;continue;}
      const moved=binding&&binding.project!==row.project;
      if(moved&&(atTop()||!matches(binding))){shown--;continue;}
      // During a confirmed rename the Codex index may still match the
      // old title. Do not expose it as a second, read-only way in.
      const newer=renamed(binding,row);
      if(newer&&!matches(binding)){shown--;continue;}
      // Search and /history should open the same controllable turn as
      // the rail, even when a read-only log is also updating.
      const liveTurn=binding&&(binding.pending_count||executing(binding));
      const r=terminal(binding)||liveTurn||moved||newer?binding:historyRow(row);
      entries.push({r,binding,row});
    }
    markers=taskMarkers([...leading,...prefix,...entries.map(({r})=>r)]);
    const taskEntry=taskEntries(list,markers);
    for(const r of prefix)nodes.push(taskEntry(r,folder(r.project),r===extra?r:null));
    const addHeading=headingsFor(nodes,groupBy,folder);
    for(const {r,binding,row} of entries){
      addHeading(row,r);
      const source=binding&&priority(binding)>=priority(r)?binding:r;
      nodes.push(taskEntry(r,folder(r.project),r===binding?null:source));
    }
    if(previewAllowed&&!rows.length&&(retry?.preview||loading&&pendingKeys))nodes.push(...previewNodes(promoted));
    if(loadError)nodes.push(el("p",loadError),pageButton("重试",()=>{
      // The retry button will be removed. Keep a pending return anchored to
      // the title unless the reader deliberately focuses another control.
      if(afterFirstPage&&drawer?.panel?.root===root)$("dialogTitle").focus({preventScroll:true});
      // A denial discards the earlier rows, so its offset is no longer usable.
      if(retry.revoked)return load(0,requestedDepth,retry.keepTop);
      return load(retry.offset,retry.depth,retry.keepTop);
    }));
    else if(next!=null&&next+ahead+Number(local&&!!extra)<total){
      // Keep a pending press only while it still refers to the same page.
      const last=list.lastElementChild;
      const more=last?.pageOffset===next?last:pageButton("加载更多",()=>load(next),true);
      more.pageOffset=next;
      if(loading)more.setAttribute("aria-disabled","true");
      else more.removeAttribute("aria-disabled");
      nodes.push(more);
    }
    else if(moreAliases)nodes.push(moreAliases);
    // A filter can exclude every task. Keep it reachable to clear the selection.
    const filtered=q.value.trim()||project.value;
    filters.hidden=!loading&&!filtered&&!promoted.size&&!nodes.length&&total===0;
    if(!loading)caption.hidden=!nodes.length;
    if(!nodes.length&&!promoted.size)nodes.push(loading?el("p","正在读取历史…","drawerHint"):
      acpStatus==="pending"?el("p","正在读取 Antigravity 历史…","drawerHint"):
      acpStatus==="retrying"?el("p","Antigravity 历史暂时无法读取，将自动重试。","drawerHint"):
      el("p",filtered?"没有匹配的会话":catalog?.write===false?"尚无会话，请先在电脑上新建任务。":"尚无历史会话"));
    replaceTaskRows(list,nodes);highlight();
    if(total!=null)syncPlainText(count,String(shown));
  }
  function syncActivity(page){
    // The last page carries activity for the entire query, including rows
    // retained from a previous page.
    if(!page.desktop_active)return;
    const latest=new Set(page.desktop_active);
    for(const row of rows)row.desktop_running=latest.has(row.session);
  }
  function paint(keepTop){
    // The index can arrive before the very first list, including on a
    // computer switch. Don't show history where a live pin may still land.
    if(!local&&opening&&isConnecting())return;
    if(drawer?.panel===panel)rememberPreview(drawer.restoring);
    // Moving a row between lists can briefly shrink a scrolled pane.
    // Focused rows have their own position restoration in replaceTaskRows.
    const focused=pane.contains(document.activeElement)&&document.activeElement.matches(".entry,.more");
    const top=keepTop&&!focused&&pane.scrollTop;
    // A focused pin may be demoted. Measure before history grows above the
    // reader, even though the live list restores its focus after drawRows.
    const liveFocus=focused&&!list.contains(document.activeElement)&&pane.scrollTop;
    // Passive refreshes can add live rows above a visible paging button.
    // Never follow an actual page extension down to its new bottom.
    const paging=top>0&&top+pane.clientHeight>=pane.scrollHeight-1&&list.lastElementChild;
    const anchor=liveFocus||top>0&&top+pane.clientHeight<pane.scrollHeight-1?
      readingAnchor(pane.querySelectorAll(".entry"),pane,true):null;
    const filtering=pendingKeys&&(filters.contains(document.activeElement)||document.activeElement===sort);
    if(!loading){pendingKeys=null;opening=false;}
    if(!local&&!loading&&!loadError&&drawer?.panel===panel)historyCache.releaseDrawer();
    drawRows();if(atTop())renderList(liveFocus?anchor:null);
    if(paging?.pageOffset!=null&&paging===list.lastElementChild)pane.scrollTop=pane.scrollHeight;
    else if(top){pane.scrollTop=top;anchor?.();}
    if(filtering)revealTaskControl(pane);
    // Restore on the winning paint, even if a poll superseded the original
    // request. A failed first read keeps this position for an explicit retry.
    // Reaching Retry on a desktop error page can scroll it again. Only
    // an actual preview owns a reading position between failed attempts.
    if(!loading&&retry?.preview&&drawer?.panel===panel&&drawer.restoring){
      if(previewAllowed)restoreDrawer(drawer.restoring,q,true);
      else delete drawer.restoring.previewTop;
    }
    if(afterFirstPage&&!loading&&!loadError){
      const restore=afterFirstPage;afterFirstPage=null;
      restore();
    }
    return atTop();
  }
  // Refresh an unfinished visit at its saved depth. A new filter starts
  // on page one. Neither can rely on the unfiltered activity poll.
  const pendingIndex=()=>pendingKeys||afterFirstPage&&loading;
  function resume(grantChanged=false){
    if(pendingIndex())load(0,afterFirstPage?initialDepth:0);
    else if(grantChanged&&(loading||retry?.revoked))load(0,requestedDepth,true);
    else if(isConnecting())load();
  }
  function localRows(items){
    const orderBy=sort.value;
    const compare=(a,b)=>a<b?-1:a>b?1:0;
    const time=r=>clockInstant(r.updated).valueOf()||0;
    return items.filter(row=>matches(row,false)).sort((a,b)=>{
      const recent=time(b)-time(a);
      const order=orderBy==="oldest"?-recent:orderBy==="project"?compare(a.project,b.project):
        orderBy==="title"?compare(taskTitle(a),taskTitle(b)):recent;
      return Number(!!b.pinned)-Number(!!a.pinned)||order||recent||compare(a.session,b.session);
    });
  }
  // Match the live directory's unfiltered first page using only rows
  // present in this index. A session can outlive its saved copy.
  function savedWindow(items,depth){
    const end=Math.max(60,depth),id=current?.session||pages.local?.row.session;
    const extra=id&&items.length>end&&!q.value.trim()&&!project.value&&sort.value==="recent"?
      items.find((r,i)=>i>=end&&r.session===id):null;
    return {page:items.slice(0,end),extra,total:items.length};
  }
  // The previous directory is presentation only. Never seed the live
  // roster, pagination cursor or available operations from a cached row.
  function previewNodes(promoted){
    const source=localRows(historyCache.tasks(true)).filter(r=>!promoted?.has(threadKey(r)));
    const {page:items,extra}=savedWindow(source,initialDepth);
    if(extra)items.unshift(extra);
    // Rank only the display rows already selected for this preview. Do not
    // import a binding, controls or an extra page while rechecking the grant.
    const rank=new Map();
    if(!q.value.trim()&&!project.value&&sort.value==="recent"){
      const visible=new Map(items.map(r=>[r.session,r.project]));
      const leading=topTasks({
        matches:r=>visible.has(r.session)&&visible.get(r.session)===r.project,
        pins:()=>items.filter(r=>r.pinned),
        observed:()=>items.filter(r=>desktopStarts.has(r.session)).map(r=>({...r,state:"history",desktop_running:true}))
      });
      leading.forEach((r,i)=>rank.set(r.session,i));
      items.sort((a,b)=>(rank.get(a.session)??rank.size)-(rank.get(b.session)??rank.size));
    }
    const places=projectLabels([...new Set(items.map(r=>r.project).filter(Boolean))]);
    const entry=taskEntries(list,taskMarkers(items));
    const nodes=[],addHeading=headingsFor(nodes,sort.value,path=>places.get(path)||folderName(path));
    for(const r of items){
      if(r!==extra&&!rank.has(r.session))addHeading(r,r);
      const b=entry({...r,preview:true},places.get(r.project),r);
      highlightTask(b,r.session===(current?.session||pages.local?.row.session));
      nodes.push(b);
    }
    return nodes;
  }
  function preview(show=true){
    previewAllowed=show;
    const nodes=show?previewNodes():[];
    // The local sort already works. Keep its place above the first row
    // while the host checks the grant and reports the actual total.
    caption.hidden=!nodes.length;
    if(nodes.length)syncPlainText(count,"更新中…");
    replaceTaskRows(list,nodes);
  }
  function localPage(keepTop,depth=60){
    const items=historyCache.tasks();
    projects=[...new Set(items.map(r=>r.project).filter(Boolean))];
    groupBy=sort.value;
    ({page:rows,extra:localSelection,total}=savedWindow(localRows(items),depth));
    next=rows.length<total?rows.length:null;
    loading=false;paint(keepTop);
  }
  async function load(offset=0,depth=offset?0:pageDepth()||filtersState?.depth||0,keepTop=false){
    if(local)return localPage(keepTop,offset?offset+60:depth);
    if(!mounted()||document.hidden&&pendingIndex())return;
    clearTimeout(timer);
    const generation=++seq,read=++activityRead,revision=observationRevision,seen=historyTitleRead();
    const active=()=>seq===generation&&mounted()&&(!pendingIndex()||revision===observationRevision);
    const filter={project:project.value,query:q.value.trim(),sort:sort.value};
    const grant=mobile&&catalog?.grant_revision;
    if(!offset){++aliasRead;moreAliases=null;}
    // Clearing a search that never reached the host restores the full
    // visible range. A newer first-page poll cannot replace those pages.
    if(!offset&&filterSource&&!filter.query&&!filter.project&&filter.sort===groupBy)
      depth=Math.max(depth,filterSource.depth);
    // Rebuilding from scratch must include the page the reader asked for.
    requestedDepth=offset?offset+1:depth;
    firstRead=atTop()&&!offset&&depth<=60&&!filter.query&&!filter.project&&filter.sort==="recent"?read:0;
    loading=true;loadError="";
    if(!rows.length){
      // Removing Retry can clamp scrollTop in short windows. Only a
      // movement before this repaint came from the reader.
      const visit=retry?.preview&&drawer?.panel===panel&&drawer.restoring;
      if(visit)rememberPreview(visit);
      drawRows();
      if(visit)visit.previewTop=pane.scrollTop;
    }
    try{
      const previous=offset?{items:rows,next:offset,total,names_revision:namesRevision,items_revision:itemsRevision}:null;
      const page=await libraryRange(filter,active,depth,previous);
      if(!page||!active())return;
      if(mobile&&grant!==catalog?.grant_revision)return load(0,requestedDepth,true);
      // The rows can predate a poll that already observed a pin on another device.
      const tasks=page.desktop_tasks||page.items.filter(r=>r.desktop_running);
      if(pinPoll?.read>read&&(changedPins(page.items)||activityChanged(tasks,pinPoll)||
         pinPoll.names!==page.names_revision||pinPoll.itemsRevision!==page.items_revision))
        return load(0,page.items.length,true);
      firstRead=0;retry=null;filterSource=null;
      groupBy=filter.sort;
      // Rebuilding an overlapping page can change projects without changing total.
      projects=page.projects;
      const selected=page.items.find(row=>row.session===current?.session);
      // Existing pages retained by Load more are not fresh observations.
      const fetched=offset&&page.items[0]===rows[0]?page.items.slice(rows.length):page.items;
      syncRosterPins([...fetched,...(page.desktop_tasks||[])],read);
      if(selected&&read>=appliedActivity&&fetched.includes(selected))selectedHistoryPin(selected.pinned,read);
      rows=page.items;pagination(page);namesRevision=page.names_revision;
      acpStatus=page.antigravity_history;
      itemsRevision=page.mixed?null:page.items_revision;
      syncActivity(page);rememberLogs(rows,page.names_revision);rememberLogs(tasks,page.names_revision);
      if(filtersState&&(!mobile||!filter.query&&!filter.project&&filter.sort==="recent"))filtersState.depth=rows.length;
      const observed=trackDesktop(page,read,seen,!!filter.query||!!filter.project,fetched);
      activeRows=observed??tasks;
    }catch(err){
      if(!active())return;
      retry={offset,depth,keepTop};
      // A failed refresh says nothing about list membership. Keep the
      // matching rows, but never carry them past an authorization failure.
      if(connectionInterrupted(err))retry.preview=true;
      else{
        filterSource=null;
        const revoked=["DENIED","STALE_GRANT"].includes(err.message);
        if(pendingKeys||revoked)rows=[];
        if(revoked){previewAllowed=false;retry.revoked=true;}
        firstRead=0;
      }
      if(!rows.length)count.textContent="";
      loadError=failure(err);
    }
    loading=false;paint(keepTop);
    if(!loadError&&!offset)await movedAliases();
  }
  function reset(debounce,sorting=false){
    if(drawer?.panel?.root===root)drawer.restoring=null;
    // Sorting starts the history over, without scrolling past its control
    // to the unrelated live tasks above. Search and project affect both.
    if(!sorting)pane.scrollTop=0;
    if(filtersState&&!mobile)Object.assign(filtersState,{query:q.value,project:project.value,sort:sort.value,depth:0,position:sorting?filtersState.position:null});
    // A new online query starts on page one, including its read-only preview.
    // Clearing a local search can still reveal the full pre-outage list.
    if(!local)initialDepth=0;
    if(!root.panel){
      drawerVisit={cycle,top:0,filter:filter()};
      if(previewAllowed&&!isConnecting()&&!computers.sealed())preview();
      return;
    }
    ++seq;clearTimeout(timer);
    ++aliasRead;moreAliases=null;
    afterFirstPage=null;retry=null;
    if(local)return localPage(false,q.value.trim()||project.value?60:initialDepth);
    pendingKeys=new Set(Array.from((compact?pane:root).querySelectorAll(".entry[data-thread]"),b=>b.dataset.thread));
    // Include the visible selection from beyond page one in the same
    // provisional results. Activity updates must not mutate the open task.
    const extra=list.querySelector(".entry.selected")?.task;
    // While a query is delayed or offline, filter the last confirmed page
    // each time. Filtering the previous subset would make backspace lossy.
    if(!filterSource){
      const include=extra&&extra===current&&extra.state==="history"&&!rows.some(r=>r.session===extra.session);
      filterSource={depth:rows.length,rows:include?[{...extra},...rows]:rows};
    }
    rows=filterSource.rows.filter(r=>matches(r,false));
    next=null;total=null;loading=true;loadError="";firstRead=0;count.textContent="…";
    paint(false);
    if(opening&&previewAllowed)preview();
    // A new search starts on page one even when the original drawer was deep.
    // Deleting the query restores the full list immediately. Keep the
    // longer debounce on the phone, where a lookup can cross two networks.
    if(debounce&&q.value.trim())timer=setTimeout(()=>load(0,0),mobile?220:90);
    else load(0,0);
  }
  q.oninput=()=>reset(true);
  q.onkeydown=e=>{
    if(e.key!=="Escape"||consumedKey(e)||!q.value)return;
    e.preventDefault();q.value="";reset(false);
  };
  sort.onchange=()=>reset(false,true);
  project.onchange=()=>{syncProjectLabel();reset(false);};
  function activityChanged(items,poll){
    const prior=new Map(items.map(row=>[row.session,row]));
    return items.some(r=>!poll.active.has(r.session))||poll.tasks.some(row=>{
      if(!matches(row,false))return false;
      const before=prior.get(row.session);
      return !before||before.turn_started_at!==row.turn_started_at||before.updated!==row.updated||before.title!==row.title||before.project!==row.project;
    });
  }
  function activity(page,tasks,latestPins=recentPins(page,appliedActivity)){
    if(local)return;
    syncActivity(page);rememberLogs(page.items,page.names_revision);rememberLogs(tasks,page.names_revision);
    let redraw=!!activeRows.length||!!q.value.trim()&&roster.some(r=>idleTask(r)&&matches(r,false));
    const recent=sort.value==="recent";
    const active=new Set(page.desktop_active);
    // A newly observed task can finish before its log was ever in this
    // search. Refresh its history position once, as it leaves the live group.
    const finished=recent&&!loading&&activeRows.some(row=>!active.has(row.session)&&
      matches(row,false)&&!rows.some(item=>item.session===row.session));
    // The poll is unfiltered and recent-first. Keep the selected history
    // order while retaining native start times across all repaints.
    if(recent)activeRows=tasks;
    const previous=pinPoll;
    pinPoll={...latestPins,tasks,active,names:page.names_revision,itemsRevision:page.items_revision};
    // The activity query can replace only the same, unfiltered first page.
    // Retire a slower request so its failure cannot cover the newer rows.
    const restored=firstRead&&latestPins.read>firstRead;
    if(restored){++seq;firstRead=0;loading=false;redraw=true;}
    // A failed query may have the same index revision as the previous
    // results. A healthy poll can retry the query, never an extra page.
    else if(!loading&&retry?.preview&&!retry.offset)return load(0,retry.depth,true);
    // A CLI rename can change search membership and title order without
    // changing the rollout timestamp. Re-query retained or filtered pages.
    const titles=new Map(page.items.map(r=>[r.session,r.title]));
    const changed=!loading&&(finished||changedPins(rows,previous)||namesRevision!==page.names_revision||itemsRevision!==page.items_revision||
      page.names_revision==null&&!!q.value.trim()||
      rows.some(r=>titles.has(r.session)&&titles.get(r.session)!==r.title));
    if(!loading&&(retry?.depth>60||!recent&&activityChanged(activeRows,pinPoll)))return load(0,pageDepth(),true);
    if(!loading&&(restored||changed||!pane.scrollTop&&!root.contains(document.activeElement))&&
      !q.value.trim()&&!project.value&&sort.value==="recent"&&(restored||rows.length<=60)){
      redraw||=acpStatus!==page.antigravity_history||next!==page.next||total!==page.total||json(projects)!==json(page.projects)||json(rows)!==json(page.items);
      acpStatus=page.antigravity_history;
      groupBy="recent";retry=null;filterSource=null;namesRevision=page.names_revision;itemsRevision=page.items_revision;
      rows=page.items.slice();pagination(page);projects=page.projects;loadError="";
    }else if(changed)return load(0,pageDepth(),true);
    if(redraw||activeRows.length)paint(true);
  }
  // The first roster refresh also releases an index that finished first.
  function redraw(withRoster=false){
    if(local)return localPage(true,rows.length);
    if(opening&&!loading)return paint(false);
    if(withRoster&&!opening)return paint(true);
    drawRows();
  }
  const filter=()=>({query:q.value,project:project.value,projectName:projectLabel?.textContent,
    sort:sort.value,depth:pendingKeys?0:pageDepth()});
  const panel={root,filters,inlineProject,search:q,start,load,resume,highlight,redraw,activity,observed,matches:visible,pins,folder,filter,preview,
    marker:session=>markers.get(session),project:()=>project.value,projects:()=>local?[]:projects};
  return panel;
}
// Observe a selected Desktop log without attaching to its engine. A metadata
// cursor avoids downloading the visible window until the source changes.
const activityInterval=16000;
let nextActivity=0,observing,activityRead=0,appliedActivity=0;
let historyRevision=0;
function historyReadGuard(){
  const id=version,revision=observationRevision,connection=historyRevision;
  const generation=cycle,client=agentClient;
  return ()=>id!==version||revision!==observationRevision||connection!==historyRevision||
    generation!==cycle||client!==agentClient;
}
// The desktop ships with its host. On a compatible phone, short rows
// retain the full offline page while dense pages get an extra byte budget.
function logWindow(row){
  if(!["codex","claude"].includes(row.engine)||mobile&&!catalog?.history_window)return {};
  return {tail_messages:mobile?96:16};
}
function readingPage(row,before){
  const size=row.state==="history"?logWindow(row):{};
  return rpc("transcript",{session:row.session,before,...size},viewSignal());
}
// A confirmed scope change can overtake a first read or a manual retry.
// Re-read only while still viewing that task. Never retry a write here.
async function readTranscript(row,stale,firstPage){
  for(;;){
    const permission=watchScopeRevision;
    try{
      const pending=firstPage;
      firstPage=null;
      const page=await (pending||readingPage(row));
      if(permission===watchScopeRevision||stale())return page;
    }catch(err){
      if(permission===watchScopeRevision||stale())throw err;
    }
  }
}
// The account index may lag a completed watch by one cache interval. Use the
// newer observation for both the promoted row and its ordinary history entry.
let rechecked=null,checkingWriter=null;
// Keep late refusals separate from the source draft's own send receipt.
const branching=new Set(),branchErrors=new Map();
function writerBusy(row,page){
  if(!["codex","antigravity"].includes(row?.engine)||!page||mobile&&!catalog?.write)return false;
  if(row.state!=="history")return row.readonly_reason==="WRITER_BUSY";
  const live=connected(row);
  // A shared interactive writer is the preferred route, even though it owns a lock.
  if(live&&(terminal(live)||live.state==="active"||row.engine==="antigravity"&&live.managed))return false;
  return !!page.writer_busy||live?.readonly_reason==="WRITER_BUSY";
}
function markOccupied(r,guard){
  // A writer may release immediately. The failed send still needs a receipt
  // after the retry/branch panel disappears. Never replay it automatically.
  r.failed=true;r.rejection="WRITER_BUSY";r.message=resumeFailure(r.rejection);
  if(guard!==version)return;
  if(current.state==="history"){
    snapshot.writer_busy=true;
    delete snapshot.observation; // Force a fresh probe even if the file did not change.
  }else current.readonly_reason="WRITER_BUSY";
}
function canBranch(row){
  return !!catalog?.workspace&&catalog.write&&!!snapshot&&!snapshot.resume_error&&
    (row.can_fork||row.actions.includes("fork"))&&(!mobile||catalog.machine||row.same_project||row.state!=="history");
}
$("retryWriter").onclick=async()=>{
  const id=version,row=current,stale=historyReadGuard();
  if(!row||checkingWriter===id||busy.has(row.session))return;
  // A manual check supersedes the older scheduled poll.
  observing=null;checkingWriter=id;controls();
  let observed;
  try{
    // Only the regular roster path can restore connectivity and grants.
    if(!await refresh({writerCheck:true})||stale())return;
    if(row.state==="history"){
      observed=snapshot;
      const page=await readTranscript(row,stale);
      if(stale()||!online||snapshot!==observed)return;
      publishHistory(row,page);
    }
    rechecked=id;
  }catch(err){
    if(stale()||!online||snapshot!==observed)return;
    failedWatch(err);
    if(mobile&&err.message==="DENIED")await recheckGrant();
  }finally{
    if(!stale()){
      const focus=document.activeElement===$("retryWriter");
      checkingWriter=null;controls();
      if(focus&&$("writerNotice").hidden&&!document.hidden)
        ($("text").disabled?$("scroll"):$("text")).focus({preventScroll:true});
    }
  }
};
function branchBlocked(row){
  const last=attempts.get(row.session);
  return busy.has(row.session)||checkingWriter===version||last?.check&&!last.fork;
}
// A later message replaces the footer receipt, not the unresolved fork.
function pendingBranch(row){
  return [...unconfirmed].find(r=>r.fork&&r.check&&(r.session===row.session||r.thread===threadKey(row)));
}
async function branchChat(confirmed){
  const row=current,id=version,generation=cycle;
  if(!sessionReady()||!canBranch(row)||branchBlocked(row))return;
  const prior=pendingBranch(row);
  if(prior&&prior!==confirmed){
    const report=el("div");
    const again=confirmation("仍要新建分支","border danger wide",()=>{
      if(prior.checking)return;
      if(id!==version||!canBranch(current))throw Error("STALE_BINDING");
      if(!sessionReady()||branchBlocked(current))throw Error(online?"BUSY":"OFFLINE");
      dismiss();
      if(prior.check)return branchChat(prior);
    });
    const warning=el("p","上次操作可能已创建分支。请先查询状态，避免重复创建。");
    sessionModal("核对分支",warning,report,again);
    showReceipt(report,prior,()=>{warning.remove();again.remove();},again);
    return;
  }
  const session=row.session,grant=catalog?.grant_revision,revision=writeRevision;
  const focusDraft=!mobile&&!lastSurfaceTap?.touch;
  busy.add(session);branching.add(session);controls();
  try{
    const child=await command("create",{fork:session,harness:row.engine,project:row.project,model:"",effort:""},
      r=>{
        if(generation!==cycle)return;
        r.fork=true;setAttempt(session,r);rememberAction(row,"新建分支",r);
      });
    if(!child)return;
    if(child.state==="rejected")throw Error(child.detail||"STALE_BINDING");
    if(id!==version)return;
    // A fork carries only an editable local draft.
    saveEditorDraft(child.session,$("text").value);
    select(child,{forked:true});
    focusNewDraft(focusDraft,$("forkWriter"),$("commands"));
    resize();
  }catch(err){
    if(generation!==cycle||grant!==catalog?.grant_revision||revision!==writeRevision)return;
    const message="未创建分支，"+(err.message==="WRITER_BUSY"?"其他应用仍占用此对话。":failure(err));
    if(current?.session===session)banner(message);
    else{
      branchErrors.set(session,message);
      if(branchErrors.size>16)branchErrors.delete(branchErrors.keys().next().value);
    }
  }finally{
    if(generation===cycle){busy.delete(session);branching.delete(session);controls();refresh();}
  }
}
$("forkWriter").onclick=()=>branchChat();
const desktopEnds=new Map(),desktopRefs=new Map(),desktopStarts=new Map();
const desktopBusy=row=>(row?.state==="history"||idleTask(row))&&desktopRefs.has(row.thread_ref);
function clearActivity(row){
  desktopStarts.delete(row.session);
  if(desktopRefs.get(row.thread_ref)===row.session)desktopRefs.delete(row.thread_ref);
}
// Capture the value, since an open log can be renamed in place by a watch.
function historyTitleRead(){
  if(current?.state==="history"&&current.engine==="codex")
    return {row:current,title:current.title,stale:historyReadGuard()};
}
function trackDesktop(page,read,seen,filtered=false,fetched=page.items){
  // The running section can show authorized logs outside the history page.
  // Include their titles without counting them toward index completeness.
  const directory=page.desktop_tasks?.length?fetched.concat(page.desktop_tasks):fetched;
  // A delayed history page still supplies the requested rows, but a newer
  // activity check may already have changed which threads are writable.
  if(read<appliedActivity){
    // A newer activity poll need not include these visible search results.
    if(mobile)historyCache.titles(directory,null,{visibleOnly:true});
    for(const row of page.items)row.desktop_running=desktopRefs.has(row.thread_ref);
    return;
  }
  appliedActivity=read;
  // Collect the completed directory on an existing foreground heartbeat.
  // Do not leave a pending first page on the normal 16-second activity cycle.
  if(page.antigravity_history==="pending")nextActivity=Date.now()+1500;
  else if(["stale","retrying"].includes(page.antigravity_history))nextActivity=Date.now()+5000;
  taskReplies.observe(page.items);
  // Even a filtered index can report a finished turn in the open log.
  // Do not infer freshness from the unread flag or another binding of this thread.
  if(current?.state==="history"){
    const log=fetched.find(item=>item.session===current.session);
    if(log)current.reply_at=log.reply_at;
    if(seen?.row===current&&!seen.stale()){
      // A running log can appear twice, or only in desktop_tasks.
      const copies=directory.filter(item=>sameCodexLog(item,current));
      const title=copies.find(item=>item.title)?.title;
      if(title){
        if((!current.title||current.title===seen.title)&&title!==current.title){
          current.title=title;
          if(snapshot?.name)snapshot.name=title;
          // Restoring the previous title can also restore its old cursor.
          // Re-read once without invalidating the draft's write proof.
          if(historyContent)historyContent.recheckTitle=true;
          header();
        }
        for(const copy of copies)copy.title=current.title;
      }
    }
  }
  if(mobile){
    // An older index must not undo a pin already confirmed by the live list.
    const pins=read<rosterRead?new Map(roster.map(r=>[pinBinding(r),r.pinned])):null;
    const complete=!filtered&&!page.mixed&&page.next==null&&page.total===fetched.length;
    const partialAcp=["pending","retrying","stale"].includes(page.antigravity_history);
    historyCache.titles(directory,complete?"history":null,{pins,partialAcp});
  }
  const tasks=page.desktop_tasks||page.items.filter(r=>r.desktop_running);
  // A filtered page can retire only the exact logs it rechecked. Another
  // project's record may share the same thread reference.
  if(!filtered){
    desktopRefs.clear();
    const active=new Set(page.desktop_active||tasks.map(r=>r.session));
    for(const session of desktopStarts.keys())if(!active.has(session))desktopStarts.delete(session);
  }
  else if(page.desktop_active){
    for(const row of page.items)if(!row.desktop_running)clearActivity(row);
  }
  // A filter change or remount can hide a running log without ending it.
  // Keep only its start estimate until we actually observe the end.
  for(const row of tasks){
    // Restoring an archived file can restart observation without changing
    // mtime. Only a read begun after the stop can confirm that same stamp.
    const ended=desktopEnds.get(row.session);
    if(ended&&read>ended.read&&row.updated===ended.updated)desktopEnds.delete(row.session);
    if(!historyRow(row).desktop_running)continue;
    if(row.thread_ref)desktopRefs.set(row.thread_ref,row.session);
    desktopStarts.set(row.session,row.turn_started_at||desktopStarts.get(row.session)||row.updated||Date.now());
  }
  if(idleTask(current)||current?.state==="history")controls();
  return tasks;
}
function historyRow(row){
  const ended=desktopEnds.get(row.session)?.updated;
  return ended>=row.updated?{...row,desktop_running:false,updated:ended}:row;
}
// A verified local page supersedes the previous replay even while occupied.
// Without a mirror, retain only an ACP replay in this same authorized reader.
let historyContent,writerInterest=0;
function mergeMirrorWarnings(target,source){
  if(target?.history_source!=="local"||target.mirror_id!==source?.mirror_id||
      target.observation!==source?.observation||target.grant_revision!==source?.grant_revision)return;
  target.history_incomplete||=source.history_incomplete;
  target.history_unrecognized||=source.history_unrecognized;
}
function publishHistory(row,page){
  const mirror=snapshot?.mirror_id;
  if(mirror||page.mirror_id){
    if(historyContent?.session===row.session&&historyContent.scope===watchScopeRevision&&
        mirror===page.mirror_id)mergeMirrorWarnings(page,snapshot);
    else resetPages();
  }
  if(row.engine==="antigravity"&&(!snapshot||snapshot.writer_busy&&!page.writer_busy))
    writerInterest=performance.now()+activityInterval;
  if(row.engine==="antigravity"&&page.writer_busy&&page.history_source!=="local"&&
      snapshot?.history_source!=="local"&&historyContent?.version===version&&
      historyContent.scope===watchScopeRevision&&snapshot?.events?.length&&!snapshot.readFailed){
    page={...snapshot,...page,events:snapshot.events,partial:snapshot.partial};
  }
  historyContent={version,scope:watchScopeRevision,session:row.session,since:page.observation,
    grant:catalog?.write&&grantKey(catalog)};
  watchError="";recovered("watch");snapshot=page;
  observeDesktop(row,page);historyOptions(row,page);draw(page);
  // A mirror can be rewritten or replaced while a tool is open. An
  // ordinary append retains the source row, even when it moves to history.
  const dialog=$("modal");
  if(mirror&&dialogSession===version&&dialog.open&&dialog.matches(".toolSheet,.recordSheet")&&
     (page.mirror_id!==mirror||dialog.toolSource?.isConnected===false))changedMirrorTool();
}
function observeDesktop(row,page){
  const attempt=attempts.get(row.session);
  if(["ARCHIVED","PROJECT_UNAVAILABLE","AMBIGUOUS_HISTORY","NO_HISTORY"].includes(attempt?.rejection)&&
      page.can_resume&&!page.resume_error)delete attempt.problem;
  for(const key of ["can_resume","can_fork"])if(typeof page[key]==="boolean")row[key]=page[key];
  const archived=page.resume_error==="ARCHIVED";
  if(page.name&&page.name!==row.title||row.engine==="codex"&&!!row.archived!==archived&&
    (archived||page.can_resume)){
    if(page.name)row.title=page.name;
    if(archived||page.can_resume)row.archived=archived;
    // A selected log may be outside the recent activity page.
    sidebar?.load(0,undefined,true);
    drawer?.panel?.load(0,undefined,true);
  }
  const ended=(row.desktop_running||desktopBusy(row))&&page.desktop_running===false;
  row.desktop_running=!!page.desktop_running;
  row.updated=page.updated||row.updated;
  if(row.desktop_running){desktopEnds.delete(row.session);if(row.thread_ref)desktopRefs.set(row.thread_ref,row.session);}
  if(ended){
    clearActivity(row);
    desktopEnds.set(row.session,{updated:row.updated,read:activityRead});
    redrawTaskLists();
  }
}
// A slow roster index must not hold the selected log's writer check.
// Both reads share the same foreground and permission boundary.
async function refreshActivity(row,outdated){
  nextActivity=Date.now()+activityInterval;
  try{
    const read=++activityRead,seen=historyTitleRead();
    const page=await directoryPage({sort:"recent",offset:0});
    if(outdated()||!online||!page.desktop_active)return;
    const tasks=trackDesktop(page,read,seen);
    if(tasks){
      syncRosterPins([...page.items,...(page.desktop_tasks||[])],read);
      const pins=recentPins(page,read);
      if(row?.state==="history"){
        const wasPinned=row.pinned;
        selectedHistoryPin(pins.value(row.session),read);
        // The unpinned reader can fall outside this page of the index.
        if(mobile&&wasPinned&&!row.pinned&&!page.items.some(item=>item.session===row.session))
          historyCache.titles([row]);
      }
      for(const panel of historyPanels())panel.activity(page,tasks,pins);
    }
  }catch(err){
    if(!outdated()&&mobile&&err.message==="DENIED")await recheckGrant();
  }
}
async function refreshDesktop(){
  if(!catalog?.workspace||(!historyPanels().length&&current?.state!=="history"&&!idleTask(current)))return;
  const row=current,stale=historyReadGuard();
  const permission=watchScopeRevision;
  const outdated=()=>permission!==watchScopeRevision||stale();
  const due=Date.now()>=nextActivity;
  // Controls repaint as soon as their read succeeds. An explicit refresh
  // still completes only after both the pins and the reader have caught up.
  await Promise.all([due&&refreshActivity(row,outdated),refreshReader(row,due,outdated)]);
}
async function refreshReader(row,due,outdated){
  const id=version;
  if(row?.state!=="history"||!snapshot||snapshot.readFailed||checkingWriter===id||observing)return;
  const observed=snapshot,read={};
  try{
    const newerReply=row.reply_at>(snapshot.reply_at||0);
    // ACP status needs a CLI invocation. Use the fast heartbeat only while
    // typing, waiting on a writer or just returning to an editable task.
    const attentive=row.engine==="antigravity"&&performance.now()<writerInterest;
    if(!watchError&&!newerReply&&row.engine!=="codex"&&!snapshot.desktop_running&&!snapshot.writer_busy&&!attentive&&!due)return;
    observing=read;
    const cursor=watchError||historyContent?.recheckTitle?undefined:observed.observation;
    const change=await rpc("watch",{session:row.session,since:cursor,...logWindow(row)},viewSignal());
    if(observing!==read||outdated()||snapshot!==observed||!change.snapshot)return;
    publishHistory(row,change.snapshot);controls();
  }catch(err){
    if(observing!==read||outdated())return;
    if(snapshot===observed){failedWatch(err);controls();}
    if(mobile&&err.message==="DENIED")await recheckGrant();
  }finally{if(observing===read)observing=null;}
}
function library(){
  const panel=historyPanel();modal("会话",panel.root);return panel.start();
}
const bindingPending="原会话仍在处理上一次操作，可继续编辑草稿。";
function resumeIssue(row,page,ignoreActivity=false){
  if(row.subagent)return "子 Agent 的工作记录仅供查看。";
  if(!page)return "正在检查原会话…";
  if(page.resume_error==="NO_HISTORY")return "找不到原会话，请刷新列表。";
  if(page.resume_error)return errors[page.resume_error]||readFailure;
  if(!row.can_resume)return "没有可用的原会话标识，只能查看。";
  if(mobile&&!catalog?.write)return "当前设备仅可查看，请在电脑上授予发送权限。";
  if(mobile&&!catalog?.machine&&!row.same_project)return "此任务属于其他项目。请先在电脑继续原任务，再单独配对该会话。";
  if(!ignoreActivity&&writerBusy(row,page))return errors.WRITER_BUSY;
  if(!ignoreActivity&&(page.desktop_running||desktopBusy(row)))return "Codex 正在执行，本轮结束后可继续对话。";
  const live=connected(row);
  if(live&&live.project!==row.project)return movedProject;
  if(ignoreActivity&&live?.readonly_reason==="WRITER_BUSY")return "";
  if(live?.readonly_reason)return errors[live.readonly_reason]||"当前终端仅支持读取。";
  if(live?.state==="active"&&!live.actions.includes("send_peer"))return live.actions.includes("steer")?
    "原会话正在运行，可从任务列表打开并追加指令。":"原会话正在运行，请等待本轮结束。";
  if(live&&!live.actions.some(a=>["send","send_peer","steer"].includes(a)))return "当前终端仅支持读取。";
  // Opening a newer reply changes the reader, not the outstanding submission.
  if(!ignoreActivity&&live?.managed&&(busy.has(live.session)||closingBinding(live.session)))return bindingPending;
  return "";
}
// Only an explicit visit to a new live binding can claim a saved log draft.
// Recheck the original file key. A duplicate or replaced file can have the
// same thread reference, project and title as the one we left.
function historyDraftSource(key,binding){
  // An old log may be outside the first page. Its stored file key still
  // has to pass watch, and any contradictory index entry vetoes recovery.
  const log=namesByThread.get(key);
  let source;
  for(const [session,saved] of drafts){
    if(saved.history?.binding!==binding)continue;
    if(source||log&&(session!==log.session||pinBinding(log)!==binding))return;
    source=session;
  }
  return source;
}
async function recoverHistoryDraft(row){
  if(!drafts.size||!row.thread_ref)return;
  const key=threadKey(row),source=historyDraftSource(key,pinBinding(row));
  if(!source)return;
  const saved=drafts.get(source),history=saved.history;
  // A newer saved edit still wins if the user subsequently clears it.
  if(drafts.has(row.session)){delete saved.history;return;}
  const stale=historyReadGuard(),scope=watchScopeRevision;
  function valid(){
    if(stale()||scope!==watchScopeRevision||!online||!catalog?.write||grantKey(catalog)!==history.grant)return false;
    const matches=roster.filter(r=>threadKey(r)===key),live=matches[0];
    if(matches.length!==1||live.session!==row.session||pinBinding(live)!==history.binding||
       !live.actions.some(a=>a==="send"||a==="steer"))return false;
    if(mobile&&(!catalog.grant_revision||live.grant_revision!==catalog.grant_revision))return false;
    return historyDraftSource(key,history.binding)===source&&drafts.get(source)===saved&&saved.history===history&&
      !drafts.has(row.session)&&!editingDraft()&&historyDraftFree(source)&&!attempts.has(row.session)&&!busy.has(row.session);
  }
  if(!valid())return;
  let change;
  try{change=await rpc("watch",{session:source,since:history.since,...logWindow(row)});}
  catch{return;} // Leave the original draft with its log if verification failed.
  if(!valid())return;
  const {snapshot:page,cursor}=change;
  if(page?page.resume_error||page.can_resume===false||!page.observation||page.observation!==cursor:
      cursor!==history.since)return;
  draftModels.delete(source);
  moveDraft(source,row.session);
}
// Start only the requested read. Keep the complete previous frame inert until
// a fast read can publish the new header, transcript and controls together.
// A slow read gets the normal loading UI, using the very same request.
let openingTask;
function stageTask(row,trigger,open){
  // Release HTTP slots immediately. A rapid second click may land on the
  // original task, in which case its readers need to be resumed.
  const afterMutation=refreshing?.afterMutation;
  if(!mobile)pauseObservations();
  const stale=historyReadGuard(),scope=watchScopeRevision,main=document.querySelector("main");
  const history=row.state==="history",controller=mobile?null:new AbortController();
  const keyboard=dialogKeys&&document.activeElement===trigger;
  if($("modal").open)dismiss();
  const dialog=sheetPage,editor=$("text");
  let timer,selectedVersion;
  function release(){
    clearTimeout(timer);openingTask=null;
    main.inert=false;editor.readOnly=false;trigger.removeAttribute("aria-busy");
  }
  const valid=()=>!stale()&&scope===watchScopeRevision&&online&&
    sheetPage===dialog&&!$("modal").open;
  const opening=openingTask={row,controller,
    view(){
      if(selectedVersion!==undefined)return selectedVersion===version?current:null;
      return openingTask===opening&&!document.hidden&&valid()?opening.row:null;
    },
    reconcile(list,source){
      if(!opening.view())return false;
      // A roster can overtake the first read. Only the same binding may
      // supply a new title or action list. History has its own index.
      if(!history){
        const live=list.find(r=>r.session===row.session&&r.engine===row.engine&&
          r.project===row.project&&sameDraftThread(opening.row.thread_ref||null,r));
        if(!live){opening.cancel();flash(errors.STALE_BINDING);return false;}
        opening.row=live;
      }
      if(source)return false;
      // Retire a vanished live source now. Do not let an automatic first
      // row or another binding replace the reader chosen by the user.
      if(current&&current.state!=="history")opening.show({waiting:true});
      return true;
    },
    cancel(){
      if(openingTask!==opening)return;
      release();controller?.abort();
      if(!mobile)queueMicrotask(()=>{
        if(stale()||openingTask||document.hidden)return;
        if(current&&current.state!=="history")observeSession(current);
        retryMissingModels();
        refresh({afterMutation});
      });
    },
    show({waiting=false,restarting=false}={}){
      if(openingTask!==opening)return;
      if(!valid()||!restarting&&document.hidden)return opening.cancel();
      const focus=keyboard&&dialogKeys&&(document.activeElement===trigger||document.activeElement===document.body);
      release();
      opening.restarting=restarting;
      open(opening);
      // An old request still waiting on the local cache must not dial
      // alongside the fresh reader after a restart.
      if(!restarting){
        selectedVersion=version;
        if(!mobile&&afterMutation&&!refreshing)refresh({afterMutation});
      }
      if(waiting)opening.preview?.();
      if(focus&&!document.hidden)focusTaskReader();
    }
  };
  main.inert=true;editor.readOnly=true;trigger.setAttribute("aria-busy","true");
  timer=setTimeout(()=>opening.show({waiting:true}),100);
  const params={session:row.session,...(history?logWindow(row):{})};
  opening.page=rpc(history?"transcript":"watch",params,controller?.signal,opening);
  opening.page.then(()=>opening.show(),error=>opening.show({waiting:connectionInterrupted(error)}));
}
async function openTask(row,{afterClose=false,trigger}={}){
  if(openingTask&&row.session===openingTask.row.session)return;
  openingTask?.cancel();
  if(mobile&&(row.local||!online&&!afterClose)){
    const local=await historyCache.open(row);
    // Enter can finish before a saved page has loaded and closed the drawer.
    if(dialogKeys&&!$("modal").open&&pages.local?.row.session===row.session)
      $("scroll").focus({preventScroll:true});
    // A preview tap must rejoin through the normal verified roster and
    // exact source check, even if the connection never went fully offline.
    if(online&&local&&local===pages.local)return refresh({verifyScope:true});
    return;
  }
  cancelNotice();
  const closedHistory=afterClose?row:null,requested=row.session;
  row=taskReplies.source(row);
  const live=row.state==="history"?connected(row):row;
  const next=terminal(live)?live:row;
  // Keep the draft and pending answers. A log and its original CLI can
  // share a thread key while supporting different actions.
  if(next.session===current?.session&&!snapshot?.readFailed){
    if(!afterClose&&$("modal").open)dismiss();
    if(taskReplies.unread(threadKey(next))){
      end();
      if(next.state==="history"&&current.reply_at>(snapshot?.reply_at||0))refreshDesktop();
    }
    if(next.state==="history"&&(watchError||snapshot?.resume_error))return readHistory();
    if(next.state!=="history"){
      if(online&&watchError&&!watchRetry)observeSession(current,{watchOnly:true});
      return Promise.all([retryMissingModels(),recoverHistoryDraft(next)]);
    }
    return;
  }
  function open(firstRead){
    if(!afterClose&&$("modal").open)dismiss();
    if(!mobile&&compactWindow.matches){railFilter.reveal=next.session;railFilter.position=null;}
    if(next.state!=="history"){
      const binding=firstRead?.row||next;
      select(binding,{closedHistory,firstRead});
      return recoverHistoryDraft(binding);
    }
    select({...next,actions:["transcript"]},{closedHistory});
    if(firstRead?.controller)viewReader=firstRead.controller;
    return readHistory(firstRead?.page);
  }
  // Leave a pending writer immediately. A different task waiting for its
  // receipt need not blank this view. The clicked log may resolve to a CLI.
  const writing=busy.has(current?.session)||busy.has(requested)||busy.has(next.session);
  if(trigger&&(!current||current.session!==next.session&&snapshot)&&online&&!document.hidden&&
     !pages.local&&!firstDraft&&!writing&&!closing)
    return stageTask(next,trigger,open);
  return open();
}
// A foreground or route change supersedes even the first page. Keep the
// selected task and its draft while replacing just the interrupted read.
async function readHistory(firstPage){
  const stale=historyReadGuard();
  let page;
  try{page=await readTranscript(current,stale,firstPage);}
  catch(err){
    if(stale())return;
    if(mobile&&err.message==="DENIED"){
      // Retire the reader and its session controls. Recheck the grant
      // before dismissing an independently opened workspace editor.
      const owner=cycle;
      select(null);
      await recheckGrant();
      if(owner===cycle)refresh();
      return;
    }
    if(connectionInterrupted(err)&&(pages.local||snapshot&&!snapshot.readFailed)){
      // This is a recheck of the selected log. Its existing pages, reading
      // position and draft stay owned by the reader while writes pause.
      if(pages.local)watchError=failure(err);
      else failedWatch(err);
      controls();return;
    }
    page={events:[],resume_error:err.message||"UNAVAILABLE",readFailed:true,retryRead:connectionInterrupted(err)};
  }
  if(stale())return;
  const first=!snapshot||snapshot.readFailed;
  const reading=!!pages.local;
  publishHistory(current,page);
  sidebar?.redraw();resize();
  if(first&&!reading)end();
}
function historyOptions(row,page){
  const caps=["transcript"];
  const matching=connected(row), available=!resumeIssue(row,page,true);
  const permits=action=>!matching||matching.actions.includes(action);
  if(available&&permits("upload")&&(["codex","claude"].includes(row.engine)||row.engine==="antigravity"&&page.can_upload))
    caps.push("upload");
  if(available&&row.engine==="codex"){
    if(permits("reviewer")&&(!mobile||catalog?.decide))caps.push("reviewer");
    if(permits("permission")&&(!mobile||catalog?.sandbox))caps.push("permission");
  }
  current.actions=caps;
  if(available)reconcileReviewer(current,matching);
  const choose=available&&permits("send_with_model");
  // Keep other projects' options local to this reader and grant, including
  // across watch updates. Never put them in the computer's default catalog.
  const missingCatalog=!catalog?.harnesses&&!page.writer_busy&&
    (!mobile||catalog?.workspace&&catalog.write);
  if(choose&&!page.model_options&&(missingCatalog||row.engine==="codex"&&catalog?.write&&catalog.model_project&&
     row.project&&!catalogModels(row).length)){
    const grant=catalog&&grantKey(catalog);
    if(!historyModels||historyModels.grant!==grant||historyModels.project!==row.project)historyModels={grant,project:row.project};
  }else{
    if(historyModels&&!choose)installModels([]);
    historyModels=null;
  }
  if(choose){
    const opts=page.model_options??historyModels?.options??catalogModels(row);
    if(opts.length)current.actions.push("send_with_model");
    installModels(opts);
  }
}
function flash(text,host=$("modal").open?$("modal"):$("agentDialog").open?$("agentDialog"):document.body){
  // A message owns its feedback so removing the row retires it. The main
  // reader still shares one visible notice with the rest of the workspace.
  const surface="body,#shell,#scroll .messageFooter";
  const slots=host.matches(surface)?document.querySelectorAll(`:is(${surface})>.toast`):host.querySelectorAll(":scope>.toast");
  for(const prior of slots)prior.remove();
  const tip=el("div",text,"toast");tip.setAttribute("role","status");
  host.append(tip);
  setTimeout(()=>tip.remove(),text.length>14?3200:1400);
  return tip;
}
// A delayed pin can outlive a device switch. Only block the same host and task.
const pinning=new Set(),pinKey=session=>json([target?.to?.id,execution.id(),session]);
async function setPin(row,pinned){
  const generation=cycle,session=row.session,key=pinKey(session);
  if(pinning.has(key))return;
  const binding=pinBinding(row),matches=item=>item?.session===session&&pinBinding(item)===binding;
  const activity=appliedActivity,listed=rosterRead,pane=$("sessionPane");
  // List reconciliation can move scrollTop on its own (scroll anchoring).
  // Cancel the reveal only on an actual navigation gesture.
  const reveal=pinned&&sidebar?new AbortController():null;
  if(reveal)for(const type of ["wheel","pointerdown","touchstart","focusin","keydown"])
    pane.addEventListener(type,()=>reveal.abort(),{passive:true,signal:reveal.signal});
  pinning.add(key);
  try{
    const result=await rpc("pin",{session,pinned});
    if(generation!==cycle)return;
    if(result.pinned!==pinned)throw Error("STALE_BINDING");
    // A read during the write can predate its commit or observe another
    // device's later change. Only that race needs a fresh read after the ack.
    const read=++activityRead;
    let confirmed=pinned;
    if(activity!==appliedActivity||listed!==rosterRead){
      const rows=row.state==="history"?(await rpc("library",{query:session})).items:await rpc("list");
      if(generation!==cycle||read<appliedActivity)return;
      // An intervening roster without this log's binding says nothing about its pin.
      if(read<rosterRead&&(row.state!=="history"||roster.some(item=>pinBinding(item)===binding)))return;
      confirmed=rows.find(matches)?.pinned;
      if(typeof confirmed!=="boolean")return;
    }
    appliedActivity=read;
    syncRosterPins([{...row,pinned:confirmed}],read);
    if(mobile)historyCache.titles([{...row,pinned:confirmed}]);
    if(matches(current)){
      current.pinned=confirmed;
      recovered("pin:"+confirmed);
    }
    await reloadTaskLists();
    if(generation===cycle&&matches(current)&&current.pinned===pinned){
      // While the host was replying the reader may have moved on. Never
      // leave the keyboard focus on a task scrolled out of sight.
      if(reveal&&!reveal.signal.aborted&&sidebar&&!pane.contains(document.activeElement)){
        pane.scrollTop=0;rememberRail(pane);
      }
      flash(pinned?"已置顶":"已取消置顶");
    }
  }catch(e){
    if(generation!==cycle||!matches(current))return;
    if(!missingReceipt(e))throw e;
    banner("暂时无法确认置顶状态，请重新打开或刷新任务列表核对。","pin:"+pinned);
  }finally{reveal?.abort();pinning.delete(key);pickers.check();}
}
// A rejected first send can leave the log selected with a new, idle binding.
function disconnectTarget(row){
  if(!row||mobile||!online||snapshot?.active_turn||busy.has(row.session)||attempts.get(row.session)?.check)return;
  // A failed watch leaves the previous idle actions in the roster. An
  // explicitly offline engine, however, still needs its cleanup action.
  if(!sessionReady()&&!taskOffline(row))return;
  const handle=row.state==="history"?connected(row):row;
  if(handle?.managed&&handle.actions.includes("close")&&!closingBinding(handle.session)&&
     !busy.has(handle.session)&&!attempts.get(handle.session)?.check)return handle;
}
function confirmDisconnect(row,valid){
  const session=row.session,acp=row.engine==="antigravity";
  const note=acp?"将结束 Bridge 启动的 Antigravity 进程。":
    "仅移除 Bridge 的续聊入口。已有历史会保留，原终端不受影响。";
  const extra=row.pinned?"这条会话已置顶，断开后仍会置顶。":"";
  const warning=selected.length||$("text").value.trim()?"请先保存未发送的草稿和附件。":"";
  const notice=el("p",note+extra+warning,"sessionInfo");
  const available=()=>valid()&&disconnectTarget(current)?.session===session;
  // Retire a pending confirmation on loss of readiness, never a close in flight.
  notice.sync=()=>{if(closing!==session&&!available())dismiss();};
  sessionModal("断开 Bridge 连接",notice,confirmation("确认断开","border wide",async()=>{
    if(!inDialog(notice)||!available())throw Error("STALE_BINDING");
    if(closing)throw Error("BUSY");
    const source=current.session,linked=attempts.get(source),generation=cycle;
    // Close may start in a log while its separate live row is still selectable.
    closing=session;busy.add(source);busy.add(session);controls();
    let confirmed=false;
    try{
      const result=await rpc("close",{session});
      if(!result.closed)throw Error("STALE_BINDING");
      confirmed=true;
      if(generation!==cycle)return;
      if(linked?.session===session)delete linked.draftSource;
      const history=result.history;
      const matched=history&&history.project===row.project&&threadKey(history)===threadKey(row);
      pendingBindings.delete(session);
      preserveClosedDrafts(row,matched&&history);
      if(!matched)updateTaskChecks();
      // A different editor may have replaced the confirmation while we waited.
      if(inDialog(notice)){dismiss();flash("已断开 Bridge 连接");}
      roster=roster.filter(r=>r.session!==session);
      lastList="";
      // After leaving and reopening the closed binding, the input is newer
      // than its saved draft. Never switch away from an unrelated task.
      if(current?.session===session){
        if(matched)await openTask(history,{afterClose:true});
        else select(null);
      }else if(source===session&&matched)moveDraft(session,history.session);
      sidebar?.redraw();
      sidebar?.load();
    }finally{
      // Polls skip the closing row until we know whether its draft
      // belongs to a confirmed history. An absent receipt cannot move it.
      if(!confirmed&&generation===cycle)
        pendingBindings.set(session,{session,engine:row.engine,title:row.title,after:activityRead,closing:true});
      closing=null;busy.delete(source);busy.delete(session);controls();refresh();
    }
  }));
}
function consumeCommandDraft(session,draft){
  if(!draft)return;
  if(current?.session===session&&$("text").value===draft){
    if(!mobile||!phone.consumeRecordedDraft()){$("text").value="";clearEmptyDraftWarnings();resize();}
  }
  if(drafts.get(session)?.text===draft)drafts.delete(session);
}
function titleError(value){
  if(!value)return "请输入会话名称";
  if(!fitsBytes(value,500))return "会话名称最多 500 字节，请缩短后再确认。";
  if(/[\x00-\x1f\x7f-\x9f]/.test(value))return "会话名称不能包含控制字符";
  return "";
}
// Changes here invalidate the open picker, including a guided visit.
function commandMenuState(){
  return json([online,sessionReady(),!!snapshot?.active_turn,current?.actions,!!current?.pinned,
    current&&pinning.has(pinKey(current.session))]);
}
const controlCommands={
  observe:["接收审批与提问","在这里回答已有 Codex 终端转来的审批与提问。电脑仍可回答，不会自动批准。停止接收、终端断开或授权失效后结束。"],
  detach:["停止接收审批","断开此终端的审批订阅，保留原会话。"],
  compact:["压缩上下文","让当前引擎压缩对话上下文。"],
  review:["审查本地修改","检查未提交的变更。这会发起一次模型请求。"],
  rename:["重命名会话","输入新的会话名称。"]
};
function commandNames(all=false){
  const available=["status",...Object.keys(controlCommands).filter(k=>all||has(k))];
  if(all)available.push("help"); // Help need not list itself.
  if(all||catalog?.workspace&&catalog.write)available.push("new");
  if(all||catalog?.workspace)available.push("history");
  if(all||!$("modelPicker").hidden&&!$("modelPicker").disabled)available.push("model");
  return available;
}
function commandHelp(row){
  if(isConnecting())return "正在同步会话信息。";
  if(!online||taskOffline())return "离线，显示上次读取的会话信息。";
  if(closing===row.session)return "正在断开 Bridge 连接。";
  if(!sessionReady())return "正在同步会话信息。";
  if(catalog?.write===false)return "当前设备仅可查看。";
  if(row.state==="history"){
    const issue=resumeIssue(row,snapshot);
    if(issue)return issue;
  }else if(!liveSendable()){
    return errors[row.readonly_reason]||(snapshot.active_turn||executing(row)||desktopBusy(row)?
      "本轮暂时无法使用输入框命令。":"当前会话仅可查看。");
  }
  return commandNames().map(k=>"/"+k).join("  ");
}
function commandMenu(chosen,arg="",draft=""){
  const row=current,session=row.session;
  const commands={...controlCommands};
  if(chosen==="mode"&&snapshot?.modes?.includes(arg)&&Object.hasOwn(acpModes,arg))
    commands.mode=["切换到"+acpModes[arg][0],acpModes[arg][1]+" 确认后立即对当前会话生效。"];
  if(has(chosen)&&Object.prototype.hasOwnProperty.call(commands,chosen)){
    const [name,hint]=commands[chosen], input=el("input");
    // A single-line input would silently join the lines of a pasted command.
    if(chosen==="rename"&&/[\r\n]/.test(arg))return banner("会话名称不能换行，请修改后再确认。");
    const same=r=>r.control===chosen&&(r.session===session||r.thread===threadKey(row));
    const submitting=()=>[...dispatching.keys()].some(same);
    if(submitting())return flash(name+"正在提交，请等待结果。");
    const prior=["review","compact"].includes(chosen)&&[...unconfirmed].find(r=>r.check&&same(r));
    let prefilled=chosen==="rename"&&!arg;
    input.value=arg||$("sessionTitle").textContent;input.className="rename";
    input.setAttribute("aria-label","会话名称");
    const confirm=button(prior?"仍要再次执行":"确认",prior?"border danger wide":"primary wide",async()=>{
      if(!inDialog(confirm)||current?.session!==session)throw Error("STALE_BINDING");
      if(prior?.checking)return;
      if(prior&&!prior.check)return resolved(prior);
      if(!sessionReady())throw Error(online?"会话正在同步，请稍后再试。":"OFFLINE");
      if(!has(chosen))throw Error(snapshot?.active_turn||["active","busy"].includes(current.state)?
        "当前任务正在执行，请等本轮结束后再试。":"当前会话的可用操作已变化，请重新打开会话菜单。");
      if(chosen==="mode"&&!snapshot?.modes?.includes(arg))throw Error("STALE_BINDING");
      // Do not restore an untouched old title over a newer native name.
      if(prefilled&&input.value!==$("sessionTitle").textContent){
        input.value=$("sessionTitle").textContent;input.focus();input.select();
        throw Error("会话名称已更新，请核对后再修改。");
      }
      const argument=chosen==="rename"?input.value.trim():chosen==="mode"?arg:undefined;
      const invalid=chosen==="rename"&&titleError(argument);
      if(invalid){input.focus();throw Error(invalid);}
      const generation=cycle,view=version,write=writeRevision,grant=catalog?.grant_revision;
      const sameGrant=()=>write===writeRevision&&(!mobile||catalog?.write&&grant===catalog.grant_revision);
      function rejected(err){
        if(chosen!=="rename"||inDialog(confirm))throw err;
        // Closing the editor does not cancel a native rename. Its rejection
        // belongs only to the same authorized conversation.
        if(generation===cycle&&view===version&&current?.session===session&&sameGrant()&&
           sessionReady()&&has("rename")&&!document.querySelector("dialog[open]")&&$("banner").hidden)
          banner("重命名失败，"+failure(err),"rename");
      }
      if(chosen==="rename")recovered("rename");
      $("dialogError").textContent="";
      input.readOnly=true;
      const res=await command("control",{session,command:chosen,argument},r=>{
        if(generation!==cycle)return;
        r.commandDraft=draft;
        rememberAction(row,chosen==="rename"&&sameGrant()?name+" · "+argument:name,r);
        if(!inDialog(confirm))return;
        const report=el("div",null,"problem");
        confirm.replaceWith(report);
        showReceipt(report,r,record=>{
          if(!inDialog(report))return;
          if(record.accepted){dismiss();refresh();return;}
          if(!record.failed)return;
          report.replaceWith(confirm);
          $("dialogError").textContent=record.message;
          if(chosen==="rename"){input.readOnly=false;input.focus();}
          else confirm.focus();
        });
      }).catch(rejected).finally(()=>{
        // An uncertain result replaces Confirm with the original receipt.
        if(inDialog(confirm))input.readOnly=false;
      });
      if(!res||generation!==cycle)return;
      if(!["accepted","submitted"].includes(res.state))return rejected(Error(res.detail||res.state));
      consumeCommandDraft(session,draft);
      // List/watch own the title. An older acknowledgement can arrive last.
      if(!inDialog(confirm))return;
      dismiss();
      await refresh();
    });
    confirm.dataset.control=chosen;
    function resolved(record){
      if(!inDialog(confirm))return;
      dismiss();
      flash(record.message||(record.accepted?"上次操作已提交":"上次操作未完成"));
    }
    const notice=el("p",hint),body=[notice];
    if(prior){
      const report=el("div");
      body.push(el("p","上次操作可能已执行。请先查询状态，避免重复执行。","problem"),report);
      showReceipt(report,prior,resolved,confirm);
    }
    if(chosen==="rename"){
      sessionEditor(scope=>scope.write,name,...body,input,confirm);
      input.oninput=()=>{prefilled=false;$("dialogError").textContent=titleError(input.value.trim());};
      input.onkeydown=e=>{
        // The held R shortcut can outlive the menu and replace the selected title.
        if(consumedKey(e))return;
        if(e.repeat&&e.key.toUpperCase()==="R"&&input.selectionStart!==input.selectionEnd)return e.preventDefault();
        if(e.key!=="Enter")return;
        e.preventDefault();
        if(!e.repeat&&!input.readOnly)confirm.click();
      };
      input.focus();input.select();
    }else{
      // Require a fresh confirmation after an outage or a capability change.
      // A dispatched command and its status query still own their receipt.
      notice.className="sessionInfo";
      notice.sync=()=>{
        if(!confirm.isConnected||submitting()||prior?.checking)return;
        if(!sessionReady()||!has(chosen)||chosen==="mode"&&!snapshot?.modes?.includes(arg))dismiss();
      };
      sessionModal(name,...body,guardRepeat(confirm));
    }
    $("modal").classList.add("commandSheet");
    return;
  }
  if(!["status","help"].includes(chosen)){
    const anchor=$("commands"),id=version,ready=sessionReady();
    const valid=()=>current?.session===session&&id===version;
    const copy=(label,read)=>["copy",label,async()=>{
      // Another client can rename this task while the copy submenu is open.
      const here=()=>valid()&&!document.querySelector("dialog[open]");
      try{await copyText(read(),document.body,here);}
      catch(err){if(here())throw err;return;}
      if(here())flash("已复制"+label,document.body);
    }];
    const copies=[copy("会话标题",()=>$("sessionTitle").textContent)];
    if(row.project)copies.push(copy("项目路径",()=>row.project));
    copies.push(copy("会话 ID",()=>session));
    const back=()=>commandMenu();
    const first=[];
    const pinned=!!row.pinned;
    if(online&&!closingBinding(session)&&row.can_pin&&catalog?.workspace&&catalog.write&&!pinning.has(pinKey(session))){
      first.push(["pin",pinned?"取消置顶":"置顶",()=>setPin(row,!pinned),mobile?null:"P"]);
    }
    if(ready&&has("rename"))first.push(["rename","重命名",()=>commandMenu("rename"),"R"]);
    first.push(["copy","复制",()=>pickers.actions(anchor,[copies],valid,"复制",back),"›"]);
    first.push(["info","会话详情",()=>commandMenu("status"),"I"]);
    const actions=[];
    const branchLabel=()=>ready&&canBranch(current)&&!branchBlocked(current)?
      pendingBranch(current)?"核对分支":"新建分支":"";
    const fork=branchLabel();
    if(fork)actions.push(["fork",fork,branchChat]);
    for(const [key,symbol] of [["compact","compact"],["review","search"]]){
      if(ready&&has(key))actions.push([symbol,commands[key][0],()=>commandMenu(key)]);
    }
    const close=[];
    const handle=disconnectTarget(row);
    if(handle)close.push(["unlink","断开 Bridge 连接",()=>confirmDisconnect(handle,valid)]);
    const state=commandMenuState();
    pickers.actions(anchor,[first,actions,close],()=>valid()&&state===commandMenuState()&&
      fork===branchLabel()&&handle?.session===disconnectTarget(current)?.session);
    return;
  }
  const info=el("p",null,"sessionInfo"),help=el("p"),usage=el("details",null,"usage");
  usage.append(el("summary","用量"),el("pre"));
  // A first snapshot, model read or reconnect can arrive with details open.
  // Update this sheet in place without replacing the disclosure or focus.
  info.sync=()=>{
    const row=current,when=clockLabel(taskTime(row),true);
    const {modelText,reviewText,permission}=sessionSettings();
    const labels=[row.project,when?"更新于 "+when:"",names[row.engine],connectionSource(row.state==="history"?connected(row)||row:row),
      has("receiving")?"正在接收审批 · 由发起端管理":"",modelText||"模型未确认",reviewText,permission,snapshot?.stop_reason].filter(Boolean);
    // Touch users cannot hover a clipped heading to distinguish similar names.
    syncPlainText(info,[snapshot?.name||taskTitle(row),labels.join(" · ")].filter(Boolean).join("\n"));
    syncPlainText(help,commandHelp(row));
    usage.toggleAttribute("hidden",!snapshot?.usage);
    if(snapshot?.usage){
      const {turn_ref,turn_status,last_cost,last_tokens,last_turn,...rest}=snapshot.usage;
      const value={...rest};
      if(last_tokens)value["上次报告用量"]=last_tokens;
      if(last_cost)value["上次报告费用"]=last_cost;
      if(last_turn)value["本轮用量"]=last_turn;
      else if(turn_status)value["本轮用量"]=turn_status==="pending"?"等待回执":"本轮未报告";
      syncPlainText(usage.lastChild,JSON.stringify(value,null,2));
    }
  };
  info.sync();
  sessionModal("会话详情",info,usage,
    ...(row.engine==="claude"&&terminal(row)?[el("p","审批和提问请在 Claude Code 原终端处理。")]:[]),help);
}
conversationNav.init();
pickers.init();
quota.init();
if(mobile)phone.init();
boot();
