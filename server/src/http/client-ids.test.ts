import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { claimClientId, claimedAt, clientIdOf, releaseClientId, resetClientIds } from './client-ids.ts';

// Retry on a chat message that was never confirmed sends it again under the same `clientId`: the server must not send
// it to the agent twice when the first send did go through.
describe('client ids', () => {
  beforeEach(() => resetClientIds());

  it('takes an id once per scope; a repeat is a duplicate', () => {
    assert.equal(claimClientId('agent:w1', 'c1'), true);
    assert.equal(claimClientId('agent:w1', 'c1'), false);
    assert.equal(claimClientId('agent:w2', 'c1'), true, 'another chat is another scope');
  });

  it('a send that failed gives its id back, so Retry really sends', () => {
    assert.equal(claimClientId('session:t1', 'c2'), true);
    releaseClientId('session:t1', 'c2');
    assert.equal(claimClientId('session:t1', 'c2'), true);
  });

  it('without a usable id, every send goes through', () => {
    assert.equal(clientIdOf({ text: 'hi' }), null);
    assert.equal(clientIdOf({ clientId: 7 }), null);
    assert.equal(clientIdOf({ clientId: 'x'.repeat(200) }), null);
    assert.equal(clientIdOf(undefined), null);
    assert.equal(clientIdOf({ clientId: 'c3' }), 'c3');
    assert.equal(claimClientId('agent:w1', null), true);
    assert.equal(claimClientId('agent:w1', null), true);
  });

  it('forgets an id after an hour', () => {
    const t0 = 1_000_000;
    assert.equal(claimClientId('agent:w1', 'c4', t0), true);
    assert.equal(claimClientId('agent:w1', 'c4', t0 + 30 * 60_000), false);
    assert.equal(claimClientId('agent:w1', 'c4', t0 + 61 * 60_000), true);
  });

  it('says when an id was taken, so a route can look for the message after that', () => {
    assert.equal(claimedAt('agent:w1', 'c5', 2_000), null);
    claimClientId('agent:w1', 'c5', 1_000);
    assert.equal(claimedAt('agent:w1', 'c5', 2_000), 1_000);
    assert.equal(claimedAt('agent:w1', null, 2_000), null);
  });
});
