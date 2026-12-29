#!/usr/bin/env bash
# The one way to build the iPhone app (docs/paron.md), with Paron (paron.dev): on a Mac it drives that Mac's Xcode, and
# anywhere else it compiles in an Instabox box, on Linux, with no Mac. Same command, same output folder.
#
#   mobile/scripts/paron.sh check                 one line, one exit code (below); run it first
#   mobile/scripts/paron.sh build                 a Debug simulator build → mobile/build/paron/Debug-iphonesimulator/Shephrd.app
#       --box | --mac                             where (default: --mac when this is a Mac with Xcode, else --box)
#       --device                                  for an iPhone (unsigned from the box) → Debug-iphoneos/
#       --release                                 the Release configuration
#   mobile/scripts/paron.sh down                  pause the box (it also pauses itself after 15 idle minutes)
#   mobile/scripts/paron.sh snapshot              make the box's snapshot again; needs a Mac with Xcode 26.6 (docs/paron.md)
#
# check prints:
#   PARON_OK mac <version>                        0   builds run here, on this Mac's Xcode
#   PARON_OK box <state> | PARON_OK snapshot      0   a box exists, or one can be made from the snapshot
#   PARON_NO_CLI                                  69  not a Mac with Xcode, and the instabox CLI is not installed
#   PARON_NOT_SIGNED_IN                           77  `instabox whoami` failed
#   PARON_NO_SNAPSHOT: <name>                     78  no box and no snapshot of that name in this account
#
# Env: PARON_BOX (shephrd-paron), PARON_SNAPSHOT (paron-ios26-ready), PARON_SESSION (this branch: its folder in the box).
set -u
export PATH="$HOME/.local/bin:$PATH"
BOX="${PARON_BOX:-shephrd-paron}"
SNAP="${PARON_SNAPSHOT:-paron-ios26-ready}"
cd "$(dirname "$0")/../.." || exit 1
ROOT=$PWD
OUT="$ROOT/mobile/build/paron"
key="${PARON_SESSION:-$(git branch --show-current 2>/dev/null)}"
key=$(printf '%s' "${key:-nobranch}" | tr -c 'A-Za-z0-9._-' '_')

say() { echo "paron: $*" >&2; }
die() { say "$1"; exit "${2:-1}"; }
. mobile/scripts/box-lib.sh # box_state, has_snapshot, ensure_box

# A Mac with a full Xcode (the command line tools alone have no iOS SDK).
has_xcode() { [ "$(uname -s)" = Darwin ] && xcodebuild -version >/dev/null 2>&1; }

# One call into the server's installer, so the version and its checksum are pinned in one place (server/src/setup/install.ts).
installer() { node --disable-warning=ExperimentalWarning --input-type=module -e "const m = await import('$ROOT/server/src/setup/install.ts'); $1"; }

# The server installs Paron when it starts; a checkout with no server running gets it here.
ensure_paron() {
  command -v paron >/dev/null 2>&1 && return
  say "installing Paron in ~/.local"
  installer 'await m.installParon(new AbortController().signal)' || die "could not install Paron" 69
}

check() {
  if has_xcode; then ensure_paron; echo "PARON_OK mac $(paron --version | sed 's/^paron //')"; return 0; fi
  check_box
}
check_box() {
  command -v instabox >/dev/null 2>&1 || { echo "PARON_NO_CLI"; return 69; }
  instabox whoami >/dev/null 2>&1 || { echo "PARON_NOT_SIGNED_IN"; return 77; }
  local st; st=$(box_state "$BOX")
  [ -n "$st" ] && { echo "PARON_OK box $st"; return 0; }
  has_snapshot "$SNAP" && { echo "PARON_OK snapshot"; return 0; }
  echo "PARON_NO_SNAPSHOT: $SNAP"; return 78
}

# What a build needs of the worktree, tracked and untracked, not ignored: the app and the Mac files it compiles in.
pack_sources() {
  git ls-files -co --exclude-standard -z mobile mac/Sources mac/Resources |
    while IFS= read -r -d '' f; do [ -e "$f" ] && printf '%s\0' "$f"; done |
    COPYFILE_DISABLE=1 tar --no-xattrs --null -T - -czf "$1"
}

