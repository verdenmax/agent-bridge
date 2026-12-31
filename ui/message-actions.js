//! Guide: docs/components/clients.md
"use strict";
// Device-only affordances. Capture the selected message value, never serialize
// the row, a transcript, a thread ID or HTML from a conversation.
const messageActions=(()=>{
  let reading,hold,readError,sharing;
  const live=button=>button.isConnected&&!button.closest("[hidden]")&&
    (!button.closest("dialog")||button.closest("dialog").open);
  function clearHold(){clearTimeout(hold?.timer);hold=null;}
  // Following new output can scroll the reader under a stationary finger.
  document.addEventListener("scroll",event=>{
    if(hold&&event.target.contains(hold.target))clearHold();
  },true);
  // A saved page can expire while its menu, a local copy or speech is open.
  // A newer live row may be in the same reader. Only retire saved actions.
  function savedActions(){
    const menu=$("choicePanel").open&&document.querySelector(".messageMore[aria-expanded=true]");
    const sheet=$("modal").open&&$("dialogBody").querySelector(".messageEdit,.sharePreview");
    return [{until:menu?.savedUntil,close:pickers.close},{until:sheet?.savedUntil,close:dismiss},
      {until:reading?.source.savedUntil,close:stop}].filter(action=>action.until);
  }
  function bind(bubble,footer,readText,truncated,savedUntil){
    const more=button("","quiet messageMore",()=>menu());
    more.savedUntil=savedUntil;
    more.title="消息操作";more.setAttribute("aria-label",more.title);
    more.setAttribute("aria-haspopup","dialog");more.append(icon("more"));footer.append(more);
    function menu(at){
      clearHold();
      if(!live(more))return;
      // Keep this menu and its editor/share preview on one explicit snapshot.
      const text=readText(),waiting=mobile&&phone.recording();
      const entries=[
        ["copy",truncated?"复制可见部分":"复制",async()=>{await copyText(text,footer);if(live(more)&&!$("modal").open)flash("已复制",footer);}],
        ["select","选择文本",()=>edit(text,savedUntil)],
      ];
      if(handset.speech)entries.push(
        ()=>reading?.source===more?["stop","停止朗读",stop]:
          mobile&&phone.recording()?["speaker","朗读（转写中）",null]:["speaker","朗读",()=>speak(more,text)]);
      if(handset.richShare||fitsBytes(json({action:"shareMessage",format:"text",text}),plainLimit))
        entries.push(["share","分享",()=>share(text,truncated,savedUntil),"›"]);
      const refresh=pickers.actions(more,[entries],()=>live(more),"消息操作",null,at);
      if(reading?.source===more)reading.refresh=refresh;
      if(waiting)phone.afterDictation(refresh);
    }
    bindHold(bubble,menu,event=>event.target.closest("button,a,summary,input,textarea,select"));
  }
  function bindHold(bubble,menu,interactive=()=>false){
    const point=event=>({left:event.clientX,top:event.clientY,bottom:event.clientY});
    const invoke=at=>{
      clearHold();
      if(live(bubble)&&!$("choicePanel").open)menu(at);
    };
    bubble.oncontextmenu=event=>{
      if(interactive(event)||!mobile&&window.getSelection()?.toString())return;
      event.preventDefault();
      invoke(point(event));
    };
    // Some WebViews do not translate a keyboard menu request to contextmenu.
    bubble.addEventListener("keydown",event=>{
      if(event.target!==bubble||event.altKey||event.ctrlKey||event.metaKey||consumedKey(event))return;
      if(event.key!=="ContextMenu"&&!(event.shiftKey&&event.key==="F10"))return;
      event.preventDefault();
      if(!event.repeat)invoke();
    });
    bubble.onpointerdown=event=>{
      // A nested file link owns its own hold. Let it finish when this
      // same event bubbles to the surrounding message.
      if(interactive(event))return;
      clearHold();
      if(event.pointerType==="mouse"||!event.isPrimary)return;
      const at=point(event),page=sheetPage;
      // A permission error can open another dialog under a stationary finger.
      hold={id:event.pointerId,type:event.pointerType,target:event.target,at,timer:setTimeout(()=>{
        if(page===sheetPage)invoke(at);else clearHold();
      },480)};
    };
    // A WebView can emit a compatibility mouse move during a touch hold.
    const ownsHold=event=>hold&&event.pointerId===hold.id&&event.pointerType===hold.type;
    bubble.onpointermove=event=>{
      if(ownsHold(event)&&Math.hypot(event.clientX-hold.at.left,event.clientY-hold.at.top)>10)clearHold();
    };
    bubble.onpointerup=bubble.onpointercancel=bubble.onpointerleave=event=>{if(ownsHold(event))clearHold();};
  }
  // Keep edits local to this one invocation. The clipboard shortcut also
  // works without having to open the system selection toolbar.
  function edit(text,savedUntil){
    const field=el("textarea",null,"messageEdit");
    field.savedUntil=savedUntil;
    field.value=text;field.spellcheck=false;
    const original=field.value; // The textarea normalizes CRLF to LF.
    field.rows=Math.max(4,Math.min(14,original.split("\n").length+Math.floor(original.length/24)));
    field.setAttribute("aria-label","临时编辑的消息");
    const reset=button("还原","quiet",()=>{field.value=original;field.setSelectionRange(0,0);field.scrollTop=0;sync();});
    const all=button("全选","quiet",()=>{field.focus();field.select();sync();});
    const copy=button("","primary",async()=>{
      const {value,selectionStart:start,selectionEnd:end}=field;
      await copyText(value.slice(start,end)||value,bar);
      if(!inDialog(field))return;
      if(field.value!==value||field.selectionStart!==start||field.selectionEnd!==end)
        return flash("已复制点击时的内容",bar);
      dismiss();flash("已复制");
    },{keepFocus:true});
    const sync=()=>{
      copy.textContent=field.selectionStart!==field.selectionEnd?"复制所选":"复制全文";
      copy.disabled=all.disabled=!field.value;reset.disabled=field.value===original;
    };
    field.oninput=field.onselect=field.onkeyup=field.onmouseup=field.onselectionchange=sync;
    const bar=el("div",null,"row messageEditActions");
    bar.append(all,reset,copy);
    sessionEditor(()=>true,"选择文本",el("p","修改不影响原消息。","editHint"),field,bar);
    $("modal").classList.add("textSheet");
    field.scrollTop=0;sync();
  }

  function ended(token,code){
    if(reading?.token!==token)return;
    const {source,control,refresh}=reading;
    control.remove();reading=null;
    refresh?.();
    if(code&&live(source)){
      readError=flash("朗读失败，请检查系统语音引擎和语言包。",source.closest("dialog")||document.body);
    }
  }
  function stop(){
    clearHold();
    readError?.remove();readError=null;
    if(!reading)return;
    const {token}=reading;
    ended(token);
    if(mobile)native({action:"stopReading",token}).catch(()=>{});
    else window.speechSynthesis?.cancel();
  }
  // The host can expand a single message to 640 KiB. Only local PDF
  // rendering can accept that payload, never an intent extra or a host RPC.
  const plainLimit=99000;
  function checked(request){
    const document=request.action==="shareMessage"&&request.format==="pdf";
    if(!fitsBytes(json(request),document?641*1024:plainLimit))
      throw Error(request.action==="readMessage"?"这条消息过长，无法朗读全文。":"这条消息过长，可在「选择文本」中复制片段。");
    return request;
  }
  async function speak(source,text){
    if(mobile&&phone.recording())throw Error("请先完成或取消语音输入。");
    // An unreadable replacement must not stop the message already playing.
    const token=nonce(),request=mobile&&checked({action:"readMessage",text,token});
    stop();
    const control=button("停止朗读","quiet readStop",stop);
    control.prepend(icon("stop"));
    const close=source.closest("#agentDialog")?.querySelector("#agentClose");
    if(close)close.before(control);
    else document.querySelector("main header").append(control);
    reading={source,token,control};
    try{
      if(mobile)await native(request);
      else{
        if(!window.speechSynthesis)throw Error("当前浏览器不支持朗读。");
        const item=new SpeechSynthesisUtterance(text);
        item.onend=()=>ended(token);
        item.onerror=()=>ended(token,true);
        window.speechSynthesis.speak(item);
      }
    }catch(err){
      if(reading?.token!==token)return;
      ended(token);throw err;
    }
  }
  window.messageReadEnded=ended;
  document.addEventListener("visibilitychange",()=>{if(document.hidden)stop();});
  function cancelShare(){sharing?.abort();}
  window.addEventListener("pagehide",()=>{stop();cancelShare();});

  function share(text,truncated,savedUntil){
    const intro=el("p",truncated?"仅分享当前可见的这部分文字。":"只包含这条消息，不附带其他对话。");
    const preview=el("pre",text,"sharePreview");
    preview.savedUntil=savedUntil;
    readingBlock(preview,"待分享的原文");
    const choices=el("div",null,"shareChoices");
    const pdfOnly=mobile&&!fitsBytes(json({action:"shareMessage",format:"image",text}),plainLimit);
    // The browser may expose Web Share but reject this particular text.
    // Keep the label and the operation aligned for the lifetime of the preview.
    let webShare=!mobile&&!!navigator.share;
    if(webShare&&navigator.canShare){
      try{webShare=navigator.canShare({text});}catch{webShare=false;}
    }
    const formats=pdfOnly?[]:[["text",mobile||webShare?"分享文本":"复制文本"]];
    if(handset.richShare){
      if(!pdfOnly)formats.push(["image",mobile?"分享图片":"保存图片"]);
      formats.push(["pdf",mobile?"分享 PDF":"打印或另存为 PDF"]);
    }
    for(const [format,label] of formats){
      const action=button(label,"border wide",async()=>{
        if(!inDialog(choices)||choices.hasAttribute("aria-disabled"))return;
        choices.setAttribute("aria-disabled","true");$("dialogError").textContent="";
        try{
          if(mobile){
            const request=checked({action:"shareMessage",format,text});
            const controller=sharing=new AbortController();
            action.textContent="正在准备…";
            try{await native(request,controller.signal);}
            finally{
              if(sharing===controller)sharing=null;
              action.textContent=label;
            }
          }
          else if(format==="text"){
            if(webShare)await navigator.share({text});
            else{
              await copyText(text,choices);
              if(inDialog(choices)){dismiss();flash("已复制");}
              return;
            }
          }else if(format==="image")await saveImage(text,choices);
          else printMessage(text);
          if(inDialog(choices))dismiss();
        }catch(err){
          if(mobile&&err.message==="BUSY")throw Error("正在准备另一条分享，请稍后重试。");
          if(err.message==="SHARE_TIMEOUT")throw Error("准备分享超时，请先查看系统分享面板。");
          if(err.name==="AbortError"||err.message==="CANCELLED")return;
          if(webShare&&format==="text")throw Error("浏览器无法分享这条消息。可返回消息菜单复制文字，或另存为 PDF。");
          throw err;
        }
        finally{choices.removeAttribute("aria-disabled");}
      },{keepFocus:true});
      choices.append(action);
    }
    if(pdfOnly)intro.append(" 这条消息很长，可将全文分页分享为 PDF。");
    else if(text.length>1800||text.split("\n").length>60)intro.append(" 长消息建议使用 PDF，可自动分页。");
    sessionModal("分享这条消息",intro,preview,choices);
    $("modal").classList.add("textSheet");
  }
  function printMessage(text){
    const page=el("pre",text,"printMessage");document.body.append(page);
    try{window.print();}finally{page.remove();}
  }
  async function saveImage(text,origin){
    const canvas=el("canvas"),ctx=canvas.getContext("2d");
    if(!ctx)throw Error("当前浏览器无法生成图片。");
    const font="30px system-ui",lines=[];
    ctx.font=font;
    const parts=Intl.Segmenter?new Intl.Segmenter(undefined,{granularity:"grapheme"}):null;
    for(const line of text.split(/\r?\n/)){
      let run="";
      for(const item of parts?parts.segment(line):line){
        const ch=parts?item.segment:item;
        if(run&&ctx.measureText(run+ch).width>984){lines.push(run);run="";}
        run+=ch;
        if(lines.length>165)break;
      }
      lines.push(run);
      if(lines.length>165)throw Error("图片过长，请选择 PDF。");
    }
    canvas.width=1080;canvas.height=lines.length*48+96;
    ctx.fillStyle="white";ctx.fillRect(0,0,canvas.width,canvas.height);
    ctx.fillStyle="#202124";ctx.font=font;ctx.textBaseline="top";
    lines.forEach((value,i)=>ctx.fillText(value,48,48+i*48));
    const blob=await new Promise(resolve=>canvas.toBlob(resolve,"image/png"));
    if(!blob)throw Error("无法生成图片，请选择 PDF。");
    if(!inDialog(origin))return;
    const link=el("a");link.download="message.png";link.href=URL.createObjectURL(blob);
    link.click();setTimeout(()=>URL.revokeObjectURL(link.href),30000);
  }
  return {bind,bindHold,stop,cancelShare,savedActions};
})();
