#!/usr/bin/env bash
# Only the release job signs. Never use a release key for test instrumentation.
set -euo pipefail
umask 077
dir=${1:?directory containing verified Android artifacts}
tag=${2:?expected GitHub release tag}
tools="${BUILD_TOOLS:-${ANDROID_HOME:?}/build-tools/35.0.0}"
: "${BRIDGE_ANDROID_KEYSTORE_BASE64:?configure the persistent signing key}"
: "${BRIDGE_ANDROID_STORE_PASSWORD:?configure the signing password}"
stage="$(mktemp -d)"
trap 'rm -f "$stage"/{key,signed.apk,signed.apk.idsig}; rmdir "$stage"' EXIT
sign_apk(){
  local apk=$1 package=$2 key=$3
  local first
  first=$("$tools/aapt" dump badging "$dir/$apk" | sed -n '1p')
  [[ "$first" == "package: name='$package' "* && "$first" == *" versionName='${tag#v}' "* ]] || {
    echo "Expected package or version did not match $apk" >&2; exit 1
  }
  printf '%s' "$key" | base64 --decode > "$stage/key"
  "$tools/apksigner" sign --ks "$stage/key" --ks-pass env:STORE_PASS --v4-signing-enabled false \
    --out "$stage/signed.apk" "$dir/$apk"
  "$tools/apksigner" verify "$stage/signed.apk"
  "$tools/zipalign" -c -P 16 4 "$stage/signed.apk"
  python3 - "$dir/$apk" "$stage/signed.apk" <<'PY'
import sys
from zipfile import ZipFile
def payload(path):
    with ZipFile(path) as archive:
        names=archive.namelist()
        if len(names)!=len(set(names)): raise SystemExit("duplicate APK entries")
        return {name:archive.read(name) for name in names if not name.startswith("META-INF/")}
if payload(sys.argv[1])!=payload(sys.argv[2]): raise SystemExit("APK payload changed during signing")
PY
  mv "$stage/signed.apk" "$dir/$apk"
}
STORE_PASS="$BRIDGE_ANDROID_STORE_PASSWORD" sign_apk AgentBridge.apk app.agentbridge "$BRIDGE_ANDROID_KEYSTORE_BASE64"
if [[ -n "${BRIDGE_PREVIEW_KEYSTORE_BASE64:-}" ]]; then
  STORE_PASS="${BRIDGE_PREVIEW_STORE_PASSWORD:?}" sign_apk AgentBridgePreview.apk app.agentbridge.preview "$BRIDGE_PREVIEW_KEYSTORE_BASE64"
else
  mv "$dir/AgentBridgePreview.apk" "$dir/AgentBridgePreview.unpublished"
fi
