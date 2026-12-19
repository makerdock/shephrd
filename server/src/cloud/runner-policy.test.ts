import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LOCAL_REASONS, RUNNER_CODES, isLocalReason, isRunnerCode, runnerOrderText } from '@shephrd/shared';
import { chooseRunner, type RunnerFacts } from './default-runner.ts';

const on: RunnerFacts = { enabled: true, repo: 'o/r', committed: true };

describe('runner order: Instabox first', () => {
  it('defaults to a box, code default', () => {
    const c = chooseRunner(on);
    assert.deepEqual([c.runner, c.chosenBy, c.code, c.note], ['cloud', 'global-default', 'default', null]);
  });

  it('an explicit cloud request stays cloud', () => {
    assert.equal(chooseRunner({ ...on, runner: 'cloud', reason: 'x' }).runner, 'cloud');
  });

  it('every listed local reason keeps local, stores its code, and appends the detail', () => {
    for (const r of LOCAL_REASONS) {
      const c = chooseRunner({ ...on, runner: 'local', localReason: r, reason: 'detail here' });
      assert.deepEqual([c.runner, c.code, c.chosenBy, c.note], ['local', r, 'workspace-agent', null]);
      assert.match(c.reason, /: detail here$/);
    }
  });

  it('local with no reason is rerouted to Instabox with a note', () => {
    const c = chooseRunner({ ...on, runner: 'local' });
    assert.deepEqual([c.runner, c.code], ['cloud', 'rerouted']);
    assert.match(c.note!, /needs a localReason/);
    assert.match(c.note!, /local-only-secret/);
  });

  it('"needs local files" is not a reason: it is rerouted and the note quotes it', () => {
    const c = chooseRunner({ ...on, runner: 'local', localReason: 'needs local files' });
    assert.equal(c.runner, 'cloud');
    assert.match(c.note!, /"needs local files" is not one/);
    assert.equal(isLocalReason('needs local files'), false);
  });

  it('a rerouted request that a box cannot run stays local with the box blocker and says so', () => {
    const c = chooseRunner({ ...on, runner: 'local', repo: null });
    assert.deepEqual([c.runner, c.chosenBy, c.code], ['local', 'server-fallback', 'box-blocked']);
    assert.match(c.note!, /needs a localReason/);
    assert.match(c.note!, /still runs on this machine/);
  });

  it('a Workspace pinned local is honoured, and a rerouted request follows the pin', () => {
    assert.deepEqual([chooseRunner({ ...on, pin: 'local' }).code, chooseRunner({ ...on, pin: 'local' }).chosenBy], ['pinned', 'workspace-default']);
    assert.equal(chooseRunner({ ...on, pin: 'local', runner: 'local' }).runner, 'local');
  });

  it('Instabox off means local with the Settings reason, for auto and for a cloud pin', () => {
    const auto = chooseRunner({ ...on, enabled: false });
    assert.deepEqual([auto.runner, auto.code, auto.reason, auto.chosenBy], ['local', 'instabox-unavailable', 'Instabox unavailable (turned off in Settings)', 'global-default']);
    const pinned = chooseRunner({ ...on, enabled: false, pin: 'cloud' });
    assert.deepEqual([pinned.chosenBy, pinned.code], ['server-fallback', 'instabox-unavailable']);
    assert.match(pinned.note!, /set to Instabox/);
  });

  it('a cloud pin is a box, from the Workspace', () => {
    const c = chooseRunner({ ...on, pin: 'cloud' });
    assert.deepEqual([c.runner, c.chosenBy, c.code], ['cloud', 'workspace-default', 'default']);
  });

  it('each box blocker falls back to local with box-blocked, never an error', () => {
    for (const [facts, why] of [
      [{ ...on, harness: 'codex' as const }, /codex/],
      [{ ...on, repo: null }, /GitHub origin/],
      [{ ...on, committed: false }, /no commits/],
    ] as const) {
      const c = chooseRunner(facts);
      assert.deepEqual([c.runner, c.chosenBy, c.code], ['local', 'server-fallback', 'box-blocked']);
      assert.match(c.reason, why);
      assert.match(c.note!, /Instabox is on, but this runs on this machine/);
    }
  });

  it('at capacity falls back to local with the capacity reason', () => {
    const c = chooseRunner({ ...on, atCapacity: true });
    assert.deepEqual([c.runner, c.reason, c.code, c.chosenBy], ['local', 'Instabox at capacity', 'instabox-at-capacity', 'server-fallback']);
  });

  it('every code has a label and the rule text names every local reason', () => {
    for (const c of RUNNER_CODES) assert.ok(isRunnerCode(c));
    assert.equal(isRunnerCode('nope'), false);
    for (const r of LOCAL_REASONS) assert.ok(runnerOrderText().includes(`\`${r}\``));
  });
});

describe('a local Project (start_project) carries its runner reason', () => {
  it('execution reads the placement of a Project that is not a Session', async () => {
    const { executionOf } = await import('./execution.ts');
    const e = executionOf({ spawned: [], placement: { runnerReason: 'Instabox unavailable (turned off in Settings)', runnerCode: 'instabox-unavailable', runnerBy: 'global-default' } }, null);
    assert.deepEqual([e.runner, e.reason, e.code, e.chosenBy], ['local', 'Instabox unavailable (turned off in Settings)', 'instabox-unavailable', 'global-default']);
    assert.equal(executionOf({ spawned: [] }, null).reason, undefined);
  });
});
