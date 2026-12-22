"""QR -> native mobile Iroh -> pre-existing real Claude TUI -> PC draft survives."""
import asyncio
import aiohttp

from bridge import Bridge
from clients import Phone, decode
import claude as pc


async def existing(tui):
    assert await pc.until(lambda: "MODELREPLY1" in pc.plain() and len(pc.events()) >= 2, 15)
    sid = pc.history()[0].stem
    await pc.type_pc("PCDRAFT", False)
    async with Bridge(pc.env, pc.wd, pc.run/"bridge", ("--network","direct"), ("--ui",)) as b:
        session = await b.find("claude")
        url, secret = (await b.daemon.stderr.readline()).decode().strip().split(" ")[1].split("#")
        async with aiohttp.ClientSession(headers={"X-Bridge":secret, "Origin":url[:-1]}) as browser:
            async def owner(op, **args):
                async with browser.post(url+"rpc",json=dict(op=op,**args)) as r:
                    result = await r.json()
                    assert result["ok"]
                    return result["data"]

            phone = Phone()
            phone.target = decode(await owner("pair_start",session=session))
            token = phone.target.pop("token")
            code = (await phone.call("pair_claim",token=token))["code"]
            claim = await owner("pair_check",token=token)
            assert code == claim["code"]
            await owner("pair_confirm",token=token,peer=claim["peer"],session=session,
                        write=True,interrupt=False,seconds=120)
            assert (await phone.call("pair_poll",token=token))["approved"]
            before = await phone.call("watch",session=session)
            assert "PCFIRST" in str(before) and "PCDRAFT" not in str(before)
            result = await phone.call("send",session=session,text="MOBILEONE",id="live-1")
            assert await pc.until(lambda:"MODELREPLY2" in pc.plain())
            after = await phone.call("watch",session=session,since=before["cursor"])
            assert result["marker"] in str(after)
            assert pc.requests[-1]==["PCFIRST","MOBILEONE"]
            await owner("revoke",peer=claim["peer"])
            await phone.call("watch",session=session,error="DENIED")
    assert tui.returncode is None and pc.history()[0].stem == sid
    await pc.type_pc("")
    assert await pc.until(lambda:"MODELREPLY3" in pc.plain())
    assert pc.requests[-1]==["PCFIRST","MOBILEONE","PCDRAFT"]
    print("PASS LIVE03/claude")


if __name__ == "__main__":
    try:
        asyncio.run(pc.main(existing))
    finally:
        pc.short.cleanup()
        pc.temp_home.cleanup()
