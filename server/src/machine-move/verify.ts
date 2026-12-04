import fs from 'node:fs';
import path from 'node:path';
import type { MigrationManifest, MigrationTable } from '@shephrd/shared';
import { derivedId } from './ids.ts';
import { sha256File } from './git-capture.ts';
import { verifyGit, type RestoreJournal } from './git-restore.ts';
import { handoffStored, importOf, mappedIds, mover, rowExists, type Places } from './records.ts';

/** The one check that decides whether a project has arrived: used by the `verify` step and by the agent fallback. */

export interface VerifyContext {
  manifest: MigrationManifest;
  manifestSha256: string;
  workspaceId: string;
  root: string;
  places: Places;
  journal: RestoreJournal;
  /** A folder of the job's own for temporary files. */
  work: string;
  artifactsDir: (workspaceId: string) => string;
  uploadsDir: (workspaceId: string) => string;
}

export interface Verified {
  /** In words; empty when everything is here. */
  missing: string[];
  counts: Partial<Record<MigrationTable, number>>;
  blobs: number;
  heads: Record<string, string>;
}

/** Where a manifest's file goes here; null for the git bundle, which is only read. */
export function blobPath(m: MigrationManifest, blob: MigrationManifest['blobs'][number], workspaceId: string, dirs: Pick<VerifyContext, 'artifactsDir' | 'uploadsDir'>): { base: string; rel: string } | null {
  if (blob.kind === 'git-bundle') return null;
  if (blob.kind === 'upload') return { base: dirs.uploadsDir(workspaceId), rel: blob.path };
  const [id, ...rest] = blob.path.split('/');
  // The artifact's folder has the id its row got.
  return { base: dirs.artifactsDir(workspaceId), rel: [m.ids.artifacts.includes(id!) ? derivedId(m.exportId, id!, workspaceId) : id!, ...rest].join('/') };
}

export async function verify(c: VerifyContext): Promise<Verified> {
  const { manifest: m, workspaceId } = c;
  const missing: string[] = [];
  const counts: Verified['counts'] = {};
  const imported = importOf(m.exportId);
  if (!imported || imported.manifest !== c.manifestSha256 || imported.workspaceId !== workspaceId) missing.push('the records');
  else {
    for (const { table, rows } of m.records) {
      const n = (imported.result.inserted[table] ?? 0) + (table === 'memory' ? imported.result.memoriesKept : 0);
      counts[table] = n;
      if (n !== rows.length) missing.push(`${table}: ${n} of ${rows.length}`);
    }
    // The Workspace may hold rows of its own, so every row is looked up rather than counted.
    const gone = new Map<string, number>();
    for (const { table, where } of mappedIds(m, { workspaceId, places: c.places })) if (!rowExists(table, where)) gone.set(table, (gone.get(table) ?? 0) + 1);
    for (const [table, n] of gone) missing.push(`${n} of ${table}`);
    const move = mover(m, { workspaceId, places: c.places });
    const lost = m.handoffs.filter((h) => !handoffStored(move(h.closedSessionId))).length;
    if (lost) missing.push(`${lost} of the handoffs`);
  }

  let blobs = 0;
  for (const b of m.blobs) {
    const at = blobPath(m, b, workspaceId, c);
    if (!at) blobs++;
    else {
      const file = path.join(at.base, at.rel);
      const st = fs.lstatSync(file, { throwIfNoEntry: false });
      if (st?.isFile() && st.size === b.bytes && (await sha256File(file)) === b.sha256) blobs++;
      else missing.push(`the file ${b.path}`);
    }
  }
  const git = await verifyGit({ root: c.root, git: m.git, journal: c.journal, work: c.work });
  return { missing: [...missing, ...git.missing], counts, blobs, heads: git.heads };
}
