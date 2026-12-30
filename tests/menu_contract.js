// Run the shipped menu in Chromium, Android WebView and iOS WKWebView.
// Feed the same host capabilities to each. No network requests or stored grants.
(() => {
  const trigger = $("commands"), panel = $("choicePanel"), shell = $("shell");
  const before = [current, snapshot, catalog, online, trigger.hidden, trigger.disabled, shell.hidden];
  const cases = [
    ["codex", "active", ["fork", "rename", "steer"], ["重命名", "新建分支"]],
    ["codex", "idle", ["fork", "rename", "compact", "review", "close"],
      ["重命名", "新建分支", "压缩上下文", "审查本地修改", ...(mobile ? [] : ["断开 Bridge 连接"])]],
    ["claude", "active", ["fork"], ["新建分支"]],
    ["antigravity", "active", ["fork"], ["新建分支"]],
    ["antigravity", "idle", [], []],
    ["codex", "history", [], ["新建分支"]],
    ["codex", "history", [], [], false],
  ];
  try {
    trigger.disabled = trigger.hidden = shell.hidden = false;
    online = true;
    for (const [engine, state, actions, expected, write = true] of cases) {
      catalog = {workspace:true, machine:true, write};
      current = {engine, state, actions, managed:state !== "history", session:"menu-test",
        can_fork:state === "history", can_pin:write, project:"sample"};
      snapshot = {active_turn:state === "active" ? "turn" : null};
      trigger.click();
      const labels = [...panel.querySelectorAll(".actionRow span")].map(el => el.textContent);
      const wanted = ["复制", "会话详情", ...expected, ...(write ? ["置顶"] : [])];
      if (!panel.open || labels.length !== wanted.length || !wanted.every(l => labels.includes(l))) {
        throw Error(engine + "/" + state + " menu: " + labels.join(", "));
      }
      pickers.close();
      if(!write){
        for(const [connected,state] of [[true,"仅可查看"],[false,"离线"]]){
          online=connected;commandMenu("status");
          const text=$("dialogBody").textContent;
          if(!text.includes(state)||text.includes("/history"))throw Error("unusable command in "+state);
          dismiss();
        }
        online=true;
      }
      if(engine==="claude"){
        current={...current,managed:false,actions:["send_peer","fork"]};
        controls();
        if($("send").getAttribute("aria-label")!=="排队发送协作消息"||!$("text").placeholder.includes("排队"))
          throw Error("queued Claude input indistinguishable from ordinary send");
        commandMenu("help");
        const text=$("dialogBody").textContent;
        if(!text.includes("原终端处理")||!text.includes("/history"))throw Error("missing Claude command help");
        dismiss();
        current={...current,state:"busy",readonly_reason:"READ_ONLY",actions:["history","fork"]};
        snapshot={...snapshot,active_turn:null};controls();
        if(!$("text").disabled||!canBranch(current)||$("text").placeholder.includes("可发送"))
          throw Error("read-only Claude terminal offered a draft for a nonexistent send channel");
      }
      if(engine==="antigravity"&&state==="idle"){
        // The first watch and the device roster can disagree briefly. Keep
        // this same details sheet open while the phone loses only this task.
        const text=$("text"),draft=text.value;
        try{
          current.actions=["history","send"];text.value="draft";
          snapshot=null;controls();commandMenu("status");
          const info=$("dialogBody");
          if(!info.textContent.includes("同步"))throw Error("first watch not pending");
          snapshot={events:[],offline:false};controls();
          if(!info.textContent.includes("/status")||$("send").disabled)throw Error("details did not settle");
          snapshot.offline=true;controls();
          if(!online||!text.disabled||!$("send").disabled||$("live").textContent!=="离线"||
            !info.textContent.includes("离线")||info.textContent.includes("/status")||text.value!=="draft")
            throw Error("engine outage treated as an available task");
          delete snapshot.offline;current.state="offline";current.actions=["history"];controls();
          if($("live").textContent!=="离线"||!text.disabled)throw Error("offline roster still syncing");
        }finally{dismiss();text.value=draft;}
      }
      if (actions.includes("review")) {
        // Watch can report a new turn before the idle list is replaced.
        trigger.click();
        snapshot.active_turn="elsewhere";controls();
        if(panel.open)throw Error("stale idle menu");
        trigger.click();
        if(!panel.open||/压缩|审查|断开/.test(panel.textContent)||
          !panel.textContent.includes("重命名")||!panel.textContent.includes("新建分支"))
          throw Error("idle-only actions during a turn");
        pickers.close();
        snapshot.active_turn=null;
        const pending = {session:current.session, control:"review", check:true, message:"未收到回执"};
        unconfirmed.add(pending);
        try {
          commandMenu("review");
          if (!$("dialogBody").textContent.includes("查询状态") || !$("dialogBody").textContent.includes("仍要再次执行"))
            throw Error("repeat review without receipt");
          dismiss();
          commandMenu("compact");
          if ($("dialogBody").textContent.includes("查询状态"))throw Error("unrelated control blocked");
        } finally {
          dismiss();
          unconfirmed.delete(pending);
        }
        // A newer message can own the footer while a fork still needs checking.
        const fork={session:current.session,fork:true,check:true,message:"未收到回执"};
        unconfirmed.add(fork);
        try{
          trigger.click();
          const check=[...panel.querySelectorAll(".actionRow")].find(b=>b.textContent==="核对分支");
          if(!check||panel.textContent.includes("新建分支"))throw Error("unguarded fork");
          check.click();
          const text=$("dialogBody").textContent;
          if(!text.includes("查询状态")||!text.includes("仍要新建分支"))throw Error("lost fork receipt");
        }finally{dismiss();unconfirmed.delete(fork);}
      }
    }
    trigger.click();
    [...panel.querySelectorAll(".actionRow")].find(b=>b.textContent.includes("复制")).click();
    if(panel.getAttribute("aria-label")!=="复制"||!window.bridgeBack()||!panel.open||
      panel.getAttribute("aria-label")!=="会话操作"||!window.bridgeBack()||panel.open)
      throw Error("back must leave one menu level at a time");
    // Revealing Reset must not move the slider or cover the opener.
    {
      const model=el("select"),effort=el("select");
      model.append(new Option("",""),new Option("Demo","demo"));
      pickers.models(trigger,[{id:"demo",efforts:["low","high"]}],model,effort,
        {model:"demo",effort:"high"},()=>{},()=>true);
      const range=$("effortRange"),height=panel.scrollHeight,y=range.getBoundingClientRect().top;
      range.click();
      if(model.value||effort.value)throw Error("inherited effort became an override");
      range.value="0";range.dispatchEvent(new Event("input"));
      if(effort.value!=="low"||panel.scrollHeight!==height||range.getBoundingClientRect().top!==y)
        throw Error("changing effort moved the picker");
      pickers.close();
    }
    // A moved thread has one visible entry. Its log is still an
    // independent read handle and may have a different title and pin.
    const savedRoster=roster;
    catalog={workspace:true,machine:true,write:true};
    for(const engine of ["codex","claude","antigravity"]){
      const old={engine,session:"log-before",thread_ref:"ref-test",state:"history",
        project:"C:\\Users\\sample",title:"Original title",actions:["transcript"],pinned:true};
      try{
        const live={...old,session:engine+"-now",project:"C:\\work\\example",title:"Active title",
          actions:["send"],state:"idle",managed:false,pinned:false};
        const idle={...old,state:"idle",session:"task-before",managed:true};
        if(engine==="antigravity")live.managed=true;
        if(engine==="antigravity"){
          roster=[];
          if(!writerBusy(old,{writer_busy:true}))throw Error("external ACP writer was ignored");
        }
        roster=live.managed?[live]:[idle,live];
        const search=document.createElement("input"),panel=historyPanel(search);
        panel.activity({projects:[old.project],items:[old],total:1,desktop_active:[old.session]},[old]);
        const rows=topTasks(panel);
        if(rows.length!==1||rows[0].session!==live.session||rows[0].project!==live.project||
          taskTitle(rows[0])!==live.title||connected(old)!==live||writerBusy(old,{writer_busy:true}))
          throw Error("moved "+engine+" entry lost its live binding");
        const project=panel.root.querySelector("select");
        for(const [path,term,expected] of [[old.project,"",0],[live.project,"",1],["","Original title",1],
          ["",old.session,1],[old.project,old.session,0]]){
          project.value=path;search.value=term;panel.redraw();
          if(project.value!==path||topTasks(panel).length!==expected||panel.root.querySelector(".entry"))
            throw Error("moved "+engine+" entry failed project or title filter");
          if(expected&&panel.root.querySelector(".results").textContent.includes("没有匹配"))
            throw Error("a live match should not show an empty search");
        }
        if(engine==="codex"){
          project.value="";live.project=old.project;search.value=old.title;
          if(panel.matches(live))throw Error("previous Codex name shadowed a rename");
          search.value=old.session;
          if(!panel.matches(live))throw Error("rename lost archive ID");
        }
        for(const other of [{engine:"other"},{thread_ref:"another"},{thread_ref:null}]){
          if(connected({...old,...other}))throw Error("unrelated live binding");
        }
      }finally{roster=savedRoster;namesByThread.delete(threadKey(old));renderList();}
    }
    // The roster and watch can each arrive first. A running turn must not
    // move the phone header or briefly leave an empty action slot.
    if(mobile){
      // A roster refresh can replace project options while the menu is open.
      // The label alone cannot distinguish two projects with the same name.
      const store=el("select"),choice=pickers.field(store,"按项目筛选");
      const projects=(...values)=>{
        store.replaceChildren(...values.map(path=>new Option("工作区",path)));
        choice.sync();
      };
      let changes=0;
      store.onchange=()=>changes++;
      projects("/a","/b");
      modal("项目",choice.node);
      choice.trigger.click();
      if(!panel.open||store.getClientRects().length||!panel.querySelector('[aria-checked="true"]'))
        throw Error("system picker exposed");
      projects("/a","/c","/b");
      panel.querySelectorAll('[role="radio"]')[1].click();
      if(store.value!=="/b"||changes!==1||panel.open)throw Error("project switched by stale position");
      choice.trigger.click();
      projects("/b","/a");
      panel.querySelectorAll('[role="radio"]')[1].click();
      if(changes!==1||store.value!=="/b")throw Error("removed project replaced");
      dismiss();
      const field=$("text"),saved=[field.value,watchError],live=$("live");
      try{
        watchError="";field.value="";
        catalog={workspace:true,machine:true,files:true,write:true};
        current={engine:"codex",session:"turn-layout",project:"/projects/notes",
          title:"A long title that fills the available space on a phone",managed:false};
        for(const subscription of [[],["receiving"]]){
          const render=(running,turn)=>{
            current.state=running?"active":"idle";
            current.actions=[...subscription,...(running?["interrupt","steer"]:["send"])];
            snapshot={events:[],active_turn:turn?"t":null};
            header();controls();
            const folder=$("taskFolder").getBoundingClientRect();
            if(!folder.width||field.disabled)throw Error("missing phone controls");
            return [trigger.offsetWidth,folder.left,folder.top,trigger.closest("header").offsetHeight].join();
          };
          const idle=render(false,false);
          for(const [running,turn] of [[true,false],[true,true],[false,true],[false,false]]){
            if(render(running,turn)!==idle)throw Error("turn status moved the header");
            if(live.classList.contains("working")!==turn)throw Error("incorrect running indicator");
            if(running!==turn&&($("send").hidden||!$("send").disabled||!$("stop").hidden))
              throw Error("unsafe intermediate turn controls");
            if(running&&turn&&($("stop").hidden||$("stop").disabled))throw Error("missing stop");
          }
        }
      }finally{[field.value,watchError]=saved;}
    }
    // Failure of the preceding turn does not disable a fresh message. A
    // pending permission override is distinct from the live engine reading.
    const field=$("text"),mode=$("reviewer");
    const saved=[field.value,mode.value,liveSettings,watchError,mode.dataset.intent];
    try{
      current={session:"codex-recovered",engine:"codex",state:"idle",managed:false,
        actions:["send","history","reviewer","permission"]};
      catalog={workspace:true,machine:true,write:true,decide:true,sandbox:true};
      snapshot={events:[],active_turn:null,last_turn:{status:"failed"}};
      watchError="";field.value="Try again";mode.value="";
      liveSettings={sandbox:"workspaceWrite",approval_policy:"on-request",reviewer:"user"};
      controls();
      if(field.disabled||$("send").disabled||$("send").hidden||$("draftError").hidden)
        throw Error("recoverable turn blocked");
      const warning=new MutationObserver(()=>{});
      warning.observe($("draftError"),{subtree:true,childList:true,attributes:true,characterData:true});
      mode.dataset.intent="permission";mode.value="full_access";controls();
      const changed=warning.takeRecords().length;
      warning.disconnect();
      if(changed)throw Error("unchanged turn failure was announced again");
      if(!$("policy").title.includes("下轮")||sessionSettings().reviewer==="full_access")
        throw Error("premature full access");
      mode.value="";liveOptions({sandbox:"dangerFullAccess",approval_policy:"never",reviewer:"user"});
      if($("policy").title!=="完全访问")throw Error("missing full access");
      liveOptions({sandbox:"workspaceWrite",approval_policy:"on-request",reviewer:"user"});
      if($("policy").title!=="由我审批")throw Error("stale full access");
      liveOptions({sandbox:"readOnly",approval_policy:"on-request",reviewer:"user"});
      if(!$("policy").title.includes("只读沙箱")||field.disabled||$("send").disabled)
        throw Error("read-only sandbox is a writable conversation");
      watchError="session unavailable";controls();
      if(!online||!$("send").disabled)throw Error("engine failure affected device");
    }finally{
      [field.value,mode.value,liveSettings,watchError]=saved;
      if(saved[4]===undefined)delete mode.dataset.intent;else mode.dataset.intent=saved[4];
    }
    // The packaged file renderer must resolve only within the selected project.
    const thread={engine:"codex",session:"file-test",project:"C:/work"};
    const reply=messageRow({role:"assistant",text:
      '[`label.rs` [1]](<C:/work/main.rs#L8> "line") [outside](../a.md) '+
      '[`source.rs` [2]](https://example.test/source.rs) https://example.test/(src/a.rs)\n  ~~~\nsrc/example.rs\n  ~~~\n'+
      '见：资料/说明.md:7:2，`笔记.md`'},thread);
    const upload=messageRow({role:"user",text:"",attachments:[
        {id:"test",name:"note.txt",size:11,mime:"text/plain"}]},thread);
    const targets=[...reply.querySelectorAll(".fileLink")].map(b=>b.title);
    if(targets.join("|")!=="main.rs · 第 8 行|资料/说明.md · 第 7 行|笔记.md"||
       !upload.querySelector(".fileCard .fileSave")||upload.querySelector(".bubble")){
      throw Error("message files");
    }
    // The production question renderer runs in both native WebViews too.
    const question={request:"test-one",kind:"question",title:"Choose",questions:[
      {question:"Select scopes",multiSelect:true,options:[{label:"A"},{label:"B"}]}]};
    decisions([question]);
    const box=$("decisions"),choices=box.querySelectorAll(".choice");
    choices[0].click();choices[1].click();
    snapshot.pending=[question,{request:"test-two",kind:"approval",title:"Check command"}];
    decisions(snapshot.pending);controls();delete snapshot.pending;
    if(!$("live").textContent.includes("2")||box.querySelector("textarea").value!=="A, B"||!box.textContent.includes("允许本次")||
      !box.textContent.includes("拒绝"))throw Error("parallel decisions");
    const typing=box.querySelector("textarea");
    typing.focus();typing.setSelectionRange(1,1);
    const sendReply=box.querySelector(".primary"),lastError=watchError;
    try{
      online=false;controls();
      if(!sendReply.matches(":disabled")||$("live").textContent!=="离线")
        throw Error("offline reply remained actionable");
      online=true;watchError="read failed";controls();
      if(!sendReply.matches(":disabled"))throw Error("failed watch permitted a reply");
      watchError="";controls();
      if(sendReply.matches(":disabled")||typing.value!=="A, B")
        throw Error("reply did not recover");
    }finally{online=true;watchError=lastError;controls();}
    decisions([question]);
    if(document.activeElement!==typing||typing.selectionStart!==1)throw Error("reply interrupted by another decision");
    typing.value="文".repeat(1400);sendReply.click();
    if(!box.textContent.includes("4 KiB")||!typing.hasAttribute("aria-invalid")||
       document.activeElement!==typing)throw Error("oversized answer");
    typing.value="one\ntwo";typing.dispatchEvent(new Event("input"));
    if(box.textContent.includes("4 KiB")||typing.value!=="one\ntwo")throw Error("answer correction");
    decisions([{...question,request:"array",questions:[{...question.questions[0],array:true}]}]);
    if(box.querySelector("input").value!=="[]"||hasAnswerDraft())throw Error("initial array value");
    decisions([{...question,request:"optional",questions:[{...question.questions[0],optional:true,array:true}]}]);
    const option=box.querySelector(".choice"),answer=box.querySelector("input");
    if(!option.closest('[role="group"]')?.getAttribute("aria-label")?.includes("Select scopes"))
      throw Error("unnamed question options");
    option.click();
    if(answer.value!=='["A"]'||!hasAnswerDraft())throw Error("array answer");
    option.click();
    if(answer.value||option.getAttribute("aria-pressed")!=="false")throw Error("optional answer was not cleared");
    const checking={session:current.session,request:question.request,check:true,message:"未收到回执"};
    unconfirmed.add(checking);
    try{
      decisions([question]);
      const query=box.querySelector(".replyStatus button");
      query.focus();
      decisions([question,{request:"next",kind:"approval",title:"Check file"}]);
      if(document.activeElement!==query||!query.isConnected)throw Error("approval interrupted receipt check");
    }finally{unconfirmed.delete(checking);}
    decisions([{request:"restricted",kind:"approval",title:"Check command",decisions:["cancel"]}]);
    if(box.querySelectorAll("button").length!==1||!box.textContent.includes("取消本轮"))
      throw Error("unavailable command decision");
    // A file approval and its tool row can arrive on different reads.
    const change={request:"file",kind:"approval",title:"修改文件",item:"current-change"};
    snapshot={...snapshot,events:[{kind:"tool",id:"earlier-change",name:"earlier"}]};
    decisions([change]);
    const approve=box.querySelector(".primary");
    if(box.textContent.includes("earlier"))throw Error("unrelated tool in approval");
    snapshot.events=[{kind:"tool",id:change.item,name:"fileChange",status:"running"}];
    decisions([change]);
    if(!box.textContent.includes("fileChange")||box.querySelector(".primary")!==approve)
      throw Error("late approval detail");
    if(mobile){
      box.querySelector(".activity").click();
      snapshot.events=[{...snapshot.events[0],input:"updated-file"}];
      decisions([change]);
      if(!$("modal").open||!$("dialogBody").textContent.includes("updated-file"))
        throw Error("stale approval sheet");
    }else{
      box.querySelector("summary").focus();
      snapshot.events=[{...snapshot.events[0],input:"updated-file"}];
      decisions([change]);
      if(document.activeElement!==box.querySelector("summary"))throw Error("approval tool focus");
    }
    snapshot.events=[];
    decisions([change]);
    if(box.textContent.includes("fileChange")||mobile&&$("modal").open)throw Error("stale approval detail");
    decisions([]);
    if(!box.hidden||box.children.length)throw Error("stale decision");
    decisions([],null,"approval");
    if(!box.querySelector(".terminalWait")||box.querySelector(".primary"))throw Error("invented approval");
    snapshot.waiting_on="approval";
    current.actions=["observe"];controls();
    const subscribe=box.querySelector(".terminalWait button"),height=box.style.maxHeight;
    if(!subscribe)throw Error("missing terminal subscription");
    try{
      // The short panel above a landscape keyboard must expose the whole action.
      box.style.maxHeight="90px";
      const b=subscribe.getBoundingClientRect(),p=box.getBoundingClientRect();
      if(!b.height||b.top<p.top-1||b.bottom>p.bottom+1)throw Error("terminal subscription clipped");
    }finally{box.style.maxHeight=height;}
    subscribe.click();controls();
    if(!$("modal").open)throw Error("poll dismissed subscription confirmation");
    if(mobile){
      const dialog=$("modal");
      try{
        dialog.style.setProperty("--visible-height","134px");
        if($("dialogBody").clientHeight<$("dialogBody").querySelector("button").offsetHeight)
          throw Error("confirmation cannot fit in scroll area");
      }finally{dialog.style.removeProperty("--visible-height");}
    }
    online=false;controls();online=true;controls();
    if($("modal").open)throw Error("subscription confirmation survived an outage");
    box.querySelector(".terminalWait button").click();
    current.actions=["detach"];controls();
    if($("modal").open||!box.querySelector(".terminalWait")||box.querySelector("button"))throw Error("stale terminal subscription");
    delete snapshot.waiting_on;
    decisions([],{id:"test-async",questions:[{question:"Pick one",options:[{label:"A"},{label:"B"},{label:"C"}]}]});
    if(box.querySelectorAll(".choice").length!==3||!box.textContent.includes("发送回答")||
      box.textContent.includes("允许本次"))throw Error("async question routing");
    return true;
  } finally {
    decisions([]);
    pickers.close();
    [current, snapshot, catalog, online, trigger.hidden, trigger.disabled, shell.hidden] = before;
    header();controls();
  }
})()
