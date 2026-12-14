import type { MemoryKind } from '@shephrd/shared';
import express from 'express';
import { deleteMemory, listMemories, MergedMemoryError, readCursor } from './browse.ts';
import { IMPORTANCE } from './memory.ts';

/**
 * `/api/memory` (docs/API.md "Memory list"): what Shephrd learned, listed and deleted from Settings → Memory. Inside
 * `apiRouter`, so behind the guard; not on `LAN_ALLOWLIST`, so a phone gets 404 and a full-scope device has it.
 */
export function memoryRouter() {
  const r = express.Router();
  const text = (v: unknown) => (typeof v === 'string' ? v : undefined);

  r.get('/memory', (req, res) => {
    const kind = text(req.query.kind) || undefined;
    if (kind && !Object.hasOwn(IMPORTANCE, kind)) return void res.status(400).json({ error: 'unknown memory kind' });
    const before = text(req.query.before) || undefined;
    if (before && !readCursor(before)) return void res.status(400).json({ error: 'bad before cursor' });
    res.json(
      listMemories({
        workspaceId: text(req.query.workspaceId),
        kind: kind as MemoryKind | undefined,
        q: text(req.query.q)?.slice(0, 500),
        limit: Number(req.query.limit ?? 50),
        before,
        stale: req.query.stale === '1',
      }),
    );
  });

  r.delete('/memory/:id', (req, res) => {
    const id = /^\d{1,15}$/.test(req.params.id) ? Number(req.params.id) : null;
    try {
      const out = id === null ? null : deleteMemory(id);
      if (!out) return void res.status(404).json({ error: 'no memory with this id' });
      res.json(out);
    } catch (err) {
      if (err instanceof MergedMemoryError) return void res.status(409).json({ error: err.message });
      throw err;
    }
  });

  return r;
}
