import express from 'express';
import { eveRuntime } from './runtime.ts';
import { MAX_MEMORY_CHARS, MemoryConflict, SLOT_ID, WORKSPACE_ID, deleteMemory, readMemory, writeMemory } from './memory-store.ts';

/**
 * `/api/eve/memory/:workspace/:slot`: the eve app's file memory (eve-agent/agent/lib/server-memory.ts). Only the eve
 * process this server started may call it (`X-Shephrd-Eve` is this run's secret), on top of the guard. The Workspace is
 * the one eve recorded as the session's principal (channels/eve.ts), never anything the model sends; it is part of every
 * lookup, so one Workspace's notes cannot be read or written through another's path.
 */
export function eveMemoryRouter(allowed: (header: unknown) => boolean = (h) => eveRuntime.checkSecret(h)) {
  const r = express.Router();

  r.use('/eve/memory', (req, res, next) => {
    if (!allowed(req.headers['x-shephrd-eve'])) return void res.status(403).json({ error: 'only the eve process this server runs may use this' });
    next();
  });

  r.param('workspace', (_req, res, next, v) => (WORKSPACE_ID.test(v) ? next() : void res.status(400).json({ error: 'bad workspace id' })));
  r.param('slot', (_req, res, next, v) => (SLOT_ID.test(v) ? next() : void res.status(400).json({ error: 'bad slot' })));

  r.get('/eve/memory/:workspace/:slot', (req, res) => {
    const doc = readMemory(req.params.workspace, req.params.slot);
    if (!doc) return void res.status(404).json({ error: 'no memory yet' });
    res.json(doc);
  });

  r.put('/eve/memory/:workspace/:slot', (req, res) => {
    const { content, expectedVersion } = (req.body ?? {}) as { content?: unknown; expectedVersion?: unknown };
    if (typeof content !== 'string') return void res.status(400).json({ error: 'content must be a string' });
    if (content.length > MAX_MEMORY_CHARS) return void res.status(413).json({ error: `content is over ${MAX_MEMORY_CHARS} characters` });
    if (expectedVersion !== null && typeof expectedVersion !== 'string') return void res.status(400).json({ error: 'expectedVersion must be a string or null' });
    try {
      res.json(writeMemory(req.params.workspace, req.params.slot, content, expectedVersion));
    } catch (err) {
      if (err instanceof MemoryConflict) return void res.status(409).json({ error: err.message });
      throw err;
    }
  });

  r.delete('/eve/memory/:workspace/:slot', (req, res) => {
    res.json({ ok: true, deleted: deleteMemory(req.params.workspace, req.params.slot) });
  });

  return r;
}
