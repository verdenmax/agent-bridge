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
    }
    // A moved Codex thread has one visible entry. Its log is still an
    // independent read handle and may have a different title and pin.
    const savedRoster=roster;
    const old={engine:"codex",session:"log-before",thread_ref:"ref-test",state:"history",
      project:"C:\\Users\\sample",title:"Original title",actions:["transcript"],pinned:true};
    try{
      const live={...old,session:"codex-now",project:"C:\\work\\example",title:"Active title",
        actions:["send"],state:"idle",managed:false,pinned:false};
      roster=[live];
      const search=document.createElement("input"),panel=historyPanel(search);
      panel.activity({projects:[old.project],items:[old],total:1,desktop_active:[old.session]},[old]);
      const rows=topTasks(panel);
      if(rows.length!==1||rows[0].session!==live.session||rows[0].project!==live.project||
        taskTitle(rows[0])!==live.title||connected(old)!==live||writerBusy(old,{writer_busy:true}))
        throw Error("moved Codex entry lost its live binding");
      const project=panel.root.querySelector("select");
      for(const [path,term,expected] of [[old.project,"",0],[live.project,"",1],["","Original title",1]]){
        project.value=path;search.value=term;panel.redraw();
        if(project.value!==path||topTasks(panel).length!==expected||panel.root.querySelector(".entry"))
          throw Error("moved Codex entry failed project or title filter");
      }
      for(const other of [{engine:"claude"},{thread_ref:"another"},{thread_ref:null}]){
        if(connected({...old,...other}))throw Error("unrelated live binding");
      }
    }finally{roster=savedRoster;namesByThread.delete(threadKey(old));renderList();}
    // The production question renderer runs in both native WebViews too.
    const question={request:"test-one",kind:"question",title:"Choose",questions:[
      {question:"Select scopes",multiSelect:true,options:[{label:"A"},{label:"B"}]}]};
    decisions([question]);
    const box=$("decisions"),choices=box.querySelectorAll(".choice");
    choices[0].click();choices[1].click();
    decisions([question,{request:"test-two",kind:"approval",title:"Check command"}]);
    if(box.querySelector("input").value!=="A, B"||!box.textContent.includes("允许本次")||
      !box.textContent.includes("拒绝"))throw Error("parallel decisions");
    decisions([{...question,request:"optional",questions:[{...question.questions[0],optional:true,array:true}]}]);
    const option=box.querySelector(".choice"),answer=box.querySelector("input");
    option.click();
    if(answer.value!=='["A"]')throw Error("array answer");
    option.click();
    if(answer.value||option.getAttribute("aria-pressed")!=="false")throw Error("optional answer was not cleared");
    decisions([{request:"restricted",kind:"approval",title:"Check command",decisions:["cancel"]}]);
    if(box.querySelectorAll("button").length!==1||!box.textContent.includes("取消本轮"))
      throw Error("unavailable command decision");
    decisions([]);
    if(!box.hidden||box.children.length)throw Error("stale decision");
    decisions([],null,"approval");
    if(!box.querySelector(".terminalWait")||box.querySelector(".primary"))throw Error("invented approval");
    decisions([],{id:"test-async",questions:[{question:"Pick one",options:[{label:"A"},{label:"B"},{label:"C"}]}]});
    if(box.querySelectorAll(".choice").length!==3||!box.textContent.includes("填入回复")||
      box.textContent.includes("允许本次"))throw Error("async question routing");
    return true;
  } finally {
    decisions([]);
    pickers.close();
    [current, snapshot, catalog, online, trigger.hidden, trigger.disabled, shell.hidden] = before;
  }
})()
