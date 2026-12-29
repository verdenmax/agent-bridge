#!/usr/bin/env bash
set -euo pipefail
case "$(uname -m)" in
  x86_64|aarch64) arch=$(uname -m) ;;
  *) echo 'Unsupported WSL architecture' >&2; exit 1 ;;
esac
case "$AB_MODE" in direct|relay|off) ;; *) exit 2 ;; esac
# DrvFS may not retain Unix mode bits. Run a private copy in Linux.
cache="${XDG_CACHE_HOME:-$HOME/.cache}/agent-bridge"
mkdir -p -m 700 "$cache"
test -O "$cache" && test ! -L "$cache" || exit 1
chmod 700 "$cache"
copy=$(mktemp "$cache/bridge.XXXXXXXX")
trap 'unlink "$copy"' EXIT
install -m 700 "$AB_FOLDER/agent-bridge-$arch" "$copy"
cd -- "${AB_PROJECT:-$HOME}"
export PATH="$HOME/.local/bin:$PATH"
BRIDGE_WSL_PACKAGE=1 "$copy" --network "$AB_MODE" serve --ui --project "$PWD"
