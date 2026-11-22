import { randomUUID } from 'node:crypto';
import type { Meeting, MeetingKind, NewMeetingRequest } from '@shephrd/shared';
import { db, parseJson } from './db.ts';

/**
 * The "Today with agents" calendar. A Meeting is booked once and may repeat (`recurrence`, an RRULE subset);
 * occurrences are expanded on read, never stored. A status change on one occurrence of a repeating meeting is kept
 * as an override row keyed `<id>@<startsAt>`.
 */

db.exec(`
  CREATE TABLE IF NOT EXISTS meetings (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    starts_at INTEGER NOT NULL,
    json TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS meeting_overrides (
    occurrence_id TEXT PRIMARY KEY,
    status TEXT NOT NULL
  );
`);

const insert = db.prepare(`INSERT OR REPLACE INTO meetings (id, workspace_id, starts_at, json) VALUES (?, ?, ?, ?)`);
const byId = db.prepare(`SELECT json FROM meetings WHERE id = ?`);
const all = db.prepare(`SELECT json FROM meetings`);
const remove = db.prepare(`DELETE FROM meetings WHERE id = ?`);
const setOverride = db.prepare(`INSERT OR REPLACE INTO meeting_overrides (occurrence_id, status) VALUES (?, ?)`);
const overrides = db.prepare(`SELECT occurrence_id, status FROM meeting_overrides`);

const KINDS = new Set<MeetingKind>(['alignment', 'run', 'review']);
const STATUSES = new Set<Meeting['status']>(['scheduled', 'live', 'done', 'missed', 'cancelled']);
const DAY = 86_400_000;
const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

export class MeetingError extends Error {}

/** Validates a booking (from the app or an agent's `book_meeting`). */
export function readMeeting(body: unknown): NewMeetingRequest {
  if (!body || typeof body !== 'object') throw new MeetingError('meeting must be an object');
  const o = body as Record<string, unknown>;
  const title = typeof o.title === 'string' ? o.title.trim().slice(0, 120) : '';
  if (!title) throw new MeetingError('title is required');
  if (typeof o.workspaceId !== 'string') throw new MeetingError('workspaceId is required');
  if (typeof o.startsAt !== 'number' || !Number.isFinite(o.startsAt)) throw new MeetingError('startsAt must be ms epoch');
  const kind = KINDS.has(o.kind as MeetingKind) ? (o.kind as MeetingKind) : 'alignment';
  if (kind === 'run' && (typeof o.prompt !== 'string' || !o.prompt.trim())) throw new MeetingError('a run meeting needs a prompt');
  if (o.recurrence != null && (typeof o.recurrence !== 'string' || !parseRule(o.recurrence))) {
    throw new MeetingError('recurrence must be FREQ=DAILY or FREQ=WEEKLY;BYDAY=MO,WE,…');
  }
  return {
    workspaceId: o.workspaceId,
    orchestratorId: typeof o.orchestratorId === 'string' ? o.orchestratorId : null,
    kind,
    title,
    startsAt: o.startsAt,
    durationMin: typeof o.durationMin === 'number' && o.durationMin > 0 ? Math.min(o.durationMin, 480) : 15,
    prompt: typeof o.prompt === 'string' ? o.prompt.slice(0, 8000) : null,
    recurrence: typeof o.recurrence === 'string' ? o.recurrence : null,
  };
}

export function createMeeting(req: NewMeetingRequest, extra: Partial<Pick<Meeting, 'subtitle' | 'chips'>> = {}): Meeting {
  const m: Meeting = {
    id: randomUUID(),
    workspaceId: req.workspaceId,
    orchestratorId: req.orchestratorId,
    kind: req.kind,
    title: req.title,
    subtitle: extra.subtitle ?? null,
    startsAt: req.startsAt,
    durationMin: req.durationMin,
    prompt: req.prompt ?? null,
    recurrence: req.recurrence ?? null,
    status: 'scheduled',
    chips: extra.chips ?? [],
    createdAt: Date.now(),
  };
  insert.run(m.id, m.workspaceId, m.startsAt, JSON.stringify(m));
  return m;
}

export function getMeeting(id: string): Meeting | null {
  const [baseId, at] = id.split('@');
  const row = byId.get(baseId!) as { json: string } | undefined;
  if (!row) return null;
  const m = parseJson<Meeting>(row.json);
  if (!at) return m;
  const startsAt = Number(at);
  return withOverride({ ...m, id, startsAt }, overrideMap());
}

