/**
 * Is Claude Code still running in a cloud Session's box? One answer, asked in one place.
 *
 * The test is the one `prompt.ts` makes before it types a Message (`CLAUDE_FOREGROUND_JS`): Claude Code itself is in the
 * foreground of the tmux pane's tty. Prework starts it as "claude …; exec bash -l", so once it exits (or is killed, say by
 * a `pkill -f next-server` whose pattern also matched its own command line) the pane is a login shell.
 *
 * Never a `pgrep -f claude`: that also matches the shephrd plugin's MCP servers, hooks and any shell whose arguments say
 * "claude", so a dead agent read as alive for good (the Session stayed `working`, `close_session` refused it).
 *
 * Users of the answer: `send_to_session` (prompt.ts, in its own script), the bridge's quiet probe (bridge.ts), the
 * on-demand check before a close (`workspace-agent/sessions.ts`) and the health check. A gone agent is recorded here
 * (`markAgentGone`), and `Fleet` shows its pane as `dead` (`deadAgents`) until the agent is seen working again.
 */
import { CLAUDE_FOREGROUND_JS } from './box-shared.ts';
import type { BoxProvider } from './provider.ts';
import { TMUX_SESSION } from './prework.ts';

export type AgentLife = { state: 'alive' | 'gone' | 'unknown'; evidence: string | null };

/** The markers a probe prints; `SHEPHRD_AGENT_` is a prefix every box-side reader looks for. */
export const AGENT_ALIVE = 'SHEPHRD_AGENT_ALIVE';
export const AGENT_GONE = 'SHEPHRD_AGENT_GONE';
export const AGENT_EVIDENCE = 'SHEPHRD_AGENT_EVIDENCE ';

/**
 * Runs in the box (node, as the hooks and prompt.ts do). Prints ALIVE, or GONE plus one evidence line: what the pane's
 * tty is running now ("bash -l"), or that the tmux session is gone.
 */
export const AGENT_LIVE_JS = String.raw`
const { execFileSync } = require('child_process');
const path = require('path');
const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 });
let tty = '';
try { tty = run('tmux', ['display-message', '-p', '-t', '=' + process.argv[2] + ':', '#{pane_tty}']).trim(); } catch {}
if (!tty) { console.log('SHEPHRD_AGENT_GONE'); console.log('SHEPHRD_AGENT_EVIDENCE the tmux session is gone'); process.exit(0); }
${CLAUDE_FOREGROUND_JS}
if (agentUp()) { console.log('SHEPHRD_AGENT_ALIVE'); process.exit(0); }
let left = '';
try { left = run('ps', ['-t', tty.replace(/^\/dev\//, ''), '-o', 'args=']).split('\n').map((l) => l.trim()).filter(Boolean).map((l) => l.slice(0, 60)).slice(-2).join(', '); } catch {}
console.log('SHEPHRD_AGENT_GONE');
console.log('SHEPHRD_AGENT_EVIDENCE Claude Code is not in the foreground of the box terminal' + (left ? '; it is running: ' + left : ''));
`;

/** The exec script for `AGENT_LIVE_JS` (the JS goes on stdin; nothing of it is on an argv). */
export function agentLiveScript(session: string = TMUX_SESSION): string {
  return `t=$(mktemp -d) || exit 1
trap 'rm -rf "\${t:?}"' EXIT
cat > "$t/a.cjs" <<'SHEPHRD_JS_EOF'
${AGENT_LIVE_JS}
SHEPHRD_JS_EOF
node "$t/a.cjs" '${session}'
`;
}

/** Read a probe's output. `unknown` when it printed neither marker (the exec failed, or node is missing). */
export function readAgentLife(out: { code: number; stdout: string } | null): AgentLife {
  if (!out || out.code !== 0) return { state: 'unknown', evidence: null };
  const lines = out.stdout.split('\n');
  if (lines.some((l) => l.startsWith(AGENT_ALIVE))) return { state: 'alive', evidence: null };
  if (!lines.some((l) => l.startsWith(AGENT_GONE))) return { state: 'unknown', evidence: null };
  const ev = lines.find((l) => l.startsWith(AGENT_EVIDENCE))?.slice(AGENT_EVIDENCE.length).trim();
  return { state: 'gone', evidence: ev || 'Claude Code is not running in the box terminal' };
}

/** Ask the box. Never throws: a box that cannot be reached is `unknown`, not dead. */
export async function probeAgent(provider: BoxProvider, boxId: string): Promise<AgentLife> {
  const out = await provider.exec(boxId, agentLiveScript(), { timeoutMs: 20_000 }).catch(() => null);
  return readAgentLife(out);
}

// What the server last learnt: pane → when its agent was found gone, and the evidence.
const gone = new Map<string, { at: number; evidence: string }>();

export function markAgentGone(paneId: string, evidence: string, at = Date.now()) {
  if (!gone.has(paneId)) gone.set(paneId, { at, evidence });
}

export function markAgentAlive(paneId: string) {
  gone.delete(paneId);
}

/** The panes whose agent is gone: `Fleet` shows them as `dead`. */
export function deadAgents(): ReadonlyMap<string, { at: number; evidence: string }> {
  return gone;
}

export const agentGone = (paneId: string) => gone.get(paneId) ?? null;
