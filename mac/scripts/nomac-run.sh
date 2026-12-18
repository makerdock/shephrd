#!/usr/bin/env bash
# The one way to use the NoMac Mac. Run it from the worktree and nothing else: it finds or waits for the shared Mac (never
# starts a second one), takes this Session's lease on it, uploads the worktree to this Session's own folder on the Mac,
# runs the command, pulls the results back, and (with --done) releases the lease:
#   mac/scripts/nomac-run.sh "cd mac && swift test --filter SideChatMountTests"
#   mac/scripts/nomac-run.sh --done "cd mac && swift test --filter SnapshotTests"     # the last run
#
# - One Mac, shared: `nomac status` says whether one runs. One started from another folder is attached; one still starting is
#   waited for; only when none exists is one started (`nomac start`, flags below). Never `--parallel`.
# - A lease per Session (key: the branch, or $NOMAC_SESSION), kept on the Mac (nomac-lease.sh). The Mac is stopped only by the
#   `--done` that releases the last live lease. A Session that never says --done (or crashes) times out after 15 minutes, and the
#   Mac stops itself 10 minutes after its last command (--idle-timeout). Nobody stops a Mac another Session still holds.
# - A folder per Session: the worktree's files are staged under $NOMAC_WS_ROOT (default on Linux ~/.shephrd/nomac-ws, on macOS
#   $TMPDIR/nomac-ws) as <repo>-<key> and synced from there, so on the Mac the folder is ~/drive/src/<repo>-<key> and no Session's
#   build sees another's files. They are hard links, so they cost nothing. Folders whose worktree or branch is gone are deleted.
# - Files the command makes (snapshot PNGs, logs, xcresult) go in the out dir `nomac-out/` in the project folder (also in
#   $NOMAC_OUT on the Mac, an ABSOLUTE path, so `cd` cannot move it; emptied at the start of every run; `--out DIR` picks another one, relative to the project folder). They are pulled back to the same path
#   here AFTER the command, passed or failed, and before any release. Never stop a Mac to fetch files: they die with it.
# The exit code is the command's (a failed pull only warns; 75 if no Mac could be had within 20 minutes).

set -uo pipefail
out=nomac-out done=0
while [ $# -gt 1 ]; do
  case "$1" in
    --out) out="$2"; shift 2 ;;
    --done) done=1; shift ;;
    *) break ;;
  esac
