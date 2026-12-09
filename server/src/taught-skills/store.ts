import { randomUUID } from 'node:crypto';
import { db } from '../store/db.ts';

/**
 * Taught skills: skills the user teaches the Workspace agent in chat, kept in `shephrd.db` (not on disk like the
 * skills.sh ones in `../skills/`). One row per version, never overwritten: `skill_save` always inserts the next
 * version. The first version of a skill is published at once; a later one is a `draft` until the user approves it
 * (approval.ts), so a skill the agent already relies on never changes under it without a yes.
 *
 * Scope is `''` (the owner: every Workspace reads it) or a Workspace id. It is always passed by trusted code (the tool
 * context, the route's `:id`), never taken from model input, and every read goes through `readable(workspaceId)`:
 * a Workspace sees its own skills and the owner's, nothing of another Workspace.
 */

export const OWNER = '';
export const MAX_BODY = 20_000;
export const MAX_DESCRIPTION = 160;
export const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export type SkillStatus = 'published' | 'draft' | 'rejected';

export interface SkillVersion {
  /** Stable across versions of one skill: `sk-…`. */
  id: string;
  scope: string;
  name: string;
  version: number;
  description: string;
  body: string;
  status: SkillStatus;
  createdAt: number;
  updatedAt: number;
  createdBy: string;
  /** `auto` for a first version, else who approved (`user`). Null while draft or rejected. */
  approvedBy: string | null;
  approvedAt: number | null;
  /** The "Needs you" request (`req_…`) asking for approval, while one is open. */
  approvalRequest: string | null;
}

export class SkillError extends Error {}

db.exec(`CREATE TABLE IF NOT EXISTS taught_skills (
  id TEXT NOT NULL, scope TEXT NOT NULL, name TEXT NOT NULL, version INTEGER NOT NULL,
  description TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, created_by TEXT NOT NULL,
  approved_by TEXT, approved_at INTEGER, approval_request TEXT,
  PRIMARY KEY (scope, name, version)
)`);
db.exec(`CREATE INDEX IF NOT EXISTS taught_skills_request ON taught_skills (approval_request)`);

interface Row {
  id: string; scope: string; name: string; version: number; description: string; body: string; status: SkillStatus;
  created_at: number; updated_at: number; created_by: string; approved_by: string | null; approved_at: number | null; approval_request: string | null;
}

const toVersion = (r: Row): SkillVersion => ({
  id: r.id, scope: r.scope, name: r.name, version: r.version, description: r.description, body: r.body, status: r.status,
  createdAt: r.created_at, updatedAt: r.updated_at, createdBy: r.created_by, approvedBy: r.approved_by, approvedAt: r.approved_at, approvalRequest: r.approval_request,
});

const all = (sql: string, ...args: (string | number)[]) => (db.prepare(sql).all(...args) as unknown as Row[]).map(toVersion);

/** The scopes a Workspace may read: the owner's and its own. */
const readable = (workspaceId: string) => [OWNER, workspaceId];

/** Every version of one skill in one scope, newest first. */
export function versionsOf(scope: string, name: string): SkillVersion[] {
  return all(`SELECT * FROM taught_skills WHERE scope = ? AND name = ? ORDER BY version DESC`, scope, name);
}

export function oneVersion(scope: string, name: string, version: number): SkillVersion | null {
  return versionsOf(scope, name).find((v) => v.version === version) ?? null;
}

/** The version in force: the highest published one. */
export const liveOf = (versions: SkillVersion[]): SkillVersion | null => versions.find((v) => v.status === 'published') ?? null;

export const pendingOf = (versions: SkillVersion[]): SkillVersion | null => versions.find((v) => v.status === 'draft') ?? null;

/**
 * Save a new version of `name` in `scope`. A skill's first version is published (`approvedBy: 'auto'`); any later one is
 * a draft, and an older draft still waiting is rejected (the new one replaces it; it stays in the history).
 * `replaced`: the approval requests of the drafts it rejected, whose cards the caller must close (approval.ts).
 */
