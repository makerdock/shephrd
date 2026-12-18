import { db } from '../store/db.ts';
import { DIGEST_MAX, DIGEST_MS, WINDOW_MS, type Route } from './report-router.ts';

/**
 * The facts on their way to a Workspace agent, by route (report-router.ts): those that wake wait out their route's window and
 * go as one `[report]`; routine ones are held for the next turn (`takeDigest`, read by turn-context.ts) and reported by
 * themselves after `DIGEST_MS`, or at once when `DIGEST_MAX` are waiting.
 *
 * Every fact is a row of SQLite `report_facts` until it is delivered, so a server that stops loses none: the next one
 * reports what was waiting. A digest a turn took is deleted when that turn ends well (`settle`) and held again when it
 * fails, so a server that stops in the middle of a turn shows it again rather than never.
 */

db.exec(`CREATE TABLE IF NOT EXISTS report_facts (id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL, at INTEGER NOT NULL, route TEXT NOT NULL, fact TEXT NOT NULL)`);
const insertRow = db.prepare(`INSERT INTO report_facts (workspace_id, at, route, fact) VALUES (?, ?, ?, ?)`);
const deleteRow = db.prepare(`DELETE FROM report_facts WHERE id = ?`);
const setRoute = db.prepare(`UPDATE report_facts SET route = ? WHERE id = ?`);
const allRows = db.prepare(`SELECT id, workspace_id AS workspaceId, at, route, fact FROM report_facts ORDER BY id`);

/** A write the database refuses (full disk, locked) must not cost a fact or stop the server: the queue goes on in memory. */
function saved<T>(write: () => T): T | null {
  try {
    return write();
  } catch (err) {
    console.error(`[reports] not saved: ${(err as Error).message}`);
    return null;
  }
}
const forget = (id: number) => void saved(() => deleteRow.run(id));
const reroute = (id: number) => void saved(() => setRoute.run('routine', id));
/** Ids of rows that could not be saved: in no table, after every saved one. */
let unsaved = Number.MAX_SAFE_INTEGER - 1_000_000_000;

/** The same fact again this soon after it was reported waits for the rest of this time: a flapping status is not news. */
const REPEAT_MS = 45_000;
/** Between tries while the Workspaces aren't read yet (the server just started). */
const RETRY_MS = 15_000;
/** Facts of a Workspace that stays unknown are dropped after this. */
const ORPHAN_MS = 24 * 3600_000;
/** Held facts of an agent that can't start: the oldest go past this many (they stay in memory, `recall`). */
const HELD_HARD_MAX = 200;
const DIGEST_FACT_MAX = 1_500;

interface Row {
  id: number;
  workspaceId: string;
  at: number;
  route: string;
  fact: string;
  /** From before a restart, or once refused: its Workspace may be gone. */
  doubtful?: boolean;
}

interface Lane {
  /** Facts that wake, waiting out the window, in order. */
  wake: Row[];
  wakeTimer: NodeJS.Timeout | null;
  wakeAt: number;
  /** Routine facts no turn has taken. */
  held: Row[];
  heldTimer: NodeJS.Timeout | null;
  /** Routine facts the running turn took. */
  taken: Row[];
  /** When each fact was last reported, for `REPEAT_MS`. */
  said: Map<string, number>;
}

export interface QueueDeps {
  /** `WorkspaceAgent.report`; false when the agent could not start and took nothing. */
  deliver(workspaceId: string, text: string): boolean | void;
  /** Whether the Workspace is there (the fleet may not be read yet). */
  known(workspaceId: string): boolean;
  now?(): number;
}

export class ReportQueue {
  private deps: QueueDeps;
  private lanes = new Map<string, Lane>();

  constructor(deps: QueueDeps) {
    this.deps = deps;
    for (const saved of allRows.all() as unknown as Row[]) {
      const row = { ...saved, doubtful: true };
      const lane = this.lane(row.workspaceId);
      if (row.route === 'routine') lane.held.push(row);
      else lane.wake.push(row);
    }
    for (const [ws, lane] of this.lanes) {
      if (lane.wake.length) this.armWake(ws, lane, RETRY_MS);
      this.armHeld(ws, lane);
    }
  }

  private now = () => this.deps.now?.() ?? Date.now();

  private lane(ws: string): Lane {
    let lane = this.lanes.get(ws);
    if (!lane) {
      lane = { wake: [], wakeTimer: null, wakeAt: Infinity, held: [], heldTimer: null, taken: [], said: new Map() };
      this.lanes.set(ws, lane);
    }
    return lane;
  }

  private row(workspaceId: string, route: Route, fact: string): Row {
    const at = this.now();
    return { id: saved(() => Number(insertRow.run(workspaceId, at, route, fact).lastInsertRowid)) ?? ++unsaved, workspaceId, at, route, fact };
  }

  add(ws: string, route: Route, fact: string): void {
    const lane = this.lane(ws);
    if (route === 'routine') {
      if (lane.held.some((r) => r.fact === fact)) return;
      lane.held.push(this.row(ws, route, fact));
      if (lane.held.length >= DIGEST_MAX && lane.held.length < HELD_HARD_MAX) this.flushHeld(ws, lane);
      else this.armHeld(ws, lane);
      return;
    }
    const now = this.now();
    const repeat = (lane.said.get(fact) ?? -Infinity) + REPEAT_MS - now;
    const wait = Math.max(WINDOW_MS[route], repeat);
    // The same thing twice in one report (a flapping status) is said once.
    if (!lane.wake.some((r) => r.fact === fact)) lane.wake.push(this.row(ws, route, fact));
    if (now + wait < lane.wakeAt) this.armWake(ws, lane, wait);
  }

