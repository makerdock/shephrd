#!/usr/bin/env bash
# Makes a fresh Instabox box (Debian 13, x86-64) able to build the iPhone app with Paron. Run by `paron.sh snapshot`,
# never by hand: it needs /tmp/ios-sdk.tar.gz (`paron sdk pack`) and PARON_URL / PARON_SHA256 (the pin in
# server/src/setup/install.ts). Everything lands in /data/paron; `. /data/paron/env.sh` puts it on the PATH.
set -euo pipefail
R=/data/paron
# The compiler must be the SDK's own major.minor (iOS 26.5 SDK, Xcode 26.6: Swift 6.3). Both archives were checked against
# swift.org's release signing key (52BB 7E3D E28A 71BE 22EC 05FF EF80 A866 B47A 981F) before their SHA-256 was put here.
SWIFT=6.3.3 SWIFT_OS=debian12 SWIFT_SHA=19e0c78cad5418ad48bfa87aa20c53ac9ac9996d1695d04dd94f7c7ea4eb133f
# Paron's engine (Swift Build) is linked against the Swift 6.4 runtime: only its libraries are kept.
RUNTIME=6.4.2 RUNTIME_OS=debian13 RUNTIME_SHA=8b6fde775b7cfc7a3758739d8abb09bb6fba519c6532d6b1a47faff791646c64
XCODEGEN_TAG=2.49.1 XCODEGEN_COMMIT=9a5e725b6f576216344d5d8f90e3ecab26672501

sudo mkdir -p "$R" && sudo chown "$(id -un)" "$R"
mkdir -p "$R"/{dl,bin,cache,ws,swift,runtime}

# $1: url, $2: sha256, $3: file. On /data: /tmp is RAM and too small for a toolchain.
fetch() { curl -fsSL --retry 3 "$1" -o "$3" && echo "$2  $3" | sha256sum -c --quiet; }
swift_url() { echo "https://download.swift.org/swift-$1-release/${2/./}/swift-$1-RELEASE/swift-$1-RELEASE-$2.tar.gz"; }

packages() {
  sudo install -d /etc/apt/keyrings
  curl -fsSL https://apt.llvm.org/llvm-snapshot.gpg.key | sudo tee /etc/apt/keyrings/llvm.asc >/dev/null
  echo "deb [signed-by=/etc/apt/keyrings/llvm.asc] https://apt.llvm.org/trixie/ llvm-toolchain-trixie-21 main" | sudo tee /etc/apt/sources.list.d/llvm21.list >/dev/null
  sudo apt-get update -qq
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends lld-21 llvm-21 build-essential binutils unzip rsync file bsdextrautils patchelf \
    libcurl4-openssl-dev libxml2-dev libncurses-dev libsqlite3-dev libz3-dev libedit-dev zlib1g-dev tzdata >"$R/dl/apt.log" 2>&1 || { tail -5 "$R/dl/apt.log"; return 1; }
}
compiler() { fetch "$(swift_url $SWIFT $SWIFT_OS)" $SWIFT_SHA "$R/dl/swift.tgz" && tar -xzf "$R/dl/swift.tgz" --strip-components=1 -C "$R/swift"; }
runtime() { fetch "$(swift_url $RUNTIME $RUNTIME_OS)" $RUNTIME_SHA "$R/dl/runtime.tgz" && tar -xzf "$R/dl/runtime.tgz" --strip-components=5 -C "$R/runtime" --wildcards '*/usr/lib/swift/linux/*.so*'; }
paron_bin() { fetch "$PARON_URL" "$PARON_SHA256" "$R/dl/paron.txz" && tar -xJf "$R/dl/paron.txz" --strip-components=1 -C "$R"; }

echo "paron-box: downloading Swift, Paron and the packages"
pids=(); for step in packages compiler runtime paron_bin; do $step & pids+=($!); done
for p in "${pids[@]}"; do wait "$p" || { echo "paron-box: a download or install failed" >&2; exit 1; }; done

# The engine finds its own runtime by RPATH, which wins over the LD_LIBRARY_PATH Paron sets for the 6.3 compiler.
E="$R/lib/paron/swift-build"
mkdir -p "$E/rt" && cp -a "$R"/runtime/*.so* "$E/rt/"
for b in swbuild SWBBuildServiceBundle; do patchelf --force-rpath --set-rpath '$ORIGIN/rt:$ORIGIN' "$E/$b"; done
for l in "$E"/rt/*.so; do patchelf --force-rpath --set-rpath '$ORIGIN' "$l"; done

# Paron asks `swift package dump-pif`, which 6.3 only answers on the build system that is 6.4's default.
rm "$R/swift/usr/bin/swift"
cat > "$R/swift/usr/bin/swift" <<'S'
#!/bin/bash
d=$(cd "$(dirname "$(readlink -f "$0")")" && pwd)
if [ "$1" = package ] && [[ " $* " == *" dump-pif "* ]]; then shift; exec "$d/swift-package" --build-system swiftbuild "$@"; fi
exec -a "$d/swift" "$d/swift-driver" "$@"
S
chmod +x "$R/swift/usr/bin/swift"

cat > "$R/env.sh" <<S
export PATH=$R/bin:$R/swift/usr/bin:/usr/lib/llvm-21/bin:\$PATH XDG_CACHE_HOME=$R/cache XDG_DATA_HOME=$R/share
S
. "$R/env.sh"
paron sdk install /tmp/ios-sdk.tar.gz && rm -f /tmp/ios-sdk.tar.gz

echo "paron-box: building XcodeGen $XCODEGEN_TAG"
git clone -q --depth 1 -b $XCODEGEN_TAG -c advice.detachedHead=false https://github.com/yonaskolb/XcodeGen "$R/dl/xcodegen"
cd "$R/dl/xcodegen"
[ "$(git rev-parse HEAD)" = $XCODEGEN_COMMIT ] || { echo "paron-box: XcodeGen $XCODEGEN_TAG is not the commit that was checked" >&2; exit 1; }
swift build -c release --product xcodegen >"$R/dl/xcodegen.log" 2>&1 || { tail -20 "$R/dl/xcodegen.log"; exit 1; }
cp .build/release/xcodegen "$R/bin/"
# Its default build settings, found at ../share/xcodegen from the binary. Without them it only prints "No … settings found"
# and leaves out the SDK's and Release's defaults.
mkdir -p "$R/share/xcodegen" && cp -R SettingPresets "$R/share/xcodegen/"
cd / && rm -rf "$R/dl" "$R/runtime"
paron doctor
