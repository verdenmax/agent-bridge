#!/usr/bin/env bash
# Reproducible local inputs. Signing is for installation tests only.
set -euo pipefail
cd "$(dirname "$0")"
: "${ANDROID_NDK_HOME:?set Android NDK r27d path}"
tools="${BUILD_TOOLS:-${ANDROID_HOME:?}/build-tools/35.0.0}"
platform="${PLATFORM:-${ANDROID_HOME:?}/platforms/android-35/android.jar}"
cache="${ANDROID_CACHE:-$PWD/out/cache}"
ndk="$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin"
mkdir -p "$cache" out
out="$(mktemp -d "$PWD/out/build.XXXXXXXX")"
trap 'rm -rf -- "$out"' EXIT
mkdir -p "$out/dex" "$out/classes" "$out/assets"
dependency(){
  local name="$1" sha="$2" url="$3" mirror
  if [ -f "$cache/$name" ]; then
    echo "$sha  $cache/$name" | sha256sum -c -
    return
  fi
  case "$url" in
    https://repo.maven.apache.org/*) mirror="https://maven-central.storage-download.googleapis.com/${url#https://repo.maven.apache.org/}" ;;
    https://raw.githubusercontent.com/rustls/rustls-platform-verifier/maven-archive/*)
      mirror="https://cdn.jsdelivr.net/gh/rustls/rustls-platform-verifier@maven-archive/${url#*/maven-archive/}" ;;
    https://alphacephei.com/vosk/models/*) mirror="$url" ;;
    *) return 1 ;;
  esac
  # A transport failure can use a mirror. A checksum mismatch always stops the build.
  curl --retry 2 -fsSL --max-time 120 -o "$out/$name" "$url" ||
    curl --retry 2 -fsSL --max-time 120 -o "$out/$name" "$mirror"
  echo "$sha  $out/$name" | sha256sum -c -
  mv "$out/$name" "$cache/$name"
}
dependency zxing.jar 8d8064c1636fdaef7189dd9055c7d59950a8940a12f2293956446ec3c109fd82 https://repo.maven.apache.org/maven2/com/google/zxing/core/3.5.3/core-3.5.3.jar
dependency verifier.aar aa021794230fbc2f0be355999e2cf67398dd563de066a2e17001ffbd0b69101b https://raw.githubusercontent.com/rustls/rustls-platform-verifier/maven-archive/android-release-support/maven/org/rustls/rustls-platform-verifier/0.2.0/rustls-platform-verifier-0.2.0.aar
dependency kotlin20.jar f31cc53f105a7e48c093683bbd5437561d1233920513774b470805641bedbc09 https://repo.maven.apache.org/maven2/org/jetbrains/kotlin/kotlin-stdlib/2.0.21/kotlin-stdlib-2.0.21.jar
dependency vosk-0.3.75.aar ab2f8b91ac8051561aa325546b35fed9a68b36b8121bac5c6fb927525c4adfad https://repo.maven.apache.org/maven2/com/alphacephei/vosk-android/0.3.75/vosk-android-0.3.75.aar
dependency vosk-cn-0.22.zip 3af8b0e7e0f835ae9d414ce5df580237a3cfb08d586c9fbbb0f7ff29ad5b14ba https://alphacephei.com/vosk/models/vosk-model-small-cn-0.22.zip
cp "$cache/vosk-cn-0.22.zip" "$out/assets/mandarin.zip"
cp VOSK-LICENSE.txt "$out/assets/"
unzip -p "$cache/verifier.aar" classes.jar > "$out/verifier.jar"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$PWD/../core/target}"
for abi in ${ABIS:-arm64-v8a}; do
  case "$abi" in
    arm64-v8a) target=aarch64-linux-android ;;
    x86_64) target=x86_64-linux-android ;;
    *) exit 2 ;;
  esac
  short="${target//-/_}"
  upper="${short^^}"
  export "CC_$short=$ndk/${target}26-clang" "AR_$short=$ndk/llvm-ar"
  export "CARGO_TARGET_${upper}_LINKER=$ndk/${target}26-clang"
  rustflags="CARGO_TARGET_${upper}_RUSTFLAGS"
  if [ -z "${!rustflags:-}" ]; then export "$rustflags=-C link-arg=-Wl,-z,max-page-size=16384"; fi
  cargo build --locked --manifest-path ../core/Cargo.toml --release --target "$target"
  mkdir -p "$out/lib/$abi"
  unzip -p "$cache/vosk-0.3.75.aar" "jni/$abi/libvosk.so" > "$out/lib/$abi/libvosk.so"
  "$ndk/${target}26-clang" -shared -fPIC -O2 -Werror -Wl,--no-undefined,-z,max-page-size=16384 \
    native/dictation.c -L"$out/lib/$abi" -lvosk -o "$out/lib/$abi/libbridge_dictation.so"
  "$ndk/llvm-strip" --strip-unneeded "$CARGO_TARGET_DIR/$target/release/libbridge_mobile.so" -o "$out/lib/$abi/libbridge_mobile.so"
