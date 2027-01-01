"""Exercise the Linux binaries and the Linux half of the WSL launcher."""
from bridge import fixture_path
import json
import os
from pathlib import Path
import platform
import shutil
import signal
import subprocess
import tempfile
import urllib.request


def check(root, binary, mode, fallback=False):
    project = root / "项目 $folder and ' ;"
    project.mkdir()
    folder = root / "解压目录 $x y"
    folder.mkdir()
    home = root / "user"
    home.mkdir()
    # Both packaged launchers must discover the same CLI without a login shell.
    local = home / ".local" / "bin"
    local.parent.mkdir()
    Path(fixture_path(root)).rename(local)
    if mode == "linux":
        shutil.copy2(binary, folder / "agent-bridge")
        shutil.copy2("packaging/linux/start.sh", folder)
        command = [folder / "start.sh", project, "direct"]
    else:
        shutil.copy2(binary, folder / ("agent-bridge-" + platform.machine()))
        shutil.copy2("packaging/windows/start-wsl.sh", folder)
        command = [folder / "start-wsl.sh"]
    env = dict(HOME=str(home), PATH="/usr/local/bin:/usr/bin:/bin", AB_FOLDER=str(folder),
               AB_PROJECT=str(project), AB_MODE="direct")
    if fallback:
        env.pop("AB_PROJECT")
        project=home
    service = subprocess.Popen(command, env=env, cwd=root, stderr=subprocess.PIPE, text=True,
                               start_new_session=os.name == "posix")
    try:
        assert "ready" in service.stderr.readline()
        url, token = service.stderr.readline().strip().split(" ")[1].split("#")
        headers = {"Origin": url[:-1], "X-Bridge": token, "Content-Type": "application/json"}
        request = urllib.request.Request(url + "rpc", headers=headers, data=b'{"op":"about"}')
        with urllib.request.urlopen(request, timeout=5) as response:
            about = json.load(response)
        assert about["ok"] and about["data"]["project"] == project.name
        assert about["data"]["network"] == "direct"
        expected = "Windows-WSL2.zip" if mode=="wsl" else f"Linux-{platform.machine()}.tar.gz"
        assert about["data"]["package"]=="AgentBridge-"+expected
        query = urllib.request.Request(url + "rpc", headers=headers, data=b'{"op":"catalog"}')
        with urllib.request.urlopen(query, timeout=12) as response:
            models = json.load(response)["data"]["harnesses"]["codex"]
        assert [m["id"] for m in models] == ["gpt-5.5"], (mode, models)
        assert json.loads(subprocess.check_output([binary, "shutdown"], env=env, timeout=8))["ok"]
        assert service.wait(8) == 0
        print("PASS", mode, "launch, project path, network, loopback UI and shutdown")
    finally:
        if service.poll() is None:
            if os.name == "posix":
                try:
                    os.killpg(service.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
            else:
                service.terminate()
            try:
                service.wait(10)
            except subprocess.TimeoutExpired:
                if os.name == "posix":
                    try:
                        os.killpg(service.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                else:
                    service.kill()
                service.wait(5)


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Assertions required")
    binary = Path(os.environ["BRIDGE_BIN"]).resolve()
    version = Path("mobile/ios/version.txt").read_text().strip().removeprefix("v")
    assert subprocess.check_output([binary, "--version"], text=True).strip() == f"agent-bridge {version}"
    for mode in ("linux", "wsl"):
        with tempfile.TemporaryDirectory(dir="/tmp", prefix="ab-") as temp:
            check(Path(temp), binary, mode)
    with tempfile.TemporaryDirectory(dir="/tmp", prefix="ab-") as temp:
        check(Path(temp), binary, "wsl", True)
