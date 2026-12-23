#!/usr/bin/env bash
# For a fresh Ubuntu x86_64 GitHub-hosted runner only. No global installation.
set -euo pipefail
: "${RUNNER_TEMP:?}" "${GITHUB_ENV:?}" "${GITHUB_PATH:?}"
dir="$(mktemp -d "$RUNNER_TEMP/bridge.XXXXXX")"
cd "$dir"
mkdir -p bin
python3 -m venv venv
venv/bin/python3 -m pip install --disable-pip-version-check aiohttp==3.13.3 playwright==1.57.0 zxing-cpp==2.3.0 pillow==11.3.0
# Standalone binaries lack the runtime required to start a shared app server.
curl -fsSL --connect-timeout 15 --max-time 240 --retry 2 --retry-all-errors -o codex.tar.zst https://github.com/openai/codex/releases/download/rust-v0.177.4/codex-package-x86_64-unknown-linux-musl.tar.zst
echo "dae7ca47f9cd2835c4e6d7c8f84d8f9dcf3633b4e2f55f77297c40d7708cd65b  codex.tar.zst" | sha256sum --check -
mkdir codex-dist
tar --zstd -xf codex.tar.zst -C codex-dist
manifest="$(find "$dir/codex-dist" -name codex-package.json -type f)"
test -f "$manifest"
package="$(dirname "$manifest")"
test -x "$package/bin/codex"
test -x "$package/bin/codex-exec-server"
ln -s "$package/bin/codex" bin/codex
if [[ "${TEST_UPDATED_CODEX:-0}" == 1 ]]; then
  shared_server(){
    local version=$1 digest=$2 env_name=$3 dst="$dir/server-$1" manifest server
    mkdir "$dst"
    curl -fsSL --connect-timeout 15 --max-time 240 --retry 2 --retry-all-errors -o "$dst/server.tar.zst" \
      "https://github.com/openai/codex/releases/download/rust-v$version/codex-package-x86_64-unknown-linux-musl.tar.zst"
    echo "$digest  $dst/server.tar.zst" | sha256sum --check -
    tar --zstd -xf "$dst/server.tar.zst" -C "$dst"
    manifest="$(find "$dst" -name codex-package.json -type f)"
    test -f "$manifest"
    server="$(dirname "$manifest")/bin/codex"
    test -x "$server"
    printf '%s=%s\n' "$env_name" "$server" >> "$GITHUB_ENV"
  }
  shared_server 0.179.0 daf02ac341775c7f08048d370ea7f65d7c9faeac4f6b88827a5cf5bd57a7e1c9 LAB_CODEX_SERVER
  shared_server 0.180.0 dcc97abc0a36f577c9705f9906e3fdfb041561389dacf1e1ed18e3f09f0128a1 LAB_CODEX_SERVER_180
fi
curl -fsSL --connect-timeout 15 --max-time 240 --retry 2 --retry-all-errors -o claude.tgz https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/-/claude-code-linux-x64-2.1.355.tgz
echo "b117921a1b74f2c6a3f97325ec3ca185cdc0180ab8d83eeba8441947632f831f  claude.tgz" | sha256sum --check -
tar -xzf claude.tgz package/claude
curl -fsSL --connect-timeout 15 --max-time 240 --retry 2 --retry-all-errors -o agy.tgz https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.2-5702762789470208/linux-x64/cli_linux_x64.tar.gz
echo '97ce6d696c04f8cc871a92097c043e0f9d092298963a7ec2af8d9b5f72d83dc2b62ebb067fbf2ab8d4d06bbabb91408504dbfd24f93f557fd39d40088cdae971  agy.tgz' | sha512sum --check -
tar -xzf agy.tgz antigravity
mv antigravity bin/agy
chmod +x bin/agy package/claude
printf '%s\n' "$dir/venv/bin" "$dir/bin" >> "$GITHUB_PATH"
printf 'LAB_CLAUDE=%s/package/claude\n' "$dir" >> "$GITHUB_ENV"
mkdir old
curl -fsSL --connect-timeout 15 --max-time 240 --retry 2 --retry-all-errors -o old.tgz https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/-/claude-code-linux-x64-2.1.198.tgz
echo "fe015a2e8b3128a21f20956888d96404122f9da2dc0bb2ee7333f273ec19cdbc0339df342e19aa7a1e6c6fc16a365d2e9ff910c29af1691709d27f37e1e03808  old.tgz" | sha512sum --check -
tar -xzf old.tgz -C old package/claude
chmod +x old/package/claude
printf 'LAB_OLD_CLAUDE=%s/old/package/claude\n' "$dir" >> "$GITHUB_ENV"

# SDK root bundles its JS runtime. Match its CLI manifest to the same binary used by the TUI.
node -e 'if (Number(process.versions.node.split(".")[0]) < 20) process.exit(1)'
curl -fsSL --connect-timeout 15 --max-time 120 --retry 2 --retry-all-errors -o sdk.tgz https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk/-/claude-agent-sdk-0.3.355.tgz
echo 'd7b7aadfbb33e80327aca8e621c140f38d0b657ea55054d893634636da0a3c7f73c1378a5ecec6911396355ee5a42f22a487c611143f661340f18c0ab327f2c5  sdk.tgz' | sha512sum --check -
mkdir sdk
tar -xzf sdk.tgz --strip-components=1 -C sdk
node -p 'require("./sdk/manifest.json").platforms["linux-x64"].checksum + "  package/claude"' | sha256sum --check -
printf 'LAB_SDK_ENTRY=%s/sdk/sdk.mjs\n' "$dir" >> "$GITHUB_ENV"
