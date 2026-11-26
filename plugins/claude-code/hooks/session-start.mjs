#!/usr/bin/env node
/**
 * SessionStart hook: when this Claude Code session runs in a herdr pane and Shephrd is up, tell the agent its level
 * in the hierarchy, so it uses the right skill without being told. Silent (no output) otherwise: outside herdr, or
 * with Shephrd not running, the plugin stays out of the way.
 *
 * In a cloud Session's box (`SHEPHRD_CLOUD=1`) there is no herdr pane and no Shephrd to ask: the level comes from
 * `~/.shephrd/context.json`, which prework writes from what the Mac already knows (server/src/cloud/prework.ts
 * `contextJson`), and the line is the same one a local pane gets.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';

const pane = process.env.HERDR_PANE_ID;
const port = Number(process.env.SHEPHRD_PORT ?? 4848);

/** The line for a level, or undefined for a level with nothing to say. `projects` counts the Workspace agent too. */
export function levelLine(level, workspaceName, projects) {
  const lines = {
    workspace: `Shephrd: you are the Workspace agent for ${workspaceName}. Use the shephrd-workspace skill: supervise its ${projects - 1} Projects through the shephrd MCP tools.`,
    project: `Shephrd: you are a Project agent in ${workspaceName}. Use the shephrd-project skill: call the shephrd MCP tool report_plan whenever your plan, todos or PRs change.`,
    // A Worker (fleet-task) gets no skill line, but the visual-proof rule (server visual-proof.ts WORKER_VISUAL_PROOF):
    // its PR carries the screenshots or recording the user checks.
    worker: 'Shephrd: visual proof is required for any feature or bug fix. Put screenshots, a short screen recording or a GIF of the change working (before/after for a bug) in your PR body, captioned, and give the paths to your orchestrator with your report. Capture off-screen: Mac views via the render flags or a TestWindow, iPhone on one slim simulator under /tmp/shephrd-sim.lock (never the live 4848), web with /browse, CLI or server output as a terminal capture. This overrides any "no visual QA" line in your skill: capture the proof yourself, off-screen.',
  };
  return Object.hasOwn(lines, level) ? lines[level] : undefined;
}

const capName = (v) => (typeof v === 'string' ? v.replace(/[\r\n\t]+/g, ' ').slice(0, 80) : '');

/** The level line from a box's `~/.shephrd/context.json`, or undefined when it is missing or unreadable. */
export function cloudContextLine(home = homedir()) {
  let c;
  try {
    c = JSON.parse(readFileSync(`${home}/.shephrd/context.json`, 'utf8'));
  } catch {
    return undefined;
  }
  if (!c || typeof c !== 'object') return undefined;
  const projects = Number.isInteger(c.projects) && c.projects > 0 ? c.projects : 1;
  return levelLine(c.level, capName(c.workspace) || 'this Workspace', projects);
}

const print = (text) => text && console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } }));

async function main() {
  if (process.env.SHEPHRD_CLOUD === '1') return print(cloudContextLine());
  if (!pane) return;
  const res = await fetch(`http://127.0.0.1:${port}/api/mcp/hierarchy`, {
    headers: { 'X-Shephrd-Pane': pane },
    signal: AbortSignal.timeout(2500),
  });
  if (!res.ok) return;
  const scope = await res.json();
  print(levelLine(scope.you?.level, scope.workspace?.name, scope.projects?.length));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch {
    // Shephrd isn't running: nothing to say.
  }
  process.exit(0);
}