build_mac() {
  ensure_paron
  (cd mobile && xcodegen generate --quiet) || die "XcodeGen failed (brew install xcodegen)"
  /bin/mkdir -p "$OUT"
  (cd mobile && paron xcodebuild -project ShephrdMobile.xcodeproj -scheme ShephrdMobile -configuration "$config" -sdk "$sdk" \
    -destination "generic/platform=$platform" -derivedDataPath build/dd build) >|"$OUT/build.log" 2>&1
  local rc=$?
  [ $rc -eq 0 ] || return $rc
  /bin/rm -rf "${OUT:?}/$product" && /bin/mkdir -p "$OUT/$product" && cp -R "mobile/build/dd/Build/Products/$product/Shephrd.app" "$OUT/$product/"
}

build_box() {
  local verdict rc tgz
  verdict=$(check_box); rc=$?; [ $rc -eq 0 ] || { echo "$verdict"; exit $rc; }
  ensure_box "$BOX" "$SNAP"
  /bin/mkdir -p "$OUT"
  tgz=$(mktemp "${TMPDIR:-/tmp}/paron.XXXXXX")
  pack_sources "$tgz" && instabox push "$BOX" "$tgz" "/tmp/paron-$key.tgz" >/dev/null || { /bin/rm -f "$tgz"; die "could not upload the sources" 75; }
  # Each Session (branch) has its own folder, so builds never see another's files; one build at a time. Files that did not
  # change keep their time (rsync --checksum, no -t), so the next build only compiles what did.
  {
    printf 'KEY=%q config=%q sdk=%q platform=%q product=%q\n' "$key" "$config" "$sdk" "$platform" "$product"
    cat <<'EOF'
. /data/paron/env.sh
W=/data/paron/ws; D=$W/$KEY; mkdir -p "$D"; touch "$D"
exec 9>/data/paron/build.lock
flock -n 9 || { echo "paron: waiting for another Session's build" >&2; flock -w 400 9 || exit 75; }
find "$W" -mindepth 1 -maxdepth 1 -mtime +3 -exec rm -rf {} +
S=$(mktemp -d /data/paron/in.XXXXXX); trap 'rm -rf "$S"' EXIT
tar -xzf "/tmp/paron-$KEY.tgz" -C "$S" && rm -f "/tmp/paron-$KEY.tgz" || exit 1
rsync -rlp --checksum --delete --exclude /mobile/build --exclude '/mobile/*.xcodeproj' --exclude /app.tgz --exclude /build.log "$S/" "$D/" || exit 1
cd "$D/mobile" && rm -f "$D/app.tgz" && xcodegen generate --quiet || exit 1
paron xcodebuild -project ShephrdMobile.xcodeproj -scheme ShephrdMobile -configuration "$config" -sdk "$sdk" \
  -destination "generic/platform=$platform" -derivedDataPath build/dd build >"$D/build.log" 2>&1
rc=$?
touch "$D"
[ $rc -eq 0 ] && tar -czf "$D/app.tgz" -C "build/dd/Build/Products/$product" Shephrd.app
exit $rc
EOF
  } | instabox exec "$BOX" --timeout 600 --stdin -- bash
  rc=$?
  instabox pull "$BOX" "/data/paron/ws/$key/build.log" "$tgz" >/dev/null 2>&1 && /bin/mv -f "$tgz" "$OUT/build.log"
  /bin/rm -f "$tgz"
  [ $rc -eq 0 ] || return $rc
  /bin/rm -rf "${OUT:?}/$product" && /bin/mkdir -p "$OUT/$product"
  instabox pull "$BOX" "/data/paron/ws/$key/app.tgz" "$OUT/app.tgz" >/dev/null && tar -xzf "$OUT/app.tgz" -C "$OUT/$product" && /bin/rm -f "$OUT/app.tgz" || die "built, but could not fetch the app" 75
}