export function saveVersion(input: { scope: string; name: string; description: string; body: string; createdBy: string }, now = Date.now()): { skill: SkillVersion; first: boolean; replaced: string[] } {
  const name = input.name.trim().toLowerCase();
  if (!NAME_RE.test(name)) throw new SkillError('name must be lowercase letters, digits and dashes, at most 64 characters ("weekly-release-notes")');
  const description = input.description.trim().replace(/\s+/g, ' ');
  if (!description) throw new SkillError('description is required: one line saying when to use the skill');
  if (description.length > MAX_DESCRIPTION) throw new SkillError(`description is at most ${MAX_DESCRIPTION} characters: one line; the detail goes in the body`);
  const body = input.body.trim();
  if (!body) throw new SkillError('body is required: the instructions, in markdown');
  if (body.length > MAX_BODY) throw new SkillError(`body is at most ${MAX_BODY} characters`);
  const prior = versionsOf(input.scope, name);
  const first = prior.length === 0;
  const version = (prior[0]?.version ?? 0) + 1;
  const id = prior[0]?.id ?? `sk-${randomUUID().slice(0, 8)}`;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const d of prior.filter((v) => v.status === 'draft')) {
      db.prepare(`UPDATE taught_skills SET status = 'rejected', approval_request = NULL, updated_at = ? WHERE scope = ? AND name = ? AND version = ?`).run(now, d.scope, d.name, d.version);
    }
    db.prepare(
      `INSERT INTO taught_skills (id, scope, name, version, description, body, status, created_at, updated_at, created_by, approved_by, approved_at, approval_request)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    ).run(id, input.scope, name, version, description, body, first ? 'published' : 'draft', now, now, input.createdBy, first ? 'auto' : null, first ? now : null);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  const replaced = prior.filter((v) => v.status === 'draft' && v.approvalRequest).map((v) => v.approvalRequest!);
  return { skill: oneVersion(input.scope, name, version)!, first, replaced };
}

export function setApprovalRequest(scope: string, name: string, version: number, requestId: string | null, now = Date.now()) {
  db.prepare(`UPDATE taught_skills SET approval_request = ?, updated_at = ? WHERE scope = ? AND name = ? AND version = ?`).run(requestId, now, scope, name, version);
}

/** The draft an approval request is about, if it is still waiting. */
export function draftForRequest(requestId: string): SkillVersion | null {
  return all(`SELECT * FROM taught_skills WHERE approval_request = ? AND status = 'draft'`, requestId)[0] ?? null;
}

/** Publish a draft (the user's yes). Throws unless it is a draft. */
export function approveVersion(scope: string, name: string, version: number, by: string, now = Date.now()): SkillVersion {
  const v = oneVersion(scope, name, version);
  if (!v) throw new SkillError(`no version ${version} of ${name}`);
  if (v.status !== 'draft') throw new SkillError(`${name} v${version} is ${v.status}, not a draft`);
  db.prepare(`UPDATE taught_skills SET status = 'published', approved_by = ?, approved_at = ?, approval_request = NULL, updated_at = ? WHERE scope = ? AND name = ? AND version = ?`).run(by, now, now, scope, name, version);
  return oneVersion(scope, name, version)!;
}

/** The user's no: the draft stays in the history as `rejected`, the live version is untouched. */
export function rejectVersion(scope: string, name: string, version: number, now = Date.now()): SkillVersion {
  const v = oneVersion(scope, name, version);
  if (!v) throw new SkillError(`no version ${version} of ${name}`);
  if (v.status !== 'draft') throw new SkillError(`${name} v${version} is ${v.status}, not a draft`);
  db.prepare(`UPDATE taught_skills SET status = 'rejected', approval_request = NULL, updated_at = ? WHERE scope = ? AND name = ? AND version = ?`).run(now, scope, name, version);
  return oneVersion(scope, name, version)!;
}

/** A skill as the clients list it: the live version, any draft waiting, and how many versions exist. */
export interface SkillSummary {
  id: string;
  scope: string;
  name: string;
  description: string;
  live: number | null;
  draft: number | null;
  versions: number;
  updatedAt: number;
}

/**
 * Every skill a Workspace can see, newest-updated first. A Workspace skill hides the owner's of the same name.
 * Skills with no published version yet are included only when they have a draft (nothing is both: a first version is published).
 */
export function listSkills(workspaceId: string): SkillSummary[] {
  const rows = all(`SELECT * FROM taught_skills WHERE scope IN (?, ?)`, ...readable(workspaceId));
  const byKey = new Map<string, SkillVersion[]>();
  for (const v of rows) byKey.set(`${v.scope}\0${v.name}`, [...(byKey.get(`${v.scope}\0${v.name}`) ?? []), v]);
  const best = new Map<string, SkillSummary>();
  for (const vs of byKey.values()) {
    vs.sort((a, b) => b.version - a.version);
    const live = liveOf(vs);
    const draft = pendingOf(vs);
    const head = live ?? vs[0]!;
    const s: SkillSummary = { id: head.id, scope: head.scope, name: head.name, description: head.description, live: live?.version ?? null, draft: draft?.version ?? null, versions: vs.length, updatedAt: Math.max(...vs.map((v) => v.updatedAt)) };
    const prev = best.get(s.name);
    if (!prev || s.scope !== OWNER) best.set(s.name, s);
  }
  return [...best.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

/** What a Workspace agent has in force: the live published version of each skill it can see (workspace over owner). Never a draft. */
export function liveSkills(workspaceId: string): SkillVersion[] {
  const out: SkillVersion[] = [];
  for (const s of listSkills(workspaceId)) {
    if (s.live === null) continue;
    const v = oneVersion(s.scope, s.name, s.live);
    if (v) out.push(v);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * One skill a Workspace can see, by name: the Workspace's own, else the owner's. `versions` is the whole history,
 * newest first, of that one scope.
 */
export function readSkill(workspaceId: string, name: string): { scope: string; name: string; versions: SkillVersion[] } | null {
  const n = name.trim().toLowerCase();
  for (const scope of [workspaceId, OWNER]) {
    const versions = versionsOf(scope, n);
    if (versions.length) return { scope, name: n, versions };
  }
  return null;
}
