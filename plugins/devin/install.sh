#!/usr/bin/env bash
# Installs Shephrd into the Devin CLI:
#   1. the `shephrd` MCP server (supervisor tools) under mcpServers.shephrd in ~/.config/devin/mcp_config.json;
#   2. permission to call its tools without asking (`mcp__shephrd__*` in permissions.allow of ~/.config/devin/config.json,
#      what Devin's own "always allow calling tools on the shephrd MCP server" writes): otherwise a Session stops on a
#      permission prompt at its first report_to_workspace;
#   3. the shephrd-workspace / shephrd-project / plan-lens skills, linked into ~/.config/devin/skills/.
# Devin has no user-level instructions file (its rules are per project, `.windsurf/rules`), so a Devin Session learns
# its Shephrd role from its first message instead (server/src/hierarchy/harness.ts `rolePreamble`).
# Each config file is first copied to <file>.bak (kept if one exists), and only the shephrd entries are touched.
# Re-running it is safe. `--uninstall` removes all three.
#
# Paths point at the repo's primary checkout (not a linked worktree, which goes away when its Session closes).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$(dirname "$(git -C "$HERE" rev-parse --path-format=absolute --git-common-dir)")" && pwd)"
DEVIN_DIR="${DEVIN_CONFIG_DIR:-$HOME/.config/devin}"
MCP_CFG="$DEVIN_DIR/mcp_config.json"
CFG="$DEVIN_DIR/config.json"
MCP="$REPO/plugins/claude-code/mcp/shephrd-mcp.mjs"
mkdir -p "$DEVIN_DIR/skills"
[ -f "$MCP_CFG" ] || echo '{"mcpServers":{}}' > "$MCP_CFG"
[ -f "$CFG" ] || echo '{}' > "$CFG"
[ -e "$MCP_CFG.bak" ] || cp "$MCP_CFG" "$MCP_CFG.bak"
[ -e "$CFG.bak" ] || cp "$CFG" "$CFG.bak"

# With an MCP path: add the server and the allow rule; without: remove both. Every other key is left as it was.
edit_config() {
  node -e '
    const fs = require("fs");
    const [mcpFile, cfgFile, mcp] = process.argv.slice(1);
    const RULE = "mcp__shephrd__*";
    const m = JSON.parse(fs.readFileSync(mcpFile, "utf8"));
    m.mcpServers ??= {};
    if (mcp) m.mcpServers.shephrd = { command: "node", args: [mcp] };
    else delete m.mcpServers.shephrd;
    fs.writeFileSync(mcpFile, JSON.stringify(m, null, 2) + "\n");
    const c = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
    const allow = (c.permissions?.allow ?? []).filter((r) => r !== RULE);
    if (mcp) allow.push(RULE);
    if (allow.length || c.permissions) {
      c.permissions = { ...(c.permissions ?? {}), allow };
      if (!allow.length) delete c.permissions.allow;
      if (!Object.keys(c.permissions).length) delete c.permissions;
    }
    fs.writeFileSync(cfgFile, JSON.stringify(c, null, 2) + "\n");' "$MCP_CFG" "$CFG" "${1:-}"
}

if [ "${1:-}" = "--uninstall" ]; then
  edit_config ""
  for s in shephrd-workspace shephrd-project plan-lens; do rm -rf "$DEVIN_DIR/skills/$s"; done
  echo "Shephrd removed from Devin (backups: $MCP_CFG.bak, $CFG.bak)"
  exit 0
fi

edit_config "$MCP"
for s in shephrd-workspace shephrd-project plan-lens; do
  rm -rf "$DEVIN_DIR/skills/$s"; ln -s "$REPO/plugins/claude-code/skills/$s" "$DEVIN_DIR/skills/$s"
done
echo "Shephrd installed into Devin: MCP server ($MCP), tool permission, 3 skills (backups: $MCP_CFG.bak, $CFG.bak)"
