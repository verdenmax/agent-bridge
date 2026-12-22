#!/usr/bin/env bash
# Exercise signing with an isolated, disposable key. Never access release credentials.
set -euo pipefail
stage="$(mktemp -d)"
trap 'rm -f "$stage"/{AgentBridge.apk,AgentBridgePreview.apk,AgentBridgePreview.unpublished,gate.keystore}; rmdir "$stage"' EXIT
cp mobile/android/out/AgentBridge{,Preview}.apk "$stage/"
tag="$(cat mobile/ios/version.txt)"
keytool -genkeypair -alias gate -keyalg RSA -validity 2 -dname CN=Gate -noprompt \
  -keystore "$stage/gate.keystore" -storepass test-only -keypass test-only
export BRIDGE_ANDROID_STORE_PASSWORD=test-only
BRIDGE_ANDROID_KEYSTORE_BASE64="$(base64 -w0 "$stage/gate.keystore")"
export BRIDGE_ANDROID_KEYSTORE_BASE64
unset BRIDGE_PREVIEW_KEYSTORE_BASE64 BRIDGE_PREVIEW_STORE_PASSWORD
if bash ci/sign_android.sh "$stage" "v0.0.0-beta.0"; then exit 1; fi
BRIDGE_PREVIEW_KEYSTORE_BASE64="$BRIDGE_ANDROID_KEYSTORE_BASE64" BRIDGE_PREVIEW_STORE_PASSWORD=test-only \
  bash ci/sign_android.sh "$stage" "$tag"
for name in AgentBridge AgentBridgePreview; do python3 -B ci/check_apk.py "$stage/$name.apk"; done
bash ci/sign_android.sh "$stage" "$tag"
test ! -e "$stage/AgentBridgePreview.apk"
echo "PASS signing payload, release version and optional preview"
