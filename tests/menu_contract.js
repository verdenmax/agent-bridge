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
    return true;
  } finally {
    pickers.close();
    [current, snapshot, catalog, online, trigger.hidden, trigger.disabled, shell.hidden] = before;
  }
})()
