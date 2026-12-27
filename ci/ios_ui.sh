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
results=$(mktemp -d "build/test-results.XXXXXX")/Console.xcresult
if ! xcodebuild -project AgentBridge.xcodeproj -scheme AgentBridge -configuration Debug \
  -destination "platform=iOS Simulator,id=$udid" -derivedDataPath build/SimulatorData \
  -resultBundlePath "$results" \
  -parallel-testing-enabled NO -only-testing:AgentBridgeTests test 2>&1 | tee build/simulator.log; then
  status=("${PIPESTATUS[@]}")
  # A simulator can crash or restart without emitting an XCTest assertion.
  # Report the last case and the structured failure, not the entire device log.
  echo "::error title=iOS Simulator::xcodebuild exit ${status[0]}, log exit ${status[1]}"
  if xcrun xcresulttool get test-results summary --path "$results" >build/summary.json; then
    python3 - <<'PY'
import json
with open("build/summary.json") as f:
    summary = json.load(f)
for failure in summary.get("testFailures", [])[:5]:
    message = " ".join(str(failure.get(key, "")) for key in ("testName", "failureText"))
    print("::error title=XCTest::" + " ".join(message.split())[:480].replace("%", "%25"))
PY
  fi
  awk '/Test Case .*started/ { last=$0 }
  /(^|[[:space:]])(fatal )?error:|Undefined symbols|^ld:|Test Case .*failed|Testing failed|Testing cancelled|unexpected signal|test runner exited|encountered an error|Crash:|Fatal error|Restarting after/ && n++ < 6 {
    gsub(/%/, "%25")
    print "::error title=iOS Simulator::" substr($0,1,380)
  } END { if(last) print "::notice title=Last XCTest::" substr(last,1,180) }' build/simulator.log
  exit 1
fi
grep -Eq 'testSessionMenuAndNativeBridge.*passed' build/simulator.log || {
  echo "::error title=iOS Simulator::Missing passing testSessionMenuAndNativeBridge result"
  exit 1
}
