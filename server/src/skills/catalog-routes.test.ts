import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import { createCatalog } from './catalog.ts';
import { catalogRouter } from './catalog-routes.ts';
import { UpdateError, type Updates } from './updates.ts';

const updates = {
  check: async (id: string) => {
    if (id === 'x') throw new UpdateError(404, 'unknown skill');
    return { id };
  },
  reviewWithDiff: async (id: string, to: string) => ({ id, to }),
  applyUpdate: async () => {
    throw new UpdateError(409, 'reviewedHash does not match the content at toRef');
  },
} as unknown as Updates;

test('routes: catalog, error mapping, review passes through without ?to=', async () => {
  const catalog = createCatalog({ fetch: (async () => new Response('x', { status: 500 })) as unknown as typeof fetch });
  const app = express();
  app.use(express.json());
  app.use('/api', catalogRouter(catalog, updates));
  app.get('/api/skills/:id/review', (_req, res) => res.json({ from: 'T2' }));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
  try {
    const search = await (await fetch(`${base}/skills/catalog?q=react`)).json();
    assert.deepEqual(search, { skills: [], count: 0, error: 'unreachable' });
    assert.equal((await fetch(`${base}/skills/catalog/a/b/c`)).status, 502);
    assert.equal((await fetch(`${base}/skills/catalog/../b/c`)).status, 404);
    assert.equal((await fetch(`${base}/skills/x/update/check`, { method: 'POST' })).status, 404);
    assert.deepEqual(await (await fetch(`${base}/skills/s/review`)).json(), { from: 'T2' });
    assert.deepEqual(await (await fetch(`${base}/skills/s/review?to=abc`)).json(), { id: 's', to: 'abc' });
    const upd = await fetch(`${base}/skills/s/update`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(upd.status, 409);
  } finally {
    server.close();
  }
});
