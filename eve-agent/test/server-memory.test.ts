import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MemoryDocumentConflictError } from 'eve/memory/file';
import { diskMemory } from '../agent/lib/disk-memory.ts';
import { SCOPE_KEY, serverMemory, type Send } from '../agent/lib/server-memory.ts';

/** File memory through the server (server-memory.ts): keyed by eve's opaque scope key, 404/409 map, disk documents migrate, a failing server is an error and never a disk write. */

const signal = new AbortController().signal;
/**
 * A key of the shape eve 1.9.0 hands a backend (`memory.scope.key`, shared/memory-state.js `createMemoryScope`):
 * `memscope1_` + the unpadded base64url of a SHA-256. The digest's input here is only the principal (eve also mixes in
 * the namespace), which does not matter to a backend: the key is opaque to it.
 */
const digestKey = (principalId: string) => `memscope1_${createHash('sha256').update(JSON.stringify(['service', 'shephrd-eve', null, principalId])).digest('base64url')}`;
const keyOf = (id: string) => digestKey(`workspace:${id}`);
/** The principal with no Workspace (`shephrd:control`): its key is one more digest. */
const CONTROL = digestKey('shephrd:control');

/** A fake server with the real route's semantics, the key pattern included. */
function fakeServer() {
  const docs = new Map<string, { content: string; version: string }>();
  const calls: string[] = [];
  let n = 0;
  const send: Send = async (method, p, body) => {
    calls.push(`${method} ${p}`);
    const m = /^\/eve\/memory\/([^/]+)$/.exec(p);
    if (!m || !SCOPE_KEY.test(m[1]!)) return { status: 400, json: { error: 'bad memory scope key' } };
    const key = m[1]!;
    const cur = docs.get(key);
    if (method === 'GET') return cur ? { status: 200, json: cur } : { status: 404, json: { error: 'no memory yet' } };
    const b = body as { content: string; expectedVersion: string | null };
    if ((cur?.version ?? null) !== b.expectedVersion) return { status: 409, json: {} };
    const next = { content: b.content, version: `v${++n}` };
    docs.set(key, next);
    return { status: 200, json: next };
  };
  return { send, calls, docs };
}
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'eve-srv-mem-'));

