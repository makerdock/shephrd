import { createHash } from 'node:crypto';
import type { MigrationManifest, MigrationTable } from '@shephrd/shared';
import { repoIdentity } from './identity.ts';

/** The manifest's shape, checked by hand before anything is written: it comes from another machine. */

export const FORMAT = 'shephrd-migration';
export const VERSION = 1;
export const LIMITS = { manifestBytes: 64 * 1024 * 1024, rowsPerTable: 200_000, blobs: 20_000, blobBytes: 4 * 1024 * 1024 * 1024, text: 2 * 1024 * 1024 };

/** The columns each table may carry. Anything else in a row is refused, so a manifest can't name a column. */
export const COLUMNS: Record<MigrationTable, readonly string[]> = {
  requests: ['id', 'workspace_id', 'updated_at', 'json'],
  plans: ['orchestrator_id', 'workspace_id', 'json', 'updated_at'],
  list_items: ['orchestrator_id', 'workspace_id', 'completed_at', 'archived_at'],
  closed_sessions: ['id', 'workspace_id', 'closed_at', 'reopened_at', 'reopened_as', 'json'],
  memory: ['local', 'text', 'kind', 'ref', 'ts', 'importance', 'status', 'hits', 'last_hit', 'merged_into'],
  artifacts: ['id', 'workspace_id', 'orchestrator_id', 'updated_at', 'json'],
  artifact_actions: ['id', 'version', 'json'],
  reminders: ['id', 'workspace_id', 'status', 'next_at', 'json'],
  meetings: ['id', 'workspace_id', 'starts_at', 'json'],
  alignments: ['id', 'orchestrator_id', 'started_at', 'json'],
  feed: ['namespace_id', 'kind', 'pane_id', 'author', 'role', 'text', 'detail', 'ts', 'orchestrator_id', 'origin'],
  feedback_reports: ['id', 'workspace_id', 'orchestrator_id', 'pane_id', 'reporter', 'category', 'title', 'details', 'status', 'triage_note', 'triaged_at', 'session_id', 'at'],
  attention_dismissed: ['id', 'fingerprint', 'at'],
  attention_snoozed: ['id', 'workspace_id', 'orchestrator_id', 'until', 'at', 'key'],
  attention_cleared: ['id', 'workspace_id', 'json', 'at'],
  attention_settled: ['id', 'workspace_id', 'json', 'at'],
  attention_done: ['id', 'workspace_id', 'json', 'at'],
};

export class ManifestError extends Error {
  status = 422;
}

function bad(why: string): never {
  throw new ManifestError(`This export can't be used: ${why}.`);
}

/** JSON with sorted keys, so one manifest has one hash on every machine. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => canonical(v === undefined ? null : v)).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export const manifestHash = (m: MigrationManifest) => createHash('sha256').update(canonical(m)).digest('hex');

/** A blob's relative path: plain segments only, so it can't leave the folder it is written under. */
export function safeRelative(p: unknown): p is string {
  return typeof p === 'string' && p.length > 0 && p.length <= 512 && !p.includes('\\') && !/[\x00-\x1f\x7f]/.test(p) &&
    p.split('/').every((s) => s !== '' && s !== '.' && s !== '..' && !s.startsWith('.git'));
}

const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown, max = 400): v is string => typeof v === 'string' && v.length <= max;
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => text(s, 200));

export function readManifest(input: unknown): MigrationManifest {
  if (!obj(input)) return bad('it is not an object');
  if (input.format !== FORMAT) bad('it is not a Shephrd migration');
  if (input.version !== VERSION) bad(`it is version ${String(input.version)} and this server reads version ${VERSION}; update Shephrd on both machines`);
  const m = input as unknown as MigrationManifest;
  if (!text(m.exportId) || !/^[0-9a-f]{32}$/.test(m.exportId)) bad('its id is malformed');
  if (!Number.isFinite(m.createdAt) || !obj(m.source) || !text(m.source.serverId) || !text(m.source.name)) bad('its source is malformed');
  if (!obj(m.repo) || repoIdentity(`https://${m.repo.key}`)?.key !== m.repo.key || m.repo.key !== `github.com/${m.repo.owner}/${m.repo.repo}`) bad('its repository is malformed');
  if (!obj(m.workspace) || !/^[\w-]{1,64}$/.test(String(m.workspace.id)) || !text(m.workspace.name) || typeof m.workspace.archived !== 'boolean') bad('its Workspace is malformed');
  if (!obj(m.ids) || !(['orchestrators', 'requests', 'closedSessions', 'artifacts', 'other'] as const).every((k) => strings(m.ids[k]))) bad('its ids are malformed');
  if (m.playbookOverride !== null && !text(m.playbookOverride, LIMITS.text)) bad('its playbook is malformed');
  if (!Array.isArray(m.records) || !Array.isArray(m.blobs) || !Array.isArray(m.exclusions)) bad('a list is missing');
  const seen = new Set<string>();
  for (const r of m.records) {
    if (!obj(r) || !Object.hasOwn(COLUMNS, r.table) || seen.has(r.table) || !Array.isArray(r.rows)) bad('it names an unknown or repeated table');
    seen.add(r.table);
    if (r.rows.length > LIMITS.rowsPerTable) bad(`${r.table} has too many rows`);
    const cols = new Set(COLUMNS[r.table]);
    for (const row of r.rows) {
      if (!obj(row)) bad(`${r.table} has a malformed row`);
      for (const [k, v] of Object.entries(row)) {
        if (!cols.has(k)) bad(`${r.table} has an unknown column`);
        if (v !== null && !(typeof v === 'number' && Number.isFinite(v)) && !text(v, LIMITS.text)) bad(`${r.table}.${k} is malformed`);
      }
      if (cols.has('json')) {
        let doc: unknown;
        try {
          doc = JSON.parse(String(row.json));
        } catch {
          bad(`${r.table}.json is not JSON`);
        }
        if (!obj(doc)) bad(`${r.table}.json is not an object`);
      }
    }
  }
  if (m.blobs.length > LIMITS.blobs) bad('it has too many files');
  const paths = new Set<string>();
  for (const b of m.blobs) {
    if (!obj(b) || !/^[0-9a-f]{64}$/.test(String(b.sha256)) || !Number.isSafeInteger(b.bytes) || b.bytes < 0 || b.bytes > LIMITS.blobBytes || !['artifact', 'upload', 'git-bundle'].includes(b.kind) || !safeRelative(b.path)) bad('a file entry is malformed');
    // One path twice would let a later file replace a checked one; macOS volumes ignore case and normalisation.
    const key = `${b.kind}:${b.path.normalize('NFC').toLowerCase()}`;
    if (paths.has(key)) bad('two files share a path');
    paths.add(key);
  }
  return m;
}
