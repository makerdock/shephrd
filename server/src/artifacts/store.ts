import crypto from 'node:crypto';
import type { Artifact, ArtifactAction, ArtifactEvent, ArtifactKind, ArtifactSource, ArtifactStatus } from '@shephrd/shared';
import { db, parseJson } from '../store/db.ts';

/**
 * The plan-artifact registry (`artifacts` table): one row per document a Session wrote while planning, keyed by
 * Workspace + branch + path so a re-publish or a new commit updates the same artifact. The row keeps the registry
 * fields as JSON, plus `snapshot`: the last text Shephrd read, the fallback when the branch is gone.
 *
 * Every lookup takes the Workspace: an artifact of another Workspace is "not found", never an error that leaks it.
 * The status rules (`nextStatus`, `applyAction`, `applyVersion`) are pure, for tests.
 */

db.exec(`
  CREATE TABLE IF NOT EXISTS artifacts (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    key TEXT NOT NULL,
    status TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    content_hash TEXT,
    snapshot TEXT,
    json TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS artifacts_key ON artifacts (workspace_id, key);
  CREATE INDEX IF NOT EXISTS artifacts_ws ON artifacts (workspace_id, updated_at);
`);

export class ArtifactError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const ARTIFACT_KINDS: readonly ArtifactKind[] = ['plan', 'prd', 'design-note', 'brief'];
export const ARTIFACT_STATUSES: readonly ArtifactStatus[] = ['draft', 'awaiting-approval', 'approved', 'changes-requested', 'rejected', 'superseded'];
export const ARTIFACT_ACTIONS: readonly ArtifactAction[] = ['approve', 'request-changes', 'reject', 'supersede', 'reopen', 'submit', 'archive', 'unarchive'];
/** The snapshot is a fallback copy, not an archive: big files keep only their head. */
export const SNAPSHOT_LIMIT = 512 * 1024;

const OPEN: readonly ArtifactStatus[] = ['draft', 'awaiting-approval', 'changes-requested'];

/**
 * The status an action moves an artifact to, or an error saying why it can't. Archive/unarchive keep the status.
 * - approve: an open one, or an approved one again (no-op)        - request-changes / reject: open or approved
 * - submit (the agent says it's ready): draft or changes-requested - supersede: anything not already superseded
 * - reopen: rejected or superseded → draft
 */
export function nextStatus(status: ArtifactStatus, action: ArtifactAction): ArtifactStatus {
  const refuse = (): never => {
    throw new ArtifactError(409, `can't ${action} an artifact that is ${status}`);
  };
  switch (action) {
    case 'approve':
      return OPEN.includes(status) || status === 'approved' ? 'approved' : refuse();
    case 'request-changes':
      return OPEN.includes(status) || status === 'approved' ? 'changes-requested' : refuse();
    case 'reject':
      return OPEN.includes(status) || status === 'approved' ? 'rejected' : refuse();
    case 'submit':
      return status === 'draft' || status === 'changes-requested' || status === 'awaiting-approval' ? 'awaiting-approval' : refuse();
    case 'supersede':
      return status !== 'superseded' ? 'superseded' : refuse();
    case 'reopen':
      return status === 'rejected' || status === 'superseded' ? 'draft' : refuse();
    case 'archive':
    case 'unarchive':
      return status;
  }
}

/** A review action applied to an artifact (pure). `request-changes` needs a comment: it is what the Session acts on. */
export function applyAction(
  a: Artifact,
  action: ArtifactAction,
  opts: { by: ArtifactEvent['by']; comment?: string | null; supersededBy?: string | null; now?: number },
): Artifact {
  const now = opts.now ?? Date.now();
  const comment = opts.comment?.trim() || null;
  if (action === 'request-changes' && !comment) throw new ArtifactError(400, 'say what should change (comment)');
  const status = nextStatus(a.status, action);
  const next: Artifact = { ...a, status, updatedAt: now, history: [...a.history, { at: now, action, by: opts.by, status, comment, commit: a.commit }] };
  if (action === 'archive') next.archivedAt = a.archivedAt ?? now;
  if (action === 'unarchive') next.archivedAt = null;
  if (action === 'supersede') next.supersededBy = opts.supersededBy ?? null;
  if (action === 'reopen') next.supersededBy = null;
  return next;
}