done
[ $# -eq 1 ] || { echo "usage: nomac-run.sh [--out DIR] [--done] '<command to run on the Mac from the project folder>'" >&2; exit 64; }
case "$out" in /*|*..*|'') echo "nomac-run: --out must be a relative path inside the project folder" >&2; exit 64 ;; esac
repo=$(git rev-parse --show-toplevel) || exit 1
cd "$repo" || exit 1
# The out dir is deleted and made again here and on the Mac, so it can never be a folder with the repo's own files (`.`, `mac`).
case "$out/" in .git/*|./.git/*) tracked=.git ;; *) tracked=$(git --literal-pathspecs ls-files -- "$out" | head -n 1) ;; esac
[ -z "$tracked" ] || { echo "nomac-run: --out '$out' holds the repo's own files ($tracked) and would be deleted; pick a folder of its own" >&2; exit 64; }
lease_sh="$repo/mac/scripts/nomac-lease.sh"
poll=${NOMAC_POLL_SECS:-10} heartbeat=${NOMAC_HEARTBEAT_SECS:-60} wait_secs=${NOMAC_WAIT_SECS:-1200}
# Caller overrides for the drive check (nomac-disk.sh, which runs on the Mac and never sees this shell's env): forwarded below.
# Whole numbers only, since they end up in a shell script on the Mac. Unset = nomac-disk.sh's own defaults (4 GB, 10 %, 24 h).
for v in NOMAC_MIN_FREE_GB NOMAC_MIN_FREE_PCT NOMAC_STALE_HOURS; do
  case "${!v:-0}" in *[!0-9]*) echo "nomac-run: $v must be a whole number, got '${!v}'" >&2; exit 64 ;; esac
done
start_flags=(--max-duration 3600 --max-cost 1.5 --idle-timeout 600)

key=${NOMAC_SESSION:-$(git branch --show-current)}
[ -n "$key" ] || key="detached-$(git rev-parse --short HEAD)"
key=$(printf %s "$key" | tr -c 'A-Za-z0-9._-' '-' | cut -c1-60)
# The repo's name, not this worktree's folder name (feat-x-7e00, wt-1): every worktree stages under one prefix (nomac-repo-name.sh).
prefix="$(bash "$repo/mac/scripts/nomac-repo-name.sh" 2>/dev/null)-"
[ "$prefix" != "-" ] || prefix="$(basename "$repo")-"

say() { echo "nomac-run: $*" >&2; }

# Where the staging folders live. It must be the worktree's own disk, or every file is a full copy (200 MB a branch, in RAM where
# /tmp is a tmpfs). On Linux that is ~/.shephrd, except on a box whose home is on another disk than the worktree while $TMPDIR is
# on the same one (a cloud box: /data/work and /data/tmp).
ws_default() {
  local tmp="${TMPDIR:-/tmp}" home="${HOME:-}" disk
  if [ "$(uname -s)" != Linux ] || [ -z "$home" ]; then echo "$tmp/nomac-ws"; return; fi
  disk=$(stat -L -c %d "$repo")
  if [ "$(stat -L -c %d "$home/.shephrd" 2>/dev/null || stat -L -c %d "$home" 2>/dev/null)" != "$disk" ] && [ "$(stat -L -c %d "$tmp" 2>/dev/null)" = "$disk" ]; then
    echo "$tmp/nomac-ws"
  else
    echo "$home/.shephrd/nomac-ws"
  fi
}
ws_root="${NOMAC_WS_ROOT:-$(ws_default)}"
# Private: this may be what makes ~/.shephrd, which the server makes 0700 too.
(umask 077; mkdir -p "$ws_root") && ws_root=$(cd -P "$ws_root" && pwd -P) || exit 1
case "$ws_root" in ''|/) echo "nomac-run: refusing to stage in '$ws_root'" >&2; exit 1 ;; esac
ws="$ws_root/$prefix$key"

emit() { # emit ACTION MAC: tell Shephrd (Machines page) who holds the Mac. Best effort, like the nomac shim's nomac_started.
  [ -d "$HOME/.shephrd" ] || return 0
  node -e 'const[a,m,k]=process.argv.slice(1);require("fs").appendFileSync(process.env.HOME+"/.shephrd/outbox.jsonl",JSON.stringify({id:Date.now()+"-"+Math.random().toString(36).slice(2,10),v:1,ts:Date.now(),kind:"call",tool:"nomac_lease",args:{mac:m,action:a,key:k}})+"\n")' "$1" "$2" "$key" >/dev/null 2>&1 || true
}
lease() { nomac exec --wait 60 -- bash -s -- "$@" < "$lease_sh"; }

# ws_gone FROM BRANCH: was a staging folder made from a worktree that no longer exists, or for a branch that was deleted? Anything
# unclear (git fails, no branch recorded) is "no".
ws_gone() {
  [ -e "$1/.git" ] || return 0
  [ -n "$2" ] && [ "$(git -C "$1" branch --show-current 2>/dev/null)" != "$2" ] || return 1
  git -C "$1" show-ref --verify --quiet "refs/heads/$2"
  [ $? -eq 1 ]
}
# Delete the staging folders nobody can come back to. Only a folder this script recorded (`.<folder>.from`, beside it: worktree,
# branch) is considered, never one a live run holds (flock on the record), and only 2 hours after its last run: by then its lease
# (15 minutes) is dead and a Mac started from it has reached --max-duration (1 hour), so nothing is tied to the folder any more.
ws_prune() {
  local rec name from branch
  for rec in "$ws_root"/.*.from; do
    [ -f "$rec" ] && [ ! -L "$rec" ] || continue
    name=${rec##*/.}; name=${name%.from}
    [[ "$name" =~ ^[A-Za-z0-9_][A-Za-z0-9._-]*$ ]] && [ "$name" != "$prefix$key" ] || continue
    [ -n "$(find "$rec" -maxdepth 0 -mmin +120 2>/dev/null)" ] || continue
    from="" branch=""
    { IFS= read -r from; IFS= read -r branch; } < "$rec"
    case "$from" in /*) ;; *) continue ;; esac
    ws_gone "$from" "$branch" || continue
    (
      flock -xn 9 || exit 1
      d="$ws_root/${name:?}"
      if [ -e "$d" ] || [ -L "$d" ]; then
        [ -d "$d" ] && [ ! -L "$d" ] && [ "$(cd -P "$d" && pwd -P)" = "$d" ] || exit 1
        rm -rf -- "$d" || exit 1
      fi
      rm -f -- "$rec"
    ) 9< "$rec" && say "deleted the old staging folder $name (its worktree or branch is gone)"
  done
}
# Record this run and hold its record until the script ends (fd 9, shared: two runs of one Session may overlap). The root's lock
# (fd 8) keeps another run's clean-up out meanwhile. macOS has no flock: there nothing is recorded, so nothing is deleted.
if command -v flock >/dev/null 2>&1; then
  rec="$ws_root/.$prefix$key.from"
  exec 8> "$ws_root/.lock" && flock 8 && exec 9>> "$rec" && flock -s 9 || { say "could not lock $ws_root"; exit 1; }
  printf '%s\n' "$repo" "$(git branch --show-current)" > "$rec"
  trap 'touch -c "$rec"' EXIT
  ws_prune
  exec 8>&-
fi

# The worktree's files, as hard links in this Session's own folder (copies if the disk differs); files it no longer has are removed.
# The copy replaces the old entry, never writes into it: it may be a hard link to another file of the worktree by now.
# The folder is cleared of anything else, so it must be a real one: through a link that would empty some other folder.
[ ! -L "$ws" ] || { say "$ws is a symbolic link, refusing to stage there"; exit 1; }
mkdir -p "$ws" || exit 1
git ls-files --cached --others --exclude-standard | grep -v '^\.nomac-manifest$' | while IFS= read -r f; do [ -f "$f" ] && printf '%s\n' "$f"; done > "$ws/.nomac-manifest"
( cd "$ws" && find . -type f ! -path './.nomac*' ! -path "./$out/*" | sed 's|^\./||' | grep -vxFf .nomac-manifest | tr '\n' '\0' | xargs -0 -r rm -f -- )
tr '\n' '\0' < "$ws/.nomac-manifest" | xargs -0 -r cp --parents -lf -t "$ws" 2>/dev/null \
  || tr '\n' '\0' < "$ws/.nomac-manifest" | xargs -0 -r cp --parents -p --remove-destination -t "$ws" || { say "could not stage the worktree in $ws"; exit 1; }
cd "$ws" || exit 1

# No CLI or no key on this box: waiting 20 minutes would only end in "no Mac available". Say why now (nomac-check.sh).
check="$repo/mac/scripts/nomac-check.sh"
if [ -x "$check" ]; then
  verdict=$("$check"); rc=$?
  [ $rc -eq 0 ] || { say "$verdict (mac/scripts/nomac-check.sh)"; exit $rc; }
  # A key Shephrd granted this box after the cap reset (nomac-grant.sh) is in the env file: take only that variable.
  if [ -z "${NOMAC_API_KEY:-}" ] && [ ! -s "$HOME/.nomac/credentials.json" ] && [ -f "$HOME/.config/shephrd/env" ]; then
    granted=$(. "$HOME/.config/shephrd/env" >/dev/null 2>&1; printf %s "${NOMAC_API_KEY:-}")
    [ -z "$granted" ] || export NOMAC_API_KEY="$granted"
  fi
else
  command -v nomac >/dev/null 2>&1 || { say "the nomac CLI is not on PATH ($PATH): it is not installed on this box, so no Mac can be reached"; exit 69; }
fi

# `nomac status --json` as one line: `ready ID`, `starting ID`, `elsewhere ID` (running, started from another folder), `none`, `unknown`.
mac_state() {
  # `nomac status --json` answers JSON on stdout (`{"session":null}`, `{"session":null,"running_elsewhere":"ses_…"}`, a session), or
  # plain text ("Run nomac start to allocate or reconcile your Mac.") when the account has no Mac to reconcile, on either stream and
  # with any exit code. JSON on stdout wins; the text, from stdout or stderr, means `none`; anything else is `unknown`.
  local errf out; errf=$(mktemp) || { echo unknown; return; }
  out=$(nomac status --json 2>"$errf"); { printf '%s\n' "$out"; cat "$errf"; } > "$errf.all" 2>/dev/null
  printf '%s' "$out" | MAC_ERR="$errf" node -e 'const fs=require("fs");let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{let e="";try{e=fs.readFileSync(process.env.MAC_ERR,"utf8")}catch{};try{const j=JSON.parse(s);if(j.session){const t=j.session.state;console.log((!t||t==="ready"?"ready ":"starting ")+j.session.id)}else if(j.running_elsewhere)console.log("elsewhere "+j.running_elsewhere);else console.log("none")}catch{console.log(/run\s+`?nomac start|allocate or reconcile/i.test(s+" "+e)?"none":"unknown")}})' 2>/dev/null || echo unknown
  rm -f "$errf" "$errf.all"
}

# Get a Mac this folder can use and hold this Session's lease on it; sets $mac. Waits for one that is starting or that another
# Session holds the lease on; starts one only when there is none.
deadline=$(( $(date +%s) + wait_secs ))
mac=""
while :; do
  [ "$(date +%s)" -lt "$deadline" ] || { say "no Mac available after ${wait_secs}s"; exit 75; }
  read -r st id <<< "$(mac_state)"
  [ "$st" = unknown ] || unknowns=0
  case "$st" in
    ready) ;;
    elsewhere) say "attaching to the running Mac $id"
      if ! att=$(nomac attach "$id" 2>&1); then
        # Say why (at most once a minute) instead of waiting in silence until "no Mac available".
        if [ "$(date +%s)" -ge "${last_attach:-0}" ]; then last_attach=$(( $(date +%s) + 60 )); say "Mac $id is not ready yet, waiting; nomac attach said: $(printf %s "$att" | head -c 300 | tr '\n' ' ')"; fi
        sleep "$poll"; continue
      fi ;;
    starting) say "Mac $id is starting, waiting"; nomac start --wait 300 "${start_flags[@]}" >/dev/null 2>&1 || sleep "$poll"; continue ;;
    none) say "no Mac running, starting one"; nomac start --queue 600 "${start_flags[@]}" >&2 || sleep "$poll"; continue ;;
    *)
      # `unknown`: `nomac status --json` failed or printed something unparseable. Show it, at most once a minute.
      if [ "$(date +%s)" -ge "${last_unknown:-0}" ]; then
        last_unknown=$(( $(date +%s) + 60 ))
        say "Mac state unknown; nomac status --json said: $(nomac status --json 2>&1 | head -c 400 | tr '\n' ' ')"
      fi
      unknowns=$(( ${unknowns:-0} + 1 ))
      [ "$unknowns" -le "${NOMAC_MAX_UNKNOWN:-30}" ] || { say "nomac status gave no usable answer ${unknowns} times in a row; giving up (exit 70)"; exit 70; }
      sleep "$poll"; continue ;;
  esac
  [ -n "$id" ] || read -r _ id <<< "$(mac_state)"
  got=$(lease acquire "$key" "$prefix" 2>/dev/null); rc=$?
  if [ $rc -eq 0 ]; then mac="$id"; say "lease taken on Mac $mac ($got) for $key"; break; fi
  say "the Mac is being stopped by another Session (${got:-no answer}), waiting for a fresh one"
  sleep "$poll"
done
emit acquire "$mac"

release() {
  [ "$done" = 1 ] || return 0
  local r; r=$(lease release "$key" 2>/dev/null)
  case "$r" in
    stop) say "last lease released, stopping the Mac"; nomac stop || say "WARNING: nomac stop failed, the Mac idles out in 10 minutes" ;;
    held*) say "lease released; the Mac stays up for the other Sessions ($r)" ;;
    *) say "WARNING: could not release the lease (it times out in 15 minutes)" ;;
  esac
  emit release "$mac"
}

# Keep the Mac's drive healthy before the sync needs room (nomac-disk.sh). NOMAC_LIVE = the sanitized names of origin's branches
# not merged into main; a Mac workspace of any other branch is dropped. Empty (offline) = that rule is skipped.
heads=$(git -C "$repo" ls-remote --heads origin 2>/dev/null | sed 's|.*refs/heads/||')
merged=$(git -C "$repo" branch -r --merged origin/main 2>/dev/null | sed 's|^ *origin/||')
live=""
[ -n "$heads" ] && live="$key $(printf '%s\n' "$heads" | grep -vxF -e main -e "$key" -f <(printf '%s\n' "$merged") | tr -c 'A-Za-z0-9._\n' '-' | cut -c1-60 | tr '\n' ' ')"
{ printf "export NOMAC_KEY='%s' NOMAC_PREFIX='%s' NOMAC_LIVE='%s'\n" "$key" "$prefix" "$live"
  for v in NOMAC_MIN_FREE_GB NOMAC_MIN_FREE_PCT NOMAC_STALE_HOURS; do [ -n "${!v:-}" ] && printf "export %s='%s'\n" "$v" "${!v}"; done
  cat "$repo/mac/scripts/nomac-disk.sh"; } | nomac exec --wait 120 -- bash -s
rc=$?
if [ $rc -ne 0 ]; then say "the Mac's drive has no room (nomac-disk above), stopping"; release; exit $rc; fi

nomac sync . --overwrite --delete || { code=$?; release; exit $code; }
# A fresh, empty out dir, so a pull holds only this run's files; the heartbeat keeps the lease alive while the command runs.
beat="while sleep $heartbeat; do touch \"\$HOME/.shephrd-nomac/leases/$key\" 2>/dev/null; done >/dev/null 2>&1 & hb=\$!; trap 'pkill -P \$hb 2>/dev/null; kill \$hb 2>/dev/null' EXIT"
# $NOMAC_OUT is ABSOLUTE on the Mac (<project folder>/<out>), resolved before the command runs, so a `cd mac` cannot move it. The
# command runs in a subshell (an `exit` in it still reaches the rescue). Old habit: `o=$PWD/$NOMAC_OUT` now doubles the path to
# <cwd>/<abs path>; whatever lands there (in the project root or mac/) is copied into the out dir after the command, with a warning.
remote_pre='export NOMAC_OUT="$(pwd -P)/__OUT__"; rm -rf "$NOMAC_OUT" && mkdir -p "$NOMAC_OUT" && bash mac/scripts/nomac-prune.sh && ('
remote_post='
); rc=$?
root=${NOMAC_OUT%/__OUT__}
for d in "$root" "$root/mac"; do
  s="$d$NOMAC_OUT"
  if [ -d "$s" ] && [ "$s" != "$NOMAC_OUT" ]; then
    cp -R "$s/." "$NOMAC_OUT/" && echo "nomac-run: WARNING: files were written to $s (\$PWD/\$NOMAC_OUT doubles the path); copied into the out dir. Use \"\$NOMAC_OUT\" as it is." >&2
  fi
done
exit $rc'
nomac exec --wait 600 -- bash -c "$beat; ${remote_pre//__OUT__/$out}
$1${remote_post//__OUT__/$out}"
code=$?
# Always pull, even when the command failed, and before any release.
rm -rf "$ws/$out"
if nomac pull "./$out"; then
  say "pulled $out/ from the Mac to $repo/$out/"
  rm -rf "$repo/$out" && mkdir -p "$ws/$out" "$repo/$out" && cp -R "$ws/$out/." "$repo/$out/"
else
  say "WARNING: could not pull $out/ from the Mac (it is still there until the Mac stops)"
fi
release
exit $code
