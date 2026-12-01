import assert from 'node:assert/strict';
import { test } from 'node:test';
import { repoIdentity } from './identity.ts';
import { derivedId, idLookup, mapDeep, mapText } from './ids.ts';

test('equivalent GitHub remotes are one identity', () => {
  for (const r of [
    'https://github.com/MakerDock/Shephrd', 'https://github.com/makerdock/shephrd.git', 'https://user@github.com/makerdock/shephrd/',
    'git@github.com:makerdock/shephrd.git', 'ssh://git@github.com/makerdock/shephrd', 'ssh://git@ssh.github.com:443/makerdock/shephrd.git',
    'github.com:makerdock/shephrd', 'https://www.github.com/makerdock/shephrd', 'https://github.com:443/makerdock/shephrd',
  ]) assert.equal(repoIdentity(r)?.key, 'github.com/makerdock/shephrd', r);
});

test('lookalikes and local remotes are not GitHub', () => {
  for (const r of ['', null, '/tmp/shephrd', 'file:///github.com/a/b', 'https://github.com.evil.com/a/b', 'https://evil.com/github.com/a/b',
    'https://notgithub.com/a/b', 'https://github.com/a', 'https://github.com/a/..', 'https://github.com/a/b/c', 'git@gitlab.com:a/b.git',
    'https://evil.com:x@evil.com/github.com:a/b']) assert.equal(repoIdentity(r), null, String(r));
});

test('derived ids are stable, keep their shape and differ per export', () => {
  assert.equal(derivedId('e1', 'req_1a2b3c4d', 'wZ'), derivedId('e1', 'req_1a2b3c4d', 'wZ'));
  assert.notEqual(derivedId('e1', 'req_1a2b3c4d', 'wZ'), derivedId('e2', 'req_1a2b3c4d', 'wZ'));
  assert.match(derivedId('e1', 'art-0123456789ab', 'wZ'), /^art-[0-9a-f]{12}$/);
  assert.match(derivedId('e1', 'w1F0:tK', 'wZ'), /^wZ:mt/);
  assert.match(derivedId('e1', 'w1F0:pK', 'wZ'), /^wZ:mp/);
});

test('ids are remapped as whole tokens, in prose, card ids and keys', () => {
  const map = idLookup('e1', 'w1F0', 'wZ', ['w1F0:t2', 'req_1a2b3c4d']);
  const req = derivedId('e1', 'req_1a2b3c4d', 'wZ');
  assert.equal(mapText('see outcome:req_1a2b3c4d, not req_1a2b3c4d5', map), `see outcome:${req}, not req_1a2b3c4d5`);
  assert.equal(mapText('agent:w1F0 and agent:w1F0:t2', map), `agent:wZ and agent:${derivedId('e1', 'w1F0:t2', 'wZ')}`);
  assert.deepEqual(mapDeep({ 'ask:req_1a2b3c4d': [{ x: 'w1F0' }] }, map), { [`ask:${req}`]: [{ x: 'wZ' }] });
});

test('an unlisted tab of the source never becomes a live destination tab', () => {
  const map = idLookup('e1', 'w1F0', 'wZ', []);
  assert.match(mapText('w1F0:t23', map), /^wZ:mt[0-9a-f]{10}$/);
  assert.match(mapText('agent:w1F0:p4', map), /^agent:wZ:mp/);
});
