#!/usr/bin/env bash
# Installs Shephrd into the Codex CLI:
#   1. the `shephrd` MCP server (supervisor tools) as [mcp_servers.shephrd] in ~/.codex/config.toml, passing the
#      pane's HERDR_PANE_ID through (Codex gives MCP servers a minimal environment, and the tools need it);
#   2. the shephrd-workspace / shephrd-project / plan-lens skills, linked into ~/.codex/skills/;
#   3. a short Shephrd section in ~/.codex/AGENTS.md (Codex's global instructions), between shephrd markers.
# Each file is first copied to <file>.bak (kept if one exists, so it stays the pre-Shephrd copy), and only the shephrd entries are touched.
# Re-running it is safe. `--uninstall` removes all three.
#
# Paths point at the repo's primary checkout (not a linked worktree, which goes away when its Session closes).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$(dirname "$(git -C "$HERE" rev-parse --path-format=absolute --git-common-dir)")" && pwd)"
CODEX_DIR="${CODEX_HOME:-$HOME/.codex}"
CFG="$CODEX_DIR/config.toml"
AGENTS="$CODEX_DIR/AGENTS.md"
MCP="$REPO/plugins/claude-code/mcp/shephrd-mcp.mjs"
mkdir -p "$CODEX_DIR/skills"
touch "$CFG" "$AGENTS"
[ -e "$CFG.bak" ] || cp "$CFG" "$CFG.bak"
[ -e "$AGENTS.bak" ] || cp "$AGENTS" "$AGENTS.bak"

# Drops [mcp_servers.shephrd] (and any [mcp_servers.shephrd.*] sub-table) from config.toml, leaving every other line
# as it was; with an MCP path, appends the new block. Line-based on purpose: a TOML rewrite would reformat the file.
edit_config() {
  node -e '
    const fs = require("fs");
    const [file, mcp] = process.argv.slice(1);
    const lines = fs.readFileSync(file, "utf8").split("\n");
    const out = [];
    let skip = false;
    for (const line of lines) {
      const header = line.match(/^\s*\[([^\]]+)\]\s*$/);
      if (header) skip = /^mcp_servers\.("?)shephrd\1(\.|$)/.test(header[1].trim());
      if (!skip) out.push(line);
    }
    let text = out.join("\n").replace(/\n+$/, "\n");
    if (mcp) {
      text += `\n[mcp_servers.shephrd]\ncommand = "node"\nargs = [${JSON.stringify(mcp)}]\nenv_vars = ["HERDR_PANE_ID", "SHEPHRD_PORT", "SHEPHRD_CLOUD"]\n`;
    }
    fs.writeFileSync(file, text);' "$CFG" "${1:-}"
}

# Replaces (or removes) the block between the shephrd markers in AGENTS.md.
edit_agents() {
  node -e '
    const fs = require("fs");
    const [file, block] = process.argv.slice(1);
    const start = "<!-- shephrd:start -->", end = "<!-- shephrd:end -->";
    let text = fs.readFileSync(file, "utf8");
    const i = text.indexOf(start), j = text.indexOf(end);
    if (i >= 0 && j > i) text = (text.slice(0, i) + text.slice(j + end.length)).replace(/\n{3,}/g, "\n\n");
    text = text.replace(/\s+$/, "");
    if (block) text = (text ? text + "\n\n" : "") + start + "\n" + block + "\n" + end;
    fs.writeFileSync(file, text + "\n");' "$AGENTS" "${1:-}"
}

if [ "${1:-}" = "--uninstall" ]; then
  edit_config ""
  edit_agents ""
  for s in shephrd-workspace shephrd-project plan-lens; do rm -rf "$CODEX_DIR/skills/$s"; done
  echo "Shephrd removed from Codex (backups: $CFG.bak, $AGENTS.bak)"
  exit 0
fi

edit_config "$MCP"
edit_agents "## Shephrd

When \`\$HERDR_PANE_ID\` is set and the \`shephrd\` MCP tools are available, you are an agent in Shephrd (a dashboard over herdr).
Call the shephrd tool \`hierarchy\` to learn your level. As a Project agent (a Session), use the shephrd-project skill:
report with \`report_to_workspace\` when you start, are blocked, open a PR and finish, and keep \`report_plan\` current.
As the Workspace agent, use the shephrd-workspace skill."
for s in shephrd-workspace shephrd-project plan-lens; do
  rm -rf "$CODEX_DIR/skills/$s"; ln -s "$REPO/plugins/claude-code/skills/$s" "$CODEX_DIR/skills/$s"
done
echo "Shephrd installed into Codex: MCP server ($MCP), 3 skills, AGENTS.md section (backups: $CFG.bak, $AGENTS.bak)"