export function updateMeeting(id: string, patch: Record<string, unknown>): Meeting | null {
  const [baseId, at] = id.split('@');
  const current = getMeeting(baseId!);
  if (!current) return null;
  // A status change on one occurrence of a repeating meeting stays on that occurrence.
  if (at) {
    if (typeof patch.status === 'string' && STATUSES.has(patch.status as Meeting['status'])) setOverride.run(id, patch.status);
    return getMeeting(id);
  }
  const merged = readMeeting({ ...current, ...patch });
  const status = typeof patch.status === 'string' && STATUSES.has(patch.status as Meeting['status']) ? (patch.status as Meeting['status']) : current.status;
  const next: Meeting = { ...current, ...merged, status, subtitle: typeof patch.subtitle === 'string' ? patch.subtitle : current.subtitle };
  insert.run(next.id, next.workspaceId, next.startsAt, JSON.stringify(next));
  return next;
}

export function setMeetingStatus(id: string, status: Meeting['status']) {
  if (id.includes('@')) setOverride.run(id, status);
  else updateMeeting(id, { status });
}

export function deleteMeeting(id: string): boolean {
  if (id.includes('@')) {
    setOverride.run(id, 'cancelled');
    return true;
  }
  return Number(remove.run(id).changes) > 0;
}

// ---- Recurrence -------------------------------------------------------------------

interface Rule {
  freq: 'DAILY' | 'WEEKLY';
  byDay: number[] | null;
}

export function parseRule(rule: string): Rule | null {
  const parts = Object.fromEntries(rule.split(';').map((p) => p.split('=') as [string, string]));
  if (parts.FREQ !== 'DAILY' && parts.FREQ !== 'WEEKLY') return null;
  let byDay: number[] | null = null;
  if (parts.BYDAY) {
    byDay = parts.BYDAY.split(',').map((d) => WEEKDAYS.indexOf(d));
    if (byDay.some((d) => d < 0)) return null;
  }
  return { freq: parts.FREQ, byDay };
}

function overrideMap(): Map<string, Meeting['status']> {
  const rows = overrides.all() as unknown as { occurrence_id: string; status: Meeting['status'] }[];
  return new Map(rows.map((r) => [r.occurrence_id, r.status]));
}

function withOverride(m: Meeting, map: Map<string, Meeting['status']>): Meeting {
  const s = map.get(m.id);
  return s ? { ...m, status: s } : m;
}

/**
 * Every meeting occurrence overlapping [from, to), oldest first. A repeating meeting yields one occurrence per
 * matching day at the original time of day, from its first `startsAt` on; each has id `<id>@<startsAt>` and status
 * `scheduled` unless an override says otherwise.
 */
export function listMeetings(from: number, to: number): Meeting[] {
  const rows = all.all() as unknown as { json: string }[];
  const ovr = overrideMap();
  const out: Meeting[] = [];
  for (const row of rows) {
    const m = parseJson<Meeting>(row.json);
    if (m.status === 'cancelled') continue;
    const rule = m.recurrence ? parseRule(m.recurrence) : null;
    if (!rule) {
      if (m.startsAt < to && m.startsAt + m.durationMin * 60_000 > from) out.push(m);
      continue;
    }
    const first = new Date(m.startsAt);
    // Walk day by day in local time, keeping the original wall-clock time (DST-safe enough for a calendar).
    const cursor = new Date(Math.max(from - DAY, m.startsAt));
    cursor.setHours(first.getHours(), first.getMinutes(), first.getSeconds(), first.getMilliseconds());
    for (let i = 0; i < 400 && cursor.getTime() < to; i++, cursor.setDate(cursor.getDate() + 1)) {
      const at = cursor.getTime();
      if (at < m.startsAt) continue;
      if (rule.freq === 'WEEKLY' && !(rule.byDay ?? [first.getDay()]).includes(cursor.getDay())) continue;
      if (at + m.durationMin * 60_000 <= from) continue;
      const occ = withOverride({ ...m, id: `${m.id}@${at}`, startsAt: at, status: 'scheduled' }, ovr);
      if (occ.status !== 'cancelled') out.push(occ);
    }
  }
  return out.sort((a, b) => a.startsAt - b.startsAt);
}

/** Local midnight to midnight of the day holding `t`. */
export function dayRange(t = Date.now()): { from: number; to: number } {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return { from: d.getTime(), to: d.getTime() + DAY };
}
