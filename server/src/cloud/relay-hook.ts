import { RELAY_REFUSAL } from '../hierarchy/relay-guard.ts';

/**
 * Relay Phase 1, the box side: a Session on an Instabox box never starts another agent (`hierarchy/relay-guard.ts` is the
 * route half). Two layers in the box's `~/.claude/settings.json`, written by `prework.ts`:
 *
 * - **The floor**, `RELAY_DENY`: `permissions.deny` rules. Claude Code drops a denied tool from the session's tool list
 *   (checked on 2.1.336 with `--permission-mode bypassPermissions`: `Agent` and `Task` are one tool and either name
 *   removes it, `Workflow` is its own), and deny rules hold in bypass mode, so the tool is gone, not just refused.
 *   That also removes the Explore helper: a deny rule cannot allow one subagent type, so no helper is allowed.
 * - **The message and the backstop**, `RELAY_HOOK_JS`: a `PreToolUse` hook that answers a spawn with the relay text as
 *   its deny reason, and also refuses what a rule cannot match: the fleet skills by name, and Bash commands that start
 *   another agent (`herdr pane|tab|workspace|worktree|agent …`, `claude -p`, `codex exec`, `tmux new-session`). The Bash
 *   part is a string match on the start of each command in a chain: a determined shell gets past it.
 */
export const RELAY_DENY = ['Agent', 'Task', 'Workflow', 'Skill(fleet-dispatch)', 'Skill(fleet-review)'];

/** The tools the hook is registered for. */
export const RELAY_HOOK_MATCHER = 'Agent|Task|Workflow|Skill|Bash';

/** Pure: the reason a tool call is refused with, or null when it passes. The hook script is this function in plain JS. */
export function relayVerdict(tool: string, input: { command?: unknown; skill?: unknown } | undefined): string | null {
  if (tool === 'Agent' || tool === 'Task' || tool === 'Workflow') return RELAY_REFUSAL;
  if (tool === 'Skill') return /^fleet-(dispatch|review)$/.test(String(input?.skill ?? '').replace(/^.*:/, '')) ? RELAY_REFUSAL : null;
  if (tool === 'Bash') {
    const cmd = String(input?.command ?? '');
    const spawns = /(^|[;&|(\n]|&&|\|\|)\s*(sudo\s+|env\s+(\w+=\S*\s+)*|nohup\s+|setsid\s+|exec\s+)*(herdr\s+(pane|tab|workspace|worktree|agent)\b|claude\s+(-p\b|--print\b)|codex\s+(exec|e)\b|tmux\s+(new|new-session|new-window|split-window|neww|splitw)\b)/;
    return spawns.test(cmd) ? RELAY_REFUSAL : null;
  }
  return null;
}

/** The hook as a node script (`~/.shephrd/relay-guard`): reads the hook JSON on stdin, prints a deny decision or nothing. */
export const RELAY_HOOK_JS = `#!/usr/bin/env node
const RELAY_REFUSAL = ${JSON.stringify(RELAY_REFUSAL)};
${relayVerdict.toString()}
const verdict = relayVerdict;
let raw = '';
process.stdin.on('data', (d) => (raw += d));
process.stdin.on('end', () => {
  let d = {};
  try { d = JSON.parse(raw); } catch {}
  const why = verdict(d.tool_name, d.tool_input);
  if (why) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: why } }));
});
`;
