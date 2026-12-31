"use strict";
// Device-only interactions. Session writes still go through app.js and Host.
const phone=(()=>{
  function launchButton(label,style,request){
    let problem;
    const launch=button(label,style,async()=>{
      try{await native(request);}
      catch(e){
        if(e.message==="OFFLINE")e=Error("暂时无法确认是否打开系统应用，请稍后重试。");
        problem=failure(e);throw e;
      }
      if(inDialog(launch)&&$("dialogError").textContent===problem)$("dialogError").textContent="";
    },{keepFocus:true});
    return launch;
  }
  function cameraProblem(code){
    const denied=code==="CAMERA_DENIED",blocked=code==="CAMERA_PERMISSION";
    const help=denied?"相机只用于识别电脑上的配对二维码，画面只在本机处理。":
      blocked?"请在系统设置中允许此应用使用相机，返回后再点「重试扫码」。":
      code==="CAMERA_PREVIEW"?"没有收到可用画面。请检查系统相机开关，关闭其他使用相机的应用后重试。":
      "请检查系统相机开关，关闭其他使用相机的应用后重试。";
    const actions=[];
    if(blocked)actions.push(launchButton("打开应用设置","primary wide",{action:"systemSettings"}));
    actions.push(button(denied?"重新申请":"重试扫码",blocked?"border wide":"primary wide",()=>{
      dismiss();$("scan").click();
    }),button("粘贴配对信息","quiet wide",()=>{dismiss();$("paste").click();}));
    modal(denied||blocked?"扫码需要相机权限":code==="CAMERA_PREVIEW"?"相机预览未启动":"相机暂时不可用",
      el("p",help,"cameraHelp"),...actions);
  }
  let dictation=null;
  function sync(available,locked){
    available=available&&handset.speech;
    // A local transcript has the same lifetime as the editable text.
    const editable=!$("text").disabled;
    $("mic").hidden=!available;
    // Reserve the text row for Stop only when three actions share two slots.
    const runningAction=!$("stop").hidden||!$("redirect").hidden;
    $("composer").classList.toggle("stackedActions",available&&!$("send").hidden&&runningAction);
    $("mic").disabled=!editable||locked;
    $("send").disabled||=!!dictation;
    $("redirect").disabled||=!!dictation;
    if(dictation&&(!available||!editable))cancel();
  }
  function stopUI(transcript){
    const ctx=dictation;
    const restore=!ctx.covered&&!document.hidden&&$("dictation").querySelector(":focus-visible");
    if(transcript)guardVoiceResult();
    stopMeter();
    dictation=null;
    $("composer").classList.remove("listening");$("dictation").hidden=true;
    $("hearing").textContent="";
    $("finishVoice").disabled=false;
    if(transcript){
      // A fast reply can arrive while Chromium still holds the hidden
      // editor's old selection. Leave selections in the conversation alone.
      const box=$("text"),selection=document.getSelection();
      if(selection?.anchorNode===$("composer"))selection.removeAllRanges();
      box.setRangeText(transcript,ctx.start,ctx.end,"end");
      resize();
      revealDraft(box);
    }else if(ctx.consumed&&ctx.id===version&&$("text").value===ctx.draft){
      // The command completed during dictation. On cancel or failure the
      // old command is gone, and retry starts in the now-empty editor.
      ctx.draft=$("text").value="";
      ctx.start=ctx.end=0;resize();
    }else if(current){
      controls();
      const box=$("text");
      if(!box.disabled&&!document.hidden&&ctx.id===version&&ctx.draft===box.value)revealDraft(box,ctx.view);
    }
    if(current&&ctx.id===version&&!document.hidden)watchDraft($("text"));
    if(restore)$("mic").focus({preventScroll:true});
    ctx.refreshMenu?.();
  }
  function cancel(){
    if(!dictation)return;
    const token=dictation.token;
    stopUI();
    native({action:"cancelVoice",token}).catch(()=>{});
  }
  function finish(){
    if(!dictation)return;
    stopMeter();
    if(!dictation.covered&&$("finishVoice").matches(":focus-visible"))$("cancelVoice").focus({preventScroll:true});
    $("finishVoice").disabled=true;$("voiceState").textContent="正在转写…";
    const ctx=dictation;
    ctx.finishing=true;
    native({action:"finishVoice",token:ctx.token}).catch(error=>{
      if(dictation!==ctx)return;
      cancel();
      voiceError(error.message,ctx);
    });
  }
  // Never leave a hidden microphone recording behind another editor. Finish
  // an active capture so recognized words can still reach the original draft.
  function coverComposer(){
    if(!dictation)return;
    dictation.covered=true;
    if(dictation.finishing)return;
    if(dictation.timer)finish();else cancel();
  }
  // Showing a menu can synchronously cancel a microphone that wasn't ready.
  // Otherwise update only the menu opened during this transcription.
  function consumeRecordedDraft(){
    if(dictation&&dictation.id===version){dictation.consumed=true;return true;}
    // A receipt may also arrive while the retry sheet is already open.
    const retry=$("modal").open&&$("dialogBody").querySelector(".voiceRetry")?.voice;
    if(retry?.id===version&&retry.draft===$("text").value){
      retry.draft="";
      retry.start=retry.end=0;
    }
    return false;
  }
  function afterDictation(refresh){
    if(dictation)dictation.refreshMenu=refresh;
    else refresh();
  }
  function voiceError(code,ctx,transcript){
    if(code==="CANCELLED")return;
    if(code==="OFFLINE")code="SPEECH_FAILURE";
    if(code==="BUSY")code="SPEECH_BUSY";
    if(ctx.covered||document.querySelector("dialog[open]")){
      banner(failure(Error(code)),"voice");return;
    }
    const reason=el("p",failure(Error(code)),"voiceRetry");
    reason.voice=ctx;
    if(transcript){
      // Recognition succeeded, but inserting the text would lose an edit
      // or exceed the send limit. Keep it local to the current draft sheet.
      const preview=el("pre",transcript,"voiceTranscript");
      preview.tabIndex=0;
      composerModal("转写未插入",reason,preview,
        copyCodeButton("复制转写","border wide",transcript),
        button("返回草稿","primary wide",()=>{
          dismiss();
          const box=$("text");
          if(ctx.id!==version||box.disabled)return;
          if(box.value===ctx.draft)box.setSelectionRange(ctx.start,ctx.end,ctx.direction);
          box.focus();
        }));
      editorAllowed=scope=>scope.write;
      return;
    }
    const items=[reason];
    function returnToDraft(voice){
      const box=$("text");
      if(ctx.id!==version||box.value!==ctx.draft)throw Error("草稿已变化，请返回对话核对。");
      if(box.disabled||voice&&($("mic").disabled||$("mic").hidden))throw Error("暂时无法输入，请稍后重试。");
      dismiss();
      box.setSelectionRange(ctx.start,ctx.end,ctx.direction);
    }
    const retry=(label,system,offline)=>button(label,"border wide",()=>{
      const keyboard=document.activeElement.matches("button:focus-visible");
      returnToDraft(true);record(system,offline,keyboard);
    });
    if(code==="SPEECH_PERMISSION"){
      items.push(launchButton("打开应用权限设置","border wide",{action:ios?"systemSettings":"microphoneSettings"}));
    }
    if(["SPEECH_PERMISSION","SPEECH_AUDIO","SPEECH_MODEL","SPEECH_BUSY","NO_SPEECH"].includes(code)||ios&&code==="SPEECH_FAILURE"){
      items.push(retry("重新听写",ctx.system,ctx.offline));
    }
    if(window.BridgeNative){
      const service=["SPEECH_SERVICE_PERMISSION","SPEECH_FAILURE","SPEECH_LANGUAGE","SPEECH_NETWORK"].includes(code);
      if(!ctx.offline&&(service||["SPEECH_BUSY","SPEECH_UNAVAILABLE"].includes(code)||ctx.system&&code==="NO_SPEECH"))
        items.push(retry("用内置中文离线识别重试",false,true));
      if(["SPEECH_SERVICE_PERMISSION","SPEECH_LANGUAGE"].includes(code))
        items.push(launchButton("打开系统语音设置","border wide",{action:"recognitionSettings"}));
      if(!ctx.system&&(service||code==="SPEECH_MODEL")){
        items.push(el("p","也可以重新说一次，使用系统默认服务。该服务可能联网处理语音。"),
          retry("使用系统识别重试",true,false));
      }
    }
    items.push(button("用键盘输入","primary wide",()=>{
      returnToDraft(false);$("text").focus();
    }),el("p","也可以使用输入法自带的麦克风。"));
    composerModal("语音输入",...items);
    editorAllowed=scope=>scope.write;
  }
  async function record(system=false,offline=false,keyboard=$("mic").matches(":focus-visible")){
    if(dictation||!current||$("mic").disabled||$("mic").hidden)return;
    recovered("voice");messageActions.stop();
    const box=$("text");
    const ctx={token:nonce(),system,offline,id:version,draft:box.value,view:draftView(box),
      start:box.selectionStart,end:box.selectionEnd,direction:box.selectionDirection};
    dictation=ctx;
    $("composer").classList.add("listening");$("dictation").hidden=false;
    $("voiceState").textContent="正在启动麦克风…";$("finishVoice").disabled=true;
    box.blur();controls();
    // Finish is disabled until the native recorder is ready. Start at
    // Cancel so the next Tab reaches Finish without passing Stop.
    if(keyboard)$("cancelVoice").focus({preventScroll:true});
    try{
      const result=await native({action:"dictate",token:ctx.token,...(system?{system:true}:offline?{offline:true}:{})});
      if(dictation!==ctx||ctx.id!==version)return;
      if(typeof result!=="string"||!result.trim())throw Error("NO_SPEECH");
      const transcript=result.trim();
      const value=ctx.draft.slice(0,ctx.start)+transcript+ctx.draft.slice(ctx.end);
      if(box.value!==ctx.draft||!fitsMessage(value)){
        const reason=box.value!==ctx.draft?"草稿已更改，已保留你的编辑。":"插入后会超过 32 KiB，已保留原稿。";
        stopUI();
        return voiceError(reason,ctx,transcript);
      }
      stopUI(transcript);
    }catch(e){
      if(dictation!==ctx)return;
      stopUI();
      if(e.message==="OFFLINE")native({action:"cancelVoice",token:ctx.token}).catch(()=>{});
      voiceError(e.message,ctx);
    }finally{
      if(dictation===ctx)stopUI();
    }
  }
  // Start the clock on native capture readiness, not on the tap. Levels are
  // normalized locally. No PCM or model result goes through the transport.
  function stopMeter(){
    clearInterval(dictation?.timer);
    $("voiceMeter").hidden=true;$("voiceState").hidden=false;
    $("wave").replaceChildren();
  }
  function preview(token,partial){
    const ctx=dictation;
    if(!ctx||token!==ctx.token||ctx.finishing)return;
    if(!ctx.timer){
      const start=performance.now();
      const tick=()=>{
        const s=Math.floor((performance.now()-start)/1000);
        $("voiceTime").textContent=String(Math.floor(s/60)).padStart(2,"0")+":"+String(s%60).padStart(2,"0");
      };
      tick();ctx.timer=setInterval(tick,1000);
      $("voiceState").hidden=true;$("voiceMeter").hidden=false;
      $("finishVoice").disabled=false;
      $("wave").replaceChildren(...Array.from({length:48},()=>el("i")));
    }
    const hearing=$("hearing");
    if(hearing.textContent!==partial){
      hearing.textContent=partial;
      hearing.scrollTop=hearing.scrollHeight;
    }
  }
  function volume(token,level){
    if(!dictation?.timer||token!==dictation.token||dictation.finishing||!Number.isFinite(level))return;
    const wave=$("wave"),bar=wave.firstElementChild;
    bar.style.height=3+Math.round(25*Math.min(1,Math.max(0,level)))+"px";
    wave.append(bar);
  }
  // WKWebView and some Android WebViews only resize the visual viewport.
  // Use its visible rectangle once. Never subtract an already applied IME inset.
  function followViewport(){
    const viewport=window.visualViewport;
    if(!viewport)return;
    const style=document.body.style,panel=$("dialogBody");
    let frame,lastHeight,followButton=false;
    // A touch return from settings or the model menu restores a real
    // button even without a focus ring. Enter still activates it after
    // rotation. A subsequent pan or wheel scroll takes precedence.
    panel.addEventListener("focusin",({target})=>{
      followButton=target.matches(".settingsRows button,.deviceEdit,.taskDestination button,#taskPicker,#startTask");
    });
    for(const event of ["pointerdown","wheel"])
      panel.addEventListener(event,()=>{followButton=false;},{passive:true});
    function update(){
      frame=null;
      const clipped=viewport.scale===1&&viewport.height>0&&viewport.height<innerHeight-1;
      const h=clipped?Math.floor(viewport.height)+"px":"";
      const top=clipped?Math.round(viewport.offsetTop)+"px":"";
      document.body.classList.toggle("shortViewport",(clipped?viewport.height:innerHeight)<=292);
      if(style.height!==h||style.top!==top){
        const follow=current&&nearEnd();
        style.height=h;style.top=top;
        style.setProperty("--visible-height",h);
        style.setProperty("--visible-top",top);
        if(follow)end();
      }
      // A keyboard can shrink either viewport after the editor received
      // focus. Never pull it back while the user is just panning.
      const field=document.activeElement;
      if(viewport.scale===1&&viewport.height<lastHeight&&
         (field?.matches("#modal textarea")||field?.matches("#modal input")&&field.type==="text"||
          followButton&&panel.contains(field)&&field.matches("button")))
        field.scrollIntoView({block:"nearest"});
      lastHeight=viewport.height;
    }
    const schedule=()=>{frame??=requestAnimationFrame(update);};
    viewport.addEventListener("resize",schedule);
    viewport.addEventListener("scroll",schedule);
    window.addEventListener("resize",schedule);
    update();
  }
  // Growing attachments and decision panels can shrink the footer even
  // without a viewport event. When dictating, the transcript can grow and
  // the textarea loses focus. Keep recording and task controls together.
  function followDraft(){
    const footer=$("footer"),bar=footer.querySelector(".toolbar");
    const main=footer.parentElement;
    function fit(){
      const text=$("text");
      if(!dictation&&document.activeElement!==text)return;
      // A keyboard and pending approval can make the conversation itself
      // scroll. Fit the toolbar in that outer viewport as well as the footer.
      if(main.scrollHeight>main.clientHeight){
        const overflow=footer.getBoundingClientRect().bottom-main.getBoundingClientRect().bottom;
        if(overflow>0)main.scrollTop+=Math.ceil(overflow);
      }
      if(footer.scrollHeight<=footer.clientHeight)return;
      const box=footer.getBoundingClientRect();
      const entry=(dictation?$("cancelVoice"):text).getBoundingClientRect();
      // In a running turn Stop or Redirect can sit one row above Send.
      const control=$("stop").hidden?$("redirect"):$("stop");
      const top=Math.min(entry.top,control.getClientRects()[0]?.top??entry.top)-box.top;
      const bottom=Math.max(entry.bottom,bar.getBoundingClientRect().bottom)-box.bottom;
      if(top<0)footer.scrollTop+=Math.floor(top);
      else if(bottom>0)footer.scrollTop+=Math.min(Math.floor(top),Math.ceil(bottom)+3);
    }
    const hearing=$("hearing");
    const observer=new ResizeObserver(entries=>{
      if(dictation&&entries.some(e=>e.target===hearing))hearing.scrollTop=hearing.scrollHeight;
      fit();
    });
    observer.observe(hearing);observer.observe(footer);observer.observe(main);
    observer.observe($("decisions"));
    // A late receipt can move the focused draft inside a capped footer.
    observer.observe($("receipt"));
    observer.observe($("composer"));observer.observe($("dictation"));
    footer.addEventListener("focusin",e=>{
      if(e.target===$("text"))requestAnimationFrame(fit);
    });
  }
  // The WebView ends above the home indicator. Tell the local shell only
  // whether a full-width sheet reaches that edge. A nested picker, drawer
  // or a transition between two sheets must not reset the native backdrop.
  function followSheets(){
    let visible=false;
    const sheets=[$("modal"),$("fileViewer"),$("agentDialog"),$("agents")];
    const observer=new MutationObserver(()=>{
      const open=sheets.some(s=>s.open&&!s.classList.contains("navDrawer"));
      if(visible===open)return;
      visible=open;
      if(ios)window.webkit.messageHandlers.sheetVisible?.postMessage(open);
      else window.BridgeNative?.sheetVisible?.(open);
    });
    for(const sheet of sheets)observer.observe(sheet,{attributeFilter:["open","class"]});
  }
  function init(){
    followSheets();
    // Receipts grow upwards. Keep the toolbar under the user's thumb and
    // put retry actions before the draft in the accessibility order too.
    $("composer").before($("receipt"));
    followViewport();followDraft();
    Object.assign(errors,{APP_UNSUPPORTED:"当前手机应用不支持此操作，请先更新应用。",NO_HANDLER:"没有可用的系统应用处理此操作。",NO_SPEECH:"没有听清，请再试一次。",SPEECH_PERMISSION:"请在系统设置中允许麦克风和语音识别。",SPEECH_UNAVAILABLE:"当前设备未提供可用的系统语音识别服务。",SPEECH_FAILURE:"语音服务暂不可用，请检查网络和系统语言设置。",UPDATE_FAILED:"暂时无法连接 GitHub，请稍后重试。",BAD_UPDATE:"安装包校验失败，已停止安装。",SIGNATURE:"签名或应用标识与当前版本不同，无法覆盖安装。",INSTALL_PERMISSION:"如系统提示，请允许本应用安装更新，返回后再次点击「确认安装」。"});
    errors.SPEECH_BUSY="语音输入正忙，请稍后再试。";
    if(window.BridgeNative)Object.assign(errors,{
      UPDATE_STORAGE:"无法保存安装包。请检查手机剩余空间，清理后重新检查版本。",
      SPEECH_PERMISSION:"应用没有麦克风权限。请在应用权限中将麦克风设为「仅在使用时允许」，返回后点「重新听写」。",
      SPEECH_SERVICE_PERMISSION:"应用已有麦克风权限，但系统语音服务拒绝了请求。请检查默认语音服务及其麦克风权限。",
      SPEECH_AUDIO:"无法录音。请检查系统麦克风总开关，或关闭正在占用麦克风的应用。",
      SPEECH_LANGUAGE:"当前识别服务不支持系统语言，或尚未安装对应的离线语音包。",
      SPEECH_NETWORK:"系统识别服务网络不可用，请检查网络或离线语音包。",
      SPEECH_MODEL:"内置中文识别初始化失败。请确认手机有足够剩余空间，再重试。",
      SPEECH_UNAVAILABLE:"系统语音识别服务不可用，可使用内置中文离线识别。",
      NO_SPEECH:"没有听清。请检查系统麦克风总开关后再试。"
    });
    // Some WebViews apply :active only after touchend. Keep the press
    // on the original button and release it even if its contents change.
    let touching;
    for(const kind of ["pointerdown","pointerup","pointercancel"]){
      document.addEventListener(kind,event=>{
        if(!event.isTrusted||!event.isPrimary||event.pointerType!=="touch")return;
        touching?.classList.remove("touching");
        touching=kind==="pointerdown"?event.target.closest?.("button:enabled"):null;
        touching?.classList.add("touching");
      },true);
    }
    $("disconnect").onclick=()=>settings();
    // Inside one drawer visit, return to the same settings row on short screens.
    $("dialogBody").addEventListener("click",event=>{
      if(!drawerVisit||!$("computerPicker"))return;
      const item=event.target.closest("button");
      if(item)drawerVisit.settings={top:$("dialogBody").scrollTop,key:item.id||item.dataset.setting};
    },true);
    // Inline and deferred answers share these controls. A new question
    // alone must not interrupt dictation. Wait for the user to edit it.
    $("shell").addEventListener("focusin",e=>{
      if(e.target.matches(".answerField textarea"))coverComposer();
    });
    $("shell").addEventListener("click",e=>{
      if(e.target.closest(".answerField .choice"))coverComposer();
    });
    $("mic").onclick=()=>record();
    $("finishVoice").onclick=finish;$("cancelVoice").onclick=cancel;
    document.addEventListener("keydown",e=>{
      if(e.key!=="Escape"||!dictation||consumedKey(e)||document.querySelector("dialog[open]"))return;
      e.preventDefault();cancel();
    });
    $("welcomeSettings").hidden=false;$("welcomeSettings").onclick=()=>updates();
    window.voicePreview=preview;
    window.voiceLevel=volume;
    // Pulling down the Android notification shade can take window focus
    // without hiding the page. A full background cycle already refreshes it.
    let blurred=false;
    function resumeSettings(){
      blurred=false;
      if($("modal").open)for(const panel of $("modal").querySelectorAll(".noticeSettings,.systemPermissions"))
        panel.dispatchEvent(new Event("resume"));
    }
    window.addEventListener("blur",()=>{blurred=!document.hidden;});
    window.addEventListener("focus",()=>{if(blurred&&!document.hidden)resumeSettings();});
    document.addEventListener("visibilitychange",()=>{if(document.hidden)cancel();else resumeSettings();});
    // A hidden page can still be waiting for the system picker. Only
    // leaving the page retires a viewer and its unfinished native transfer.
    window.addEventListener("pagehide",()=>{cancel();messageFiles.close();});
    bindSheet($("modal"),closeSheet);
    bindSheet($("fileViewer"),messageFiles.close);
    bindSheet($("agentDialog"),closeChild);
    bindSheet($("agents"),closeAgents);
  }
  function bindSheet(dialog,close){
    dialog.addEventListener("click",e=>{
      if(e.target!==dialog)return;
      const rect=dialog.getBoundingClientRect();
      if(e.clientX<rect.left||e.clientX>rect.right||e.clientY<rect.top||e.clientY>rect.bottom)close();
    });
    let start;
    dialog.addEventListener("touchstart",e=>{
      const handle=dialog.classList.contains("navDrawer")?
        !e.target.closest("input,textarea,select,.fieldPicker,[contenteditable]"):e.target.closest(".dialogTop");
      // Leave dragging to the platform while the user pans a zoomed page.
      start=e.touches.length===1&&handle&&!(window.visualViewport?.scale>1)?e.touches[0]:null;
    },{passive:true});
    dialog.addEventListener("touchcancel",()=>{start=null;});
    dialog.addEventListener("touchend",e=>{
      if(!start)return;
      const dx=e.changedTouches[0].clientX-start.clientX,dy=e.changedTouches[0].clientY-start.clientY;
      start=null;
      if(dy < -48&&-dy>Math.abs(dx)*1.5&&dialog.querySelector("#outlinePanel"))dialog.querySelector("#outlinePanel").classList.add("tall");
      if(dialog.classList.contains("navDrawer")?dx < -64&&-dx>Math.abs(dy)*1.5:dy>60&&dy>Math.abs(dx))close();
    },{passive:true});
  }

  const sheets=new WeakMap();
  function tool(e,session=current.session,thread=current,previous){
    const row=previous||button("","activity",()=>{
      details(row.toolEvent,session,thread,row.closest("#decisions .decision"),row);
    });
    syncToolStatus(row,e);
    return row;
  }
  // Saved pages can copy projected fields, but never navigate or fetch records.
  function savedTool(e){
    const view=describeTool(e),row=el("details",null,"savedTool");
    row.append(el("summary"));
    syncToolStatus(row,e,view);
    row.ontoggle=()=>{
      if(!row.open||row.childElementCount!==1)return;
      const parts=toolPreview(e,view);
      if(hasToolRecord(e)||!parts.length)parts.push(el("p","完整记录需联网后在原会话中查看。","drawerHint"));
      row.append(...parts);
    };
    return row;
  }
  function details(e,session,thread,approval,source,body){
    const view=describeTool(e);
    const parts=[];
    const files=messageFiles.tool(e,thread,body);
    if(files)parts.push(files);
    const child=childLink(e,thread,body,source);
    if(child)parts.push(child);
    parts.push(...toolPreview(e,view,body,{linkQueries:true}));
    if(e.status==="unreported")parts.push(el("p","本轮已中断，未收到这次调用的结果。","drawerHint"));
    if(hasToolRecord(e))parts.push(recordButton(body,session,source));
    else if(!parts.length)parts.push(el("p","没有可查看的详情。请检查电脑端工作区权限。"));
    if(body){
      $("dialogTitle").textContent=view.title;
      updateRows(body,parts);
    }else{
      sessionModal(view.title,...parts);$("modal").classList.add("toolSheet");
      // A live tool can fill the sheet before the user releases Close.
      $("modal").classList.toggle("liveTool",e.status==="running");
    }
    sheets.set(parts[0],{approval,event:e,session,source});
  }
  function activeSheet(){
    if($("modal").open)return sheets.get($("dialogBody").firstElementChild);
  }
  function readingTool(){
    const sheet=activeSheet();
    return !!sheet&&!sheet.approval;
  }
  function updateSheet(event,approval){
    const body=$("dialogBody"),top=body.scrollTop;
    // Input can arrive above the output, and output above expanded metadata.
    // Keep the current block in view once the reader has scrolled into it.
    const restore=readingAnchor(body.querySelectorAll(".callMeta[open]"),body)||
      top&&readingAnchor(body.querySelectorAll(".part"),body);
    details(event,current.session,current,approval,activeSheet().source,body);
    if(restore)restore();else body.scrollTop=top;
  }
  function syncToolSheet(events,thread){
    const sheet=activeSheet();
    if(!sheet||sheet.approval||sheet.session!==thread.session)return;
    const group=sheet.source.closest(".steps");
    if(group)group.open=true;
    const old=sheet.event,rendered=sheet.source.toolEvent;
    if(!old.id)return;
    const retained=sheet.source.isConnected&&rendered&&callKey(rendered)===callKey(old);
    // A result can precede its input or final output. Follow a settled
    // call only while its exact, positioned row remains in this view.
    if(!["running","unreported"].includes(old.status)&&(!retained||old.position==null))return;
    // A retained call can move to an older page just as the run stops.
    const stopped=retained&&rendered.status==="unreported";
    if(!stopped&&old.pageEnd!=null)return;
    const shown=stopped?rendered:events.find(e=>e.kind==="tool"&&e.id===old.id&&e.turn===old.turn&&e.position===old.position);
    if(shown&&shown!==old&&json(shown)!==json(old))updateSheet(shown);
  }
  function syncApprovalSheet(cards){
    const sheet=activeSheet();
    if(!sheet?.approval)return;
    const event=sheet.approval.isConnected&&cards.get(sheet.approval)?.event;
    if(!event){dismiss();return;}
    if(event!==sheet.event)updateSheet(event,sheet.approval);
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
    if(!numbers(installed))throw Error("UPDATE_VERSION");
    if(typeof xml!=="string"||xml.length>1048576||/<!DOCTYPE/i.test(xml))throw Error("UPDATE_INVALID");
    const doc=new DOMParser().parseFromString(xml,"application/xml");
    if(doc.documentElement.localName!=="feed"||doc.querySelector("parsererror"))throw Error("UPDATE_INVALID");
    const prefix=releases+"/tag/";
    let latest=installed,seen=false;
    for(const link of doc.querySelectorAll("entry > link[rel='alternate']")){
      const href=link.getAttribute("href")||"";
      if(!href.startsWith(prefix))continue;
      const tag=href.slice(prefix.length);
      if(!numbers(tag))continue;
      seen=true;if(newer(tag,latest))latest=tag;
    }
    if(!seen)throw Error("UPDATE_EMPTY");
    return latest===installed?null:latest;
  }
  // The OS update belongs to the application, not to a settings page or computer.
  let updateDownload,updateCheck;
  // Reopening a page must not put a second request behind a slow check
  // on Android's single update worker. Sharing ends before any download.
  function checkVersion(version){
    if(updateCheck?.version===version)return updateCheck.promise;
    async function read(){
      const tag=nextTag(await native({action:"releases"}),version);
      // A manifest failure must not throw away an already validated tag.
      try{return {tag,asset:!handset.apk?null:await native({action:"checkAsset",tag:tag||version})};}
      catch(error){return {tag,error};}
    }
    const promise=read().finally(()=>{
      if(updateCheck?.promise===promise)updateCheck=null;
    });
    updateCheck={version,promise};
    return promise;
  }
  function byteSize(bytes){
    if(bytes>=1048576)return (bytes/1048576).toFixed(1)+" MiB";
    if(bytes>=1024)return (bytes/1024).toFixed(1)+" KiB";
    return bytes+" B";
  }
  function downloadMeter(){
    const panel=el("div",null,"downloadMeter"),bar=el("progress");
    const count=el("span"),speed=el("span"),stats=el("div");
    bar.setAttribute("aria-label","安装包下载进度");
    stats.append(count,speed);panel.append(bar,stats);panel.hidden=true;
    return {panel,show({bytes=0,total=0,speed:rate=0,verifying=false}){
      panel.hidden=false;
      if(total>0){
        bar.max=total;bar.value=bytes;
        count.textContent=Math.min(100,Math.floor(bytes*100/total))+"% · "+byteSize(bytes)+" / "+byteSize(total);
      }else{
        bar.removeAttribute("value");count.textContent=byteSize(bytes);
      }
      speed.textContent=verifying?"校验中":byteSize(rate)+"/s";
    }};
  }
  async function updates(parent){
    const pending=updateDownload;
    const info=el("p","正在读取版本…"),status=el("p","仅在你点检查时访问本项目的 GitHub Releases。");
    const actions=el("div"),meter=downloadMeter(),card=el("section",null,"releaseCard");
    const mark=el("span",null,"releaseMark");mark.append(icon("download"));
    card.append(mark,info,status,meter.panel);
    const link={action:"openLink",url:releases};
    const visit=launchButton("查看 GitHub 发布页","quiet wide",link);
    visit.id="phoneReleases";
    status.setAttribute("role","status");status.tabIndex=-1;
    function revealStatus(){
      if(inDialog(status)&&document.activeElement!==visit)status.scrollIntoView({block:"nearest"});
    }
    function offer(next){
      const focused=actions.contains(document.activeElement);
      // The next step can appear under the same finger, including resume after pause.
      actions.replaceChildren(guardRepeat(next));
      if(focused)status.focus({preventScroll:true});
      revealStatus();
    }
    settingsModal("应用更新",card,actions,guardRepeat(visit));parentPage(parent);
    const active=()=>actions.isConnected&&$("modal").open;
    try{
      const app=await native({action:"appInfo"});
      if(!active())return;
      if(!app?.version||!app.name)throw Error("BAD_FRAME");
      info.textContent=app.name+" · "+app.version;
      const retry=button("检查更新","primary wide",async()=>{
        status.textContent="正在检查 GitHub…";link.url=releases;
        let prefix="";
        revealStatus();
        try{
          const {tag,asset,error}=await checkVersion(app.version);
          if(!active())return;
          if(tag){link.url=releases+"/tag/"+tag;prefix=tag+" · ";}
          if(error)throw error;
          if(!tag){status.textContent="没有发现更新的版本。";return;}
          if(!handset.apk){
            status.textContent="发现 "+tag+"。"+(ios?"iPhone":"鸿蒙应用")+"需通过原签名分发渠道安装，请查看发布说明。";
            return;
          }
          if(!asset){status.textContent=tag+" 暂未提供适合此安装渠道的 APK。";return;}
          if(asset==="verified")return ready(tag);
          available(tag,asset.partial);
        }catch(e){
          if(active()){
            status.textContent=prefix+(updateProblems[e.message]||(e.message==="OFFLINE"?errors.UPDATE_FAILED:failure(e)));
          }
        }finally{revealStatus();}
      },{keepFocus:true});
      retry.id="phoneRecheck";
      function available(tag,partial,message){
        status.textContent=message||(partial>0?tag+" 已下载 "+byteSize(partial)+"，可以继续。":
          "发现 "+tag+"，下载后将校验安装包和签名。");
        offer(button(partial>0?"继续下载":"下载更新","primary wide",()=>{
          if(updateDownload)return;
          const transfer={tag,done:native({action:"downloadUpdate",tag})};
          updateDownload=transfer;
          return follow(transfer);
        },{keepFocus:true}));
      }
      function ready(tag){
        status.textContent=tag+" 已校验。安装会退出当前应用，请先保存草稿。";
        const install=button("确认安装","primary wide",async()=>{
          if(document.activeElement===install)status.focus({preventScroll:true});
          guardRepeat(install);
          try{
            await native({action:"installUpdate",tag});status.textContent="已打开系统安装界面。若已取消，可再次点击「确认安装」。";
          }catch(e){
            status.textContent=e.message==="OFFLINE"?"未能确认系统安装界面是否已打开，请先查看手机上的安装提示。":failure(e);
            // An evicted or rejected package cannot be reused by the installer.
            if(e.message==="BAD_UPDATE"||e.message==="SIGNATURE")offer(retry);
          }
          revealStatus();
        },{keepFocus:true});
        offer(install);
      }
      async function follow(transfer){
        const tag=transfer.tag;
        link.url=releases+"/tag/"+tag;
        let timer,finished=false;
        const pause=button("暂停下载","border wide",()=>{
          transfer.pause=native({action:"pauseUpdate",tag});
          pausing();
        });
        // Verification is terminal for this transfer. A reopened page must
        // not offer Pause while waiting for its first progress sample.
        function verifying(){
          transfer.verifying=true;
          status.textContent="正在校验 "+tag+"…";
          if(document.activeElement===pause){
            status.focus({preventScroll:true});
            revealStatus();
          }
          pause.hidden=true;
        }
        if(transfer.verifying)verifying();
        else status.textContent="正在下载并校验 "+tag+"…";
        offer(pause);
        if(transfer.pause&&!transfer.verifying)pausing();
        function pausing(){
          status.textContent="正在暂停…";
          pause.setAttribute("aria-disabled","true");
          transfer.pause.catch(()=>{
            transfer.pause=null;
            if(finished||!active()||transfer.verifying)return;
            status.textContent="暂时无法暂停下载，请重试。";
            pause.removeAttribute("aria-disabled");
          });
        }
        async function refresh(){
          if(finished||!active())return;
          if(!document.hidden){
            try{
              const sample=await native({action:"updateProgress",tag});
              if(finished||!active())return;
              if(Number.isFinite(sample?.bytes)){
                meter.show(sample);
                if(sample.verifying===true&&!transfer.verifying)verifying();
              }
            }catch{} // The transfer result is authoritative, even if a sample was lost.
          }
          if(!finished&&active())timer=setTimeout(refresh,500);
        }
        refresh();
        try{
          const result=await transfer.done;
          if(!active())return;
          if(result?.paused)available(tag,result.partial,result.partial?null:tag+" 下载已暂停，尚未收到数据。");
          else ready(tag);
        }catch(e){
          if(!active())return;
          if(e.message==="SIGNATURE"||e.message==="BAD_UPDATE")available(tag,0,failure(e));
          else{
            status.textContent=e.message==="UPDATE_STORAGE"?failure(e):
              "下载中断。请检查网络和手机剩余空间，然后重新检查版本。";
            offer(retry);
          }
        }finally{
          finished=true;clearTimeout(timer);meter.panel.hidden=true;
          if(updateDownload===transfer)updateDownload=null;
        }
      }
      if(pending)return follow(pending);
      actions.append(retry);retry.click();
    }catch(e){
      if(!active())return;
      info.remove();
      if(e.message==="APP_UNSUPPORTED"){
        status.textContent="当前手机应用不支持检查更新，请查看 GitHub 发布页。";
        return;
      }
      status.textContent="暂时无法读取本机版本。";
      offer(button("重试读取版本","primary wide",()=>updates(parent)));
    }
  }
  function settingStatus(symbol,text){
    const row=el("div",null,"settingsAccess");
    row.tabIndex=-1;
    row.append(icon(symbol),el("p",text));
    return row;
  }
  function replaceSetting(row,next,control=next){
    const focused=row.contains(document.activeElement);
    row.replaceWith(next);
    if(focused)control.focus({preventScroll:true});
  }
  function permissions(){
    const rows=el("div",null,"systemPermissions"),help=el("p","需要使用相应功能时，应用才会请求权限。","settingsHelp");
    const open=launchButton("打开应用设置","border wide",{action:"systemSettings"});
    settingsModal("系统权限",settingGroup("此设备",rows),help,open);
    parentPage(settings);
    const items=[["相机","扫码配对","camera"],["麦克风","语音输入","microphone"]];
    if(ios)items.push(["语音识别","将语音转为草稿","recognition"]);
    const fields=items.map(([name,use,key])=>{
      const row=el("div",null,"systemPermission"),label=el("span"),value=el("span","正在读取…");
      label.append(el("b",name),el("small",use));
      row.append(label,value);rows.append(row);
      return {key,value};
    });
    const tip=help.textContent;
    let revision=0;
    async function read(){
      const attempt=++revision;
      try{
        const status=await native({action:"permissionStatus"});
        if(!inDialog(rows)||attempt!==revision)return;
        for(const {key,value} of fields)value.textContent=typeof status[key]!=="boolean"?"未确认":status[key]?"已允许":"未允许";
        help.textContent=tip;
      }catch(e){
        if(!inDialog(rows)||attempt!==revision)return;
        for(const {value} of fields)value.textContent="未确认";
        help.textContent="暂时无法读取权限，请在系统设置中查看。";
      }
    }
    rows.addEventListener("resume",read);
    read();
  }
  function showGrant(scope,data){
    const range=data.machine?"整台电脑":data.workspace?data.project||"工作区":"仅当前任务";
    const {files,extra}=grantSummary(data);
    scope.replaceChildren("会话范围 · "+range,el("br"),"任务权限 · "+(data.write?"可发送消息":"仅查看"),
      el("br"),"文件范围 · "+files);
    if(extra)scope.append(el("br"),"附加权限 · "+extra);
  }
  function syncConnection(data){
    $("dialogBody").querySelector(".connectionPath")?.dispatchEvent(new CustomEvent("connectionchange",{detail:data}));
  }
  function syncSettings(previous,data){
    // Preserve the selected subpage, including any route test or update in progress.
    const scope=$("dialogBody").querySelector(".connectionGrant");
    if(scope&&online)showGrant(scope,data);
    else if(!!previous.decide!==!!data.decide||!!previous.write!==!!data.write)
      $("dialogBody").querySelector(".connectionOptions")?.dispatchEvent(new CustomEvent("grantchange",{detail:data}));
  }
  let routeWrite;
  async function settings(grant,connection=false){
    let routeError;
    if(routeWrite){
      const original=target,wait=el("p","正在保存连接策略…");
      settingsModal("设置",wait);drawerParent("#disconnect");
      try{await routeWrite;}catch(e){if(target===original)routeError=failure(e);}
      if(!inDialog(wait))return;
      grant=null;
    }
    // Forgetting a computer is local, even when the network is unavailable.
    const old=target,id=cycle,scope=el("p","正在读取权限…","connectionGrant"),options=el("div",null,"connectionOptions");
    const unknownPath="暂未确认连接路径";
    const route=el(connection?"p":"small",null,"connectionPath");
    const pathText=el("span","正在检查连接…");
    route.append(pathText);
    if(!connection)route.dataset.reserve=unknownPath;
    const access=settingStatus("layers","正在核对电脑权限…");
    const active=()=>id===cycle&&target===old&&inDialog(route);
    const automatic=old.v===2&&old.fallback==="forward";
    const policy=hostedVersion(old.v)?"自建中继 · P2P 优先":automatic?"P2P 优先 · 自动回切":old.v===2?"仅 P2P 直连":old.relay?"允许中继":"使用配对时的入口";
    const probe=el("p");probe.hidden=true;
    let routeCurrent=false,readError,offered,connectionError,relayUsage;
    // Only retire feedback from this page's failed connection check. A
    // later storage or notification error may already own the same footer.
    function reportConnection(message){
      if(!active())return;
      connectionError=document.createTextNode(message);
      $("dialogError").replaceChildren(connectionError);
    }
    function showPath(data){
      if(connection&&!data)scope.textContent=isConnecting()?"正在读取权限…":readError||"连接中断，暂时无法核对权限。";
      else if(connection&&!routeCurrent)showGrant(scope,data);
      // A saved v2 route stays editable offline. A v1 upgrade offer is
      // valid only for the host catalog that advertised it.
      if(connection&&old.v===1&&json(offered)!==json(data?.direct_target)){
        offered=data?.direct_target;
        routeChoice.replaceChildren();
        if(!switching)offerRoute(offered);
      }
      routeCurrent=!!data;
      relayUsage?.(routeCurrent);
      const label=({lan:"局域网直连",ipv6:"IPv6 直连",p2p:"公网 P2P 直连",forward:connection&&automatic?"自有服务器转发 · 后台尝试直连":"自有服务器转发",relay:"中继"})[data?.connection_path];
      const reason=({coordinator:"未收到协调服务回复",candidate:"未收到电脑的公网候选地址",peer:"未收到电脑的直连确认",route:"候选地址不可用",handshake:"直连握手未完成",validation:"直连授权检查未通过",network:"当前网络无法建立直连"})[data?.direct_probe];
      const diagnostic=automatic&&data?.connection_path==="forward"&&reason?"上次直连尝试 · "+reason:"";
      const path=isConnecting()?"正在检查连接…":(connection?"本次连接 · ":"")+(label||unknownPath);
      if(probe.textContent===diagnostic&&pathText.textContent===path)return;
      // A route change can add several lines above a visible policy action.
      const restore=connection&&automatic?readingAnchor(routeChoice.children,$("dialogBody")):null;
      probe.hidden=!diagnostic;
      probe.textContent=diagnostic;
      pathText.textContent=path;
      restore?.();
    }
    const routeChoice=el("div",null,"routeChoice");
    if(connection){
      const details=el("div",null,"connectionInfo");
      details.append(localPhoneLabel(),scope,el("p","连接策略 · "+policy),route,probe);
      if(hostedVersion(old.v))relayUsage=relayUI.usage(details,false);
      settingsModal("连接详情",settingGroup(el("span",computers.title(),"computerName"),details),routeChoice);
      parentPage(settings);
    }else{
      const versionLabel=el("small","正在读取版本…");
      options.append(access);
      const guide=settingRow("使用教程","info",()=>{
        if(!tour.replay())reportConnection("连接电脑后，再点「使用教程」。");
      });
      guide.id="replayTour";
      const saved=el("small");saved.id="cacheStatus";
      const offline=settingRow("离线阅读","document",()=>historyCache.policy(()=>settings()),saved);
      offline.id="offlineReading";
      settingsModal("设置",
        settingGroup("入门",guide),
        settingGroup("设备与连接",computers.shortcut(),...(execution.remote()||execution.rows().length>1?[execution.settings(settings)]:[]),settingRow("连接详情","globe",()=>settings(null,true),route)),
        settingGroup("任务与提醒",options,quotaDisplay.row(settings),...(execution.remote()?[]:[offline])),
        fileDisplay.options(),
        settingGroup("应用",...(handset.permissionPage?[settingRow("系统权限","shield",permissions)]:[]),
          settingRow("检查更新","refresh",()=>updates(settings),versionLabel)));
      drawerParent("#disconnect");
      historyCache.refresh();
      // Local version only. Opening settings does not fetch releases.
      native({action:"appInfo"}).then(app=>{
        if(!active())return;
        function showVersion(){
          if(!active())return;
          const pending=updateDownload;
          versionLabel.textContent=pending?(pending.verifying?"正在校验 ":pending.pause?"正在暂停 ":"正在下载 ")+pending.tag:app?.version||"版本未知";
        }
        showVersion();
        updateDownload?.pause?.catch(showVersion);
        updateDownload?.done.then(showVersion,showVersion);
      }).catch(()=>{versionLabel.textContent="版本未知";});
    }
    if(routeError)$("dialogError").textContent=routeError;
    // Refresh the displayed route from the actual shared stream, even if settings stay open.
    let switching=false,routeTimer,routeRevision=0;
    // A foreground or reconnect check already read the current path. Reuse
    // it even if opening settings is still waiting on the old connection.
    function verified(event){
      ++routeRevision;updatePath(event.detail);
    }
    route.addEventListener("connectionchange",verified);
    options.addEventListener("grantchange",verified);
    function updatePath(latest){
      if(!active())return;
      // The roster can fail while the initial grant or a route read is
      // pending. Dependent actions must follow the same check as the path.
      if(!online)latest=null;
      if(latest){readError=null;connectionError?.remove();}
      showOptions(latest);
      showPath(latest);
    }
    async function inspectRoute(){
      if(!active()||switching)return;
      if(!document.hidden&&online&&(automatic||hostedVersion(old.v)||!routeCurrent)){
        const revision=routeRevision;
        let latest,denied;
        try{latest=await readScope();}catch(e){denied=e.message==="DENIED";}
        if(revision===routeRevision&&active()&&!switching){
          if(denied)await recheckGrant();
          else updatePath(latest);
        }
      }
      if(active())scheduleRoute();
    }
    function scheduleRoute(){
      clearTimeout(routeTimer);
      if(!switching)routeTimer=setTimeout(inspectRoute,3000);
    }
    // Saved strict targets may be unreachable. The user can explicitly try
    // the same endpoint as a forwarder without scanning a second QR.
    function offerRoute(direct){
      if(old.relay===false&&direct?.v===2&&direct.relay===false&&direct.to?.id===old.to.id&&
          direct.rendezvous&&!Object.hasOwn(direct,"token")){
        const next={v:2,relay:false,to:direct.to,rendezvous:direct.rendezvous};
        if(!automatic)next.fallback="forward";
        routeChoice.append(settingRow(automatic?"切换为仅 P2P 直连":"启用 P2P 优先与自动转发","globe",async()=>{
          switching=true;
          try{
            const rows=await native({action:"rpc",target:next,body:{op:"list"}});
            if(!Array.isArray(rows))throw Error("OFFLINE");
            if(!active())return;
            // A foreground check can retire a temporary v1 offer while
            // its probe is still in flight. Never persist the old endpoint.
            if(old.v===1&&json(offered)!==json(direct)){
              $("dialogError").textContent="电脑的直连入口已变化，本次未切换。";
              return;
            }
            routeWrite=computers.updateRoute(next);
            try{await routeWrite;}finally{routeWrite=null;}
            if(target===old&&id===cycle){
              if(active())dismiss();
              changeRoute(next);
            }
          }catch(e){
            if(automatic&&e.message==="DIRECT_FAILED")throw Error("上次未能切换为仅 P2P 直连，连接策略未更改。");
            throw e;
          }finally{
            switching=false;
            // A slow probe may have consumed the offline recovery timer.
            if(active()){
              if(old.v===1&&!routeChoice.querySelector("button"))offerRoute(offered);
              scheduleRoute();
            }
          }
        }),el("p",automatic?"仅直连模式在打洞失败时将无法连接。":"直连不可用时经自有服务器转发，直连恢复后自动切回。验证成功才保存。"));
      }
    }
    if(connection&&old.v===2)offerRoute(old);
    // Stopping the local service must not wait for an unreachable computer.
    const allowAlerts=!execution.remote()&&!connection&&handset.alerts?noticeSettings(options,old,active,reportConnection):null;
    if(!connection&&drawerVisit?.settings){
      const restore=drawerVisit.settings,body=$("dialogBody");
      delete drawerVisit.settings;
      const item=restore.key==="layers"?access:Array.from(body.querySelectorAll("button")).find(b=>(b.id||b.dataset.setting)===restore.key);
      restoreSetting(item,restore.top);
    }
    // Replace only the affected row. Keep the scroll, local status and other controls intact.
    function showOptions(value){
      if(connection)return;
      if(value?.workspace&&value.write){
        if(access.isConnected){
          const defaults=settingRow("新任务默认设置","layers",()=>taskDialog(true));
          replaceSetting(access,defaults);
        }
      }else{
        access.lastChild.textContent=value?"未获新任务设置权限。":
          isConnecting()?"正在核对电脑权限…":"无法核对电脑权限。";
        if(!access.isConnected)replaceSetting(options.firstElementChild,access);
      }
      allowAlerts?.(value?!!(value.write&&value.decide):null);
    }
    let result;
    // A scope read started offline could hold up the next successful roster.
    // Show local settings immediately and let that roster verify the grant.
    try{if(online)result=grant||await (!catalog&&catalogRequest?.generation===cycle?catalogRequest.promise:readScope());}
    catch(e){if(!routeRevision)readError=failure(e);}
    if(!active())return;
    if(!routeRevision)updatePath(result);
    scheduleRoute();
  }
  let noticeWrite;
  function noticeSettings(options,old,active,reportConnection){
    const state=settingStatus("bell","正在检查后台提醒…"),panel=el("div");
    const help=el("div",null,"noticeHelp");
    const note="切换电脑后需重新开启。",hint=el("p",note);
    const codex=el("p","已有 Codex 终端还需开启「接收审批与提问」。");
    const grant=el("p","允许发送消息和处理审批后，可在这里开启提醒。");
    const retry=el("p","重试只核对本机状态，不会开启或关闭提醒。");
    // Android can answer before or after the grant. Reserve the help
    // space, but do not infer a rejected permission from a pending read.
    help.style.visibility="hidden";
    help.append(hint,codex,grant,retry);
    function explain(action,reason){
      syncPlainText(hint,action);
      for(const line of [codex,grant,retry])line.style.visibility=line===reason?"":"hidden";
      help.style.visibility="";
    }
    let enabled,revision=0,changing=false,allowed;
    const unconfirmed="暂时无法确认本机提醒状态，请重新打开设置核对。";
    // Keep the resume listener attached while the grant is unavailable.
    // A failed local read must replace the old state with a reachable retry.
    function present(message){
      const focused=panel.contains(document.activeElement);
      if(message)state.lastChild.textContent=message;
      toggle.hidden=!!message;
      state.hidden=!message;
      if(focused)(message?state:toggle).focus({preventScroll:true});
    }
    function show(value){
      if(typeof value!=="boolean")throw Error("暂时无法读取后台提醒状态。");
      enabled=value;
      help.hidden=false;
      if(enabled||allowed)explain(note,codex);
      else if(allowed===undefined)help.style.visibility="hidden";
      else explain(allowed===false?"请用电脑核对手机授权。":"连接电脑后可核对权限。",grant);
      if($("dialogError").textContent===unconfirmed)$("dialogError").textContent="";
      if(!enabled&&!allowed)return present("后台审批提醒已关闭。");
      toggle.replaceChildren(icon("bell"),el("span","后台审批提醒"),el("i",null,"noticeSwitch"));
      toggle.setAttribute("role","switch");
      toggle.setAttribute("aria-checked",String(enabled));
      present();
    }
    // The persistent notification can stop alerts outside this page. Only
    // refresh the mounted panel, never race the system permission prompt.
    async function read(){
      if(!active()||changing)return;
      const id=++revision;
      toggle.setAttribute("aria-disabled","true");
      try{
        // Reopening settings can overlap an Android permission result. Wait only
        // for this connection, then ask the OS for its current service state.
        if(noticeWrite?.target===old)await noticeWrite.promise.catch(()=>{});
        if(!active()||id!==revision)return;
        const value=await native({action:"notifications"});
        if(active()&&id===revision)show(value);
      }catch(e){
        if(!active()||id!==revision)return;
        enabled=undefined;
        help.hidden=e.message==="APP_UNSUPPORTED";
        toggle.removeAttribute("role");toggle.removeAttribute("aria-checked");
        toggle.replaceChildren(icon("bell"),"重试读取后台提醒");
        explain("无法读取本机提醒状态。",retry);
        present(help.hidden?"请更新应用以使用后台提醒。":null);
      }finally{if(id===revision)toggle.removeAttribute("aria-disabled");}
    }
    async function change(){
      if(enabled===undefined)return read();
      changing=true;
      try{
        if(!enabled){
          try{await rpc("alerts");}
          catch(e){
            if(connectionInterrupted(e))return reportConnection(failure(e));
            if(active()&&e.message==="DENIED")await recheckGrant();
            throw e;
          }
        }
        if(!active()||!enabled&&!allowed)return;
        const promise=native({action:"notifications",enabled:!enabled,peer:old.to.id});
        noticeWrite={target:old,promise};
        try{
          const value=await promise;
          if(active()){show(value);$("dialogError").textContent="";}
        }catch(e){
          if(e.message==="OFFLINE")throw Error(unconfirmed);
          throw e;
        }finally{if(noticeWrite?.promise===promise)noticeWrite=null;}
      }finally{changing=false;}
    }
    const toggle=button("重试读取后台提醒","settingsItem",change,{keepFocus:true});
    toggle.prepend(icon("bell"));
    toggle.hidden=true;
    hint.setAttribute("role","status");
    panel.className="noticeSettings";
    panel.addEventListener("resume",read);
    panel.append(toggle,state);
    options.append(panel,help);
    read();
    return value=>{
      if(allowed===value)return;
      const changed=allowed!==undefined;
      allowed=value;
      if(enabled===false)show(false);
      // The Android service can stop independently after a grant denial.
      if(changed&&!changing&&!help.hidden)read();
    };
  }
  return {init,settings,syncSettings,syncConnection,cameraProblem,controls:sync,tool,savedTool,readingTool,syncApprovalSheet,syncToolSheet,updates,cancel,coverComposer,afterDictation,consumeRecordedDraft,recording:()=>!!dictation,nextTag};
})();
