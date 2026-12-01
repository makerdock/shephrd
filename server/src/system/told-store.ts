import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import type { GuardTold } from './load-guard.ts';

/** `<dataDir>/load-guard-told.json`: which agents the load guard told to slow down, kept across a restart. */
export function toldStore(file = path.join(config.dataDir, 'load-guard-told.json')) {
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  return {
    read(): GuardTold | null {
      try {
        const j = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<GuardTold>;
        return { paused: list(j.paused), redirected: list(j.redirected), manual: j.manual === true };
      } catch {
        return null; // none yet, or torn
      }
    },
    write(told: GuardTold): void {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(`${file}.tmp`, JSON.stringify(told));
        fs.renameSync(`${file}.tmp`, file);
      } catch (err) {
        console.error('[load] could not save who was told:', (err as Error).message);
      }
    },
  };
}