export interface Version {
  title: string;
  kind: ArtifactKind;
  summary: string | null;
  branch: string | null;
  commit: string | null;
  contentHash: string;
  /** The publisher asked for review (`submit`). */
  ready?: boolean;
}

/**
 * A new version of an existing artifact (a re-publish, or new content detected), pure. New content of an `approved`
 * artifact puts it back to `awaiting-approval`: the approval was of the old text. `rejected` and `superseded` stay put
 * (reopen them explicitly). `ready` submits a draft or changes-requested one for approval.
 */
export function applyVersion(
  a: Artifact,
  prevHash: string | null,
  v: Version,
  opts: { by: ArtifactEvent['by']; source: ArtifactSource; now?: number },
): { artifact: Artifact; changed: boolean } {
  const now = opts.now ?? Date.now();
  const changed = prevHash !== v.contentHash;
  let status = a.status;
  if (changed && status === 'approved') status = 'awaiting-approval';
  if (v.ready && (status === 'draft' || status === 'changes-requested')) status = 'awaiting-approval';
  // A detected change keeps what the agent published (title, kind, summary); only the text and commit move.
  const fields = opts.source === 'published' ? { title: v.title, kind: v.kind, summary: v.summary ?? a.summary } : {};
  const statusChanged = status !== a.status;
  if (!changed && !statusChanged && opts.source === 'detected' && v.commit === a.commit) return { artifact: a, changed: false };
  const event: ArtifactEvent = { at: now, action: changed ? 'updated' : statusChanged ? 'submit' : 'updated', by: opts.by, status, commit: v.commit };
  const keepHistory = changed || statusChanged || opts.source === 'published';
  return {
    artifact: {
      ...a,
      ...fields,
      status,
      branch: v.branch ?? a.branch,
      commit: v.commit,
      updatedAt: now,
      history: keepHistory ? [...a.history, event] : a.history,
    },
    changed,
  };
}

/** A brand-new artifact (pure). */
export function newArtifact(
  init: { workspaceId: string; orchestratorId: string | null; ownerName: string | null; requestId: string | null; path: string; source: ArtifactSource } & Version,
  opts: { by: ArtifactEvent['by']; now?: number; id?: string },
): Artifact {
  const now = opts.now ?? Date.now();
  const status: ArtifactStatus = init.ready ? 'awaiting-approval' : 'draft';
  return {
    id: opts.id ?? `art-${crypto.randomBytes(4).toString('hex')}`,
    workspaceId: init.workspaceId,
    orchestratorId: init.orchestratorId,
    ownerName: init.ownerName,
    requestId: init.requestId,
    title: init.title,
    kind: init.kind,
    status,
    source: init.source,
    summary: init.summary,
    branch: init.branch,
    path: init.path,
    commit: init.commit,
    supersededBy: null,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
    history: [{ at: now, action: init.source === 'detected' ? 'detected' : 'published', by: opts.by, status, commit: init.commit }],
  };
}

export const artifactKey = (branch: string | null, path: string) => `${branch ?? ''}\u0000${path}`;

// ---- SQLite ---------------------------------------------------------------------------------

type Row = { json: string; content_hash: string | null; snapshot: string | null };
const byId = db.prepare(`SELECT json, content_hash, snapshot FROM artifacts WHERE id = ? AND workspace_id = ?`);
const byKey = db.prepare(`SELECT json, content_hash, snapshot FROM artifacts WHERE workspace_id = ? AND key = ?`);
const inWorkspace = db.prepare(`SELECT json FROM artifacts WHERE workspace_id = ? ORDER BY updated_at DESC`);
const upsert = db.prepare(`
  INSERT INTO artifacts (id, workspace_id, key, status, updated_at, content_hash, snapshot, json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at,
    content_hash = COALESCE(excluded.content_hash, artifacts.content_hash), snapshot = COALESCE(excluded.snapshot, artifacts.snapshot), json = excluded.json
`);
const ownerOf = db.prepare(`SELECT workspace_id FROM artifacts WHERE id = ?`);

