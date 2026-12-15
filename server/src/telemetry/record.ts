import { execFile } from 'node:child_process';
import type { Fleet } from '../fleet.ts';
import { readTelemetrySettings } from './settings.ts';
import { telemetryStore, type HookRecord } from './store.ts';

/**
 * Capture glue: one Claude Code hook (`POST /api/hooks/claude`, from plugins/claude-code/hooks/activity.mjs; in a cloud box
 * the same body arrives through the outbox) becomes one `HookRecord` in the telemetry store. The hook never waits on this:
 * it fails open (a throw here is logged, never returned), and the git branch is looked up after the write, not before.
 */

const str = (v: unknown, n: number) => (typeof v === 'string' && v ? v.slice(0, n) : undefined);

/** A tool arg string the hook sent as JSON, back as an object; the raw text when it was cut or isn't JSON. */
function parseArgs(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

const branchTried = new Set<string>();

function fillBranch(sessionId: string, cwd: string | undefined) {
  if (!cwd || branchTried.has(sessionId)) return;
  if (branchTried.size > 5000) branchTried.clear();
  branchTried.add(sessionId);
  execFile('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 1500 }, (err, out) => {
    const branch = out.trim();
    if (err || !branch || branch === 'HEAD') return;
    try {
      telemetryStore().run(`UPDATE sessions SET branch = ? WHERE id = ? AND branch = ''`, branch, sessionId);
    } catch {
      // a locked or closed store: the branch stays unknown
    }
  });
}

/** Record a hook body for `paneId`. Returns whether it was stored (capture on, a known Session, a session id). */
export function recordHook(fleet: Fleet, paneId: string, b: Record<string, unknown>): boolean {
  try {
    if (!readTelemetrySettings().enabled) return false;
    const sessionId = str(b.sessionId, 200);
    const event = str(b.event, 40);
    if (!sessionId || !event) return false;
    const o = fleet.orchestratorOf(paneId);
    if (!o) return false;
    const w = fleet.workspaceOf(o);
    const rec: HookRecord = {
      event,
      sessionId,
      ts: typeof b.ts === 'number' && Number.isFinite(b.ts) ? b.ts : undefined,
      project: w?.name ?? o.workspaceId,
      workspace: o.workspaceId,
      orchestrator: o.id,
      harness: 'claude',
      paneId,
      name: o.name,
      cwd: str(b.cwd, 500),
      tool: str(b.tool, 80),
      toolUseId: str(b.toolUseId, 100),
      toolInput: parseArgs(b.toolInput),
      toolResponse: parseArgs(b.toolResponse),
      isError: b.isError === true,
      prompt: str(b.promptFull, 8192) ?? str(b.prompt, 8192),
      summary: str(b.input, 400),
    };
    telemetryStore().ingest(rec);
    // A cloud Session's cwd is a path in its box, never one to run git in here.
    const inBox = !!o.session?.cloud || o.spawned.some((w) => w.paneId === paneId && w.runner === 'cloud');
    if (!inBox && (event === 'SessionStart' || event === 'UserPromptSubmit')) fillBranch(sessionId, rec.cwd);
    return true;
  } catch (err) {
    console.error('[telemetry] record failed:', (err as Error).message);
    return false;
  }
}
