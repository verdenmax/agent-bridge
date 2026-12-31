"""Trace a proposed change or verify the developer guide against the real CLI."""
import argparse
import os
import re
import subprocess
from pathlib import Path

from admission import CASES, ROOT, match, read, require


def table(name):
    for raw in (ROOT / "docs" / name).read_text().splitlines():
        if raw.startswith("| `"):
            yield [v.strip() for v in raw.strip("|").split("|")]


MODULES = ("src", "relay/src", "relay/client/src", "mobile/core/src")

def impact():
    for start, related, behavior, anchors in table("impact.md"):
        file = start.strip("`")
        require(any((ROOT / file).resolve().is_relative_to(ROOT / folder) for folder in MODULES) and file.endswith(".rs"),
                f"invalid Rust module {file}")
        deps = re.findall(r"`([^`]+)`", related)
        guide = re.search(r"^//! Guide: (docs/\S+\.md)$", (ROOT / file).read_text(), re.M)
        require(guide, f"{file} missing module guide")
        yield file, guide[1], deps, behavior, anchors.split()


def show_impact(paths):
    rows = list(impact())
    for path in paths:
        file = Path(path).as_posix()
        print(f"\n{file}")
        found = False
        for module, guide, deps, behavior, anchors in rows:
            if file != module and file not in deps and file != guide:
                continue
            found = True
            kind = "直接" if file == module else "关联"
            print(f"  {kind}  {module} → {guide}")
            print(f"    检查  {' '.join(deps)}")
            print(f"    影响  {behavior}")
            print(f"    回归  {' '.join(anchors)}")
        if not found:
            print("  影响表未登记此路径，请查阅 docs/README.md 并核对关联模块。")


def reachable_docs():
    docs = {ROOT / "README.md", ROOT / "AGENTS.md", *(ROOT / "docs").rglob("*.md")}
    seen = set()
    pending = [ROOT / "AGENTS.md"]
    while pending:
        path = pending.pop()
        if path in seen:
            continue
        seen.add(path)
        for link in re.findall(r"\]\(([^)]+)\)", path.read_text()):
            if link.startswith(("https://", "http://", "#")):
                continue
            target = (path.parent / link.split("#", 1)[0]).resolve()
            require(target.is_relative_to(ROOT) and target.is_file(), f"{path.name} broken link {link}")
            if target in docs:
                pending.append(target)
    require(seen == docs, f"unreachable from AGENTS.md: {docs - seen}")
    return seen


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--impact", nargs="+", help="repo-relative files to inspect before changing code")
    args = parser.parse_args()
    if args.impact:
        show_impact(args.impact)
        return

    docs = reachable_docs()
    plan = read(CASES.read_text())
    available = set.union(*plan.values())
    # A grouped table in the test guide must account for every suite exactly once.
    rows = re.findall(r"^\| ([^|]+?) \| (\d+) \|", (ROOT / "docs/testing.md").read_text(), re.M)
    suites = []
    for group, count in rows:
        if group == "合计":
            require(int(count) == len(available), "wrong documented total")
            continue
        names = group.split("、")
        suites.extend(names)
        require(sum(len(plan[name]) for name in names) == int(count), f"wrong count for {group}")
    match(plan.keys(), suites)
    require(sum(name == "合计" for name, _ in rows) == 1, "missing or duplicate test total")
    mapped = []
    for file, guide, deps, behavior, anchors in impact():
        mapped.append(file)
        require(ROOT / guide in docs, f"{file} invalid guide {guide}")
        require(deps and behavior and anchors, f"{file} incomplete impact row")
        for dep in deps:
            require((ROOT / dep).resolve().is_relative_to(ROOT) and (ROOT / dep).is_file(),
                    f"{file} missing dependency {dep}")
        for anchor in anchors:
            require(anchor in available, f"{file} unknown test {anchor}")
    match([str(p.relative_to(ROOT)) for folder in MODULES for p in (ROOT / folder).rglob("*.rs")], mapped)

    binary = os.environ.get("BRIDGE_BIN", str(ROOT / "target/debug/agent-bridge"))
    help_text = subprocess.check_output([binary, "--help"], text=True)
    commands = re.findall(r"^  ([a-z][a-z0-9_-]*)\s", help_text, re.M)
    commands.remove("help")
    names = [row[0].strip("`") for row in table("protocol.md")]
    match(commands, names)
    print(f"PASS docs {len(docs)} documents, {len(mapped)} modules, {len(names)} commands")


if __name__ == "__main__":
    main()
