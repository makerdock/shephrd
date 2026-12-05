import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { computedHash, hashFiles } from './hash.ts';

// The vector comes from `hashSkillFiles` in the skills CLI (npm `skills` 1.10.1), run on this same folder.
const VECTOR = 'f4f4c5e2cef4e686b55cc7eb12f90271626f048b6ab5273ca212eb0cc9511c3f';

test('computedHash matches the skills CLI vector, excluding metadata.json, .git and __pycache__, CRLF→LF, NUL files as is', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-hash-'));
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.mkdirSync(path.join(dir, '__pycache__'));
  fs.mkdirSync(path.join(dir, '.git'));
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: demo\n---\r\nhello\r\n');
  fs.writeFileSync(path.join(dir, 'sub', 'a.py'), 'x=1\n');
  fs.writeFileSync(path.join(dir, 'metadata.json'), '{}');
  fs.writeFileSync(path.join(dir, '__pycache__', 'c.pyc'), 'junk');
  fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref');
  fs.writeFileSync(path.join(dir, 'bin.dat'), Buffer.from([0, 13, 10, 1]));
  assert.equal(computedHash(dir), VECTOR);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the order of files does not matter; a changed byte or path does', () => {
  const a = { path: 'a', content: Buffer.from('1') };
  const b = { path: 'b', content: Buffer.from('2') };
  assert.equal(hashFiles([a, b]), hashFiles([b, a]));
  assert.notEqual(hashFiles([a, b]), hashFiles([a, { ...b, content: Buffer.from('3') }]));
  assert.notEqual(hashFiles([a, b]), hashFiles([a, { ...b, path: 'c' }]));
});
