import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';

/**
 * The acpx permission policy for a Workspace agent (docs/plans/orchestrator-harness.md §4). acpx matches policy
 * rules as exact lowercase tokens — the tool kind, the title, the tool name, the title's first word — never a
 * pattern, so the destructive-command list cannot be a policy rule. The enforcement that falls out of that:
 *
 * - File mutation kinds (`edit`, `delete`, `move`) are hard-denied: the agent never edits files, whoever drives it.
 * - The harness's own shell (`execute`) is hard-denied: every command goes through the `run_command` MCP tool
 *   instead, where `shell-rules.ts` refuses the destructive list in Shephrd's own code — the one place acpx's
 *   exact-token matching can't reach, enforced identically to the SDK guard.
 * - Everything else is approved (`defaultAction`): reads, searches, fetches and the MCP tools whatever token shape
 *   a harness gives them, because the only dangerous surface is shell and edits — the consequential mutations are
 *   Shephrd's own MCP tools, trusted and policy-controlled server-side (the ADR-0003 reasoning), and Composio
 *   carries its own approval gate.
 *
 * The interactive Needs-you approval flow has no acpx equivalent (no TTY: an escalation denies the call for that
 * turn); policy + transparency replaces it — every command the agent runs shows in the chat as a tool call.
 */

const POLICY = {
  autoDeny: ['edit', 'delete', 'move', 'execute'],
  defaultAction: 'approve',
};

/** The `--permission-policy` file for one harness, (re)written on every start so a policy change reaches the next run. */
export function writeOrchestratorPolicy(harness: 'claude' | 'codex' | 'devin'): string {
  const file = path.join(config.dataDir, `orchestrator-policy-${harness}.json`);
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(POLICY, null, 2)}\n`, { mode: 0o600 });
  return file;
}
