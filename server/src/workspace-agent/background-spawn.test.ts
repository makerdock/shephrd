import assert from 'node:assert/strict';
import { test } from 'node:test';
import { admitInBackground, spawnInBackground } from './background-spawn.ts';

const tick = () => new Promise((r) => setImmediate(r));

test('returns {accepted, id} before the start finishes, then reports the Session', async () => {
  const reports: string[] = [];
  let done!: (v: unknown) => void;
  const out = spawnInBackground({ workspaceId: 'w', title: 'A', run: () => new Promise((r) => (done = r)), report: (m) => void reports.push(m) });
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
  spawnInBackground({ workspaceId: 'w', title: 'B', run: () => Promise.reject(new Error('cloud cap reached')), report: (m) => void reports.push(m) });
  await tick();
  assert.equal(reports.length, 1);
  assert.match(reports[0]!, /could not start in a cloud box: cloud cap reached.*runner: local/);
});

test('a second call for the same Session while it is being made returns the same id and starts one box', async () => {
  let starts = 0;
  let done!: (v: unknown) => void;
  const mk = () => spawnInBackground({ workspaceId: 'w', title: 'C', run: () => { starts++; return new Promise((r) => (done = r)); }, report: () => {} });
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
  spawnInBackground({ workspaceId: 'w', title: 'D', run: async () => 1, report: () => { throw new Error('report broke'); } });
  await tick();
});

const direct = async (start: () => Promise<unknown>) => ({ queued: false as const, result: await start() });

test('a local start is accepted as soon as it begins, and its Session is reported', async () => {
  const reports: string[] = [];
  let done!: (v: unknown) => void;
  const run = () => new Promise((r) => (done = r));
  const out = await admitInBackground({ workspaceId: 'w', title: 'L', run, admit: direct, report: (m) => void reports.push(m) });
  assert.ok('accepted' in out && out.runner === 'local' && !out.duplicate);
  const again = await admitInBackground({ workspaceId: 'w', title: 'L', run: async () => assert.fail('started twice'), admit: direct, report: (m) => void reports.push(m) });
  assert.ok('accepted' in again && again.duplicate && again.id === out.id);
  assert.deepEqual(reports, []);
  done({ orchestratorId: 'w1:t9' });
  await tick();
  assert.equal(reports.length, 1);
  assert.match(reports[0]!, /Session "L" \(spawn_\w+\) started: .*w1:t9/);
});

test('a local start that fails is reported once, and nothing escapes', async () => {
  const reports: string[] = [];
  const out = await admitInBackground({ workspaceId: 'w', title: 'LF', run: async () => { throw new Error('git refused'); }, admit: direct, report: (m) => void reports.push(m) });
  assert.ok('accepted' in out);
  await tick();
  assert.equal(reports.length, 1);
  assert.match(reports[0]!, /could not start: git refused\. Nothing was started/);
});

test('a queued launch is the answer itself; when it starts later the queue reports it, not this', async () => {
  const reports: string[] = [];
  let later!: () => Promise<unknown>;
  const out = await admitInBackground({ workspaceId: 'w', title: 'Q', run: async () => 'up', admit: async (start) => ((later = start), { queued: true as const, id: 'sq_1' }), report: (m) => void reports.push(m) });
  assert.deepEqual(out, { queued: true, id: 'sq_1' });
  assert.equal(await later(), 'up');
  await tick();
  assert.deepEqual(reports, []);
});

test('an admission that breaks before the start is the tool call failing', async () => {
  await assert.rejects(admitInBackground({ workspaceId: 'w', title: 'X', run: async () => 1, admit: async () => { throw new Error('no slots file'); }, report: () => assert.fail() }), /no slots file/);
});
