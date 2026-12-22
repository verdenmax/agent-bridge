"""Reject stale links, unmapped Rust modules, invalid test anchors and undocumented commands."""
import os
import re
import subprocess
from pathlib import Path

from admission import CASES, ROOT, read, require, match


def table(name):
    for raw in (ROOT/"docs"/name).read_text().splitlines():
        if raw.startswith("| `"):
            yield [v.strip() for v in raw.strip("|").split("|")]


def main():
    docs = [ROOT/"README.md", ROOT/"AGENTS.md", *sorted((ROOT/"docs").rglob("*.md"))]
    for path in docs:
        content = path.read_text()
        for link in re.findall(r"\]\(([^)]+)\)", content):
            if link.startswith(("https://","http://","#")):
                continue
            target = (path.parent / link.split("#",1)[0]).resolve()
            require(target.is_relative_to(ROOT) and target.is_file(), f"{path.name} broken link {link}")

    plan = read(CASES.read_text())
    available = set.union(*plan.values())
    mapped = []
    for start, related, behavior, anchors in table("impact.md"):
        file = start.strip("`")
        mapped.append(file)
        deps = re.findall(r"`([^`]+)`", related)
        require(deps and behavior and anchors, f"{file} incomplete impact row")
        for dep in deps:
            require((ROOT/dep).is_file(), f"{file} missing dependency {dep}")
        for anchor in anchors.split():
            require(anchor in available, f"{file} unknown test {anchor}")
    match([str(p.relative_to(ROOT)) for p in (ROOT/"src").rglob("*.rs")], mapped)

    binary = os.environ.get("BRIDGE_BIN", str(ROOT/"target/debug/agent-bridge"))
    help_text = subprocess.check_output([binary,"--help"],text=True)
    commands=re.findall(r"^  ([a-z][a-z-]+)\s",help_text,re.M)
    commands.remove("help")
    names=[row[0].strip("`") for row in table("protocol.md")]
    match(commands,names)
    print(f"PASS docs {len(docs)} documents, {len(mapped)} modules, {len(names)} commands")


if __name__=="__main__":
    main()
