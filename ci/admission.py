"""Required set is checked in. Missing, skipped and additional results fail closed."""
import argparse
import collections
import json
import os
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CASES = ROOT / "ci" / "cases.txt"
RUN = {
    "host": ["desktop.py"],
    "ssh": ["ssh.py"],
    "clients": ["clients.py"],
    "harmony": ["harmony.py"],
    "relay": ["relay.py"],
    "phone-cli": ["phone_cli.py"],
    "screens": ["screens.py"],
    "agy": ["desktop.py", "--real"],
    "agy-shared": ["shared.py"],
    "codex": ["codex.py"],
    "codex-interrupt": ["codex.py","--interrupt"],
    "codex-tool": ["codex.py","--tool"],
    "codex-updated": ["codex.py", "--updated-server"],
    "codex-updated-interrupt": ["codex.py", "--updated-server", "--interrupt"],
    "codex-updated-tool": ["codex.py", "--updated-server", "--tool"],
    "codex-180": ["codex.py", "--server-180"],
    "codex-180-interrupt": ["codex.py", "--server-180", "--interrupt"],
    "codex-180-tool": ["codex.py", "--server-180", "--tool"],
    "claude": ["claude.py"],
    "claude-background": ["claude_background.py"],
    "claude-migrate": ["claude_background.py", "--migrate"],
    "claude-sdk": ["claude_controls.py"],
    "claude-redirect": ["claude.py","--redirect"],
    "claude-native": ["claude.py","--native-controls"],
    "claude-tool": ["claude.py","--tool"],
    "claude-refuse": ["claude.py","refuse"],
    "claude-legacy": ["claude.py","old"],
}
if not __debug__:
    raise SystemExit("Assertions must be enabled")


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def read(text, *, baseline=False):
    plan = {}
    for line in text.splitlines():
        if not line or line.startswith("#"):
            continue
        suite, *cases = line.split()
        require(suite not in plan and cases and len(set(cases))==len(cases), "invalid row " + line)
        plan[suite] = set(cases)
    ids = [case for suite in plan.values() for case in suite]
    require(len(ids) == len(set(ids)), "test ID reused across suites")
    if baseline:
        require("rust" in plan and set(plan) <= set(RUN) | {"rust"}, "bad baseline")
    else:
        require(set(plan)==set(RUN)|{"rust"}, "missing or unknown test suite")
    return plan


def compare(old,new):
    for suite in old:
        require(old[suite]<=new.get(suite,set()),f"removed coverage in {suite} {old[suite]-new.get(suite,set())}")


def match(expected, actual):
    expected=collections.Counter(expected)
    actual=collections.Counter(actual)
    require(expected==actual, f"missing {expected-actual}, extra {actual-expected}")


def rust_cases(output):
    names = re.findall(r"^test ([\w:]+) \.\.\. ok$", output, re.M)
    summary = re.findall(
        r"^test result: ok\. (\d+) passed; (\d+) failed; (\d+) ignored; (\d+) measured; (\d+) filtered out;",
        output, re.M)
    require(summary == [(str(len(names)), "0", "0", "0", "0")],
            "missing or inconsistent Rust summary, or ignored/filtered tests")
    return names


def failure_site(output):
    # Public annotations contain source locations only, never the traceback text.
    frames = re.findall(r'File "[^"\n]*/tests/([\w]+\.py)", line (\d+)', output)
    sites = [f"{name}:{line}" for name, line in frames[-3:]]
    # Several browser assertions can share one page.evaluate call. Report
    # the numeric position within that script without its input or error.
    if "Page.evaluate:" in output:
        positions = re.findall(r"<anonymous>:(\d{1,6}):(\d{1,6})", output)
        sites += [f"evaluate:{line}:{column}" for line, column in positions[:1]]
    sites += re.findall(r"^test ([\w:]+) \.\.\. FAILED$", output, re.M)[:3]
    return " ".join(sites)


