import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnInBackground } from './background-spawn.ts';

const tick = () => new Promise((r) => setImmediate(r));

test('returns {accepted, id} before the start finishes, then reports the Session', async () => {
  const reports: string[] = [];
  let done!: (v: unknown) => void;
  const out = spawnInBackground({ key: 'w:a', title: 'A', run: () => new Promise((r) => (done = r)), report: (m) => void reports.push(m) });
  assert.equal(out.accepted, true);
  assert.match(out.id, /^spawn_/);
  assert.deepEqual(reports, [], 'nothing yet: the box is still being made');
  done({ orchestratorId: 'w1:t2' });
  await tick();
  assert.equal(reports.length, 1);
  assert.match(reports[0]!, /started in a cloud box.*w1:t2/);
  assert.ok(String(reports[0]).includes(out.id));
});

test('a failed start is reported with the reason and never throws', async () => {
  const reports: string[] = [];
  spawnInBackground({ key: 'w:b', title: 'B', run: () => Promise.reject(new Error('cloud cap reached')), report: (m) => void reports.push(m) });
  await tick();
  assert.equal(reports.length, 1);
  assert.match(reports[0]!, /could not start in a cloud box: cloud cap reached.*runner: local/);
});

test('a second call for the same Session while it is being made returns the same id and starts one box', async () => {
  let starts = 0;
  let done!: (v: unknown) => void;
  const mk = () => spawnInBackground({ key: 'w:c', title: 'C', run: () => { starts++; return new Promise((r) => (done = r)); }, report: () => {} });
  const first = mk();
  const second = mk();
  assert.equal(second.id, first.id);
  assert.equal(second.duplicate, true);
  assert.equal(starts, 1);
  done(null);
  await tick();
  assert.notEqual(mk().id, first.id, 'once it ended, the same title can start again');
  done(null);
});

test('a report that throws does not escape as an unhandled rejection', async () => {
  spawnInBackground({ key: 'w:d', title: 'D', run: async () => 1, report: () => { throw new Error('report broke'); } });
  await tick();
});
