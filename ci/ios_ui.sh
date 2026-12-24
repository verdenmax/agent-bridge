#!/usr/bin/env bash
# Run only on an arm64 simulator runner, never an attached device.
set -euo pipefail
cd "$(dirname "$0")/../mobile/ios"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$PWD/../core/target}"
export IPHONEOS_DEPLOYMENT_TARGET=16.0
cargo build --locked --manifest-path ../core/Cargo.toml --release --target aarch64-apple-ios-sim
mkdir -p build/simulator
cp "$CARGO_TARGET_DIR/aarch64-apple-ios-sim/release/libbridge_mobile.a" build/simulator/
xcodegen generate
udid=$(xcrun simctl list devices available -j | python3 -c '
import json, sys
devices = json.load(sys.stdin)["devices"]
runtimes = sorted((r for r in devices if ".iOS-" in r), reverse=True)
print(next(d["udid"] for r in runtimes for d in devices[r] if d["name"].startswith("iPhone")))
')
if ! xcodebuild -project AgentBridge.xcodeproj -scheme AgentBridge -configuration Debug \
  -destination "platform=iOS Simulator,id=$udid" -derivedDataPath build/SimulatorData \
  -parallel-testing-enabled NO -only-testing:AgentBridgeTests test 2>&1 | tee build/simulator.log; then
  # Expose a short failure reason on the public run, never the complete log.
  awk '/error:|Undefined symbols|^ld:|Test Case .*failed|Testing failed|Testing cancelled|XCTAssert|XCTUnwrap|unexpected signal|test runner exited|encountered an error/ && n++ < 8 {
    gsub(/%/, "%25")
    print "::error title=iOS Simulator::" substr($0,1,380)
  }' build/simulator.log
  exit 1
fi
grep -Eq 'testSessionMenuAndNativeBridge.*passed' build/simulator.log || {
  echo "::error title=iOS Simulator::Missing passing testSessionMenuAndNativeBridge result"
  exit 1
}
