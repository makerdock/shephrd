import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';

/** The eve file memory in shephrd.db (memory-store.ts) and its routes (memory-routes.ts): round trip, compare-and-set, auth, isolation. */
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-evemem-')));
process.env.SHEPHRD_DATA_DIR = path.join(tmp, 'data');
const store = await import('./memory-store.ts');
const { eveMemoryRouter } = await import('./memory-routes.ts');

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('eve memory store', () => {
  it('creates, replaces on the right version, refuses stale and duplicate creates', () => {
    assert.equal(store.readMemory('s1', 'a'), null);
    const v1 = store.writeMemory('s1', 'a', 'one', null);
    assert.equal(v1.content, 'one');
    assert.throws(() => store.writeMemory('s1', 'a', 'x', null), store.MemoryConflict);
    const v2 = store.writeMemory('s1', 'a', 'two', v1.version);
    assert.notEqual(v1.version, v2.version);
    assert.throws(() => store.writeMemory('s1', 'a', 'y', v1.version), store.MemoryConflict);
    assert.throws(() => store.writeMemory('s1', 'nope', 'y', 'v'), store.MemoryConflict);
    assert.deepEqual(store.readMemory('s1', 'a'), v2);
  });

  it('delete removes it, once', () => {
    store.writeMemory('s2', 'a', 'x', null);
    assert.equal(store.deleteMemory('s2', 'a'), true);
    assert.equal(store.deleteMemory('s2', 'a'), false);
    assert.equal(store.readMemory('s2', 'a'), null);
  });
});

describe('eve memory routes', () => {
  const SECRET = 'eve-secret';
  let server: http.Server;
  let base = '';
  before(async () => {
    const app = express();
    app.use(express.json());
    app.use(eveMemoryRouter((h) => h === SECRET));
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => server.close());

  const call = async (method: string, p: string, body?: unknown, secret: string | null = SECRET) => {
    const res = await fetch(`${base}/eve/memory/${p}`, {
      method,
      headers: { 'content-type': 'application/json', ...(secret ? { 'x-shephrd-eve': secret } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };

  it('refuses a call without the eve secret, on every method', async () => {
    for (const secret of [null, 'wrong']) {
      assert.equal((await call('GET', 'w1/memory', undefined, secret)).status, 403);
      assert.equal((await call('PUT', 'w1/memory', { content: 'x', expectedVersion: null }, secret)).status, 403);
      assert.equal((await call('DELETE', 'w1/memory', undefined, secret)).status, 403);
    }
    assert.equal(store.readMemory('w1', 'memory'), null);
  });

  it('put / get / delete round trip with versions', async () => {
    assert.equal((await call('GET', 'w1/memory')).status, 404);
    const a = await call('PUT', 'w1/memory', { content: 'likes small PRs', expectedVersion: null });
    assert.equal(a.status, 200);
    assert.deepEqual(await call('GET', 'w1/memory'), { status: 200, json: a.json });
    assert.equal((await call('PUT', 'w1/memory', { content: 'z', expectedVersion: null })).status, 409);
    const b = await call('PUT', 'w1/memory', { content: 'more', expectedVersion: a.json.version });
    assert.equal(b.json.content, 'more');
    assert.equal((await call('PUT', 'w1/memory', { content: 'z', expectedVersion: a.json.version })).status, 409);
    assert.equal((await call('DELETE', 'w1/memory')).status, 200);
    assert.equal((await call('GET', 'w1/memory')).status, 404);
  });

  it('one Workspace cannot read, overwrite or delete another’s notes', async () => {
    const a = await call('PUT', 'wA/memory', { content: 'A secret preference', expectedVersion: null });
    assert.equal((await call('GET', 'wB/memory')).status, 404);
    // B writes under its own id, even with A's version: A's document is untouched.
    assert.equal((await call('PUT', 'wB/memory', { content: 'B', expectedVersion: a.json.version })).status, 409);
    const b = await call('PUT', 'wB/memory', { content: 'B notes', expectedVersion: null });
    assert.equal(b.status, 200);
    assert.equal((await call('DELETE', 'wB/memory')).status, 200);
    assert.deepEqual(await call('GET', 'wA/memory'), { status: 200, json: a.json });
    assert.equal(store.readMemory('wB', 'memory'), null);
  });

  it('refuses bad ids, bodies and oversized documents', async () => {
    assert.equal((await call('GET', 'w%2F..%2Fx/memory')).status, 400);
    assert.equal((await call('GET', 'w1/bad%20slot')).status, 400);
    assert.equal((await call('PUT', 'w1/memory', { content: 5, expectedVersion: null })).status, 400);
    assert.equal((await call('PUT', 'w1/memory', { content: 'x' })).status, 400);
    assert.equal((await call('PUT', 'w1/memory', { content: 'x'.repeat(store.MAX_MEMORY_CHARS + 1), expectedVersion: null })).status, 413);
  });
});
