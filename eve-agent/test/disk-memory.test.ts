import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MemoryDocumentConflictError } from 'eve/memory/file';
import { diskMemory } from '../agent/lib/disk-memory.ts';

/** File memory on disk (disk-memory.ts): compare-and-set, durability across instances, no path escape, 0600. */

describe('disk memory', () => {
  const signal = new AbortController().signal;

  it('creates, updates on the right version, refuses a stale one, and survives a new instance', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eve-mem-'));
    const m = diskMemory(dir);
    assert.equal(await m.read({ key: 'workspace:w1', signal }), null);
    const v1 = await m.write({ key: 'workspace:w1', content: 'likes small PRs', expectedVersion: null, signal });
    await assert.rejects(m.write({ key: 'workspace:w1', content: 'x', expectedVersion: null, signal }), (e) => MemoryDocumentConflictError.is(e));
    const v2 = await m.write({ key: 'workspace:w1', content: 'likes small PRs\nships Fridays', expectedVersion: v1.version, signal });
    assert.notEqual(v1.version, v2.version);
    await assert.rejects(m.write({ key: 'workspace:w1', content: 'y', expectedVersion: v1.version, signal }), (e) => MemoryDocumentConflictError.is(e));
    const again = await diskMemory(dir).read({ key: 'workspace:w1', signal });
    assert.deepEqual(again, { content: 'likes small PRs\nships Fridays', version: v2.version });
  });

  it('two writers on one version: exactly one wins', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eve-mem-'));
    const m = diskMemory(dir);
    const results = await Promise.allSettled([
      m.write({ key: 'k', content: 'a', expectedVersion: null, signal }),
      m.write({ key: 'k', content: 'b', expectedVersion: null, signal }),
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  });

  it('a key never names a path outside the directory, and files are private', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eve-mem-'));
    await diskMemory(dir).write({ key: '../../etc/passwd', content: 'x', expectedVersion: null, signal });
    const files = fs.readdirSync(dir);
    assert.equal(files.length, 1);
    assert.match(files[0]!, /^[0-9a-f]{64}\.json$/);
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, files[0]!)).mode & 0o777, 0o600);
  });
});
