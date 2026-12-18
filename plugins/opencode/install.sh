#!/usr/bin/env bash
# Installs Shephrd into OpenCode:
#   1. the `shephrd` MCP server (supervisor tools) into ~/.config/opencode/opencode.json, backing the file up first;
#   2. the shephrd-workspace / shephrd-project / plan-lens skills into ~/.config/opencode/skills/;
#   3. the session-reporting plugin into ~/.config/opencode/plugins/.
# Re-running it is safe. `--uninstall` removes all three.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
CFG_DIR="${OPENCODE_CONFIG_DIR:-$HOME/.config/opencode}"
CFG="$CFG_DIR/opencode.json"
MCP="$REPO/plugins/claude-code/mcp/shephrd-mcp.mjs"
mkdir -p "$CFG_DIR/skills" "$CFG_DIR/plugins"
[ -f "$CFG" ] || echo '{"$schema":"https://opencode.ai/config.json"}' > "$CFG"
cp "$CFG" "$CFG.shephrd-backup"

if [ "${1:-}" = "--uninstall" ]; then
  node -e '
    const fs = require("fs"); const f = process.argv[1]; const c = JSON.parse(fs.readFileSync(f, "utf8"));
    if (c.mcp) delete c.mcp.shephrd; fs.writeFileSync(f, JSON.stringify(c, null, 2) + "\n");' "$CFG"
  rm -rf "$CFG_DIR/skills/shephrd-workspace" "$CFG_DIR/skills/shephrd-project" "$CFG_DIR/skills/plan-lens" "$CFG_DIR/plugins/shephrd.js"
  echo "Shephrd removed from OpenCode (config backup: $CFG.shephrd-backup)"
  exit 0
fi

node -e '
  const fs = require("fs"); const [f, mcp] = process.argv.slice(1); const c = JSON.parse(fs.readFileSync(f, "utf8"));
  c.mcp ??= {}; c.mcp.shephrd = { type: "local", command: ["node", mcp], enabled: true };
  fs.writeFileSync(f, JSON.stringify(c, null, 2) + "\n");' "$CFG" "$MCP"
for s in shephrd-workspace shephrd-project plan-lens; do
  rm -rf "$CFG_DIR/skills/$s"; cp -R "$REPO/plugins/claude-code/skills/$s" "$CFG_DIR/skills/$s"
done
cp "$HERE/shephrd.js" "$CFG_DIR/plugins/shephrd.js"
echo "Shephrd installed into OpenCode: MCP server, 3 skills, session plugin (config backup: $CFG.shephrd-backup)"