describe('server memory', () => {
  it('the keys are the shape eve sends, not principal JSON', () => {
    assert.match(keyOf('w1'), SCOPE_KEY);
    assert.match(CONTROL, SCOPE_KEY);
    assert.throws(() => JSON.parse(keyOf('w1')));
  });

  it('a real scope key reaches the server: reads, writes, conflicts, and scopes stay apart', async () => {
    const s = fakeServer();
    const dir = tmpDir();
    const m = serverMemory(s.send, diskMemory(dir));
    assert.equal(await m.read({ key: keyOf('w1'), signal }), null);
    const v1 = await m.write({ key: keyOf('w1'), content: 'a', expectedVersion: null, signal });
    await assert.rejects(m.write({ key: keyOf('w1'), content: 'b', expectedVersion: null, signal }), (e) => MemoryDocumentConflictError.is(e));
    assert.deepEqual(await m.read({ key: keyOf('w1'), signal }), v1);
    assert.equal(await m.read({ key: keyOf('w2'), signal }), null);
    assert.deepEqual(s.docs.get(keyOf('w1')), v1);
    assert.equal(s.docs.size, 1);
    assert.ok(s.calls.length > 0 && s.calls.every((c) => c.includes('/eve/memory/memscope1_')));
    // Nothing was written to disk: the server is the only store.
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  it('a principal with no Workspace gets its own document', async () => {
    const s = fakeServer();
    const m = serverMemory(s.send, diskMemory(tmpDir()));
    const v = await m.write({ key: CONTROL, content: 'control notes', expectedVersion: null, signal });
    assert.deepEqual(await m.read({ key: CONTROL, signal }), v);
    assert.equal(await m.read({ key: keyOf('w1'), signal }), null);
  });

  it('a document left on disk moves to the server on the first read, and is not written again', async () => {
    const s = fakeServer();
    const dir = tmpDir();
    const old = await diskMemory(dir).write({ key: keyOf('w1'), content: 'saved before the move', expectedVersion: null, signal });
    const m = serverMemory(s.send, diskMemory(dir));
    const moved = await m.read({ key: keyOf('w1'), signal });
    assert.equal(moved?.content, 'saved before the move');
    assert.deepEqual(s.docs.get(keyOf('w1')), moved);
    assert.notEqual(moved?.version, old.version);
    // The next save builds on the server's version, and later reads never go back to disk.
    const next = await m.write({ key: keyOf('w1'), content: 'saved before the move\nand after', expectedVersion: moved!.version, signal });
    s.calls.length = 0;
    assert.deepEqual(await m.read({ key: keyOf('w1'), signal }), next);
    assert.deepEqual(s.calls, [`GET /eve/memory/${keyOf('w1')}`]);
    // Disk still holds the old copy, untouched; another scope's read does not pick it up.
    assert.deepEqual(await diskMemory(dir).read({ key: keyOf('w1'), signal }), old);
    assert.equal(await m.read({ key: keyOf('w2'), signal }), null);
  });

  it('a migration that loses the race takes the document the other turn created', async () => {
    const s = fakeServer();
    const dir = tmpDir();
    await diskMemory(dir).write({ key: keyOf('w1'), content: 'old', expectedVersion: null, signal });
    let first = true;
    const racing: Send = async (method, p, body, sig) => {
      if (method === 'PUT' && first) {
        first = false;
        s.docs.set(keyOf('w1'), { content: 'theirs', version: 'other' });
      }
      return s.send(method, p, body, sig);
    };
    assert.deepEqual(await serverMemory(racing, diskMemory(dir)).read({ key: keyOf('w1'), signal }), { content: 'theirs', version: 'other' });
  });

  it('a failing or unreachable server is an error, never a write to disk', async () => {
    const dir = tmpDir();
    const down: Send = async () => {
      throw new Error('ECONNREFUSED');
    };
    const m = serverMemory(down, diskMemory(dir));
    await assert.rejects(m.write({ key: keyOf('w1'), content: 'offline', expectedVersion: null, signal }), /ECONNREFUSED/);
    await assert.rejects(m.read({ key: keyOf('w1'), signal }), /ECONNREFUSED/);
    const err500 = serverMemory(async () => ({ status: 500, json: null }), diskMemory(dir));
    await assert.rejects(err500.read({ key: keyOf('w1'), signal }), /500/);
    await assert.rejects(err500.write({ key: keyOf('w1'), content: 'x', expectedVersion: null, signal }), /500/);
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  it('a server that fails and comes back has lost nothing: the save that failed was never reported saved', async () => {
    const s = fakeServer();
    const dir = tmpDir();
    let failing = false;
    const flaky: Send = async (method, p, body, sig) => (failing ? { status: 500, json: null } : s.send(method, p, body, sig));
    const m = serverMemory(flaky, diskMemory(dir));
    const v1 = await m.write({ key: keyOf('w1'), content: 'a', expectedVersion: null, signal });
    failing = true;
    await assert.rejects(m.write({ key: keyOf('w1'), content: 'a\nb', expectedVersion: v1.version, signal }), /500/);
    failing = false;
    assert.deepEqual(await m.read({ key: keyOf('w1'), signal }), v1);
    const v2 = await m.write({ key: keyOf('w1'), content: 'a\nb', expectedVersion: v1.version, signal });
    assert.deepEqual(await m.read({ key: keyOf('w1'), signal }), v2);
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  it('a refusal surfaces, and a key that is not an eve scope key never leaves the process', async () => {
    const m = serverMemory(async () => ({ status: 403, json: {} }), diskMemory(tmpDir()));
    await assert.rejects(m.read({ key: keyOf('w1'), signal }), /403/);
    const s = fakeServer();
    const strict = serverMemory(s.send, diskMemory(tmpDir()));
    for (const key of ['local-dev', JSON.stringify(['service', 'shephrd-eve', null, 'workspace:w1']), '../x', `${keyOf('w1')}/../y`, 'memscope1_short']) {
      await assert.rejects(strict.read({ key, signal }), /not an eve memory scope key/);
      await assert.rejects(strict.write({ key, content: 'x', expectedVersion: null, signal }), /not an eve memory scope key/);
    }
    assert.deepEqual(s.calls, []);
  });

  it('a disk document that cannot be read does not take memory down', async () => {
    const s = fakeServer();
    const broken = { read: async () => Promise.reject(new Error('EACCES')), write: async () => Promise.reject(new Error('never')) };
    const m = serverMemory(s.send, broken);
    assert.equal(await m.read({ key: keyOf('w1'), signal }), null);
    const v = await m.write({ key: keyOf('w1'), content: 'fresh', expectedVersion: null, signal });
    assert.deepEqual(await m.read({ key: keyOf('w1'), signal }), v);
  });
});
