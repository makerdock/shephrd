import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { DataSourceKind } from '@shephrd/shared';
import type { SourceAdapter } from './types.ts';

/**
 * The adapter registry: every `adapters/*.ts` file that exports `adapter` (a `SourceAdapter`) is loaded by directory
 * listing, not by a hand-edited list, so each later ticket adds exactly one file. `types.ts`, this file, `*.test.ts` and
 * `fixtures/` are skipped.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const SKIP = new Set(['types.ts', 'registry.ts']);

export type AdapterRegistry = Map<DataSourceKind, SourceAdapter>;

export async function loadAdapters(dir: string = here): Promise<AdapterRegistry> {
  const out: AdapterRegistry = new Map();
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.endsWith('.d.ts') && !SKIP.has(f))
    .sort();
  for (const f of files) {
    try {
      const mod = (await import(pathToFileURL(path.join(dir, f)).href)) as { adapter?: SourceAdapter };
      if (mod.adapter && typeof mod.adapter.scan === 'function') out.set(mod.adapter.kind, mod.adapter);
    } catch (err) {
      console.error(`[prodwatch] adapter ${f} failed to load:`, (err as Error).message);
    }
  }
  return out;
}
