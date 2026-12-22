#!/usr/bin/env bash
# Only run on an Apple Silicon CI host. Use short, canonical paths for UDS.
set -euo pipefail
export BRIDGE_BIN="$PWD/dist/Agent Bridge.app/Contents/MacOS/agent-bridge"
export LAB_TMPDIR=/private/tmp TMPDIR=/private/tmp
lab="$(mktemp -d /private/tmp/bridge.XXXXXXXX)"
python3 -m venv "$lab/venv"
"$lab/venv/bin/python3" -m pip install --disable-pip-version-check aiohttp==3.13.3
(
  cd "$lab"
  curl -fsSL --retry 3 --max-time 180 -o codex.tar.zst https://github.com/openai/codex/releases/download/rust-v0.177.4/codex-package-aarch64-apple-darwin.tar.zst
  echo '1f2f2c343789476351856ce2cd3208c547ab57935f46a55a66c494a6e5c9b712  codex.tar.zst' | shasum -a 256 -c -
  mkdir cx
  tar -xf codex.tar.zst -C cx
  curl -fsSL --retry 3 --max-time 180 -o claude.tgz https://registry.npmjs.org/@anthropic-ai/claude-code-darwin-arm64/-/claude-code-darwin-arm64-2.1.355.tgz
  echo '21274d2ccb51b0b72797b500bd74a340dccc7fb65b97a53a6c734f15e19cdfa158ef71a314cb9d74d076e4dc26e5834e6fbae4b6d3bfde3cea845446451c3c02  claude.tgz' | shasum -a 512 -c -
  tar -xzf claude.tgz package/claude
  chmod +x package/claude
)
manifest="$(find "$lab/cx" -name codex-package.json -type f)"
test -x "$(dirname "$manifest")/bin/codex"
export LAB_CLAUDE="$lab/package/claude"
export PATH="$lab/venv/bin:$(dirname "$manifest")/bin:$PATH"
python3 -B tests/codex.py
python3 -B tests/claude.py
