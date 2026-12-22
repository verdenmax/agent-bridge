#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$PWD/../core/target}"
export IPHONEOS_DEPLOYMENT_TARGET=16.0
cargo build --locked --manifest-path ../core/Cargo.toml --release --target aarch64-apple-ios
mkdir -p build
cp "$CARGO_TARGET_DIR/aarch64-apple-ios/release/libbridge_mobile.a" build/
xcodegen generate
xcodebuild -project AgentBridge.xcodeproj -scheme AgentBridge -sdk iphoneos -configuration Debug \
  -derivedDataPath build/DerivedData CODE_SIGNING_ALLOWED=NO build
test -s build/DerivedData/Build/Products/Debug-iphoneos/AgentBridge.app/ui/index.html
