import { SUPERVISOR_DEFAULT_SETTINGS, type SupervisorCaps, type SupervisorMode, type SupervisorSettings, type SupervisorState } from '@shephrd/shared';
import { db, parseJson } from '../store/db.ts';

/**
 * The Supervisor's own tables. It never touches `workspace_agents` (workspace-agent/ledger.ts): that table feeds
 * `GET /workspaces/known` and the machine-move inventory, and the Supervisor is not a Workspace.
 *
 * - `supervisor_sessions`: the one harness session it resumes (`id` is always `supervisor`), with the driver that wrote it.
 * - `supervisor_kv`: `state` (`SupervisorState`: the message counter against its caps) and `settings` (`SupervisorSettings`), as JSON.
 */

db.exec(`
  CREATE TABLE IF NOT EXISTS supervisor_sessions (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    root TEXT NOT NULL,
    driver TEXT NOT NULL,
    handoff TEXT,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS supervisor_kv (
    key TEXT PRIMARY KEY,
    json TEXT NOT NULL
  );
`);

const SESSION_ROW = 'supervisor';

export function supervisorSession(): { sessionId: string; root: string; driver: string; handoff: string | null } | null {
  const row = db.prepare(`SELECT session_id, root, driver, handoff FROM supervisor_sessions WHERE id = ?`).get(SESSION_ROW) as
    | { session_id: string; root: string; driver: string; handoff: string | null }
    | undefined;
  return row ? { sessionId: row.session_id, root: row.root, driver: row.driver, handoff: row.handoff } : null;
}

export function saveSupervisorSession(sessionId: string, root: string, driver: string, handoff: string | null) {
  db.prepare(`INSERT OR REPLACE INTO supervisor_sessions (id, session_id, root, driver, handoff, updated_at) VALUES (?, ?, ?, ?, ?, ?)`).run(SESSION_ROW, sessionId, root, driver, handoff, Date.now());
}

function readKv<T>(key: string): T | null {
  const row = db.prepare(`SELECT json FROM supervisor_kv WHERE key = ?`).get(key) as { json: string } | undefined;
  return row ? parseJson<T>(row.json) : null;
}

function writeKv(key: string, value: unknown) {
  db.prepare(`INSERT OR REPLACE INTO supervisor_kv (key, json) VALUES (?, ?)`).run(key, JSON.stringify(value));
}

// ---- Settings ---------------------------------------------------------------------------

const MODES: SupervisorMode[] = ['on', 'read-only', 'off'];
const CAP_KEYS: (keyof SupervisorCaps)[] = ['perTurn', 'perWorkspacePerHour', 'unansweredPerWorkspace', 'turnsPerDay'];

export function readSupervisorSettings(): SupervisorSettings {
  const saved = readKv<Partial<SupervisorSettings>>('settings');
  const d = SUPERVISOR_DEFAULT_SETTINGS;
  const caps = { ...d.caps };
  for (const k of CAP_KEYS) {
    const v = saved?.caps?.[k];
    if (typeof v === 'number' && Number.isInteger(v) && v >= 0) caps[k] = v;
  }
  return { mode: MODES.includes(saved?.mode as SupervisorMode) ? (saved!.mode as SupervisorMode) : d.mode, caps, phoneWrites: typeof saved?.phoneWrites === 'boolean' ? saved.phoneWrites : d.phoneWrites };
}

export interface SupervisorSettingsPatch {
  mode?: SupervisorMode;
  caps?: Partial<SupervisorCaps>;
  phoneWrites?: boolean;
}

/** A PUT body: a PATCH of `mode`, `phoneWrites` and/or any of `caps` (whole non-negative integers). Null when it is not one. */
export function parseSupervisorSettings(raw: unknown): SupervisorSettingsPatch | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { mode, caps, phoneWrites } = raw as { mode?: unknown; caps?: unknown; phoneWrites?: unknown };
  const out: SupervisorSettingsPatch = {};
  if (phoneWrites !== undefined) {
    if (typeof phoneWrites !== 'boolean') return null;
    out.phoneWrites = phoneWrites;
  }
  if (mode !== undefined) {
    if (!MODES.includes(mode as SupervisorMode)) return null;
    out.mode = mode as SupervisorMode;
  }
  if (caps !== undefined) {
    if (!caps || typeof caps !== 'object' || Array.isArray(caps)) return null;
    const c: Partial<SupervisorCaps> = {};
    for (const [k, v] of Object.entries(caps)) {
      if (!CAP_KEYS.includes(k as keyof SupervisorCaps) || typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 100_000) return null;
      c[k as keyof SupervisorCaps] = v;
    }
    out.caps = c;
  }
  return out;
}

export function writeSupervisorSettings(patch: SupervisorSettingsPatch): SupervisorSettings {
  const cur = readSupervisorSettings();
  const next: SupervisorSettings = { mode: patch.mode ?? cur.mode, caps: { ...cur.caps, ...patch.caps }, phoneWrites: patch.phoneWrites ?? cur.phoneWrites };
  writeKv('settings', next);
  return next;
}

// ---- State: the message counter ---------------------------------------------------------

const DAY_MS = 24 * 60 * 60_000;

export function readSupervisorState(now = Date.now()): SupervisorState {
  const saved = readKv<Partial<SupervisorState>>('state');
  const state: SupervisorState = {
    turnsToday: saved?.turnsToday ?? 0,
    dayStartedAt: saved?.dayStartedAt ?? now,
    unanswered: unansweredCounts(now),
    lastTurnAt: saved?.lastTurnAt ?? null,
  };
  // The day rolls over 24 h after it started: the counter starts again.
  if (now - state.dayStartedAt >= DAY_MS) return { ...state, turnsToday: 0, dayStartedAt: now };
  return state;
}

/** Count one turn the user started; the new state. */
export function countSupervisorTurn(now = Date.now()): SupervisorState {
  const s = readSupervisorState(now);
  const next = { ...s, turnsToday: s.turnsToday + 1, lastTurnAt: now };
  writeKv('state', next);
  return next;
}

// ---- Instruction ledger (limits.ts) -----------------------------------------------------

/** What the caps count, persisted so a restart does not reset them: when each Workspace was last instructed, and which instructions still wait for a reply. */
export interface InstructionLedger {
  sent: Record<string, number[]>;
  open: Record<string, { requestId: string; at: number; subject?: string }[]>;
}

/** An instruction with no reply after this long counts as answered, so a lost reply cannot block a Workspace for long (limits.ts also drops one the target no longer works on). */
export const UNANSWERED_TIMEOUT_MS = 30 * 60_000;

export function readLedger(): InstructionLedger {
  const saved = readKv<Partial<InstructionLedger>>('ledger');
  return { sent: saved?.sent ?? {}, open: saved?.open ?? {} };
}

export function writeLedger(ledger: InstructionLedger) {
  writeKv('ledger', ledger);
}

function unansweredCounts(now: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [id, list] of Object.entries(readLedger().open)) {
    const n = list.filter((o) => now - o.at < UNANSWERED_TIMEOUT_MS).length;
    if (n) out[id] = n;
  }
  return out;
}

// ---- Prod watch digest (prodwatch-digest.ts) ----------------------------------------------

/** When the last prod watch digest turn was sent and what it covered (a signature of the anomalies and nudged sources), so the same pile is not digested twice. */
export interface DigestState {
  at: number;
  signature: string;
}

export const readDigestState = (): DigestState | null => readKv<DigestState>('prodwatch-digest');
export const writeDigestState = (s: DigestState) => writeKv('prodwatch-digest', s);
