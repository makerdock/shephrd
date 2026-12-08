import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MemoryDocumentConflictError } from 'eve/memory/file';
import { diskMemory } from '../agent/lib/disk-memory.ts';
import { serverMemory, workspaceOfKey, type Send } from '../agent/lib/server-memory.ts';

/** File memory through the server (server-memory.ts): the Workspace comes from the principal key, 404/409 map, outages fall back to disk. */

const signal = new AbortController().signal;
const keyOf = (id: string) => JSON.stringify(['service', 'shephrd-eve', null, `workspace:${id}`]);

/** A fake server with the real route's semantics. */
function fakeServer() {
  const docs = new Map<string, { content: string; version: string }>();
  const calls: string[] = [];
  let n = 0;
  const send: Send = async (method, p, body) => {
    calls.push(`${method} ${p}`);
    const ws = decodeURIComponent(p.split('/')[3] ?? '');
    const cur = docs.get(ws);
    if (method === 'GET') return cur ? { status: 200, json: cur } : { status: 404, json: { error: 'no memory yet' } };
    const b = body as { content: string; expectedVersion: string | null };
    if ((cur?.version ?? null) !== b.expectedVersion) return { status: 409, json: {} };
    const next = { content: b.content, version: `v${++n}` };
    docs.set(ws, next);
    return { status: 200, json: next };
  };
  return { send, calls, docs };
}
const tmpDisk = () => diskMemory(fs.mkdtempSync(path.join(os.tmpdir(), 'eve-srv-mem-')));

describe('server memory', () => {
  it('takes the Workspace from the principal key only', () => {
    assert.equal(workspaceOfKey(keyOf('w1')), 'w1');
    assert.equal(workspaceOfKey('local-dev'), null);
    assert.equal(workspaceOfKey(JSON.stringify(['service', 'a', null, 'someone-else'])), null);
    assert.equal(workspaceOfKey(JSON.stringify(['service', 'a', null, 'workspace:../x'])), null);
    assert.equal(workspaceOfKey('not json'), null);
  });

  it('reads, writes, conflicts and keeps Workspaces apart', async () => {
    const s = fakeServer();
    const m = serverMemory(s.send, tmpDisk());
    assert.equal(await m.read({ key: keyOf('w1'), signal }), null);
    const v1 = await m.write({ key: keyOf('w1'), content: 'a', expectedVersion: null, signal });
    await assert.rejects(m.write({ key: keyOf('w1'), content: 'b', expectedVersion: null, signal }), (e) => MemoryDocumentConflictError.is(e));
    assert.deepEqual(await m.read({ key: keyOf('w1'), signal }), v1);
    assert.equal(await m.read({ key: keyOf('w2'), signal }), null);
    assert.ok(s.calls.every((c) => c.includes('/eve/memory/w')));
  });

  it('falls back to disk when the server is unreachable or failing, and for keys with no Workspace', async () => {
    const down: Send = async () => {
      throw new Error('ECONNREFUSED');
    };
    const m = serverMemory(down, tmpDisk());
    const v = await m.write({ key: keyOf('w1'), content: 'offline', expectedVersion: null, signal });
    assert.deepEqual(await m.read({ key: keyOf('w1'), signal }), v);
    const err500 = serverMemory(async () => ({ status: 502, json: null }), tmpDisk());
    assert.equal(await err500.read({ key: keyOf('w1'), signal }), null);
    const s = fakeServer();
    const local = serverMemory(s.send, tmpDisk());
    await local.write({ key: 'local-dev', content: 'x', expectedVersion: null, signal });
    assert.deepEqual(s.calls, []);
  });

  it('does not fall back on a 4xx: the refusal surfaces', async () => {
    const m = serverMemory(async () => ({ status: 403, json: {} }), tmpDisk());
    await assert.rejects(m.read({ key: keyOf('w1'), signal }), /403/);
  });
});
