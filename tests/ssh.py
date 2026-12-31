"""Synthetic SSH/SFTP transport. Real gateway, worker, mobile library and Iroh."""
import asyncio
import base64
import io
import json
import sqlite3
from pathlib import Path

from clients import Phone, decode, with_gateway


def transport(root):
    # The executable names resolve exclusively in the fixture PATH. Never run
    # the operator's SSH client or consult a real config in CI.
    commands = {
        "ssh": r'''alias, cmd = sys.argv[-2:]
if alias.startswith("probe-"):
    # Windows can have an MSYS uname on PATH, or no uname at all.
    if cmd == "uname -sm":
        if alias == "probe-arm":
            sys.exit(1)
        print("MSYS_NT-10.0 x86_64")
        sys.exit(0)
    assert cmd.startswith("powershell.exe ")
    if alias == "probe-arm":
        print("Arm64")
        sys.exit(0)
    print({"probe-timeout": "Connection timed out during banner exchange",
           "probe-auth": "Permission denied (publickey).",
           "probe-drop": "Connection closed by remote host"}[alias], file=sys.stderr)
    sys.exit(255)
assert alias in ("lab", "other")
home = base / alias
os.chdir(home)
os.environ["HOME"] = str(home)
# The gateway's UDP listener settings do not travel over SSH.
os.environ.pop("BRIDGE_FORWARD_ADDR", None)
os.environ.pop("BRIDGE_DIRECT_PAIR", None)
if not cmd.endswith(" worker"):
    os.environ["PATH"] = "/usr/bin:/bin"
os.execl("/bin/sh", "sh", "-c", cmd)''',
        "scp": r'''host, name = sys.argv[-1].split(":")
assert host in ("lab", "other") and name.startswith(".agent-bridge-workers/upload-")
shutil.copyfile(sys.argv[-2], base / host / name)
'''}
    for name, script in commands.items():
        path = root / "bin" / name
        path.write_text("""#!/usr/bin/env python3
import os, sys, shutil
from pathlib import Path
base = Path.home()
assert "BatchMode=yes" in sys.argv and "StrictHostKeyChecking=yes" in sys.argv
""" + script)
        path.chmod(0o700)
    (root / ".ssh").mkdir(mode=0o700)
    (root / ".ssh/config").write_text("Host lab other !disabled *\n")


