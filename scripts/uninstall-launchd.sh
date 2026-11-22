#!/usr/bin/env bash
# Stop the Shephrd server LaunchAgent and remove it. Data in ~/.shephrd is kept.
set -euo pipefail
LABEL="dev.shephrd.server"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
echo "✓ shephrd server LaunchAgent removed (data in ~/.shephrd kept)"
