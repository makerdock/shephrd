import { randomUUID } from 'node:crypto';
import type { Fleet } from '../fleet.ts';
import { db } from '../store/db.ts';
import { getClosed, unrecordClosed } from './archive.ts';

/**
 * Work a Workspace agent tool accepted and answered for before it was done (`spawn_session`, `send_to_session`,
 * `reopen_session`, the teardown of `close_session`). The agent's turns are serial and reports wait behind them, so a tool
 * never holds one for I/O whose outcome the model can hear later: it answers `accepted` at once, and what came of it
 * arrives as a `[report]`.
 *
 * - One piece of work per `key` at a time: a repeated call finds the one that runs (`workFor`) instead of starting another.
 * - Every piece has a row in `background_work` from before the tool answers until its outcome is reported (or it ended
 *   with nothing to say), so a crash or restart in between is reported on the next start (`reportInterrupted`), never
 *   lost in silence. What it can't tell is whether the work got done: the report says to look first.
 */

export type WorkKind = 'spawn' | 'send' | 'reopen' | 'close';

db.exec(`
  CREATE TABLE IF NOT EXISTS background_work (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    what TEXT NOT NULL,
    ref TEXT,
    running INTEGER NOT NULL DEFAULT 0,
    outcome TEXT,
    boot TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )
`);

/** This server run. A row of another run was cut off. */
const BOOT = randomUUID();
const KEEP_MS = 7 * 24 * 3600_000;

const insert = db.prepare(`INSERT INTO background_work (id, workspace_id, kind, what, ref, running, boot, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
const setRunning = db.prepare(`UPDATE background_work SET running = 1 WHERE id = ?`);
const setOutcome = db.prepare(`UPDATE background_work SET outcome = ? WHERE id = ?`);
const remove = db.prepare(`DELETE FROM background_work WHERE id = ?`);

export interface WorkInput {
  workspaceId: string;
  kind: WorkKind;
  /** Same key = the same work, while it runs. */
  key: string;
  /** What it is, as a report after a restart names it: `Session "Share links"`. */
  what: string;
  /** `send`: its ledger request. `close`: the closed record. */
  ref?: string | null;
  /** False while it only waits its turn (a queued send): then a restart can say it never started. Default true. */
  running?: boolean;
  report: (message: string) => void;
}

export interface Work {
  readonly id: string;
  readonly kind: WorkKind;
  readonly key: string;
  readonly what: string;
  readonly ref: string | null;
  /** It started (a queued send reached its turn). */
  running(): void;
  /** It is over. `message` goes to the Workspace agent; none means there is nothing to say. Only the first call counts. */
  end(message?: string | null): void;
}

const inFlight = new Map<string, Work>();

/** The store is a safety net for a restart: trouble with it never stops the work itself. */
function stored(what: string, fn: () => unknown) {
  try {
    fn();
  } catch (err) {
    console.error(`[background] ${what}:`, (err as Error).message);
  }
}

export function openWork(d: WorkInput): Work {
  const id = `${d.kind}_${randomUUID().slice(0, 8)}`;
  const ref = d.ref ?? null;
  let over = false;
  const work: Work = {
    id,
    kind: d.kind,
    key: d.key,
    what: d.what,
    ref,
    running: () => stored(`mark ${id} running`, () => setRunning.run(id)),
    end: (message) => {
      if (over) return;
      over = true;
      if (inFlight.get(d.key) === work) inFlight.delete(d.key);
      if (message) {
        try {
          d.report(message);
        } catch (err) {
          // Kept with its outcome: the next start says it.
          console.error(`[background] report of ${id} failed:`, (err as Error).message);
          stored(`keep the outcome of ${id}`, () => setOutcome.run(message, id));
          return;
        }
      }
      stored(`forget ${id}`, () => remove.run(id));
    },
  };
  inFlight.set(d.key, work);
  stored(`record ${id}`, () => insert.run(id, d.workspaceId, d.kind, d.what, ref, d.running === false ? 0 : 1, BOOT, Date.now()));
  return work;
}

/** The work running under `key`, if any. */
export const workFor = (key: string): Work | undefined => inFlight.get(key);

/** The work with this id (`spawn_…`), while it runs: the agent may pass it where a Session id goes. */
export const workById = (id: string): Work | undefined => [...inFlight.values()].find((w) => w.id === id.trim());

/** How much is running: the server must not restart itself under it (update/auto-live.ts). */
export const workCount = () => inFlight.size;

// ---- After a restart ------------------------------------------------------------------------------------------------

interface Row {
  id: string;
  workspace_id: string;
  kind: WorkKind;
  what: string;
  ref: string | null;
  running: number;
  outcome: string | null;
}

export interface InterruptedDeps {
  /** Workspaces that can be told now. The rest wait for a later call. */
  workspaces: () => readonly string[];
  /** Whether a tab with this id is open. */
  tabOpen: (tabId: string) => boolean;
  report: (workspaceId: string, message: string) => void;
  /** Tests: the run the rows are read as. */
  boot?: string;
}

function line(r: Row, tabOpen: (tabId: string) => boolean): string {
  if (r.outcome) return r.outcome;
  switch (r.kind) {
    case 'send': {
      const request = r.ref ? ` Pass requestId ${r.ref} if you send it again.` : '';
      return r.running
        ? `${r.what}: it was being delivered, so it may or may not have arrived. read_session first, and send it again only if it isn't there.${request}`
        : `${r.what}: it was never sent. Send it again if it still matters.${request}`;
    }
    case 'spawn':
      return `The start of ${r.what} (${r.id}) was cut off. Check list_sessions: if it isn't there, or its agent never started, spawn it again.`;
    case 'reopen':
      return `The reopening of ${r.what} (${r.id}) was cut off. Check list_sessions: if it isn't there, reopen it again.`;
    case 'close': {
      const tab = r.ref ? getClosed(r.ref)?.orchestratorId : null;
      // Its tab goes last, after its box: still there, it isn't closed, and nothing of it may be lost from the list.
      if (r.ref && tab && tabOpen(tab)) {
        unrecordClosed(r.ref);
        return `The close of ${r.what} was cut off and its tab is still open: close_session it again.`;
      }
      return `The close of ${r.what} was cut off after its tab closed${r.ref ? ` (${r.ref})` : ''}. A worktree it left is cleaned up by the sweep.`;
    }
  }
}

