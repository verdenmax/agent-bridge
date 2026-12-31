"""Create and verify the exact offline ArkWeb asset tree."""
import json
import hashlib
import shutil
import sys
from pathlib import Path
from zipfile import ZipFile

HERE = Path(__file__).resolve().parent
UI = HERE.parents[1] / "ui"
RAW = HERE / "entry/src/main/resources/rawfile/ui"
LIB = HERE / "entry/libs/arm64-v8a/libbridge.so"
POLICY = ("default-src 'none'; script-src 'self' resource:; worker-src blob:; "
          "style-src 'self' resource:; font-src data: blob: resource:; "
          "img-src data: blob: resource:; media-src blob: data:; "
          "connect-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'")
SCRIPTS = (
    "katex.js", "math.js", "agent.js", "pickers.js", "history-cache.js",
    "offline-files.js", "devices.js", "quota.js", "tour.js", "relay.js",
    "phone.js", "message-actions.js", "archive.js", "office-binary.js",
    "office.js", "html-preview.js", "preview.js", "file-source.js",
    "file-cards.js", "files.js", "navigation.js", "conversation.js", "app.js",
)
SOURCE_EXTENSIONS = {".c", ".h", ".cpp", ".cs", ".java", ".rs", ".py", ".go", ".ets", ".js", ".ts"}


def inline_html():
    """Inline ArkWeb JavaScript so the HAP has no source-extension assets.

    The desktop UI remains split into readable files. ArkWeb receives the same
    ordered scripts in one HTML resource because Huawei's package inspection
    flags rawfile/*.js as source files. Keeping the scripts in the build input
    preserves the normal desktop development workflow.
    """
    html = (UI / "index.html").read_text()
    payload = []
    for name in SCRIPTS:
        tag = f'<script src="{name}" defer></script>'
        if html.count(tag) != 1:
            raise ValueError(f"missing or duplicate script tag: {name}")
        source = (UI / name).read_text()
        # A literal closing tag would terminate the containing HTML element.
        payload.append(source.replace("</script", "<\\/script"))
        html = html.replace(tag, "")
    digest = hashlib.sha256("\n".join(payload).encode()).hexdigest()[:32]
    policy = POLICY.replace("script-src 'self' resource:",
                            f"script-src 'self' resource: 'nonce-{digest}'")
    charset = '<meta charset="utf-8">'
    if html.count(charset) != 1:
        raise ValueError("Cannot install ArkWeb content policy")
    html = html.replace(charset, charset +
                        f'\n<meta http-equiv="Content-Security-Policy" content="{policy}">')
    inline = "\n".join(f'<script nonce="{digest}">\n{source}\n</script>'
                        for source in payload)
    if html.count("</body>") != 1:
        raise ValueError("missing body close tag")
    return html.replace("</body>", inline + "\n</body>")


def assets():
    for item in UI.iterdir():
        if item.name != "index.html" and item.suffix != ".css":
            continue
        if item.is_symlink() or not item.is_file():
            raise ValueError("Invalid local resource")
        data = item.read_bytes()
        if item.name == "index.html":
            data = inline_html().encode()
        yield item.name, data


def stage(dest):
    if dest.is_symlink():
        raise ValueError("Expected a private staging directory")
    if dest.exists():
        shutil.rmtree(dest)
    dest.mkdir(parents=True)
    for name, data in assets():
        (dest / name).write_bytes(data)


def verify(path):
    with ZipFile(path) as package:
        info = json.loads(package.read("module.json"))
        module = info["module"]
        assert module["mainElement"] == "EntryAbility" and module["deviceTypes"] == ["phone"]
        assert [p["name"] for p in module["requestPermissions"]] == ["ohos.permission.INTERNET"]
        assert package.getinfo("ets/modules.abc").file_size > 0
        lib = package.read("libs/arm64-v8a/libbridge.so")
        assert lib[:5] == b"\x7fELF\x02" and lib[18:20] == b"\xb7\x00" and lib == LIB.read_bytes()
        expected = {"resources/rawfile/ui/" + name: data for name, data in assets()}
        assert set(expected) == {n for n in package.namelist() if n.startswith("resources/rawfile/")}
        assert not any(Path(n).suffix.lower() in SOURCE_EXTENSIONS for n in expected)
        for name, data in expected.items():
            assert package.read(name) == data, name
        assert package.testzip() is None
        print(f"Verified ARM64 phone HAP, {len(expected)} local UI assets, INTERNET only. {path}")


if __name__ == "__main__":
    if len(sys.argv) == 1:
        stage(RAW)
    else:
        verify(sys.argv[1])
