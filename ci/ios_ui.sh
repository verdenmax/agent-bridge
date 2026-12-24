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
# The runner may also have runtimes from a newer Xcode installed. Only use
# destinations that the selected Xcode and this scheme can actually run.
udid=$(xcodebuild -project AgentBridge.xcodeproj -scheme AgentBridge -showdestinations | python3 -c '
import re, sys
for line in sys.stdin.readlines():
    if "Ineligible destinations" in line: break
    match = re.search(r"platform: *iOS Simulator,.*?id: *([0-9a-fA-F-]{36}),.*?name: *iPhone", line)
    if match:
        print(match[1])
        break
else:
    sys.exit("No compatible iPhone simulator")
')
test -n "$udid"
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
grep -Eq 'testSessionMenuAndNativeBridge.*passed' build/simulator.log
