import express from 'express';
import { eveRuntime } from './runtime.ts';
import { MAX_MEMORY_CHARS, MemoryConflict, SCOPE_KEY, readMemory, writeMemory } from './memory-store.ts';

/**
 * `/api/eve/memory/:key`: the eve app's file memory (eve-agent/agent/lib/server-memory.ts). Only the eve
 * process this server started may call it (`X-Shephrd-Eve` is this run's secret), on top of the guard. `:key` is eve's
 * opaque scope key (`memscope1_…`, a digest of the memory namespace and the session's authenticated principal, which
 * channels/eve.ts records), never anything the model sends; it is the whole lookup, so one principal's notes cannot be
 * read or written through another's path. Anything that is not exactly that shape is a 400.
 *
 * There is no DELETE: eve's file memory never deletes a document (removing the last memory writes an empty one), and
 * the digest cannot be mapped back to a Workspace, so nothing here could call it.
 */
export function eveMemoryRouter(allowed: (header: unknown) => boolean = (h) => eveRuntime.checkSecret(h)) {
  const r = express.Router();

  r.use('/eve/memory', (req, res, next) => {
    if (!allowed(req.headers['x-shephrd-eve'])) return void res.status(403).json({ error: 'only the eve process this server runs may use this' });
    next();
  });

  r.param('key', (_req, res, next, v) => (SCOPE_KEY.test(v) ? next() : void res.status(400).json({ error: 'bad memory scope key' })));

  r.get('/eve/memory/:key', (req, res) => {
    const doc = readMemory(req.params.key);
    if (!doc) return void res.status(404).json({ error: 'no memory yet' });
    res.json(doc);
  });

  r.put('/eve/memory/:key', (req, res) => {
    const { content, expectedVersion } = (req.body ?? {}) as { content?: unknown; expectedVersion?: unknown };
    if (typeof content !== 'string') return void res.status(400).json({ error: 'content must be a string' });
    if (content.length > MAX_MEMORY_CHARS) return void res.status(413).json({ error: `content is over ${MAX_MEMORY_CHARS} characters` });
    if (expectedVersion !== null && typeof expectedVersion !== 'string') return void res.status(400).json({ error: 'expectedVersion must be a string or null' });
    try {
      res.json(writeMemory(req.params.key, content, expectedVersion));
    } catch (err) {
      if (err instanceof MemoryConflict) return void res.status(409).json({ error: err.message });
      throw err;
    }
  });

  return r;
}
