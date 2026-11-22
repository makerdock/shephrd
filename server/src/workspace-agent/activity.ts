import type { Orchestrator } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import type { Note } from './reports.ts';

/**
 * Live activity from inside each Claude Code session, pushed by the shephrd plugin's hooks (plugins/claude-code/hooks/
 * activity.mjs → POST /api/hooks/claude) as they happen, instead of waiting for herdr's status poll or a turn to end.
 *
 * - Every hook refreshes the fleet at once, so a session going working / blocked / idle shows without the poll delay.
 * - Each Project keeps a short rolling log (`recent`), which the Workspace agent sees in its per-turn context and in
 *   `list_sessions`, so it always knows what each Session is doing right now.
 * - Notable events become report facts straight away: commits, pushes, failing tests, a permission or input prompt, and
 *   a Worker (subagent) stopping. Routine tool calls only go in the log.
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
const TEST_FAILED = /\b[1-9]\d*\s+(failed|failing|failures?)\b|\bFAIL(ED)?\b|\btests? failed\b|error: .*test/i;

export class Activity {
  private fleet: Fleet;
  private note: Note;
  private log = new Map<string, ActivityLine[]>();

  constructor(fleet: Fleet, note: Note) {
    this.fleet = fleet;
    this.note = note;
  }

  /** The newest lines for a Project (newest last), within `sinceMs`. */
  recent(orchestratorId: string, n = 5, sinceMs = 30 * 60_000): ActivityLine[] {
    const cutoff = Date.now() - sinceMs;
    return (this.log.get(orchestratorId) ?? []).filter((l) => l.at >= cutoff).slice(-n);
  }

  /** One hook call. Returns false when the pane isn't a known agent (outside Shephrd's Workspaces). */
  record(e: HookEvent): boolean {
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
      this.note(o.workspaceId, o.id, `${name} is waiting: ${one(e.message, 200)}.`);
      return;
    }
    if (e.event !== 'PostToolUse' || e.tool !== 'Bash' || !e.input) return;
    const cmd = e.input;
    const commit = cmd.match(/\bgit\s+(?:-C\s+\S+\s+)?commit\b.*?-m\s+["']([^"']+)/);
    if (commit) this.note(o.workspaceId, o.id, `${name} committed: "${one(commit[1], 120)}".`);
    else if (/\bgit\s+(?:-C\s+\S+\s+)?push\b/.test(cmd)) this.note(o.workspaceId, o.id, `${name} pushed its branch.`);
    if (TEST_COMMAND.test(cmd) && e.output && TEST_FAILED.test(e.output)) {
      this.note(o.workspaceId, o.id, `${name} ran tests and they fail (${one(cmd, 80)}): ${one(e.output.slice(-300), 300)}`);
    }
  }
}