export function getArtifact(workspaceId: string, id: string): Artifact | null {
  const row = byId.get(id, workspaceId) as Row | undefined;
  return row ? parseJson<Artifact>(row.json) : null;
}

/** The Workspace an artifact belongs to (for app routes that only have its id). */
export function artifactWorkspace(id: string): string | null {
  return ((ownerOf.get(id) as { workspace_id: string } | undefined)?.workspace_id) ?? null;
}

export function getSnapshot(workspaceId: string, id: string): { text: string | null; hash: string | null } {
  const row = byId.get(id, workspaceId) as Row | undefined;
  return { text: row?.snapshot ?? null, hash: row?.content_hash ?? null };
}

export function findByKey(workspaceId: string, branch: string | null, path: string): { artifact: Artifact; hash: string | null } | null {
  const row = byKey.get(workspaceId, artifactKey(branch, path)) as Row | undefined;
  return row ? { artifact: parseJson<Artifact>(row.json), hash: row.content_hash } : null;
}

export function saveArtifact(a: Artifact, content?: { hash: string; text: string }) {
  upsert.run(a.id, a.workspaceId, artifactKey(a.branch, a.path), a.status, a.updatedAt, content?.hash ?? null, content ? content.text.slice(0, SNAPSHOT_LIMIT) : null, JSON.stringify(a));
}

export interface ArtifactFilter {
  status?: ArtifactStatus[];
  orchestratorId?: string;
  kind?: ArtifactKind;
  /** Include archived ones (default: only unarchived). `only` lists archived ones alone. */
  archived?: boolean | 'only';
}

export function listArtifacts(workspaceId: string, f: ArtifactFilter = {}): Artifact[] {
  return (inWorkspace.all(workspaceId) as { json: string }[])
    .map((r) => parseJson<Artifact>(r.json))
    .filter((a) => (f.archived === 'only' ? a.archivedAt != null : f.archived ? true : a.archivedAt == null))
    .filter((a) => !f.status?.length || f.status.includes(a.status))
    .filter((a) => !f.orchestratorId || a.orchestratorId === f.orchestratorId)
    .filter((a) => !f.kind || a.kind === f.kind);
}

/** Parses `?status=a,b&orchestrator=&kind=&archived=1|only` (unknown values are ignored, never an error). */
export function readFilter(q: Record<string, unknown>): ArtifactFilter {
  const status = String(q.status ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s): s is ArtifactStatus => (ARTIFACT_STATUSES as readonly string[]).includes(s));
  const kind = typeof q.kind === 'string' && (ARTIFACT_KINDS as readonly string[]).includes(q.kind) ? (q.kind as ArtifactKind) : undefined;
  const archived = q.archived === 'only' ? 'only' : q.archived === '1' || q.archived === 'true' ? true : false;
  return { status, kind, archived, orchestratorId: typeof q.orchestrator === 'string' && q.orchestrator ? q.orchestrator : undefined };
}

export const hashText = (text: string) => crypto.createHash('sha256').update(text).digest('hex');

/** The title from a markdown document: its first `# ` heading, else the file name. */
export function titleOf(markdown: string, path: string): string {
  const h = /^#\s+(.+?)\s*#*\s*$/m.exec(markdown);
  if (h) return h[1]!.trim().slice(0, 140);
  const base = path.split('/').pop() ?? path;
  return base.replace(/\.md$/i, '').replace(/[-_]+/g, ' ');
}

/** The first prose paragraph (not a heading, list, table, quote or code), one line, ≤ 200 chars. */
export function summaryOf(markdown: string): string | null {
  let fenced = false;
  for (const raw of markdown.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('```')) {
      fenced = !fenced;
      continue;
    }
    if (fenced || !line || /^(#|[-*+]\s|\d+\.\s|\||>|<|---|===)/.test(line)) continue;
    const plain = line.replace(/[*_`]/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
    return plain.length > 200 ? `${plain.slice(0, 199)}…` : plain;
  }
  return null;
}
