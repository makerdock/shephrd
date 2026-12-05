import fs from 'node:fs';
import path from 'node:path';
import type { InstalledSkill } from '@shephrd/shared';

/** `<dataDir>/skills/skills.json` (0600, written atomically). Unreadable or malformed entries are dropped, never trusted. */

interface File {
  version: 1;
  skills: InstalledSkill[];
}

const STATES = new Set(['pending-review', 'enabled', 'disabled']);

function valid(s: unknown): s is InstalledSkill {
  const o = s as Partial<InstalledSkill> | null;
  return (
    !!o &&
    typeof o.id === 'string' &&
    typeof o.name === 'string' &&
    typeof o.hash === 'string' &&
    typeof o.state === 'string' &&
    STATES.has(o.state) &&
    !!o.source &&
    typeof o.source === 'object' &&
    typeof o.source.ref === 'string' &&
    typeof o.cloud === 'boolean' &&
    Array.isArray(o.flags)
  );
}

export function readRegistry(file: string): InstalledSkill[] {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<File>;
    return Array.isArray(raw.skills) ? raw.skills.filter(valid) : [];
  } catch {
    return [];
  }
}

export function writeRegistry(file: string, skills: InstalledSkill[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  const body: File = { version: 1, skills };
  fs.writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}
