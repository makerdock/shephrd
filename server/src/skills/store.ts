import fs from 'node:fs';
import path from 'node:path';
import { computedHash } from './hash.ts';

/** The content store: `<store>/<computedHash>/`, written once, never edited. */

const HASH_RE = /^[0-9a-f]{64}$/;

export function storeDir(store: string, hash: string): string {
  if (!HASH_RE.test(hash)) throw new Error('bad hash');
  return path.join(store, hash);
}

/** Move `src` into the store under `hash` (a copy already there wins and `src` is removed). Returns the store folder. */
export function putStore(store: string, hash: string, src: string): string {
  const dest = storeDir(store, hash);
  fs.mkdirSync(store, { recursive: true });
  if (fs.existsSync(dest)) {
    fs.rmSync(src, { recursive: true, force: true });
    return dest;
  }
  try {
    fs.renameSync(src, dest);
  } catch (err) {
    // /tmp may be another filesystem.
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    const tmp = `${dest}.${process.pid}.tmp`;
    fs.cpSync(src, tmp, { recursive: true, verbatimSymlinks: true });
    fs.renameSync(tmp, dest);
    fs.rmSync(src, { recursive: true, force: true });
  }
  return dest;
}

/** The stored folder still hashes to its own name. */
export function verifyStore(store: string, hash: string): boolean {
  try {
    const dir = storeDir(store, hash);
    return fs.lstatSync(dir).isDirectory() && computedHash(dir) === hash;
  } catch {
    return false;
  }
}

/** Remove every store folder not in `keep`. */
export function gcStore(store: string, keep: Set<string>): void {
  let names: string[];
  try {
    names = fs.readdirSync(store);
  } catch {
    return;
  }
  for (const n of names) if (HASH_RE.test(n) && !keep.has(n)) fs.rmSync(path.join(store, n), { recursive: true, force: true });
}