cmd="${1:-}"; [ $# -gt 0 ] && shift
case "$cmd" in
  check) check; exit $? ;;
  build)
    where=''; config=Debug; sdk=iphonesimulator; platform='iOS Simulator'
    for a in "$@"; do
      case "$a" in
        --box) where=box ;;
        --mac) where=mac ;;
        --device) sdk=iphoneos; platform=iOS ;;
        --release) config=Release ;;
        *) die "unknown option $a (see: paron.sh)" 64 ;;
      esac
    done
    product="$config-$sdk"
    [ -n "$where" ] || { has_xcode && where=mac || where=box; }
    [ "$where" = box ] || has_xcode || die "--mac needs a Mac with Xcode" 69
    say "building $product ($where)"
    /bin/rm -f "$OUT/build.log"
    "build_$where"; rc=$?
    if [ $rc -ne 0 ]; then
      grep -E '^[^ ].*error:' "$OUT/build.log" 2>/dev/null | sort -u | head -30
      die "the build failed ($rc); the whole log: mobile/build/paron/build.log" $rc
    fi
    echo "mobile/build/paron/$product/Shephrd.app"
    ;;
  down)
    [ "$(box_state "$BOX")" = running ] || { say "$BOX is not running"; exit 0; }
    # Another Session's build (running, or in the last 5 minutes) keeps the box up; it pauses itself when idle.
    if instabox exec "$BOX" --timeout 60 --stdin -- bash <<EOF
flock -n /data/paron/build.lock true && [ -z "\$(find /data/paron/ws -mindepth 1 -maxdepth 1 -mmin -5 ! -name $(printf '%q' "$key"))" ]
EOF
    then instabox suspend "$BOX" >/dev/null && say "$BOX paused (its disks, and their storage cost, stay)"
    else say "another Session is using $BOX: left running, it pauses itself when idle"; fi
    ;;
  snapshot)
    has_xcode || die "the iOS SDK comes from your own Xcode: run this on a Mac" 69
    ensure_paron
    [ -z "$(box_state "$BOX")" ] || die "$BOX exists. Delete it first (instabox rm $BOX), or set PARON_BOX" 64
    ! has_snapshot "$SNAP" || die "the snapshot $SNAP exists. Delete it first, or set PARON_SNAPSHOT" 64
    xcode="${DEVELOPER_DIR:-}"
    if [ -z "$xcode" ]; then
      for x in /Applications/Xcode*.app; do
        DEVELOPER_DIR="$x/Contents/Developer" xcrun swiftc --version 2>/dev/null | grep -q 'Swift version 6\.3' && xcode="$x/Contents/Developer"
      done
    fi
    [ -n "$xcode" ] || die "no Xcode with Swift 6.3 here (paron-box-setup.sh pins that compiler); set DEVELOPER_DIR and its pins" 69
    tmp=$(mktemp -d "${TMPDIR:-/tmp}/paron-sdk.XXXXXX"); trap '/bin/rm -rf "$tmp"' EXIT
    say "packing the iOS SDK of $xcode"
    (cd "$tmp" && DEVELOPER_DIR="$xcode" paron sdk pack) >&2 || die "could not pack the SDK"
    pin=$(installer "const a = m.paronAsset('linux', 'x64'); console.log(a.url, a.sha256)") || die "could not read Paron's pin"
    say "creating $BOX (no credentials attached)"
    instabox create --name "$BOX" --vcpus 8 --mem-mib 16384 --no-vault --secrets none --auto-suspend 15m --meta "purpose=$BOX" >/dev/null || die "could not create $BOX" 75
    instabox push "$BOX" "$tmp"/ios-sdk-*.tar.gz /tmp/ios-sdk.tar.gz >/dev/null || die "could not upload the SDK" 75
    { printf 'export PARON_URL=%q PARON_SHA256=%q\n' "${pin% *}" "${pin#* }"; cat mobile/scripts/paron-box-setup.sh; } |
      instabox exec "$BOX" --timeout 600 --stdin -- bash || die "the box setup failed; look in $BOX, then delete it"
    # One build first: the snapshot then has Paron's compiled macros and the SDK's modules, which later builds reuse.
    "$0" build --box || exit $?
    instabox snapshot save "$BOX" --name "$SNAP" --description "Paron, Swift and the iOS SDK for building the iPhone app (docs/paron.md). Private: never publish the SDK" >/dev/null || die "could not save $SNAP"
    say "saved $SNAP; $BOX is ready"
    ;;
  *) sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'; exit 64 ;;
esac
