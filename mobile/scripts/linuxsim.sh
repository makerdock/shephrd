#!/usr/bin/env bash
# The one way to use the Linux iOS simulator (docs/linuxsim.md): an Instabox box made from a snapshot that already has
# x86sim, the iOS runtime and a booted-once iPhone. It RUNS an already-built simulator .app (install, launch, tap, type,
# read the screen, screenshots). It cannot compile Swift and cannot run the Mac app: those stay on NoMac (docs/nomac.md).
#
#   mobile/scripts/linuxsim.sh check                      one line, one exit code (below); run it first
#   mobile/scripts/linuxsim.sh up                         find/resume/create the box, take the phone, boot it to Home
#   mobile/scripts/linuxsim.sh install path/to/Shephrd.app
#   mobile/scripts/linuxsim.sh x <x86sim phone command>   e.g. x launch app.shephrd.mobile · x snapshot · x tap "Pair"
#   mobile/scripts/linuxsim.sh shot <name>                screenshot → ./linuxsim-out/<name>.png
#   mobile/scripts/linuxsim.sh pull <box path> [local]    any other file → ./linuxsim-out/
#   mobile/scripts/linuxsim.sh down                       your last call: give the phone back and pause the box
#
# check prints:
#   LINUXSIM_OK box <state> | LINUXSIM_OK snapshot        0   a box exists, or one can be made from the snapshot
#   LINUXSIM_NO_CLI                                       69  the instabox CLI is not installed
#   LINUXSIM_NOT_SIGNED_IN                                77  `instabox whoami` failed
#   LINUXSIM_NO_SNAPSHOT: <name>                          78  no box and no snapshot of that name in this account
# Any step prints LINUXSIM_BUSY and exits 75 while another Session holds the phone (one phone, one Session at a time;
# a holder that ran no step for 10 minutes has lost it).
#
# Env: LINUXSIM_BOX (shephrd-linuxsim), LINUXSIM_SNAPSHOT (x86sim-ios27-ready), LINUXSIM_PHONE (phone2),
#      LINUXSIM_SESSION (this branch), LINUXSIM_TIMEOUT (seconds for one `x` step, 120).
set -u
export PATH="$HOME/.local/bin:$PATH"
BOX="${LINUXSIM_BOX:-shephrd-linuxsim}"
SNAP="${LINUXSIM_SNAPSHOT:-x86sim-ios27-ready}"
PHONE="${LINUXSIM_PHONE:-phone2}"
OUT="linuxsim-out"
key="${LINUXSIM_SESSION:-$(git branch --show-current 2>/dev/null)}"
key=$(printf '%s' "${key:-nobranch}" | tr -c 'A-Za-z0-9._-' '_')

say() { echo "linuxsim: $*" >&2; }
die() { say "$1"; exit "${2:-1}"; }

# The box's state (running, suspended, stopped, …), or nothing when there is no such box.
box_state() {
  instabox get "$BOX" --json 2>/dev/null | node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>{try{const j=JSON.parse(s);if(j.state)console.log(j.state)}catch{}})' 2>/dev/null
}

check() {
  command -v instabox >/dev/null 2>&1 || { echo "LINUXSIM_NO_CLI"; return 69; }
  instabox whoami >/dev/null 2>&1 || { echo "LINUXSIM_NOT_SIGNED_IN"; return 77; }
  local st; st=$(box_state)
  [ -n "$st" ] && { echo "LINUXSIM_OK box $st"; return 0; }
  instabox snapshot ls --json 2>/dev/null | grep -q "\"name\": *\"$SNAP\"" && { echo "LINUXSIM_OK snapshot"; return 0; }
  echo "LINUXSIM_NO_SNAPSHOT: $SNAP"; return 78
}

# Make the box runnable: resume a paused one, start a stopped one, create one from the snapshot when there is none.
ensure_box() {
  local st; st=$(box_state)
  case "$st" in
    running) ;;
    suspended | paused) say "resuming $BOX"; instabox resume "$BOX" >/dev/null || die "could not resume $BOX" 75 ;;
    stopped) say "starting $BOX"; instabox start "$BOX" >/dev/null || die "could not start $BOX" 75 ;;
    '')
      say "creating $BOX from snapshot $SNAP (no credentials attached)"
      instabox create --name "$BOX" --snapshot "$SNAP" --no-vault --secrets none --auto-suspend 15m --meta purpose=shephrd-linuxsim >/dev/null || die "could not create $BOX from $SNAP" 75
      ;;
    *) die "$BOX is $st; wait for it and run this again" 75 ;;
  esac
}

