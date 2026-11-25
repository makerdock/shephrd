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
    // A Worker (fleet-task) gets no skill line, but the visual-proof rule (server visual-proof.ts WORKER_VISUAL_PROOF):
    // its PR carries the screenshots or recording the user checks.
    worker: 'Shephrd: visual proof is required for any feature or bug fix. Put screenshots, a short screen recording or a GIF of the change working (before/after for a bug) in your PR body, captioned, and give the paths to your orchestrator with your report. Capture off-screen: Mac views via the render flags or a TestWindow, iPhone on one slim simulator under /tmp/shephrd-sim.lock (never the live 4848), web with /browse, CLI or server output as a terminal capture. This overrides any "no visual QA" line in your skill: capture the proof yourself, off-screen.',
  };
  const text = lines[level];
  if (text) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } }));
} catch {
  // Shephrd isn't running: nothing to say.
}
