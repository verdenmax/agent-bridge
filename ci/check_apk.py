"""Check that source UI, VM declarations and exports made it to the signed build."""
from pathlib import Path
import subprocess
import sys
import tempfile
from zipfile import ZipFile
from xml.etree import ElementTree

ROOT = Path(__file__).resolve().parents[1]
if not __debug__:
    raise SystemExit("Assertions must be enabled")
with ZipFile(sys.argv[1]) as apk:
    assert apk.testzip() is None
    for name in ("app.js", "agent.js", "file-source.js", "file-cards.js", "files.js", "archive.js", "office-binary.js", "office.js", "html-preview.js", "preview.js", "pdf-reader.js", "pdf-fonts.js", "markdown-parser.js", "navigation.js", "conversation.js", "message-actions.js", "pickers.js", "phone.js", "history-cache.js", "offline-files.js", "devices.js", "quota.js", "tour.js", "relay.js", "index.html", "style.css", "harnesses.css", "katex.css", "katex.js", "math.js"):
        assert apk.read("assets/"+name) == (ROOT/"ui"/name).read_bytes()
    import hashlib
    assert hashlib.sha256(apk.read("assets/mandarin.zip")).hexdigest()=="3af8b0e7e0f835ae9d414ce5df580237a3cfb08d586c9fbbb0f7ff29ad5b14ba"
    assert apk.read("assets/VOSK-LICENSE.txt")
    dex=apk.read("classes.dex")
    assert b"app/agentbridge/MessageActions" in dex and b"app/agentbridge/MessageProvider" in dex
    assert b"app/agentbridge/QrFrame" in dex
    for test in (ROOT/"mobile/android/test").glob("*Test.java"):
        assert test.stem.encode() not in dex, test.stem
    manifest=ElementTree.parse(ROOT/"mobile/android/AndroidManifest.xml").getroot()
    version=manifest.attrib["{http://schemas.android.com/apk/res/android}versionName"]
    assert (ROOT/"mobile/ios/version.txt").read_text().strip()=="v"+version
    for need in [b"app/agentbridge/MainActivity",b"app/agentbridge/Dictation",b"android/speech/SpeechRecognizer",
                 b"app/agentbridge/UpdateProvider",b"app/agentbridge/Updates",b"getPackageArchiveInfo",
                 b"app/agentbridge/ApprovalService",b"onShowFileChooser",b"org/rustls/platformverifier/CertificateVerifier",
                 b"com/google/zxing/qrcode/QRCodeReader", b"BridgeNative"]:
        assert need in dex, need
    for abi, arch in [("arm64-v8a","AArch64"), ("x86_64","X86-64")]:
        with tempfile.TemporaryDirectory() as temp:
            path=Path(temp)/"bridge.so"
            path.write_bytes(apk.read(f"lib/{abi}/libbridge_mobile.so"))
            assert arch in subprocess.check_output(["readelf","-h",path],text=True)
            symbols=subprocess.check_output(["nm","-D","--defined-only",path],text=True)
            assert b"app/agentbridge/OfflineSpeech" in dex
            for lib in ("vosk","bridge_dictation"):
                path.write_bytes(apk.read(f"lib/{abi}/lib{lib}.so"))
                assert arch in subprocess.check_output(["readelf","-h",path],text=True)
            voice=subprocess.check_output(["nm","-D","--defined-only",path],text=True)
            for name in ("loadModel","freeModel","open","decode","close"):
                assert "Java_app_agentbridge_OfflineSpeech_"+name in voice
            for method in ("init","transport"):
                assert "Java_app_agentbridge_MainActivity_"+method in symbols
print("PASS APK assets, classes, ARM64 and x86_64 JNI exports")
