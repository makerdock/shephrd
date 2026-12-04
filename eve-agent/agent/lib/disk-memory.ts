import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { MemoryDocumentConflictError, type MemoryDocumentBackend } from 'eve/memory/file';

/**
 * eve's `fileMemory()` document, kept on the local disk (eve ships only in-memory and Vercel Blob backends; this is the
 * "custom backend" its docs describe for a self-hosted server with a persistent disk).
 *
 * One JSON file per memory key under `dir`, named by the key's SHA-256 so a key can never walk out of the directory:
 * `{ key, content, version }`. A write is compare-and-set on `version`, serialized per key inside this process (eve
 * runs one server process), and lands atomically (temp file + rename), mode 0600.
 */
interface Stored {
  key: string;
  content: string;
  version: string;
}

export function diskMemory(dir: string): MemoryDocumentBackend {
  const locks = new Map<string, Promise<unknown>>();
  const fileOf = (key: string) => path.join(dir, `${createHash('sha256').update(key).digest('hex')}.json`);

  async function load(key: string): Promise<Stored | null> {
    try {
      const raw = JSON.parse(await fs.readFile(fileOf(key), 'utf8')) as Partial<Stored>;
      if (typeof raw.content !== 'string' || typeof raw.version !== 'string' || !raw.version) return null;
      return { key, content: raw.content, version: raw.version };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  /** One key's operations run one at a time, so a compare-and-set can't interleave with another in this process. */
  function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = locks.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const settled = next.catch(() => {});
    locks.set(key, settled);
    void settled.then(() => {
      if (locks.get(key) === settled) locks.delete(key);
    });
    return next;
  }

  return {
    async read({ key, signal }) {
      signal.throwIfAborted();
      const s = await load(key);
      return s ? { content: s.content, version: s.version } : null;
    },
    async write({ key, content, expectedVersion, signal }) {
      signal.throwIfAborted();
      return serial(key, async () => {
        const current = await load(key);
        if ((current?.version ?? null) !== expectedVersion) throw new MemoryDocumentConflictError(key);
        const next: Stored = { key, content, version: randomUUID() };
        await fs.mkdir(dir, { recursive: true, mode: 0o700 });
        const file = fileOf(key);
        const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
        await fs.writeFile(tmp, `${JSON.stringify(next)}\n`, { mode: 0o600 });
        await fs.rename(tmp, file);
        return { content: next.content, version: next.version };
      });
    },
  };
}