# Run a script in the box, after taking (or renewing) this Session's hold on the phone. $1: timeout in seconds; stdin: bash.
remote() {
  local t="$1"
  {
    cat <<EOF
. /etc/profile.d/x86sim.sh
KEY=$(printf '%q' "$key"); PHONE=$(printf '%q' "$PHONE")
f=/data/x86sim/lease; now=\$(date +%s)
if [ -s "\$f" ]; then
  read -r k t < "\$f"
  if [ "\$k" != "\$KEY" ] && [ \$((now - t)) -lt 600 ]; then echo "LINUXSIM_BUSY: \$k holds the phone (its last step was \$((now - t)) s ago)"; exit 75; fi
fi
echo "\$KEY \$now" > "\$f"
EOF
    cat
  } | instabox exec "$BOX" --timeout "$t" --stdin -- bash
}

quoted() { local a s=''; for a in "$@"; do s+=" $(printf '%q' "$a")"; done; printf '%s' "$s"; }

cmd="${1:-}"; [ $# -gt 0 ] && shift
case "$cmd" in
  check) check; exit $? ;;
  up)
    verdict=$(check); rc=$?; [ $rc -eq 0 ] || { echo "$verdict"; exit $rc; }
    ensure_box
    # sim-up (in the snapshot) mounts the data, boots the phone and waits for Home; a phone that is already up is left alone.
    remote 600 <<'EOF'
# A stopped phone makes `wait home` sit out its whole timeout (minutes), so look for the phone's host process first.
if pgrep -f "simhost.*device-a64-$PHONE/" >/dev/null && x86sim --phone "$PHONE" wait home >/dev/null 2>&1; then echo "linuxsim: $PHONE is already up"; else sim-up "$PHONE"; fi
EOF
    ;;
  install)
    app="${1:-}"; [ -d "$app" ] || die "usage: linuxsim.sh install path/to/App.app (a simulator build)" 64
    name=$(basename "$app"); tgz=$(mktemp "${TMPDIR:-/tmp}/linuxsim-app.XXXXXX")
    COPYFILE_DISABLE=1 tar --no-xattrs -czf "$tgz" -C "$(dirname "$app")" "$name" || die "could not pack $app"
    instabox push "$BOX" "$tgz" /tmp/linuxsim-app.tgz >/dev/null || { /bin/rm -f "$tgz"; die "could not upload $app (is the box up? run: linuxsim.sh up)" 75; }
    /bin/rm -f "$tgz"
    remote 300 <<EOF
rm -rf /tmp/linuxsim-app && mkdir -p /tmp/linuxsim-app && tar -xzf /tmp/linuxsim-app.tgz -C /tmp/linuxsim-app && x86sim --phone "\$PHONE" install /tmp/linuxsim-app/$(printf '%q' "$name")
EOF
    ;;
  x)
    [ $# -gt 0 ] || die "usage: linuxsim.sh x <x86sim phone command> (launch, snapshot, tap, type, openurl, app-state, …)" 64
    remote "${LINUXSIM_TIMEOUT:-120}" <<EOF
x86sim --phone "\$PHONE"$(quoted "$@")
EOF
    ;;
  shot)
    name="${1:-}"; [ -n "$name" ] || die "usage: linuxsim.sh shot <name>" 64
    remote 120 <<'EOF' || exit $?
x86sim --phone "$PHONE" screenshot /tmp/linuxsim-shot.png >/dev/null
EOF
    /bin/mkdir -p "$OUT" && instabox pull "$BOX" /tmp/linuxsim-shot.png "$OUT/${name%.png}.png" >/dev/null && echo "$OUT/${name%.png}.png"
    ;;
  pull)
    src="${1:-}"; [ -n "$src" ] || die "usage: linuxsim.sh pull <path in the box> [local path]" 64
    /bin/mkdir -p "$OUT" && instabox pull "$BOX" "$src" "${2:-$OUT/$(basename "$src")}"
    ;;
  down)
    [ "$(box_state)" = running ] || { say "$BOX is not running: nothing to give back"; exit 0; }
    remote 120 <<'EOF' || exit $?
x86sim stop "$PHONE" >/dev/null 2>&1; rm -f /data/x86sim/lease; echo "linuxsim: phone stopped and given back"
EOF
    instabox suspend "$BOX" >/dev/null && say "$BOX paused (its disks, and their storage cost, stay; delete it with: instabox rm --yes $BOX)"
    ;;
  *) sed -n '2,23p' "$0" | sed 's/^# \{0,1\}//'; exit 64 ;;
esac
