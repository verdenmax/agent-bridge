#!/bin/sh
set -eu
exec "$OHOS_NDK_HOME/llvm/bin/clang" --target=aarch64-linux-ohos \
  --sysroot="$OHOS_NDK_HOME/sysroot" "$@"
