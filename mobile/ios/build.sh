#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$PWD/../core/target}"
export IPHONEOS_DEPLOYMENT_TARGET=16.0
cargo build --locked --manifest-path ../core/Cargo.toml --release --target aarch64-apple-ios
mkdir -p build
cp "$CARGO_TARGET_DIR/aarch64-apple-ios/release/libbridge_mobile.a" build/
xcodegen generate
if ! xcodebuild -project AgentBridge.xcodeproj -scheme AgentBridge -sdk iphoneos -destination "generic/platform=iOS" -configuration Debug \
  -derivedDataPath build/DerivedData CODE_SIGNING_ALLOWED=NO build 2>&1 | tee build/xcode.log; then
  if [[ -n "${GITHUB_ACTIONS:-}" ]]; then
    # Keep the failing compiler diagnostics visible on the job summary.
    awk '/error:|Undefined symbols|undefined symbol|^ld:|referenced from:/ && n++ < 8 {
      gsub(/%/, "%25")
      print "::error title=Xcode::" substr($0,1,400)
    }' build/xcode.log
  fi
  exit 1
fi
app=build/DerivedData/Build/Products/Debug-iphoneos/AgentBridge.app
for file in index.html app.js agent.js file-source.js file-cards.js files.js archive.js office-binary.js office.js html-preview.js preview.js pdf-reader.js pdf-fonts.js markdown-parser.js navigation.js conversation.js message-actions.js pickers.js phone.js history-cache.js offline-files.js devices.js quota.js tour.js relay.js style.css harnesses.css katex.css katex.js math.js; do cmp "../../ui/$file" "$app/ui/$file"; done
cmp version.txt "$app/version.txt"
for key in NSMicrophoneUsageDescription NSSpeechRecognitionUsageDescription; do
  plutil -extract "$key" raw "$app/Info.plist" > /dev/null
done
