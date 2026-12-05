import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import type { QueueRecord } from './slots.ts';

/** `<dataDir>/local-queue.json`: the launches waiting for a local slot, kept across a restart. */
export function queueStore(file = path.join(config.dataDir, 'local-queue.json')) {
  return {
    read(): QueueRecord[] {
      try {
        const j = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
        return Array.isArray(j) ? j.filter((r): r is QueueRecord => !!r && typeof r.id === 'string' && typeof r.kind === 'string') : [];
      } catch {
        return [];
      }
    },
    write(recs: QueueRecord[]): void {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(`${file}.tmp`, JSON.stringify(recs));
        fs.renameSync(`${file}.tmp`, file);
      } catch (err) {
        console.error('[slots] could not save the queue:', (err as Error).message);
      }
    },
  };
}

/** `<dataDir>/local-agents.json`: the user's "Local agents at once" (`{limit}`), absent for the default. */
export function limitStore(file = path.join(config.dataDir, 'local-agents.json')) {
  return {
    read(): number | null {
      try {
        const n = (JSON.parse(fs.readFileSync(file, 'utf8')) as { limit?: unknown }).limit;
        return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 64 ? n : null;
      } catch {
        return null;
      }
    },
    write(limit: number | null): void {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(`${file}.tmp`, JSON.stringify({ limit }));
      fs.renameSync(`${file}.tmp`, file);
    },
  };
}
