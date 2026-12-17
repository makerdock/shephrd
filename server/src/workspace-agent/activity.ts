import type { Orchestrator } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { redact } from '../redact.ts';
import type { Note } from './reports.ts';
import { waitingKind } from './report-router.ts';

/**
 * Live activity from inside each Claude Code session, pushed by the shephrd plugin's hooks (plugins/claude-code/hooks/
 * activity.mjs → POST /api/hooks/claude) as they happen, instead of waiting for herdr's status poll or a turn to end.
 *
 * - Every hook refreshes the fleet at once, so a session going working / blocked / idle shows without the poll delay.
 * - Each Project keeps a short rolling log (`recent`), which the Workspace agent sees in its per-turn context and in
 *   `list_sessions`, so it always knows what each Session is doing right now.
 * - Notable events become report facts straight away: commits and pushes (bookkeeping, report-router.ts), failing tests, a
 *   permission or input prompt, and a Worker (subagent) stopping. Routine tool calls only go in the log.
 */

export interface HookEvent {
  event: string;
  paneId: string;
  tool?: string;
  /** A one-line summary of the tool input (command, file path, subagent prompt), cut by the hook script. */
  input?: string;
  /** The tail of the tool output, cut by the hook script. */
  output?: string;
  prompt?: string;
  message?: string;
  /** The box-side path of the session's transcript (a cloud box's hook; `cloud/transcript.ts` reads it). */
  transcript_path?: string;
  /** The tail of the agent's last reply, cut by the hook script. */
  last_message?: string;
}

export interface ActivityLine {
  at: number;
  paneId: string;
  /** Lead agent or a Worker of the Project. */
  who: 'lead' | 'worker';
  text: string;
}

