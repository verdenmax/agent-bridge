"""Run against a real process on local sockets and optionally a real agy handshake."""
from bridge import Bridge, BIN
from pathlib import Path
import asyncio
import json
import os
import sys
import tempfile


async def main(root):
    env={"HOME":str(root),"PATH":os.environ["PATH"],"TMPDIR":str(root),
         "XDG_CONFIG_HOME":str(root/".config"),"XDG_DATA_HOME":str(root/".local"),
         "XDG_CACHE_HOME":str(root/".cache"), "TERM":"dumb","LANG":"C.UTF-8","USER":"tester"}
    state=root/"svc"
    if "--real" in sys.argv:
        async with Bridge(env, root, state) as b:
            p=await b.call("probe")
            assert p["protocol"]==1 and p["resume"] and not p["attach_existing_tui"],p
            assert p["version"] in ("1.5.30","1.6.2"),p
            print("AGY",p)
            await b.call("new",error="AUTH_REQUIRED")
            assert await b.call("list")==[]
            print("PASS AG01 AG08")
            return
    env["PATH"]=str(root)+":"+env["PATH"]
    (root/"agy").symlink_to(Path(__file__).resolve().with_name("acp_stub.py"))
    async with Bridge(env,root,state,("--network","direct")) as b:
        p=await b.call("probe")
        assert p["protocol"]==1 and p["resume"]
        session=(await b.call("new"))["session"]
        other=(await b.call("new","--resume","session-b"))["session"]
        assert session!=other and len(await b.call("list"))==2
        assert (await b.call("models",session))["models"]==["a","b"]
        assert (await b.call("send",session,"no","--model","c","--id","bad"))["detail"]=="BAD_MODEL"
        assert not (root/"calls").exists()
        assert (await b.call("send",session,"wait","--id","1"))["state"]=="submitted"
        assert (await b.call("send",session,"no","--id","2"))["detail"]=="BUSY"
        op=("send",other,"check","--id","3","--model","b")
        await asyncio.gather(*[b.call(*op) for _ in range(8)])
        s=await b.until(other,lambda s:s["stop_reason"]=="end_turn")
        assert "used b" in str(s) and "FOREIGN" not in str(s) and "PRIVATE" not in str(s)
        assert [e["status"] for e in s["events"] if e["kind"]=="tool"]==["done"]
        assert (root/"calls").read_text().splitlines()==["wait a","check b"]
        assert (await b.call("history",session))["active_turn"]
        await b.call("cancel",session)
        await b.until(session,lambda s:s["stop_reason"]=="cancelled")
        await b.call("send",session,"permission","--id","4")
        await b.until(session,lambda s:"approval denied" in str(s))
        print("PASS AG02 AG03 AG04 AG05 AG06 SEND11 SEND12 TOOL01/antigravity")
        addr=await b.call("address")
        phone=root/"peer"
        peer=await b.call("identity",state=phone)
        async def remote(*args,**kw):
            return await b.call(*args,to=addr,state=phone,**kw)
        await remote("list",error="DENIED")
        await b.call("grant",peer,session)
        rows=await remote("list")
        assert len(rows)==1 and rows[0]["session"]==session and "send" not in rows[0]["actions"]
        await remote("history",other,error="DENIED")
        await remote("shutdown",error="DENIED")
        await remote("send",session,"no","--id","5",error="DENIED")
        await b.call("grant",peer,session,"--write","--interrupt")
        assert (await remote("send",session,"once","--id","5"))["state"]=="submitted"
        await remote("send",session,"once","--id","5")
        assert (root/"calls").read_text().count("once a")==1
        await b.until(session,lambda s:not s["active_turn"])
        await remote("send",session,"wait","--id","6")
        turn=(await remote("history",session))["active_turn"]
        assert turn
        await remote("cancel",session,error="DENIED")
        assert (await remote("interrupt",session,"expired","--id","7"))["detail"]=="STALE_TURN"
        op_stop=("interrupt",session,turn,"--id","8")
        first=await remote(*op_stop)
        assert first["state"]=="submitted" and first["detail"]==turn
        await b.until(session,lambda s:s["stop_reason"]=="cancelled")
        assert await remote(*op_stop)==first
        print("PASS INT01/antigravity INT02/antigravity")
        await b.call("revoke",peer)
        await remote("history",session,error="DENIED")
        print("PASS NET01 PAIR03 PAIR04 POL02 POL05")
        await b.call("close",other)
        assert len(await b.call("list"))==1
    async with Bridge(env,root,state) as b:
        assert (await b.call("status","3"))["state"]=="submitted"
        assert (await b.call(*op))["state"]=="submitted"
        assert (root/"calls").read_text().count("check b")==1
        assert not await b.call("list")
        assert (await b.call("send",other,"stale","--id","6"))["detail"]=="STALE_BINDING"
        reader,writer=await asyncio.open_unix_connection(state/"owner.sock")
        writer.write(b'{"op":"shutdown","role":"owner"}\n')
        assert not json.loads(await reader.readline())["ok"]
        writer.close()
        print("PASS AG07 POL03")


if __name__=="__main__":
    with tempfile.TemporaryDirectory(dir=os.getenv("LAB_TMPDIR","/tmp"),prefix="br-") as d:
        asyncio.run(main(Path(d)))
