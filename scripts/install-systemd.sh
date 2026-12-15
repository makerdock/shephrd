#!/usr/bin/env bash
# Run the Shephrd server as a systemd user unit (shephrd.service): the Linux twin of scripts/install-launchd.sh.
# Run it as the user who owns the agents: you on a desktop, root on a hosted box (deploy/vps/install.sh), so agents reach
# everything on it. Re-run after pulling changes. Remove with scripts/uninstall-systemd.sh.
#
#   scripts/install-systemd.sh               # write the unit, enable it, (re)start the server
#   scripts/install-systemd.sh --if-changed  # restart only when the unit file changed, else just make sure it runs
#
# Settings carried into the unit when they are set in the calling environment (deploy/vps/install.sh sets them):
#   SHEPHRD_PORT (4848), SHEPHRD_LAN, SHEPHRD_LAN_PORT, SHEPHRD_REMOTE, SHEPHRD_REMOTE_HOST, SHEPHRD_REMOTE_HOSTNAMES,
#   SHEPHRD_DATA_DIR, HERDR_SOCKET_PATH.
# Secrets never go in the unit: it reads them from %h/.config/shephrd/env (KEY=VALUE, 0600), if that file exists.
# On a box with no login session (a VPS), the user needs `loginctl enable-linger <user>` so the unit runs without one
# (root too: it is a user unit in root's own user manager, not a system unit).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNIT="$UNIT_DIR/shephrd.service"
PORT="${SHEPHRD_PORT:-4848}"
IF_CHANGED=0
[ "${1:-}" = "--if-changed" ] && IF_CHANGED=1

# scripts/harden-systemd.sh moved the server to a system unit: a user unit next to it would start a second server.
if [ -f /etc/systemd/system/shephrd.service ]; then
  echo "shephrd runs as a system unit here (scripts/harden-systemd.sh): restart it with 'systemctl restart shephrd', or re-run scripts/harden-systemd.sh --apply after changing settings" >&2
  exit 1
fi

NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  echo "shephrd needs Node 24+ on PATH" >&2
  exit 1
fi
major="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')"
if [ "$major" -lt 24 ]; then
  echo "shephrd needs Node 24+ (found $("$NODE_BIN" -v) at $NODE_BIN)" >&2
  exit 1
fi
if [ -z "${XDG_RUNTIME_DIR:-}" ]; then
  # `sudo -u` / `runuser` don't set it, and `systemctl --user` can't find the user manager without it.
  XDG_RUNTIME_DIR="/run/user/$(id -u)"
  export XDG_RUNTIME_DIR
fi

# Optional settings: one Environment= line each, only when set.
optional_env=""
for name in SHEPHRD_LAN SHEPHRD_LAN_PORT SHEPHRD_REMOTE SHEPHRD_REMOTE_HOST SHEPHRD_REMOTE_HOSTNAMES SHEPHRD_DATA_DIR HERDR_SOCKET_PATH; do
  value="${!name:-}"
  if [ -n "$value" ]; then
    optional_env+="Environment=$name=$value"$'\n'
  fi
done

want="$(cat <<UNIT
# Written by scripts/install-systemd.sh — re-run it rather than editing this file.
[Unit]
Description=Shephrd server (API on 127.0.0.1:$PORT)
Wants=herdr.service
After=herdr.service network-online.target

[Service]
Type=simple
WorkingDirectory=$ROOT/server
ExecStart=$NODE_BIN --disable-warning=ExperimentalWarning $ROOT/server/src/index.ts
EnvironmentFile=-%h/.config/shephrd/env
Environment=NODE_ENV=production
Environment=SHEPHRD_PORT=$PORT
Environment=PATH=$(dirname "$NODE_BIN"):%h/.local/bin:%h/.opencode/bin:/usr/local/bin:/usr/bin:/bin
${optional_env}Restart=always
RestartSec=3
# The server leaves within a second of SIGTERM; a child that ignores it is killed after 15 s, not the default 90.
TimeoutStopSec=15

[Install]
WantedBy=default.target
UNIT
)"

changed=0
if [ ! -f "$UNIT" ] || [ "$(cat "$UNIT")" != "$want" ]; then
  mkdir -p "$UNIT_DIR"
  printf '%s\n' "$want" > "$UNIT.tmp"
  mv "$UNIT.tmp" "$UNIT"
  systemctl --user daemon-reload
  changed=1
fi

if ! systemctl --user is-enabled --quiet shephrd.service 2>/dev/null; then
  systemctl --user enable --quiet shephrd.service
fi

if [ "$IF_CHANGED" -eq 0 ] || [ "$changed" -eq 1 ]; then
  systemctl --user restart shephrd.service
  echo "✓ shephrd.service (re)started at http://127.0.0.1:$PORT (logs: journalctl --user -u shephrd)"
elif ! systemctl --user is-active --quiet shephrd.service; then
  systemctl --user start shephrd.service
  echo "✓ shephrd.service started at http://127.0.0.1:$PORT (logs: journalctl --user -u shephrd)"
else
  echo "✓ shephrd.service unchanged and running"
fi