const KEEP = 40;
const one = (s: string | undefined, n: number) => (s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

const TEST_COMMAND = /\b(npm|pnpm|yarn|bun)\s+(run\s+)?test\b|\bswift\s+test\b|\bpytest\b|\bvitest\b|\bjest\b|\bcargo\s+test\b|\bgo\s+test\b|\bxcodebuild\b.*\btest\b|\bnode\s+--test\b/;

/**
 * Whether a test run's output says tests failed, read from the runner's own result: a summary with failures > 0, or a
 * nonzero exit code when the caller has one (Claude Code's PostToolUse `tool_response` carries no exit code today, so
 * the hook can't send it). A summary with zero failures is a pass, and the bare word "fail"/"failed" (`fail 0`, a
 * `git merge` that "failed") never counts. Returns a short description ("3 failed", "exit code 1") or null.
 */
export function testFailure(output: string | undefined, exitCode?: number | null): string | null {
  const text = output ?? '';
  const count = (re: RegExp) => {
    let n = 0;
    for (const m of text.matchAll(re)) n = Math.max(n, Number(m[1]));
    return n;
  };
  // node:test / TAP (`ℹ fail 2`, `# fail 2`, `pass 7 fail 0`), jest/vitest (`Tests: 2 failed`), pytest (`2 failed, 3
  // passed`), mocha (`2 failing`), swift (`Executed 9 tests, with 2 failures`).
  const n = Math.max(
    count(/(?:^|[\s#ℹ])fail\s+(\d+)\b/gim),
    count(/\b(\d+)\s+(?:failed|failing)\b/gi),
    count(/\bwith\s+(\d+)\s+failures?\b/gi),
  );
  if (n > 0) return `${n} failed`;
  // cargo (`test result: FAILED`), go (`--- FAIL: TestX`, `FAIL\tpkg`), jest's per-file `FAIL src/x.test.ts`.
  if (/\btest result: FAILED\b|^\s*--- FAIL:|^FAIL\s+\S/m.test(text)) return 'failed';
  if (typeof exitCode === 'number' && exitCode !== 0) return `exit code ${exitCode}`;
  return null;
}

/** Whether a shell command runs a test suite. */
export const isTestCommand = (cmd: string) => TEST_COMMAND.test(cmd);

export class Activity {
  private fleet: Fleet;
  private note: Note;
  private log = new Map<string, ActivityLine[]>();
  /** Failing test runs per Project (times), for the Session health check's "looping on a failing test". */
  private failures = new Map<string, number[]>();

  constructor(fleet: Fleet, note: Note) {
    this.fleet = fleet;
    this.note = note;
  }

  /** The newest lines for a Project (newest last), within `sinceMs`. */
  recent(orchestratorId: string, n = 5, sinceMs = 30 * 60_000): ActivityLine[] {
    const cutoff = Date.now() - sinceMs;
    return (this.log.get(orchestratorId) ?? []).filter((l) => l.at >= cutoff).slice(-n);
  }

  /** How many test runs failed in a Project within `sinceMs` (by `testFailure`). */
  failedTests(orchestratorId: string, sinceMs: number): number {
    const cutoff = Date.now() - sinceMs;
    return (this.failures.get(orchestratorId) ?? []).filter((at) => at >= cutoff).length;
  }

  /** One hook call. Returns false when the pane isn't a known agent (outside Shephrd's Workspaces). */
  record(raw: HookEvent): boolean {
    // Commands and prompts can carry credentials; nothing below (the log, report facts) may see them raw.
    const e: HookEvent = { ...raw, input: redact(raw.input), output: redact(raw.output), prompt: redact(raw.prompt), message: redact(raw.message), last_message: redact(raw.last_message) };
    this.fleet.refreshNow();
    const o = this.fleet.orchestratorOf(e.paneId);
    if (!o) return false;
    const who = o.agents.some((a) => a.paneId === e.paneId) ? 'lead' : 'worker';
    const text = this.describe(e);
    if (text) this.push(o, { at: Date.now(), paneId: e.paneId, who, text });
    // The Workspace agent's own tab is not a Session to watch.
    if (o.level === 'project') this.notable(o, who, e);
    return true;
  }

  private push(o: Orchestrator, line: ActivityLine) {
    const list = this.log.get(o.id) ?? [];
    list.push(line);
    if (list.length > KEEP) list.splice(0, list.length - KEEP);
    this.log.set(o.id, list);
  }

  private describe(e: HookEvent): string | null {
    switch (e.event) {
      case 'UserPromptSubmit':
        return `got a prompt: ${one(e.prompt, 140)}`;
      case 'PostToolUse':
        return `${e.tool ?? 'tool'}${e.input ? ` ${one(e.input, 140)}` : ''}`;
      case 'Notification':
        return `waiting: ${one(e.message, 140)}`;
      case 'Stop':
        return 'ended its turn';
      case 'SubagentStop':
        return 'a subagent ended';
      default:
        return null;
    }
  }

  private notable(o: Orchestrator, who: 'lead' | 'worker', e: HookEvent) {
    const name = `${o.session ? 'Session' : 'Project'} "${o.name}" [${o.id}]${who === 'worker' ? ` (Worker ${e.paneId})` : ''}`;
    if (e.event === 'Notification' && e.message) {
      this.note(o.workspaceId, o.id, `${name} is waiting: ${one(e.message, 200)}.`, o.id, waitingKind(e.message));
      return;
    }
    if (e.event !== 'PostToolUse' || e.tool !== 'Bash' || !e.input) return;
    const cmd = e.input;
    const commit = cmd.match(/\bgit\s+(?:-C\s+\S+\s+)?commit\b.*?-m\s+["']([^"']+)/);
    if (commit) this.note(o.workspaceId, o.id, `${name} committed: "${one(commit[1], 120)}".`, o.id, 'committed');
    else if (/\bgit\s+(?:-C\s+\S+\s+)?push\b/.test(cmd)) this.note(o.workspaceId, o.id, `${name} pushed its branch.`, o.id, 'pushed');
    const failed = TEST_COMMAND.test(cmd) ? testFailure(e.output) : null;
    if (failed) {
      const list = (this.failures.get(o.id) ?? []).concat(Date.now()).slice(-KEEP);
      this.failures.set(o.id, list);
      this.note(o.workspaceId, o.id, `${name} ran tests and they fail (${one(cmd, 80)}, ${failed}): ${one(e.output!.slice(-300), 300)}`, o.id, 'tests-failed');
    }
  }
}
