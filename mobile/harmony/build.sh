#!/usr/bin/env bash
# Build a phone HAP without signing material. For local signing, prepare the
# native dependencies, then open this directory as a DevEco Studio project.
set -euo pipefail
cd "$(dirname "$0")"
: "${DEVECO_SDK_HOME:?Set DEVECO_SDK_HOME to the HarmonyOS SDK directory}"
export OHOS_NDK_HOME="$DEVECO_SDK_HOME/default/openharmony/native"
export PATH="$(dirname "$DEVECO_SDK_HOME")/bin:$(dirname "$DEVECO_SDK_HOME")/tool/node/bin:$PATH"
export LD_LIBRARY_PATH="$DEVECO_SDK_HOME/default/openharmony/previewer/common/bin:$DEVECO_SDK_HOME/default/hms/toolchains/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
export CC_aarch64_unknown_linux_ohos="$PWD/ohos-cc.sh"
export AR_aarch64_unknown_linux_ohos="$OHOS_NDK_HOME/llvm/bin/llvm-ar"
export CARGO_TARGET_AARCH64_UNKNOWN_LINUX_OHOS_LINKER="$PWD/ohos-cc.sh"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$PWD/../core/target}"
case "${1:-}" in
  ""|--prepare) ;;
  *) echo 'Usage: ./build.sh [--prepare]' >&2; exit 2 ;;
esac
target=aarch64-unknown-linux-ohos
# Keep local account and checkout paths out of the distributable library.
if [[ -z ${RUSTFLAGS:-} && -z ${CARGO_ENCODED_RUSTFLAGS:-} ]]; then
  export CARGO_ENCODED_RUSTFLAGS="--remap-path-prefix=$(realpath ../..)=/bridge"$'\x1f'"--remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo"
  export CARGO_ENCODED_RUSTFLAGS+=$'\x1f'"--remap-path-prefix=$(rustc --print sysroot)=/rust"
fi
cargo rustc --locked --release --manifest-path ../core/Cargo.toml --lib --crate-type=staticlib \
  --features harmony --target "$target"
out=entry/libs/arm64-v8a
mkdir -p "$out"
./ohos-cc.sh -std=c11 -D_POSIX_C_SOURCE=200809L -Wall -Werror -fPIC -shared \
  -o "$out/libbridge.so" entry/src/main/cpp/bridge.c "$CARGO_TARGET_DIR/$target/release/libbridge_mobile.a" \
  -Wl,-z,defs,--gc-sections,--exclude-libs,ALL,-soname,libbridge.so -lace_napi.z -lunwind -lm -ldl -s
"$OHOS_NDK_HOME/llvm/bin/llvm-strip" --strip-all "$out/libbridge.so"
python3 bundle.py
ohpm install
if [[ ${1:-} != --prepare ]]; then
  hvigorw --mode module -p module=entry@default -p product=default -p buildMode=debug --no-daemon assembleHap
  python3 bundle.py entry/build/default/outputs/default/entry-default-unsigned.hap
fi
