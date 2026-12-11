#!/usr/bin/env bash
# Keep the Shephrd server alive when a hosted box runs out of memory (docs/ops-memory.md). Dry run by default: it prints
# every change and changes nothing. With --apply (as root) it:
#
#   1. Moves shephrd.service from root's user manager to a **system** unit (/etc/systemd/system/shephrd.service), User=root,
#      with the same command and environment as the user unit, plus OOMScoreAdjust=-900, MemoryLow, Restart=always,
#      RestartSec=5. On 2026-12-05 the OOM killer took the server *and* user@0 (root's user manager), so nothing restarted
#      it for 29 min; a system unit doesn't depend on the user manager. The user unit is disabled and stopped.
#      This restarts the server (a few seconds down) the first time, or when its unit changed; a re-run leaves it be.
#   2. Installs shephrd-agents.slice (MemoryHigh / MemoryMax), and moves the running herdr server and everything under it
#      (the agents) into a scope in that slice, with oom_score_adj 300, so agents are reclaimed and killed first. Nothing
#      is restarted: processes are moved, and agents herdr starts later land there too (children inherit the cgroup).
#      After a reboot, start herdr in the slice (docs/ops-memory.md).
#
#   scripts/harden-systemd.sh                 # dry run: print what would change
#   sudo scripts/harden-systemd.sh --apply    # do it
#
# Settings (env): AGENTS_MEMORY_HIGH (default 5G), AGENTS_MEMORY_MAX (5800M), SERVER_MEMORY_LOW (512M). Re-runnable.
# Undo: docs/ops-memory.md.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APPLY=0
[ "${1:-}" = "--apply" ] && APPLY=1
HIGH="${AGENTS_MEMORY_HIGH:-5G}"
MAX="${AGENTS_MEMORY_MAX:-5800M}"
LOW="${SERVER_MEMORY_LOW:-512M}"
USER_UNIT="${SHEPHRD_USER_UNIT:-/root/.config/systemd/user/shephrd.service}"
SYS_DIR=/etc/systemd/system
SYS_UNIT="$SYS_DIR/shephrd.service"
SLICE="$SYS_DIR/shephrd-agents.slice"
SCOPE=herdr-agents.scope

say() { printf '%s\n' "$*"; }
do_() { if [ $APPLY = 1 ]; then say "+ $*"; "$@"; else say "would: $*"; fi; }

if [ $APPLY = 1 ] && [ "$(id -u)" != 0 ]; then say "--apply needs root (it writes $SYS_DIR)" >&2; exit 1; fi
[ -f "$USER_UNIT" ] || [ -f "$SYS_UNIT" ] || { say "no shephrd unit found ($USER_UNIT or $SYS_UNIT): run scripts/install-systemd.sh first" >&2; exit 1; }
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/0}"

# ---- 1. the server as a system unit -------------------------------------------------------------------------------
# Built from the user unit (its ExecStart, WorkingDirectory and Environment= lines), so it runs exactly what runs now.
src="$USER_UNIT"; [ -f "$src" ] || src="$SYS_UNIT"
home="$(getent passwd root | cut -d: -f6)"
pick() { grep -E "^($1)=" "$src" | sed "s|%h|$home|g"; }
want="$(cat <<UNIT
# Written by scripts/harden-systemd.sh — re-run it rather than editing this file. docs/ops-memory.md.
[Unit]
Description=Shephrd server (API on 127.0.0.1:4848), protected from the OOM killer
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=root
$(pick 'WorkingDirectory|ExecStart|EnvironmentFile|Environment')
Restart=always
RestartSec=5
# A child that ignores SIGTERM held an update's restart for the default 90 s (2026-12-11): the server itself leaves
# within a second, so whatever is left of its group after 15 s is killed.
TimeoutStopSec=15
# The last thing the OOM killer picks, and memory the kernel keeps for it under pressure. Children it starts (an Agent
# SDK turn) inherit the adjustment; the agents themselves run under herdr, in shephrd-agents.slice.
OOMScoreAdjust=-900
MemoryLow=$LOW

[Install]
WantedBy=multi-user.target
UNIT
)"
say "== 1. $SYS_UNIT"
unit_changed=1
if [ -f "$SYS_UNIT" ] && [ "$(cat "$SYS_UNIT")" = "$want" ]; then say "unchanged"; unit_changed=0; else
  if [ -f "$SYS_UNIT" ]; then diff -u "$SYS_UNIT" <(printf '%s\n' "$want") || true; else printf '%s\n' "$want" | sed 's/^/  + /'; fi
  if [ $APPLY = 1 ]; then printf '%s\n' "$want" > "$SYS_UNIT"; say "+ wrote $SYS_UNIT"; else say "would: write $SYS_UNIT"; fi