def self_test(plan):
    sample_error = '  File "/private/tests/screens.py", line 42, in run\nAssertionError: private'
    require(failure_site(sample_error) == "screens.py:42", "unexpected public failure details")
    browser_error = sample_error + "\nPage.evaluate: private\n at eval (<anonymous>:149:52)"
    require(failure_site(browser_error) == "screens.py:42 evaluate:149:52", "missing browser location")
    require(failure_site("test acceptance::case ... FAILED") == "acceptance::case", "missing Rust test")

    # A previous revision may predate new suites, but never drop its registered checks.
    old = read("rust first\ncodex before", baseline=True)
    compare(old, {**old, "new-suite":{"extra"}})
    broken = {**plan,"codex":set()}
    sample = "test first ... ok\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out;"
    match(["first"], rust_cases(sample))
    for fn,args in [(compare,(plan,broken)),(match,(["a"],[])),(match,(["a"],["a","a"])),(read,("",)),
                    (rust_cases,(sample.replace("0 ignored","10 ignored"),)),
                    (rust_cases,(sample.replace("0 filtered","20 filtered"),)),
                    (compare,(old,{"rust":{"first"}})),(read,("rust first\ncodex before",))]:
        try:
            fn(*args)
        except ValueError:
            continue
        raise AssertionError("gate failed to reject invalid coverage")


def execute(cmd, timeout, suite):
    with subprocess.Popen(cmd, cwd=ROOT, text=True, stdout=subprocess.PIPE,
                          stderr=subprocess.STDOUT) as proc:
        try:
            output, _ = proc.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            # Give fixture signal handlers a chance to reap detached children.
            proc.terminate()
            try:
                proc.communicate(timeout=40)
            except subprocess.TimeoutExpired:
                proc.kill()
            print(f"::error title=Admission {suite}::Timeout after {timeout}s", flush=True)
            raise SystemExit(f"timed out {cmd}") from None
    if proc.returncode:
        print(f"::error title=Admission {suite}::Exit {proc.returncode} {failure_site(output)}", flush=True)
        # These harnesses use only isolated synthetic fixtures. Do not log request history.
        print("\n".join(output.splitlines()[-14:]), file=sys.stderr)
        raise SystemExit(f"failed {cmd}")
    return output


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("--base",type=Path)
    parser.add_argument("--report",type=Path)
    parser.add_argument("--summary",type=Path)
    parser.add_argument("--host-only",action="store_true")
    args=parser.parse_args()
    plan=read(CASES.read_text())
    self_test(plan)
    if args.base:
        compare(read(args.base.read_text(), baseline=True),plan)
    command = ["cargo","test","--locked","--bin","agent-bridge","--","--color","never"]
    output=execute(command, timeout=1000, suite="rust")
    rust=rust_cases(output)
    match(plan["rust"],rust)
    passed={"rust":sorted(rust)}
    print("PASS rust",len(rust),flush=True)
    for suite,params in RUN.items():
        if args.host_only and suite!="host":
            continue
        if suite=="relay":
            command=["cargo","test","--locked","--manifest-path","relay/Cargo.toml","--bin","bridge-relay","--","--color","never"]
            checks=rust_cases(execute(command, timeout=600, suite=suite))
        else:
            checks=[]
        # Browser scenarios include an isolated offline restart with its own host.
        # Keep each action's own timeout and give the combined pair enough room
        # on shared CI runners. A SIGTERM at the old shorter bound could close
        # the page while the final assertion was still in flight.
        output=execute([sys.executable,"-B","tests/"+params[0],*params[1:]],
                       timeout=600 if suite=="screens" else 180, suite=suite)
        cases=checks+[k for line in output.splitlines() if line.startswith("PASS ") for k in line.split()[1:]]
        match(plan[suite],cases)
        passed[suite]=sorted(cases)
        print("PASS",suite,*cases,flush=True)
    if not args.host_only:
        match(plan.keys(),passed.keys())
    print("PASS", "host-only" if args.host_only else "desktop",sum(map(len,passed.values())),"checks")
    if args.summary:
        with args.summary.open("a") as summary:
            mode = "Host only" if args.host_only else "Desktop"
            print(f"## {mode} · {sum(map(len, passed.values()))} checks passed", file=summary)
            print("\n| Suite | Checks | IDs |\n|---|---:|---|", file=summary)
            for suite, ids in passed.items():
                print(f"| {suite} | {len(ids)} | `{'` `'.join(ids)}` |", file=summary)
            print("\nCLI tests use local model endpoints. Shared Antigravity login and hosted Remote Control are outside this gate.", file=summary)
    if args.report:
        args.report.write_text(json.dumps(dict(sha=os.getenv("GITHUB_SHA","local"),
            run=os.getenv("GITHUB_RUN_ID","local"),host_only=args.host_only,passed=passed),indent=2)+"\n")


if __name__=="__main__":
    main()
