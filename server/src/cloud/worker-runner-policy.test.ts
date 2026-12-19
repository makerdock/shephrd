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

describe('needsMac: true must agree with appleWork', () => {
  it('is refused with no Swift evidence, and says what counts and what to do', async () => {
    const { needsMacRefusal } = await import('./worker-runner.ts');
    const r = needsMacRefusal(true, 'Fix the server route', 'Update docs/API.md')!;
    assert.match(r, /refused/);
    assert.match(r, /swift build/);
    assert.match(r, /needsMac: false/);
  });
  it('is allowed with a build, test or simulator run', async () => {
    const { needsMacRefusal } = await import('./worker-runner.ts');
    assert.equal(needsMacRefusal(true, 'Row', 'Build and test the Swift with swift build in mac/'), null);
  });
  it('a plan or answer Session is refused even with Swift words', async () => {
    const { needsMacRefusal } = await import('./worker-runner.ts');
    assert.match(needsMacRefusal(true, 'Plan', 'swift build the app', 'plan')!, /plan Session never needs NoMac/);
  });
  it('false and unset are never refused', async () => {
    const { needsMacRefusal } = await import('./worker-runner.ts');
    assert.equal(needsMacRefusal(false, 't', 'docs'), null);
    assert.equal(needsMacRefusal(undefined, 't', 'docs'), null);
  });
  it('readWorkerArgs refuses it with 422', () => {
    assert.throws(() => readWorkerArgs({ title: 'Docs', brief: 'Edit the README', needsMac: true }), (e: { status?: number }) => e.status === 422);
    assert.equal(readWorkerArgs({ title: 'Docs', brief: 'Edit the README', needsMac: false }).needsMac, false);
  });
});
