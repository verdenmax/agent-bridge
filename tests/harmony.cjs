// Linux contract runner for the same asynchronous N-API entry used in ArkTS.
// The browser never receives either private key or the writable root.
const assert = require("node:assert/strict");
const {randomBytes}=require("node:crypto");
const bridge=require(process.argv[2]);
const identity=randomBytes(32), cache=randomBytes(32);
assert.throws(()=>bridge.call(new Uint8Array(31),"{}","",false));
assert.throws(()=>bridge.call(identity,"{}\0","",false));
assert.throws(()=>bridge.call(identity,"x".repeat(96*1024+1),"",false));
const local=new Set(["load","save","forget","takeTour","fileCache","historyCache"]);
require("node:readline").createInterface({input:process.stdin}).on("line",async line=>{
  const {id,raw}=JSON.parse(line);
  const {action}=JSON.parse(raw);
  const store=local.has(action);
  const reply=await bridge.call(store?cache:identity,raw,store?process.argv[3]:"",action==="disconnect");
  process.stdout.write(JSON.stringify({id,result:JSON.parse(reply)})+"\n");
});
