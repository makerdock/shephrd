/**
 * This Shephrd instance's id: generated once, kept in `<dataDir>/cloud/instance-id`. Every box it makes is labelled
 * with it (`INSTANCE_META`), and every sweep only deletes boxes carrying it, so a second instance on the same machine
 * (same HOME, same Instabox login, its own herdr) never reaps the first one's boxes.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export function instanceId(dataDir: string): string {
  const file = path.join(dataDir, 'cloud', 'instance-id');
  try {
    const id = readFileSync(file, 'utf8').trim();
    if (/^[a-z0-9-]{8,64}$/.test(id)) return id;
  } catch {
    // not made yet
  }
  const id = randomUUID();
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${id}\n`);
  return id;
}