  /** A waiting fact turned out to be routine: the next turn takes it. Nothing when it was reported already. */
  demote(ws: string, fact: string): void {
    const lane = this.lane(ws);
    const i = lane.wake.findIndex((r) => r.fact === fact);
    if (i < 0) return;
    const [row] = lane.wake.splice(i, 1);
    reroute(row!.id);
    this.holdAgain(ws, lane, [row!]);
  }

  /** A text saved but in no line yet (the decision model is asked about it). Returns how to forget it. */
  save(ws: string, text: string): () => void {
    const { id } = this.row(ws, 'normal', text);
    return () => forget(id);
  }

  private armWake(ws: string, lane: Lane, ms: number) {
    if (lane.wakeTimer) clearTimeout(lane.wakeTimer);
    lane.wakeAt = this.now() + ms;
    lane.wakeTimer = setTimeout(() => this.flushWake(ws, lane), ms);
  }

  private armHeld(ws: string, lane: Lane, atLeast = 1_000) {
    if (lane.heldTimer || !lane.held.length) return;
    lane.heldTimer = setTimeout(() => {
      lane.heldTimer = null;
      this.flushHeld(ws, lane);
    }, Math.max(atLeast, lane.held[0]!.at + DIGEST_MS - this.now()));
    lane.heldTimer.unref?.(); // saved: the next start reports it
  }

  private stopHeld(lane: Lane) {
    if (lane.heldTimer) clearTimeout(lane.heldTimer);
    lane.heldTimer = null;
  }

  /** Whether the Workspace can take these; doubtful ones are dropped once it has been unknown for `ORPHAN_MS`. */
  private ready(ws: string, rows: Row[]): boolean {
    if (!rows.some((r) => r.doubtful) || this.deps.known(ws)) return true;
    for (const r of rows.filter((x) => this.now() - x.at > ORPHAN_MS)) {
      forget(r.id);
      rows.splice(rows.indexOf(r), 1);
    }
    return false;
  }

  private flushWake(ws: string, lane: Lane) {
    lane.wakeTimer = null;
    lane.wakeAt = Infinity;
    if (!this.ready(ws, lane.wake)) {
      if (lane.wake.length) this.armWake(ws, lane, RETRY_MS);
      return;
    }
    const rows = lane.wake.splice(0);
    if (!rows.length) return;
    if (this.send(ws, rows)) {
      const now = this.now();
      for (const [fact, at] of lane.said) if (now - at >= REPEAT_MS) lane.said.delete(fact);
      for (const r of rows) lane.said.set(r.fact, now);
      return;
    }
    // The agent could not start: its next turn gets them.
    for (const r of rows) reroute(r.id);
    this.refused(ws, lane, rows);
  }

  private flushHeld(ws: string, lane: Lane) {
    this.stopHeld(lane);
    if (!this.ready(ws, lane.held)) return this.armHeld(ws, lane, RETRY_MS);
    const rows = lane.held.splice(0);
    if (rows.length && !this.send(ws, rows)) this.refused(ws, lane, rows);
  }

  private refused(ws: string, lane: Lane, rows: Row[]) {
    for (const r of rows) r.doubtful = true;
    this.holdAgain(ws, lane, rows, DIGEST_MS);
  }

  private holdAgain(ws: string, lane: Lane, rows: Row[], atLeast?: number) {
    lane.held = [...rows, ...lane.held].sort((a, b) => a.id - b.id);
    for (const r of lane.held.splice(0, Math.max(0, lane.held.length - HELD_HARD_MAX))) forget(r.id);
    this.stopHeld(lane);
    this.armHeld(ws, lane, atLeast);
  }

  private send(ws: string, rows: Row[]): boolean {
    const facts = rows.map((r) => r.fact);
    try {
      if (this.deps.deliver(ws, facts.length === 1 ? facts[0]! : `${facts.length} updates:\n${facts.map((f) => `- ${f}`).join('\n')}`) === false) return false;
    } catch (err) {
      console.error(`[reports] ${ws}: ${(err as Error).message}`);
      return false;
    }
    for (const r of rows) forget(r.id);
    return true;
  }

  // ---- The digest a turn takes --------------------------------------------------------------------------------

  /** The held facts as a block for the turn that starts now ('' for none). `settle` says how that turn ended. */
  takeDigest(ws: string): string {
    const lane = this.lanes.get(ws);
    if (!lane?.held.length) return '';
    const rows = lane.held.splice(0);
    this.stopHeld(lane);
    lane.taken.push(...rows);
    const now = this.now();
    const line = (r: Row) => `- ${Math.max(0, Math.round((now - r.at) / 60_000))}m ago: ${r.fact.replace(/\s+/g, ' ').replace(/<(?=\/?shephrd-)/gi, '‹').slice(0, DIGEST_FACT_MAX)}`;
    return [`## Since your last turn (${rows.length} routine update${rows.length === 1 ? '' : 's'}; for your picture only, don't answer them unless one matters now)`, ...rows.map(line)].join('\n');
  }

  settle(ws: string, ok: boolean): void {
    const lane = this.lanes.get(ws);
    if (!lane?.taken.length) return;
    const rows = lane.taken.splice(0);
    if (ok) for (const r of rows) forget(r.id);
    else this.holdAgain(ws, lane, rows);
  }
}