done
cp ../../ui/{app.js,agent.js,file-source.js,file-cards.js,files.js,archive.js,office-binary.js,office.js,html-preview.js,preview.js,pdf-reader.js,pdf-fonts.js,markdown-parser.js,navigation.js,conversation.js,message-actions.js,pickers.js,phone.js,history-cache.js,offline-files.js,devices.js,quota.js,tour.js,relay.js,style.css,harnesses.css,katex.css,katex.js,math.js,index.html} "$out/assets/"
"$tools/aapt2" compile --dir res -o "$out/resources.zip"
apk="$PWD/out/AgentBridge.apk"
manifest=AndroidManifest.xml
rename=()
if [ "${BRIDGE_PREVIEW:-0}" = 1 ]; then
  apk="$PWD/out/AgentBridgePreview.apk"
  manifest="$out/AndroidManifest.xml"
  sed -e 's/android:label="Agent Bridge"/android:label="Agent Bridge Preview"/' \
      -e 's/app.agentbridge.updates/app.agentbridge.preview.updates/' -e 's/app.agentbridge.messages/app.agentbridge.preview.messages/' AndroidManifest.xml > "$manifest"
  rename=(--rename-manifest-package app.agentbridge.preview)
fi
"$tools/aapt2" link "${rename[@]}" -I "$platform" --manifest "$manifest" -A "$out/assets" -o "$out/base.apk" "$out/resources.zip"
javac --release 8 -encoding UTF-8 -classpath "$platform:$cache/zxing.jar" -d "$out/classes" src/*.java
javac --release 8 -classpath "$out/classes:$cache/zxing.jar" -d "$out/tests" test/*Test.java
for suite in ReleasePolicyTest UpdateTransferTest DocumentTransferTest QrFrameTest; do
  java -cp "$out/classes:$out/tests:$cache/zxing.jar" "app.agentbridge.$suite"
done
jar cf "$out/shell.jar" -C "$out/classes" .
"$tools/d8" --release --min-api 26 --lib "$platform" --output "$out/dex" "$out/shell.jar" "$cache/zxing.jar" "$out/verifier.jar" "$cache/kotlin20.jar"
(cd "$out" && cp dex/classes.dex . && zip -q -0 base.apk classes.dex lib/*/*.so)
"$tools/zipalign" -f -P 16 4 "$out/base.apk" "$out/aligned.apk"
key="${BRIDGE_DEBUG_KEY:-$PWD/out/debug.keystore}"
if [ ! -f "$key" ]; then
  (umask 077; keytool -genkeypair -keystore "$key" -storepass android -keypass android -alias bridge -keyalg RSA -keysize 3072 -validity 3650 -dname "CN=Agent Bridge Local Test" -noprompt)
fi
"$tools/apksigner" sign --ks "$key" --ks-pass pass:android --out "$apk" "$out/aligned.apk"
"$tools/apksigner" verify --verbose "$apk"
"$tools/zipalign" -c -P 16 4 "$apk"
authority=app.agentbridge.updates
if [ "${BRIDGE_PREVIEW:-0}" = 1 ]; then authority=app.agentbridge.preview.updates; fi
"$tools/aapt" dump xmltree "$apk" AndroidManifest.xml > "$out/tree"
grep -Fq "=\"$authority\"" "$out/tree"
grep -Fq "=\"${authority%.updates}.messages\"" "$out/tree"
grep -Fq 'app.agentbridge.MainActivity' "$out/tree"
echo "$apk"
