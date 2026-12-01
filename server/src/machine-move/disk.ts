import fs from 'node:fs';
import path from 'node:path';
import type { MigrationEstimate, MigrationStep, MigrationStorage } from '@shephrd/shared';

/** Free space, and what a project needs of it. Everything but the blobs is an estimate. */

const GiB = 1024 ** 3;

async function storageOf(dir: string): Promise<MigrationStorage> {
  // The folder may not exist yet: its nearest parent is on the same volume.
  let at = path.resolve(dir);
  while (!fs.existsSync(at) && path.dirname(at) !== at) at = path.dirname(at);
  const s = await fs.promises.statfs(at);
  return { path: dir, freeBytes: s.bavail * s.bsize, totalBytes: s.blocks * s.bsize };
}

/** The tighter of the volumes these folders are on. */
export async function readStorage(dirs: string[]): Promise<MigrationStorage> {
  const all = await Promise.all(dirs.map(storageOf));
  return all.reduce((a, b) => (b.freeBytes < a.freeBytes ? b : a));
}

export function estimateOf(m: { usage: number; blobs: number; manifest: number; objects: number; worktrees: number }): MigrationEstimate {
  const parts = { blobBytes: m.blobs, stagingBytes: m.manifest + m.blobs, cloneBytes: m.objects, worktreeBytes: m.worktrees };
  const sum = parts.blobBytes + parts.stagingBytes + parts.cloneBytes + parts.worktreeBytes;
  const headroomBytes = Math.max(GiB, Math.ceil(sum * 0.1));
  return { sourceUsageBytes: m.usage, ...parts, headroomBytes, requiredBytes: sum + headroomBytes };
}

/** What must still be free before `step`. The steps already done have their bytes on disk. */
export function neededFor(step: MigrationStep, e: MigrationEstimate, stored = 0): number {
  switch (step) {
    case 'preflight':
      return Math.max(0, e.requiredBytes - stored);
    case 'transfer':
      return Math.max(0, e.requiredBytes - stored);
    case 'clone':
      return e.cloneBytes + e.worktreeBytes + e.blobBytes + e.headroomBytes;
    case 'restore':
      return e.worktreeBytes + e.blobBytes + e.headroomBytes;
    case 'import':
      return e.blobBytes + e.headroomBytes;
    default:
      return 0;
  }
}

export const gb = (bytes: number) => `${(bytes / GiB).toFixed(1)} GB`;
