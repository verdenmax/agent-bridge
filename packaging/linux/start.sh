#!/usr/bin/env bash
set -eu
root="$(cd -- "$(dirname -- "$0")" && pwd -P)"
project=${1:-$PWD}
mode=${2:-direct}
exec "$root/agent-bridge" --network "$mode" serve --ui --project "$project"
