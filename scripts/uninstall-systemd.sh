#!/usr/bin/env bash
# Stop the Shephrd server user unit and remove it. Data in ~/.shephrd and secrets in ~/.config/shephrd/env are kept.
set -euo pipefail
UNIT="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/shephrd.service"
if [ -z "${XDG_RUNTIME_DIR:-}" ]; then
  XDG_RUNTIME_DIR="/run/user/$(id -u)"
  export XDG_RUNTIME_DIR
fi
systemctl --user disable --now --quiet shephrd.service 2>/dev/null || true
rm -f "$UNIT"
systemctl --user daemon-reload 2>/dev/null || true
echo "✓ shephrd.service removed (data in ~/.shephrd and ~/.config/shephrd/env kept)"
