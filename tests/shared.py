"""Real Google CLI negative paths and an independent, deterministic argv contract."""
import json
import os
import pty
import subprocess
import tempfile
from pathlib import Path

from bridge import BIN, user_install

ACTIVE = "9b2a4c11-e081-4f3d-a516-2e8c4b7d1a93"
IDLE = "0f6f107f-c720-4c9a-8e12-7d4b1f9a2c08"


def shared_contract(d):
    def run(*args, terminal=False, success=True):
        master, slave = pty.openpty()
        try:
            p = subprocess.run(args, env=env, cwd=root, text=True, timeout=15,
                               stdin=slave if terminal else subprocess.DEVNULL,
                               stdout=slave if terminal else subprocess.PIPE,
                               stderr=subprocess.PIPE)
            result = (p.stdout or "") + p.stderr
            assert (p.returncode == 0) == success, (args, p.returncode, result[:350])
            return result
        finally:
            os.close(slave)
            os.close(master)

    root = Path(d)
    env = dict(PATH=os.environ["PATH"], HOME=d, USER="tester", LANG="C.UTF-8",
               TERM="xterm-256color", TMPDIR=d, XDG_CONFIG_HOME=d+"/.config",
               XDG_CACHE_HOME=d+"/.cache", BRIDGE_STATE=d+"/state")
    assert run("agy","--version").strip()
    assert json.loads(run(BIN,"agy-active"))["data"]=={
        "shared_server":"inactive", "active_ids":[], "scope":"local_account"}
    assert "LOCAL_ONLY" in run(BIN,"--to","{}","agy-active",success=False)
    assert "LOCAL_ONLY" in run(BIN,"--to","{}","agy-join",success=False)
    assert "TERMINAL_REQUIRED" in run(BIN,"agy-join",success=False)
    assert "NO_SHARED_SERVER" in run(BIN,"agy-join",ACTIVE,terminal=True,success=False)
    assert "no shared CLI server" in run(BIN,"agy-join",terminal=True,success=False)
    assert "inactive" in run("agy","server","status")
    assert "only supported for interactive" in run(
        "agy","--server","--output-format","json","-p","SYNTHETIC",success=False)
    assert "credentials" in run("agy","server","run",success=False)
    print("PASS AG09 AG10")

    # Pin the command and the target independently of real account availability.
    stub=root/"agy"
    stub.write_text("""#!/usr/bin/env python3
import json,os,sys
a=sys.argv[1:]
if a==["--version"]: print("9.0.0")
elif a==["--help"]:
    print("--conversation string")
    print("agentview")
    print("--serverless" if os.getenv("NO_SERVER") else "--server")
elif a==["server","status"]: print("Status: running")
elif a==["conversations","list","--limit","0"]:
    print("ID SIZE MODIFIED STATUS TITLE")
    print(os.environ["ACTIVE"],"12.0 MB 2026-10-09 12:23 active private")
    print(os.environ["IDLE"],"25.0 MB 2026-10-09 12:23 idle active")
else:
    assert os.isatty(0) and os.isatty(1)
    with open("calls","a") as f: print(json.dumps(a),file=f)
""")
    stub.chmod(0o700)
    env = user_install(env, "agy", stub)
    env.update(ACTIVE=ACTIVE, IDLE=IDLE)
    data=json.loads(run(BIN,"agy-active"))["data"]
    assert data=={"scope":"local_account","shared_server":"running","active_ids":[ACTIVE]}
    assert "BAD_SESSION" in run(BIN,"agy-join","short",terminal=True,success=False)
    assert "NOT_ACTIVE" in run(BIN,"agy-join",IDLE,terminal=True,success=False)
    # A local join must use the same override for discovery and the final exec.
    (root/".local/bin/agy").unlink()
    env["BRIDGE_AGY_EXE"]=str(stub)
    run(BIN,"agy-join",ACTIVE,terminal=True)
    run(BIN,"agy-join",terminal=True)
    env["NO_SERVER"]="1"
    assert "UNSUPPORTED" in run(BIN,"agy-join",ACTIVE,terminal=True,success=False)
    assert "UNSUPPORTED" in run(BIN,"agy-join",terminal=True,success=False)
    assert [json.loads(x) for x in (root/"calls").read_text().splitlines()]==[
        ["--server","--conversation",ACTIVE],["--server","agentview"]]
    print("PASS AG11")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="shared-",dir=os.getenv("LAB_TMPDIR","/tmp")) as d:
        shared_contract(d)
