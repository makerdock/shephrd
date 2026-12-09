import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
const { db } = await import('../store/db.ts');

/** A key of the shape eve 1.9.0 sends (`memory.scope.key`): `memscope1_` + the unpadded base64url of a SHA-256. */
const keyOf = (name: string) => `memscope1_${createHash('sha256').update(name).digest('base64url')}`;

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('eve memory store', () => {
  it('creates, replaces on the right version, refuses stale and duplicate creates', () => {
    const k = keyOf('s1');
    assert.match(k, store.SCOPE_KEY);
    assert.equal(store.readMemory(k), null);
    const v1 = store.writeMemory(k, 'one', null);
    assert.equal(v1.content, 'one');
    assert.deepEqual(store.readMemory(k), v1);
    assert.throws(() => store.writeMemory(k, 'x', null), store.MemoryConflict);
    const v2 = store.writeMemory(k, 'two', v1.version);
    assert.notEqual(v1.version, v2.version);
    assert.throws(() => store.writeMemory(k, 'y', v1.version), store.MemoryConflict);
    assert.throws(() => store.writeMemory(keyOf('nope'), 'y', 'v'), store.MemoryConflict);
    assert.deepEqual(store.readMemory(k), v2);
  });
});

describe('eve memory routes', () => {
  const SECRET = 'eve-secret';
  const W1 = keyOf('w1');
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
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // Not JSON (express's own 404 page): the status is what the test reads.
    }
    return { status: res.status, json };
  };

  it('refuses a call without the eve secret, on every method', async () => {
    for (const secret of [null, 'wrong']) {
      assert.equal((await call('GET', W1, undefined, secret)).status, 403);
      assert.equal((await call('PUT', W1, { content: 'x', expectedVersion: null }, secret)).status, 403);
      assert.equal((await call('DELETE', W1, undefined, secret)).status, 403);
      // The gate comes before the key check: a caller without the secret learns nothing about key shapes.
      assert.equal((await call('GET', 'not-a-key', undefined, secret)).status, 403);
    }
    assert.equal(store.readMemory(W1), null);
  });

  it('put / get round trip with versions, under a key of the shape eve sends', async () => {
    assert.equal((await call('GET', W1)).status, 404);
    const a = await call('PUT', W1, { content: 'likes small PRs', expectedVersion: null });
    assert.equal(a.status, 200);
    assert.deepEqual(await call('GET', W1), { status: 200, json: a.json });
    assert.equal((await call('PUT', W1, { content: 'z', expectedVersion: null })).status, 409);
    const b = await call('PUT', W1, { content: 'more', expectedVersion: a.json.version });
    assert.equal(b.json.content, 'more');
    assert.equal((await call('PUT', W1, { content: 'z', expectedVersion: a.json.version })).status, 409);
    assert.deepEqual(await call('GET', W1), { status: 200, json: b.json });
  });

  it('there is no DELETE: a document cannot be removed through the route', async () => {
    const k = keyOf('kept');
    const a = await call('PUT', k, { content: 'kept', expectedVersion: null });
    assert.equal((await call('DELETE', k)).status, 404);
    assert.deepEqual(await call('GET', k), { status: 200, json: a.json });
  });

  it('one scope cannot read or overwrite another’s notes', async () => {
    const [A, B] = [keyOf('wA'), keyOf('wB')];
    const a = await call('PUT', A, { content: 'A secret preference', expectedVersion: null });
    assert.equal((await call('GET', B)).status, 404);
    // B writes under its own key, even with A's version: A's document is untouched.
    assert.equal((await call('PUT', B, { content: 'B', expectedVersion: a.json.version })).status, 409);
    const b = await call('PUT', B, { content: 'B notes', expectedVersion: null });
    assert.equal(b.status, 200);
    assert.deepEqual(await call('GET', A), { status: 200, json: a.json });
    assert.deepEqual(await call('GET', B), { status: 200, json: b.json });
  });

  it('refuses anything that is not exactly an eve scope key', async () => {
    const principal = encodeURIComponent(JSON.stringify(['service', 'shephrd-eve', null, 'workspace:w1']));
    for (const bad of ['w1', principal, 'w%2F..%2Fx', `${W1}x`, W1.slice(0, -1), `${W1.slice(0, -1)}%2B`, W1.replace('memscope1_', 'memscope2_'), `x${W1}`]) {
      assert.equal((await call('GET', bad)).status, 400, bad);
      assert.equal((await call('PUT', bad, { content: 'x', expectedVersion: null })).status, 400, bad);
    }
    // The old two-part path is gone.
    assert.equal((await call('GET', 'w1/memory')).status, 404);
    assert.equal((await call('GET', `${W1}/memory`)).status, 404);
  });

  it('refuses bad bodies and oversized documents', async () => {
    assert.equal((await call('PUT', W1, { content: 5, expectedVersion: null })).status, 400);
    assert.equal((await call('PUT', W1, { content: 'x' })).status, 400);
    assert.equal((await call('PUT', keyOf('big'), { content: 'x'.repeat(store.MAX_MEMORY_CHARS + 1), expectedVersion: null })).status, 413);
  });
});

// Last: it takes the table away for a moment.
describe('eve memory store failures', () => {
  it('a database failure on create is thrown as it is, not reported as a conflict', () => {
    const k = keyOf('db-failure');
    db.exec('ALTER TABLE eve_scope_memory RENAME TO eve_scope_memory_away');
    try {
      assert.throws(
        () => store.writeMemory(k, 'x', null),
        (e) => !(e instanceof store.MemoryConflict),
      );
    } finally {
      db.exec('ALTER TABLE eve_scope_memory_away RENAME TO eve_scope_memory');
    }
    assert.equal(store.readMemory(k), null);
    assert.equal(store.writeMemory(k, 'x', null).content, 'x');
  });
});
