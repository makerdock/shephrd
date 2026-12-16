import type { AgentStatus } from '@shephrd/shared';
import { parseScreen, type ParsedScreen } from '../prompts/screen.ts';
import { db } from '../store/db.ts';
import { remember } from './ledger.ts';
import { untrustedBlock } from '../untrusted.ts';

/**
 * Session liveness: the backstop for "a Session sits on a prompt nobody sees". Launch-time mechanisms
 * (`hierarchy/harness.ts` `unattendedArgs`, `trustWorktreeFolder`, `firstMessageArgs`) prevent the usual stalls at the
 * source; this catches whatever still slips through — a folder-trust prompt that wasn't pre-seeded, a mid-run
 * permission menu an org's managed settings re-enabled, or a brief that never landed.
 *
 * - `armSession` is called when `spawnSession` starts the agent: one row per Session, kept in SQLite so a server
 *   restart neither loses the armed check nor repeats an alert already sent (`alerted` fingerprints persist).
 * - `SessionLiveness.tick` runs on the `Routines` 30 s timer (it owns no timers, so none leak). Each tick reads the
 *   pane's screen (a cloud Session's in its box, `cloud/box-terminal.ts`; its tab only while attached, and the alert
 *   says which) and parses it with `prompts/screen.ts`: a real prompt (menu, y/n, a known trust/hooks/permission
 *   screen, or herdr's own `blocked`) must persist for `DWELL_MS` — two+ scans — before it alerts, so a transient
 *   menu the agent itself is about to dismiss doesn't page anyone.
 * - At `checkAt` (arm + `CHECK_MS`, default five minutes) the startup check runs once: healthy activity stays silent;
 *   a Session that never reported `working`, produced no transcript messages and left its screen unchanged gets a
 *   "no output — the brief may not have landed" alert.
 * - Every alert goes to the Workspace agent through the `[report]` channel, with the Session, harness, branch, the
 *   observed prompt text/options and the screen tail as evidence. Nothing is ever answered automatically — prompts
 *   are relayed for a decision, folder trust and permission asks included.
 * - A Session whose pane or orchestrator disappears is dropped: closed Sessions are ignored. One alert per distinct
 *   stall (fingerprint): the same prompt never alerts twice, a different prompt does.
 *
 * Importable without a live herdr (tests drive `tick(now)` with fake deps): no `Fleet` here.
 */

db.exec(`CREATE TABLE IF NOT EXISTS session_liveness (
  pane_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  orchestrator_id TEXT NOT NULL,
  harness TEXT NOT NULL,
  branch TEXT,
  armed_at INTEGER NOT NULL,
  check_at INTEGER NOT NULL,
  checked_at INTEGER,
  alerted TEXT NOT NULL DEFAULT '[]'
)`);

/** The one-shot startup liveness check, five minutes after the Session's agent is launched. */
export const CHECK_MS = 5 * 60_000;
/** A prompt must be observed unchanged for at least this long before it is relayed (two+ 30 s ticks). */
export const DWELL_MS = 60_000;

// `SHEPHRD_LIVENESS_CHECK_MS` / `SHEPHRD_LIVENESS_DWELL_MS` shorten both windows for a smoke run.
const checkMs = () => {
  const v = Number(process.env.SHEPHRD_LIVENESS_CHECK_MS);
  return Number.isFinite(v) && v > 0 ? v : CHECK_MS;
};
const dwellMs = () => {
  const v = Number(process.env.SHEPHRD_LIVENESS_DWELL_MS);
  return Number.isFinite(v) && v >= 0 ? v : DWELL_MS;
};

export interface LivenessRow {
  paneId: string;
  workspaceId: string;
  orchestratorId: string;
  harness: string;
  branch: string | null;
  armedAt: number;
  checkAt: number;
  checkedAt: number | null;
  /** Fingerprints already alerted on — the dedupe record that survives restarts. */
  alerted: string[];
}

interface RawRow {
  pane_id: string;
  workspace_id: string;
  orchestrator_id: string;
  harness: string;
  branch: string | null;
  armed_at: number;
  check_at: number;
  checked_at: number | null;
  alerted: string;
}