async def journey(link, root, lab):
    from screens import open_phone, paired_views, expect

    async with paired_views() as (pc, app, phone, _):
        await pc.goto(link)
        await pc.locator("#settings").click()
        await pc.locator("#executionSettings").click()
        await expect(pc.locator(".executionChoice")).to_have_count(2)
        await pc.locator(".executionChoice").filter(has_text="Linux").click()
        await pc.get_by_text("切换到此设备", exact=True).click()
        await pc.wait_for_function("(p)=>typeof catalog!=='undefined' && catalog?.project===p", arg=str(root/"lab"))
        await expect(pc.locator("#executionDevice")).to_contain_text("Linux")
        await pc.locator("#pair").click()
        await expect(pc.locator("canvas")).to_be_visible()
        qr = await pc.evaluate("""async()=>{
          const img=document.querySelector("#dialogBody canvas");
          return img.toDataURL().split(",")[1];
        }""")
        import zxingcpp
        from PIL import Image
        phone.target=json.loads(zxingcpp.read_barcode(Image.open(io.BytesIO(base64.b64decode(qr)))).text)
        token=phone.target.pop("token")
        await phone.call("pair_claim",token=token)
        await expect(pc.locator("#destination1")).to_be_checked()
        await expect(pc.locator("#destination0")).not_to_be_checked()
        await pc.locator("#destination1").uncheck()
        confirm=pc.get_by_text("确认连接",exact=True)
        await expect(confirm).to_be_disabled()
        await pc.locator("#destination1").check()
        await confirm.click()
        await expect(pc.locator("#dialogTitle")).to_have_text("电脑已授权")
        result=await phone.call("pair_poll",token=token)
        assert result["approved"] and [row["id"] for row in result["destinations"]]==[lab]

        async def native(raw):
            data=json.loads(raw)
            if data["action"]=="load":
                return dict(ok=True,data=phone.target)
            if data["action"] in ("identity","rpc","disconnect"):
                return await asyncio.to_thread(phone.native,data)
            return dict(ok=False,error="APP_UNSUPPORTED")
        await open_phone(app,link,native)
        await app.wait_for_function("(p)=>online && catalog?.project===p",arg=str(root/"lab"))
        await expect(app.locator("#switcher")).to_contain_text("Linux")
        await pc.get_by_text("查看设备",exact=True).click()
        this_phone=phone.native(dict(action="identity"))["data"][:8]
        await pc.locator(".grantRow").filter(has_text=this_phone).get_by_text("更改设备范围",exact=True).click()
        await expect(pc.locator("#destination1")).to_be_checked()
        await pc.locator("#destination0").check()
        await pc.get_by_text("保存设备范围",exact=True).click()
        await expect(pc.locator(".grantRange").filter(has_text="本机、Linux")).to_be_visible()
        await app.locator("#switcher").click()
        await app.locator("#disconnect").click()
        await app.locator("#executionSettings").click()
        await app.locator(".executionChoice").filter(has_text="本机").click()
        await app.wait_for_function("(p)=>online && catalog?.project===p",arg=str(root))
        await app.locator("#switcher").click()
        await app.locator("#disconnect").click()
        await app.locator("#executionSettings").click()
        await app.locator(".executionChoice").filter(has_text="Linux").click()
        await app.wait_for_function("(p)=>online && catalog?.project===p",arg=str(root/"lab"))
        await phone.call("list",destination=lab)
        # The gateway is still paired if only its selected SSH device is revoked.
        await pc.locator(".grantRow").filter(has_text=this_phone).get_by_text("更改设备范围",exact=True).click()
        await pc.locator("#destination1").uncheck()
        await pc.get_by_text("保存设备范围",exact=True).click()
        await expect(pc.locator("#dialogTitle")).to_have_text("已配对设备")
        await app.wait_for_function("(p)=>online && catalog?.project===p",arg=str(root))
        await phone.call("list","DENIED",destination=lab)
        await app.evaluate("landing()")
        await app.wait_for_function("()=>pending.size === 0")
        print("PASS SSH03",flush=True)


