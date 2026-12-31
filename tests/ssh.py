"""Synthetic SSH/SFTP transport. Real gateway, worker, mobile library and Iroh."""
import asyncio
import json
import os
from pathlib import Path

from clients import Phone, decode, main


def transport(root):
    # The executable names resolve exclusively in the fixture PATH. Never run
    # the operator's SSH client or consult a real config in CI.
    commands = {
        "ssh": r'''alias, cmd = sys.argv[-2:]
assert alias in ("lab", "other")
home = base / alias
os.chdir(home)
os.environ["HOME"] = str(home)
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


async def exercise(b, _):
    root = Path(b.project)
    for name in ("lab", "other"):
        (root / name).mkdir(mode=0o700)
    transport(root)

    async def owner(op, error=None, **fields):
        return await b.call("action", stdin=json.dumps(dict(op=op, **fields)).encode(), error=error)

    async def pair(ids):
        phone = Phone()
        issued = await owner("pair_start", workspace=True)
        phone.target = decode(issued)
        assert "destinations" not in phone.target
        token = phone.target.pop("token")
        code = await phone.call("pair_claim", token=token)
        claim = await owner("pair_check", token=token)
        assert claim["code"] == code["code"]
        args = dict(token=token, peer=claim["peer"], workspace=True, machine=True,
                    write=False, interrupt=False, seconds=600)
        await owner("pair_confirm", "BAD_GRANT", **args, destinations=[])
        await owner("pair_confirm", **args, **({"destinations":ids} if ids else {}))
        return phone, claim["peer"]

    async def change(peer, ids):
        row = next(r for r in await owner("devices") if r["peer"] == peer)
        args = dict(peer=peer, if_revision=row["revision"], destinations=ids)
        await owner("device_access", **args)
        await owner("device_access", "STALE_GRANT", **args)

    try:
        local, _ = await pair(None)
        assert await owner("ssh_hosts") == ["lab", "other"]
        await owner("ssh_add", "SSH_HOST", host="-invalid")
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
        phone, peer = await pair([lab])
        await phone.call("list", "DESTINATION_REQUIRED")
        await phone.call("list", "DESTINATION_REQUIRED", destination="local")
        other = (await owner("ssh_add", host="other"))["id"]
        await phone.call("list", "DENIED", destination=other)
        allowed = (await phone.call("catalog", destinations_only=True))["destinations"]
        assert len(allowed) == 1 and allowed[0]["id"] == lab and "host" not in allowed[0]
        scope = await phone.call("catalog", scope_only=True, destination=lab)
        assert not scope["write"] and scope["machine"] and scope["project"] == str(root / "lab")
        await phone.call("create", "DENIED", id="empty", destination=lab)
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
    asyncio.run(main(exercise))
