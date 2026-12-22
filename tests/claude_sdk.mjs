// Disposable test only. Resume without writing anything to the source transcript.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const [sid, exe, sdk] = process.argv.slice(2);
const { query, getSessionMessages } = await import(pathToFileURL(sdk));
const rows = await getSessionMessages(sid, { dir: process.cwd() });
assert(JSON.stringify(rows).includes("PCFIRST"));

const input = new Readable({ objectMode: true, read() {} });
let exited;
const options = {
  cwd: process.cwd(), pathToClaudeCodeExecutable: exe, resume: sid,
  persistSession: false, permissionMode: "dontAsk", settingSources: [],
  spawnClaudeCodeProcess({ command, args, cwd, env, signal }) {
    const child = spawn(command, args, { cwd, env, signal, stdio: ["pipe", "pipe", "ignore"] });
    exited = once(child, "exit");
    console.log("PROCESS", child.pid);
    return child;
  },
};
const q = query({ prompt: input, options });
const drain = (async () => {
  for await (const m of q) {
    if (m.type === "result") {
      assert.equal(m.session_id, sid);
      console.log("RESULT", m.subtype);
    }
  }
})();
try {
  await q.initializationResult();
  await q.setModel("sonnet");
  console.log("READY");
  for await (const command of createInterface({ input: process.stdin })) {
    if (command === "STOP") {
      assert(await q.interrupt());
      console.log("RECEIPT");
    } else {
      assert(["SECONDFIRST", "SECONDNEW"].includes(command));
      input.push({ type: "user", session_id: sid, parent_tool_use_id: null,
        message: { role: "user", content: command } });
    }
  }
} finally {
  input.push(null);
  q.close();
  await drain;
  await exited;
}
// The SDK may have outstanding timers even after the child has exited.
process.exit(0);