/** Tell each Workspace agent, in one report, what an earlier run left unfinished. Returns how many rows still wait. */
export function reportInterrupted(d: InterruptedDeps): number {
  const boot = d.boot ?? BOOT;
  db.prepare(`DELETE FROM background_work WHERE boot != ? AND created_at < ?`).run(boot, Date.now() - KEEP_MS);
  const rows = db.prepare(`SELECT * FROM background_work WHERE boot != ? ORDER BY created_at, rowid`).all(boot) as unknown as Row[];
  let waiting = 0;
  for (const ws of new Set(rows.map((r) => r.workspace_id))) {
    const mine = rows.filter((r) => r.workspace_id === ws);
    if (!d.workspaces().includes(ws)) {
      waiting += mine.length;
      continue;
    }
    const lines = mine.map((r) => line(r, d.tabOpen));
    try {
      d.report(ws, `Shephrd restarted before this was finished:\n${lines.map((l) => `- ${l}`).join('\n')}`);
    } catch (err) {
      console.error(`[background] report to ${ws} after a restart failed:`, (err as Error).message);
      waiting += mine.length;
      continue;
    }
    for (const r of mine) remove.run(r.id);
  }
  return waiting;
}

/** Server boot: once herdr has been read (so it is known which tabs are open), report what the last run left. */
export function startInterruptedReports(fleet: Fleet, agents: () => { get(workspaceId: string): { report(text: string): void } } | null, everyMs = 5_000) {
  let left = 120; // 10 minutes: a Workspace not open by then is told on a later start
  const timer = setInterval(() => {
    const to = agents();
    if (--left <= 0) clearInterval(timer);
    if (!to || !fleet.snapshot || !fleet.state.herdrConnected) return;
    const waiting = reportInterrupted({
      workspaces: () => fleet.state.workspaces.map((w) => w.id),
      tabOpen: (id) => fleet.orchestrators().some((o) => o.id === id),
      report: (ws, text) => to.get(ws).report(text),
    });
    if (!waiting) clearInterval(timer);
  }, everyMs);
  timer.unref();
}
