#!/usr/bin/env node
/**
 * SessionStart hook: when this Claude Code session runs in a herdr pane and Shephrd is up, tell the agent its level
 * in the hierarchy, so it uses the right skill without being told. Silent (no output) otherwise: outside herdr, or
 * with Shephrd not running, the plugin stays out of the way.
 */
const pane = process.env.HERDR_PANE_ID;
const port = Number(process.env.SHEPHRD_PORT ?? 4848);
if (!pane) process.exit(0);
try {
  const res = await fetch(`http://127.0.0.1:${port}/api/mcp/hierarchy`, {
    headers: { 'X-Shephrd-Pane': pane },
    signal: AbortSignal.timeout(2500),
  });
  if (!res.ok) process.exit(0);
  const scope = await res.json();
  const level = scope.you?.level;
  const lines = {
    workspace: `Shephrd: you are the Workspace agent for ${scope.workspace?.name}. Use the shephrd-workspace skill: supervise its ${scope.projects?.length - 1} Projects through the shephrd MCP tools.`,
    project: `Shephrd: you are a Project agent in ${scope.workspace?.name}. Use the shephrd-project skill: call the shephrd MCP tool report_plan whenever your plan, todos or PRs change.`,
    worker: null,
  };
  const text = lines[level];
  if (text) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } }));
} catch {
  // Shephrd isn't running: nothing to say.
}
