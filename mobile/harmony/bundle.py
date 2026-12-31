"""Create and verify the exact offline ArkWeb asset tree."""
import json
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


def assets():
    for item in UI.iterdir():
        if item.name != "index.html" and item.suffix not in (".js", ".css"):
            continue
        if item.is_symlink() or not item.is_file():
            raise ValueError("Invalid local resource")
        data = item.read_bytes()
        if item.name == "index.html":
            charset = b'<meta charset="utf-8">'
            if data.count(charset) != 1:
                raise ValueError("Cannot install ArkWeb content policy")
            meta = f'<meta http-equiv="Content-Security-Policy" content="{POLICY}">'
            data = data.replace(charset, charset + b"\n" + meta.encode())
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
        for name, data in expected.items():
            assert package.read(name) == data, name
        assert package.testzip() is None
        print(f"Verified ARM64 phone HAP, {len(expected)} local UI assets, INTERNET only. {path}")


if __name__ == "__main__":
    if len(sys.argv) == 1:
        stage(RAW)
    else:
        verify(sys.argv[1])
