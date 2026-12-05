import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { LockError, lockEntry, lockWith } from './lockfile.ts';

const entry = { source: 'acme/skills', sourceType: 'github' as const, commit: 'b'.repeat(40), skillPath: 'skills/x', computedHash: 'h' };
const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-lock-'));

describe('skills-lock.json (v2)', () => {
  it('creates a v2 file when there is none', () => {
    const d = dir();
    assert.deepEqual(JSON.parse(lockWith(d, 'x', entry)), { version: 2, skills: { x: entry } });
  });

  it('keeps other entries and unknown fields, sorts names, updates one entry in place', () => {
    const d = dir();
    fs.writeFileSync(path.join(d, 'skills-lock.json'), JSON.stringify({ version: 2, extra: 1, skills: { z: { source: 'a/b', note: 'keep' }, x: { source: 'old/old', note: 'kept too' } } }));
    const out = JSON.parse(lockWith(d, 'x', entry));
    assert.equal(out.extra, 1);
    assert.deepEqual(Object.keys(out.skills), ['x', 'z']);
    assert.equal(out.skills.z.note, 'keep');
    assert.equal(out.skills.x.source, 'acme/skills');
    assert.equal(out.skills.x.note, 'kept too');
  });

  it('never overwrites a file it cannot read as a lock file', () => {
    const d = dir();
    for (const text of ['{nope', '[]', '{"skills":[]}']) {
      fs.writeFileSync(path.join(d, 'skills-lock.json'), text);
      assert.throws(() => lockWith(d, 'x', entry), LockError);
      assert.equal(lockEntry(d, 'x'), undefined);
    }
  });

  it('reads an entry by shape only', () => {
    const d = dir();
    fs.writeFileSync(path.join(d, 'skills-lock.json'), JSON.stringify({ skills: { x: { source: 'a/b', ref: 'c'.repeat(40), skillPath: 3, computedHash: 'h' } } }));
    assert.deepEqual(lockEntry(d, 'x'), { source: 'a/b', commit: 'c'.repeat(40), computedHash: 'h' });
  });
});