async def exercise(b, link, gateway):
    await gateway.setup(b)
    root = Path(b.project)
    for name in ("lab", "other"):
        (root / name).mkdir(mode=0o700)
    transport(root)

    async def owner(op, error=None, **fields):
        return await b.call("action", stdin=json.dumps(dict(op=op, **fields)).encode(), error=error)

    async def pair(ids, write=False, files=False, via_forward=False):
        phone = Phone()
        issued = await owner("pair_start", workspace=True)
        phone.target = decode(issued)
        if via_forward:
            phone.target["to"]["addrs"] = []
        assert "destinations" not in phone.target
        token = phone.target.pop("token")
        code = await phone.call("pair_claim", token=token)
        claim = await owner("pair_check", token=token)
        assert claim["code"] == code["code"]
        args = dict(token=token, peer=claim["peer"], workspace=True, machine=True,
                    write=write, files=files, interrupt=False, seconds=600)
        await owner("pair_confirm", "BAD_GRANT", **args, destinations=[])
        await owner("pair_confirm", **args, **({"destinations":ids} if ids else {}))
        return phone, claim["peer"]

    async def change(peer, ids):
        row = next(r for r in await owner("devices") if r["peer"] == peer)
        args = dict(peer=peer, if_revision=row["revision"], destinations=ids)
        await owner("device_access", **args)
        await owner("device_access", "STALE_GRANT", **args)

    try:
        manifest = await owner("actions")
        assert "[destination]" in manifest["send"] and "[destination]" not in manifest["revoke"]
        local, _ = await pair(None)
        assert await owner("ssh_hosts") == ["lab", "other"]
        await owner("ssh_add", "SSH_HOST", host="-invalid")
        for cause, error in (("timeout", "SSH_TIMEOUT"), ("auth", "SSH_AUTH"),
                             ("drop", "SSH_CONNECT"), ("arm", "SSH_PLATFORM")):
            await owner("ssh_add", error, host="probe-" + cause)
        assert len(await owner("destinations")) == 1
        lab = (await owner("ssh_add", host="lab", label="Linux"))["id"]
        assert (await owner("catalog", destination=lab, scope_only=True))["project"] == str(root / "lab")
        assert (await owner("catalog", scope_only=True))["project"] == str(root)
        await owner("ssh_add", "SSH_DUPLICATE", host="lab")
        await owner("revoke", "DENIED", destination=lab, peer="test")
        await owner("ssh_disconnect", id=lab)
        await owner("list", "SSH_PAUSED", destination=lab)
        await owner("ssh_connect", id=lab)
        assert (await owner("destinations"))[-1]["state"] == "online"
        await local.call("list", "DENIED", destination=lab)
        await journey(link, root, lab)
        phone, peer = await pair([lab])
        await phone.call("list", "DESTINATION_REQUIRED")
        await phone.call("list", "DESTINATION_REQUIRED", destination="local")
        other = (await owner("ssh_add", host="other"))["id"]
        await phone.call("list", "DENIED", destination=other)
        allowed = (await phone.call("catalog", destinations_only=True))["destinations"]
        assert len(allowed) == 1 and allowed[0]["id"] == lab and "host" not in allowed[0]
        scope = await phone.call("catalog", scope_only=True, destination=lab)
        # A pre-SSH gateway after a downgrade must not see a local grant.
        db=sqlite3.connect(Path(b.state)/"bridge.db")
        try:
            assert db.execute("SELECT session,workspace,scope_root FROM grants WHERE peer=?", (peer,)).fetchone()==("", "ssh-only", "")
        finally:
            db.close()
        assert "event_cache" not in scope
        assert not scope["write"] and scope["machine"] and scope["project"] == str(root / "lab")
        await phone.call("create", "DENIED", id="empty", destination=lab)
        # A phone with no local grant can recover direct access to the
        # gateway while reading a file on the selected SSH machine.
        writer, writer_peer = await pair([lab], write=True, files=True, via_forward=True)
        assert (await writer.call("catalog", destinations_only=True))["connection_path"] == "forward"
        session = (await owner("new",destination=lab))["session"]
        file = dict(destination=lab, session=session, path="parts.txt")
        content = b"abc" * 70000
        (root / "lab" / file["path"]).write_bytes(content)
        head = await writer.call("file_chunk", **file)
        await gateway.restore_direct(writer, destinations_only=True)
        await writer.call("catalog", "DESTINATION_REQUIRED", scope_only=True)
        tail = await writer.call("file_chunk", **file, offset=head["next"], version=head["version"])
        assert base64.b64decode(head["data"]) + base64.b64decode(tail["data"]) == content
        # A long poll cannot block a concurrent send, and a repeated ID
        # after reconnect must still resolve to just one native invocation.
        first = await writer.call("watch",destination=lab,session=session)
        pending = asyncio.create_task(writer.call("watch",destination=lab,session=session,since=first["cursor"]))
        await asyncio.sleep(.1)
        assert not pending.done()
        args = dict(destination=lab,session=session,id="ssh1",text="fromphone")
        assert (await writer.call("send",**args))["state"] == "submitted"
        assert (await pending)["snapshot"]
        await owner("ssh_disconnect",id=lab)
        await owner("ssh_connect",id=lab)
        assert (await writer.call("status",id="ssh1",destination=lab))["state"] == "submitted"
        await writer.call("send",**args)
        assert (root/"lab/calls").read_text().splitlines()==["fromphone a"]
        assert not (root/"calls").exists()
        await owner("close",destination=lab,session=session)
        await owner("revoke",peer=writer_peer)
        await writer.call("list","DENIED",destination=lab)
        await change(peer, ["local", lab])
        assert (await phone.call("catalog", scope_only=True))["project"] == str(root)
        assert len((await phone.call("catalog", destinations_only=True))["destinations"]) == 2
        await owner("ssh_remove", id=lab)
        assert await phone.call("list") == []
        await phone.call("list", "DENIED", destination=lab)
        await change(peer, [other])
        await owner("ssh_remove", id=other)
        await phone.call("list", "DENIED")
        assert not any(r["peer"] == peer for r in await owner("devices"))
        print("PASS SSH01 SSH02")
    finally:
        for name in ("lab", "other"):
            state = root / name / ".local/state/agent-bridge"
            if (state / "owner.sock").exists():
                await b.call("shutdown", state=state)


if __name__ == "__main__":
    asyncio.run(with_gateway(exercise))
