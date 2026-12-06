import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fingerprint, normalise, signatureOf, topFrame } from './fingerprint.ts';

test('normalise strips numbers, ids, hashes and timestamps', () => {
  assert.equal(normalise('Request 4521 failed after 30ms'), 'Request <n> failed after <n>ms');
  assert.equal(normalise('job 3f2b9c1d-0000-4a4a-8b8b-1234567890ab crashed'), 'job <id> crashed');
  assert.equal(normalise('build deadbeef12 not found'), 'build <hash> not found');
  assert.equal(normalise('at 2026-12-05T10:11:12.345Z boom'), 'at <ts> boom');
  assert.equal(normalise('session ws-9f3a7b pane p4e1x9 gone'), 'session <id> pane <id> gone');
  assert.equal(normalise('plain   words\there'), 'plain words here');
});

test('two occurrences of the same bug share a signature; a different bug does not', () => {
  const a = signatureOf('Error: upstream 4041 failed for ws-9f3a0x', ['    at fetchUpstream (/srv/a/client.ts:40:7)', '    at run (/srv/y.ts:9:1)']);
  const b = signatureOf('Error: upstream 5002 failed for ws-1b2c3d', ['    at fetchUpstream (/other/dir/client.ts:99:1)']);
  const c = signatureOf('Error: upstream 4041 failed for ws-9f3a0x', ['    at otherFn (/srv/a/client.ts:40:7)']);
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.equal(a, 'Error: upstream <n> failed for <id> | at fetchUpstream (client.ts)');
});

test('topFrame keeps only the first frame, without paths or line numbers', () => {
  assert.equal(topFrame(['not a frame', '  at Fleet.refresh (/srv/shephrd/server/src/fleet.ts:210:9)', '  at b (c.ts:1:1)']), 'at Fleet.refresh (fleet.ts)');
  assert.equal(topFrame(['  at /srv/app/index.js:5:3']), 'at index.js');
  assert.equal(topFrame(['  File "/app/main.py", line 12, in handler']), 'at handler (main.py)');
  assert.equal(topFrame(['no frames here']), null);
});

test('fingerprint depends on source, kind and signature, and is stable', () => {
  const f = fingerprint('shephrd-journal', 'new-error-group', 'sig');
  assert.match(f, /^[0-9a-f]{20}$/);
  assert.equal(f, fingerprint('shephrd-journal', 'new-error-group', 'sig'));
  assert.notEqual(f, fingerprint('sentry', 'new-error-group', 'sig'));
  assert.notEqual(f, fingerprint('shephrd-journal', 'error-spike', 'sig'));
  assert.notEqual(f, fingerprint('shephrd-journal', 'new-error-group', 'sig2'));
});
