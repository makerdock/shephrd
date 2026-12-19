import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readWorkerArgs } from '../hierarchy/workers.ts';
import { chooseWorkerRunner } from './worker-runner.ts';

const on = { enabled: true, repo: 'o/r', harness: 'claude' as const, apple: false, nomacInBoxes: false };

describe('Worker runner order', () => {
  it('defaults to a box', () => assert.equal(chooseWorkerRunner(on).runner, 'cloud'));
  it('explicit cloud wins, with no fallback note', () => assert.deepEqual(chooseWorkerRunner({ ...on, runner: 'cloud', enabled: false }), { runner: 'cloud', note: null, chosenBy: 'workspace-agent' }));
  it('local with a localReason stays local and records it', () => {
    const c = chooseWorkerRunner({ ...on, runner: 'local', localReason: 'local-only-secret' });
    assert.deepEqual([c.runner, c.chosenBy], ['local', 'workspace-agent']);
    assert.match(c.note!, /local-only-secret/);
  });
  it('local without a reason goes to a box and the note says so', () => {
    const c = chooseWorkerRunner({ ...on, runner: 'local' });
    assert.equal(c.runner, 'cloud');
    assert.match(c.note!, /needs a localReason/);
    assert.equal(chooseWorkerRunner({ ...on, runner: 'local', localReason: 'needs local files' }).runner, 'cloud');
  });
  it('a rerouted request a box cannot take still runs here and says why', () => {
    const c = chooseWorkerRunner({ ...on, runner: 'local', repo: null });
    assert.equal(c.runner, 'local');
    assert.match(c.note!, /needs a localReason.*GitHub origin/);
    assert.equal(c.chosenBy, 'server-fallback');
  });
  it('Instabox off is local with the Settings reason', () => assert.equal(chooseWorkerRunner({ ...on, enabled: false }).note, 'Instabox unavailable (turned off in Settings)'));
  it('Swift work with no NoMac key in boxes stays local', () => assert.match(chooseWorkerRunner({ ...on, apple: true, appleEvidence: 'swift build' }).note!, /NoMac/));
  it('readWorkerArgs rejects an unknown localReason and passes a known one', () => {
    assert.throws(() => readWorkerArgs({ title: 't', brief: 'b', runner: 'local', localReason: 'needs local files' }), /localReason/);
    assert.equal(readWorkerArgs({ title: 't', brief: 'b', runner: 'local', localReason: 'user-asked' }).localReason, 'user-asked');
  });
});
