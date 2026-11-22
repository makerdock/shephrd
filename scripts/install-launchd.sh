#!/usr/bin/env bash
# Run the Shephrd server at login via a per-user LaunchAgent, so the Mac app always has its backend.
# Re-run after pulling changes. Remove with scripts/uninstall-launchd.sh.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LABEL="dev.shephrd.server"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG_DIR="$HOME/.shephrd/logs"
NODE_BIN="$(command -v node)"
PORT="${SHEPHRD_PORT:-4848}"

major="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')"
if [ "$major" -lt 24 ]; then
  echo "shephrd needs Node 24+ (found $("$NODE_BIN" -v) at $NODE_BIN)" >&2
  exit 1
fi

mkdir -p "$LOG_DIR" "$HOME/Library/LaunchAgents"
cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN</string>
    <string>--disable-warning=ExperimentalWarning</string>
    <string>$ROOT/server/src/index.ts</string>
  </array>
  <key>WorkingDirectory</key><string>$ROOT/server</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>NODE_ENV</key><string>production</string>
    <key>SHEPHRD_PORT</key><string>$PORT</string>
    <key>PATH</key><string>$(dirname "$NODE_BIN"):$HOME/.local/bin:$HOME/.opencode/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$LOG_DIR/server.log</string>
  <key>StandardErrorPath</key><string>$LOG_DIR/server.log</string>
</dict>
</plist>
PLIST

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "✓ shephrd server running at http://127.0.0.1:$PORT (logs: $LOG_DIR/server.log)"
