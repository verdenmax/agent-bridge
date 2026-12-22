#!/usr/bin/env bash
set -euo pipefail
export MACOSX_DEPLOYMENT_TARGET=13.0
app="dist/Agent Bridge.app"
bin="$app/Contents/MacOS"
mkdir -p "$bin"
cp packaging/macos/Info.plist "$app/Contents/"
plutil -lint "$app/Contents/Info.plist"
for arch in arm64 x86_64; do
  swiftc -O -parse-as-library -target "$arch-apple-macosx13.0" -framework AppKit packaging/macos/Launcher.swift -o "dist/launcher-$arch"
done
lipo -create dist/launcher-{arm64,x86_64} -output "$bin/Launcher"
for arch in aarch64 x86_64; do
  cargo build --locked --release --target "$arch-apple-darwin"
done
lipo -create target/{aarch64,x86_64}-apple-darwin/release/agent-bridge -output "$bin/agent-bridge"
for file in "$bin/agent-bridge" "$bin/Launcher"; do
  lipo "$file" -verify_arch x86_64 arm64
  codesign --force --sign - "$file"
done
codesign --force --sign - "$app"
codesign --verify --strict --deep "$app"
export BRIDGE_BIN="$PWD/$bin/agent-bridge" LAB_TMPDIR=/private/tmp TMPDIR=/private/tmp
"$BRIDGE_BIN" --version
python3 tests/desktop.py
ditto -c -k --keepParent "$app" dist/AgentBridge-macOS-universal.zip
