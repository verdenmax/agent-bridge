"""Regenerate the local preview dependencies from two pinned npm pack archives."""
import base64
import hashlib
import io
import json
from pathlib import Path
import re
import sys
import tarfile

UI = Path(__file__).resolve().parents[1] / "ui"


def package(name, digest):
    data = (Path(sys.argv[1]) / (name + ".tgz")).read_bytes()
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError(f"unexpected archive for {name}")
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
        return {f.name.removeprefix("package/"): archive.extractfile(f).read()
                for f in archive if f.isfile()}


def bundle(filename, src, code, *licenses):
    # Classic scripts work with WKWebView's file origin, Android assets and localhost.
    notice = "\n".join(src[f].decode().replace("*/", "* /") for f in licenses)
    notice = "\n".join(line.rstrip() for line in notice.splitlines())
    (UI / filename).write_bytes(("/* Bundled for offline use by ci/preview_assets.py\n"
                                 + notice + "\n*/\n" + code.strip() + "\n").encode())


def classic(name):
    source = pdf["legacy/build/" + name + ".min.mjs"].decode()
    body, exports = source.rsplit("export{", 1)
    assert exports.strip().endswith("};") and "globalThis.pdfjs" in body
    return body.replace("import.meta.url", "self.location.href")


pdf = package("pdfjs-dist-6.5.438", "7461aefcd27c4ef0dd76f9ca5760f09466eb6b3f934432670c12132e7b3d6faa")
marked = package("marked-16.4.2", "f8f87a61f0f9668a675309224c55a9bb96c04592bbf757de5de40af7d2dec872")
# Bundle the two JS decoders in the worker instead of enabling Wasm or network imports.
decoders = []
for name in ("jbig2", "openjpeg"):
    file = name + "_nowasm_fallback.js"
    source = pdf["wasm/" + file].decode().split("export default ", 1)[1]
    decoders.append(json.dumps(file) + ":{default:" + source + "}")
worker, count = re.subn(r'import\([^)]*?this\._noWasmFilename[^)]*?\)',
                        lambda _: "({" + ",".join(decoders) + "})[this._noWasmFilename]",
                        classic("pdf.worker"))
assert count == 1 and "import(" not in worker
bundle("pdf-reader.js", pdf, "(()=>{\n" + classic("pdf") +
       "\nself.bridgePdfWorker=" + json.dumps(worker) + ";\n})();",
       "LICENSE", *sorted(f for f in pdf if f.startswith(("wasm/LICENSE_JBIG", "wasm/LICENSE_OPENJPEG",
                                                          "wasm/LICENSE_PDFJS_JBIG", "wasm/LICENSE_PDFJS_OPENJPEG"))))
assets = {name.split("/")[1]: base64.b64encode(data).decode()
          for name, data in sorted(pdf.items()) if name.startswith(("cmaps/", "standard_fonts/"))
          and name.endswith((".bcmap", ".ttf", ".pfb"))}
bundle("pdf-fonts.js", pdf, "self.bridgePdfFonts=" + json.dumps(assets) + ";",
       "cmaps/LICENSE", "standard_fonts/LICENSE_FOXIT", "standard_fonts/LICENSE_LIBERATION")
bundle("markdown-parser.js", marked, "self.bridgeMarkdownParser=" +
       json.dumps(marked["lib/marked.umd.js"].decode()) + ";", "LICENSE.md")