const toRow = (r: RawRow): LivenessRow => ({
  paneId: r.pane_id,
  workspaceId: r.workspace_id,
  orchestratorId: r.orchestrator_id,
  harness: r.harness,
  branch: r.branch,
  armedAt: r.armed_at,
  checkAt: r.check_at,
  checkedAt: r.checked_at,
  alerted: JSON.parse(r.alerted) as string[],
});

const fromRow = (r: LivenessRow) =>
  db
    .prepare(
      `INSERT OR REPLACE INTO session_liveness (pane_id, workspace_id, orchestrator_id, harness, branch, armed_at, check_at, checked_at, alerted)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(r.paneId, r.workspaceId, r.orchestratorId, r.harness, r.branch, r.armedAt, r.checkAt, r.checkedAt, JSON.stringify(r.alerted));

const rows = (): LivenessRow[] => (db.prepare(`SELECT * FROM session_liveness`).all() as unknown as RawRow[]).map(toRow);

/**
 * Arm a Session's liveness check: called by `spawnSession` once the agent is launched. `checkAt` is `CHECK_MS` after
 * `now` unless overridden (tests and short-check smoke runs).
 */
export function armSession(
  a: { paneId: string; workspaceId: string; orchestratorId: string; harness: string; branch?: string | null },
  now = Date.now(),
  checkAtMs = checkMs(),
): LivenessRow {
  const row: LivenessRow = {
    paneId: a.paneId,
    workspaceId: a.workspaceId,
    orchestratorId: a.orchestratorId,
    harness: a.harness,
    branch: a.branch ?? null,
    armedAt: now,
    checkAt: now + checkAtMs,
    checkedAt: null,
    alerted: [],
  };
  fromRow(row);
  return row;
}

/** Drop a Session's row (its alert history with it). Closed Sessions are dropped by the tick too; tests use this. */
export function disarmSession(paneId: string): void {
  db.prepare(`DELETE FROM session_liveness WHERE pane_id = ?`).run(paneId);
}

export interface LivenessWatch {
  paneId: string;
  orchestratorId: string;
  workspaceId: string;
  /** The Orchestrator's display name, for the alert line. */
  name: string;
  status: AgentStatus;
}

export interface LivenessScreen {
  text: string;
  source: 'pane' | 'box' | 'mirror';
}

/** Where an alert's screen came from, for its text: nothing for a local pane, so those alerts read as before. */
const FROM: Record<LivenessScreen['source'], string> = { pane: '', box: ' (read from its box)', mirror: ' (read from its mirror tab)' };

export interface LivenessDeps {
  /** The live Session orchestrators (their lead panes). A pane missing from here is a closed Session. */
  watched: () => LivenessWatch[];
  /**
   * The pane's screen tail; null when it can't be read. With `source` (`cloud/box-terminal.ts`): `box` for a cloud
   * Session read in its box, `mirror` for its tab (only while attached), `pane` for a local pane. A plain string is `pane`.
   */
  screen: (paneId: string) => Promise<string | LivenessScreen | null>;
  /** Transcript messages so far for the pane, or -1 when the pane has no readable transcript (terminal fallback). */
  output: (paneId: string) => Promise<number>;
  /** Hand the alert to the Workspace agent (`agents.get(ws).report(text)`). */
  alert: (workspaceId: string, text: string) => void;
}

/** The fingerprint an alert dedupes on: a parsed prompt's, or `blocked` for herdr's own blocked state. */
function promptFingerprint(p: ParsedScreen, status: AgentStatus): string | null {
  if (p.kind !== 'unknown' || p.known !== null) return p.fingerprint;
  // herdr's `blocked` can lag a prompt that was answered: a screen that shows the agent mid-turn wins.
  return status === 'blocked' && !p.busy ? 'blocked' : null;
}

export class SessionLiveness {
  private deps: LivenessDeps;
  private running = false;
  /** Per-pane observation state: the last screen, how long it has looked exactly like that, whether it ever worked. */
  private seen = new Map<string, { fp: string | null; fpSince: number; lastScreen: string; still: number; working: boolean }>();

  constructor(deps: LivenessDeps) {
    this.deps = deps;
  }

  /** One pass over the armed Sessions. Called from `Routines.tick()` on its 30 s timer; `tick(now)` by tests. */
  async tick(now = Date.now()): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const live = new Map(this.deps.watched().map((w) => [w.paneId, w]));
      for (const row of rows()) {
        const o = live.get(row.paneId);
        if (!o) {
          disarmSession(row.paneId);
          this.seen.delete(row.paneId);
          continue;
        }
        await this.check(row, o, now).catch((err) => console.error(`[liveness] check ${row.paneId} failed:`, (err as Error).message));
      }
    } finally {
      this.running = false;
    }
  }

  private async check(row: LivenessRow, o: LivenessWatch, now: number) {
    const got = await this.deps.screen(row.paneId);
    if (got === null) {
      // The pane can't be read (a cloud Session's box unreachable while its tab is down: never that tab's screen);
      // if it's also off the watch list the row is dropped next tick.
      return;
    }
    const { text: screen, source } = typeof got === 'string' ? { text: got, source: 'pane' as const } : got;
    const p = parseScreen(screen);

    const act = this.seen.get(row.paneId) ?? { fp: null, fpSince: now, lastScreen: '', still: now, working: false };
    if (o.status === 'working') act.working = true;
    if (screen !== act.lastScreen) {
      act.lastScreen = screen;
      act.still = now;
    }
    const fp = promptFingerprint(p, o.status);
    if (fp !== act.fp) {
      act.fp = fp;
      act.fpSince = now;
    }
    this.seen.set(row.paneId, act);

    if (fp && !row.alerted.includes(fp) && now - act.fpSince >= dwellMs()) {
      this.alertPrompt(row, o, p, fp, source);
      row.alerted.push(fp);
      fromRow(row);
    }

    if (!row.checkedAt && now >= row.checkAt) {
      row.checkedAt = now;
      fromRow(row);
      // Quiet check: never worked, no transcript messages, screen unchanged — the brief may never have landed. Not on a
      // mirror tab's screen: an unchanged tab says nothing about the box behind it.
      if (source !== 'mirror' && !fp && !act.working && o.status !== 'working' && now - act.still >= dwellMs()) {
        const replies = await this.deps.output(row.paneId).catch(() => -1);
        if (replies <= 0 && !row.alerted.includes('quiet')) {
          this.alertQuiet(row, o, p, now, source);
          row.alerted.push('quiet');
          fromRow(row);
        }
      }
    }
  }

  private where(row: LivenessRow, o: LivenessWatch) {
    return `Session "${o.name}" [${o.orchestratorId}] (${row.harness}${row.branch ? `, ${row.branch}` : ''})`;
  }

  private alertPrompt(row: LivenessRow, o: LivenessWatch, p: ParsedScreen, fp: string, source: LivenessScreen['source']) {
    const options = p.options.length ? ` Options: ${p.options.map((x) => x.label).join(' / ')}.` : '';
    const careful = p.destructive ? ` Careful: ${p.reason ?? "this looks destructive — strictly the user's call"}.` : '';
    const text =
      `[liveness] ${this.where(row, o)} has been sitting on a prompt it can't answer itself${p.question ? `: "${p.question}"` : ''}.${options}${careful} ` +
      `Nothing was answered automatically — it needs a decision from the user or you.\n\nScreen tail${FROM[source]}:\n${untrustedBlock(p.screen, { source: "screen of the Session's pane" })}`;
    remember({ kind: 'report', ref: `lv_${row.paneId}_${fp.slice(0, 10)}`, workspaceId: row.workspaceId, text });
    this.deps.alert(row.workspaceId, text);
  }

  private alertQuiet(row: LivenessRow, o: LivenessWatch, p: ParsedScreen, now: number, source: LivenessScreen['source']) {
    const minutes = Math.max(1, Math.round((now - row.armedAt) / 60_000));
    const text =
      `[liveness] ${this.where(row, o)} shows no sign of life ${minutes} min after launch: no prompt on screen, ` +
      `it never reported working and its screen hasn't changed — its initial brief may not have landed. Check its pane and resend if it's empty.\n\nScreen tail${FROM[source]}:\n${untrustedBlock(p.screen, { source: "screen of the Session's pane" })}`;
    remember({ kind: 'report', ref: `lv_${row.paneId}_quiet`, workspaceId: row.workspaceId, text });
    this.deps.alert(row.workspaceId, text);
  }
}
