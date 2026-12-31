#!/usr/bin/env bash
# Inputs are artifacts from the same main commit. Never run a downloaded executable.
set -euo pipefail
input=${1:?}
output=${2:?}
mkdir "$output"
stage="$(mktemp -d)"
cp "$input/mobile/android/AgentBridge.apk" "$output/AgentBridge-Android.apk"
count=9
if [ -f "$input/mobile/android/AgentBridgePreview.apk" ]; then
  cp "$input/mobile/android/AgentBridgePreview.apk" "$output/AgentBridge-Android-Preview.apk"
  count=10
fi
cp "$input/packages/macos/AgentBridge-macOS-universal.zip" "$output/"
cp "$input/packages/windows/AgentBridge-Windows-x64.zip" "$output/"
cp "$input/packages/windows/WSLLauncher.exe" "$stage/AgentBridge.exe"
cp packaging/windows/start-wsl.sh docs/releases/desktop.md "$stage/"
for arch in x86_64 aarch64; do
  archive="AgentBridge-Linux-$arch.tar.gz"
  cp "$input/packages/linux-$arch/$archive" "$output/"
  tar -xzOf "$output/$archive" agent-bridge/agent-bridge > "$stage/agent-bridge-$arch"
  test -s "$stage/agent-bridge-$arch"
  cp "$stage/agent-bridge-$arch" "$output/agent-bridge-linux-$arch"
done
unzip -p "$output/AgentBridge-Windows-x64.zip" AgentBridge.exe > "$output/agent-bridge-windows-x86_64.exe"
test -s "$output/agent-bridge-windows-x86_64.exe"
zip -qj "$output/AgentBridge-Windows-WSL2.zip" "$stage"/*
(
  cd "$output"
  for file in *.zip *.apk; do unzip -tq "$file"; done
  sha256sum *.apk *.zip *.tar.gz agent-bridge-* > SHA256SUMS.txt
  test "$(wc -l < SHA256SUMS.txt)" = "$count"
  sha256sum -c SHA256SUMS.txt
)
