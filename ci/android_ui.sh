#!/usr/bin/env bash
# Use only a disposable AVD created for this test. No default device selection.
set -euo pipefail
: "${ANDROID_SERIAL:?}" "${LAB_AVD:?}"
[[ "$ANDROID_SERIAL" =~ ^emulator-[0-9]+$ ]]
device() { adb -s "$ANDROID_SERIAL" "$@"; }
test "$(device shell getprop ro.boot.qemu.avd_name)" = "$LAB_AVD"
test "$(device shell getprop ro.kernel.qemu)" = 1
packages="$(device shell pm list packages)"
[[ "$packages" == *package:android* ]]
if grep -Exq 'package:app\.(agentbridge|ownercheck)' <<<"$packages"; then
  echo "Use a fresh AVD, refusing to replace installed applications" >&2
  exit 1
fi
dir="$PWD/mobile/android"
tools="${BUILD_TOOLS:-$ANDROID_HOME/build-tools/35.0.0}"
platform="${PLATFORM:-$ANDROID_HOME/platforms/android-35/android.jar}"
out="$(mktemp -d "$dir/out/test.XXXXXXXX")"
(
  cd "$out"
  mkdir classes dex assets
  cp "$dir/../../tests/"{menu,math,cache}_contract.js assets/
  "$tools/aapt2" link -A assets -I "$platform" --manifest "$dir/test/AndroidManifest.xml" -o base.apk
  # Link against ScanPanel, but use the installed app's class at runtime.
  javac --release 8 -encoding UTF-8 -cp "$platform" -d api "$dir/src/ScanPanel.java"
  javac --release 8 -encoding UTF-8 -cp "$platform:api" -d classes "$dir/test/Probe.java" "$dir/test/ScanPanelProbe.java"
  jar cf test.jar -C classes .
  "$tools/d8" --min-api 26 --lib "$platform" --classpath api --output dex test.jar
  zip -q -j base.apk dex/classes.dex
  "$tools/zipalign" -f 4 base.apk aligned.apk
  "$tools/apksigner" sign --ks "${BRIDGE_DEBUG_KEY:-$dir/out/debug.keystore}" --ks-pass pass:android --out test.apk aligned.apk
)
device shell wm dismiss-keyguard
device install --no-incremental -R "$dir/out/AgentBridge.apk"
device install --no-incremental -R "$out/test.apk"
for engine in codex claude; do
  device shell pm clear app.agentbridge | grep -q Success
  if [ "$(device shell getprop ro.build.version.sdk)" -ge 33 ]; then
    device shell pm grant app.agentbridge android.permission.POST_NOTIFICATIONS
  fi
  device shell pm grant app.agentbridge android.permission.RECORD_AUDIO
  device shell pm grant app.agentbridge android.permission.CAMERA
  python3 -B tests/android_ui.py "$engine"
done