fi

# ---- 2. the agents' slice -----------------------------------------------------------------------------------------
slice="$(sed -e "s|@AGENTS_MEMORY_HIGH@|$HIGH|" -e "s|@AGENTS_MEMORY_MAX@|$MAX|" "$ROOT/deploy/systemd/shephrd-agents.slice")"
say "== 2. $SLICE (MemoryHigh=$HIGH, MemoryMax=$MAX)"
if [ -f "$SLICE" ] && [ "$(cat "$SLICE")" = "$slice" ]; then say "unchanged"; else
  if [ $APPLY = 1 ]; then printf '%s\n' "$slice" > "$SLICE"; say "+ wrote $SLICE"; else say "would: write $SLICE"; fi
fi
do_ systemctl daemon-reload

# ---- 3. switch the server over (the only step that restarts it) ---------------------------------------------------
say "== 3. switch the server to the system unit (restarts it when the unit changed)"
if systemctl --user is-enabled shephrd >/dev/null 2>&1 || systemctl --user is-active shephrd >/dev/null 2>&1; then
  do_ systemctl --user disable --now shephrd
fi
do_ systemctl enable shephrd
if [ "$unit_changed" = 1 ] || ! systemctl is-active shephrd >/dev/null 2>&1; then do_ systemctl restart shephrd
else say "the system unit is unchanged and running: not restarting it"; fi

# ---- 4. move herdr and the agents into the slice (no restart) -----------------------------------------------------
say "== 4. herdr and its agents → $SCOPE in shephrd-agents.slice, oom_score_adj 300"
herdr_pid="$(pgrep -u root -f '^(/root/\.local/bin/)?herdr server$' | head -1 || true)"
if [ -z "$herdr_pid" ]; then say "no root 'herdr server' running: nothing to move"; else
  tree() { local p=$1; echo "$p"; for c in $(pgrep -P "$p"); do tree "$c"; done; }
  pids="$(tree "$herdr_pid" | sort -un)"
  n="$(printf '%s\n' $pids | wc -l)"
  say "herdr server $herdr_pid and $((n - 1)) processes under it (now in $(cut -d: -f3 /proc/$herdr_pid/cgroup))"
  # The scope is started with herdr's PID alone: StartTransientUnit with the whole tree failed on the box ("No such
  # process", every time, not a race). Its descendants then move by writing cgroup.procs, one at a time.
  dir="/sys/fs/cgroup/shephrd.slice/shephrd-agents.slice/$SCOPE"
  if ! systemctl is-active "$SCOPE" >/dev/null 2>&1; then
    do_ busctl call org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager StartTransientUnit \
      'ssa(sv)a(sa(sv))' "$SCOPE" fail 3 \
      Description s "herdr and the agents it runs (scripts/harden-systemd.sh)" \
      Slice s shephrd-agents.slice \
      PIDs au 1 "$herdr_pid" 0
  fi
  if [ $APPLY = 1 ]; then
    sleep 1
    moved=0; failed=""
    for p in $(tree "$herdr_pid"); do
      [ -d "/proc/$p" ] || continue
      grep -q "$SCOPE" "/proc/$p/cgroup" && { moved=$((moved + 1)); continue; }
      if echo "$p" > "$dir/cgroup.procs" 2>/dev/null; then moved=$((moved + 1)); else failed="$failed $p"; fi
    done
    say "+ $moved processes in $SCOPE${failed:+ (could not move:$failed)}"
  else say "would: move herdr and the other $((n - 1)) into $SCOPE (started with herdr alone first, if it is not running)"; fi
  if [ $APPLY = 1 ]; then
    for p in $pids; do echo 300 > "/proc/$p/oom_score_adj" 2>/dev/null || true; done
    say "+ oom_score_adj 300 on $n processes (new agents inherit it from herdr)"
  else say "would: set oom_score_adj 300 on those $n processes"; fi
fi

say ""
if [ $APPLY = 1 ]; then
  say "done. Check: systemctl status shephrd; systemctl status shephrd-agents.slice; curl -s -o /dev/null -w '%{http_code}\\n' -H 'X-Shephrd: 1' http://127.0.0.1:4848/api/state"
else
  say "dry run: nothing changed. Apply with: sudo $0 --apply"
fi
