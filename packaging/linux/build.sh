#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

# The desktop executable is also the worker uploaded to older Linux hosts.
arch=$(uname -m)
target="$arch-unknown-linux-gnu"
baseline=2.31
cargo zigbuild --release --locked --target "$target.$baseline"
export BRIDGE_BIN="${CARGO_TARGET_DIR:-$PWD/target}/$target/release/agent-bridge"

# Native dependencies can introduce newer symbols even with a pinned target.
required=$(LC_ALL=C readelf --version-info "$BRIDGE_BIN" |
    grep -oE 'GLIBC_[0-9]+(\.[0-9]+)+' | cut -d_ -f2 | sort -Vu | tail -1)
echo "Linux $arch requires glibc $required (maximum $baseline)"
test -n "$required"
test "$(printf '%s\n' "$required" "$baseline" | sort -V | tail -1)" = "$baseline"
python3 tests/desktop.py
timeout 60 python3 tests/launch.py

mkdir -p dist/agent-bridge
cp "$BRIDGE_BIN" packaging/linux/start.sh docs/releases/desktop.md dist/agent-bridge/
tar -C dist -czf "dist/AgentBridge-Linux-$arch.tar.gz" agent-bridge
