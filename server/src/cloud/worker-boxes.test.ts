import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { Workspace } from '@shephrd/shared';
import { CloudBridge } from './bridge.ts';
import { CloudBoxes } from './lifecycle.ts';
import { FakeProvider } from './provider.ts';
import { type MirrorHerdr, startCloudWorker } from './session.ts';
import { WorkerBoxRegistry, WorkerBoxes } from './worker-boxes.ts';

const settings = () => ({ snapshot: 's', template: null, vcpus: 2, memMib: 4096, autoSuspendMin: 10, deleteAfterHours: 48 });
const ws = { id: 'wH', name: 'shephrd', root: '/repo' } as Workspace;
const PUSHED = '{"readable":true,"uncommitted":0,"unpushed":0,"upstream":1,"branch":"feat/t1"}';

function setup(unpushed = PUSHED) {
  const p = new FakeProvider();
  p.handlers.push({ match: 'SHEPHRD_PREWORK_OK', reply: () => ({ code: 0, stdout: 'SHEPHRD_PREWORK_OK\n', stderr: '' }) });
  let facts = unpushed;
  p.handlers.push({ match: 'git rev-list --count', reply: () => ({ code: 0, stdout: `${facts}\n`, stderr: '' }) });
  const boxes = new CloudBoxes(p, { caps: () => ({ maxBoxes: 4, dailyUsd: 5 }), settings, nomac: async () => null });
  const bridge = new CloudBridge(p, { loopback: async () => ({ status: 200, body: {} }), reportState: async () => {} });
  const registry = new WorkerBoxRegistry(null);
  let n = 10;
  const live = new Set<string>();
  const herdr: MirrorHerdr = { createTab: async () => ({ tabId: `wH:t${++n}`, paneId: `wH:p${n}` }), stampPane: async () => {}, closeTab: async () => {}, waitForShell: async () => {}, sendText: async () => {}, sendKeys: async () => {}, reportWorking: async () => {} };
  let now = Date.now();
  const logs: string[] = [];
  const wb = new WorkerBoxes({ registry, boxes, untrack: (b) => bridge.untrack(b), livePanes: () => live, now: () => now, graceMs: 30 * 60_000, log: (l) => logs.push(l) });
  const spawn = async (i = 1) => {
    const out = await startCloudWorker({ ws, parentPaneId: 'wH:p5', workerId: `wk_0000000${i}`, title: `T${i}`, branch: `feat/t${i}`, base: 'main', repo: 'makerdock/shephrd', brief: 'x' }, { boxes, bridge, registry }, herdr);
    live.add(out.box);
    return out;
  };
  return { p, boxes, registry, wb, spawn, live, logs, setFacts: (f: string) => (facts = f), tick: (ms: number) => (now += ms) };
}

test("a Worker's pane closing deletes its box when its work is pushed", async () => {
  const s = setup();
  const w = await s.spawn();
  const fleet = new EventEmitter();
  fleet.on('worker-gone', (e: { paneId: string }) => void s.wb.onWorkerGone(e.paneId));
  s.live.delete(w.box);
  fleet.emit('worker-gone', { paneId: w.paneId });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(s.p.boxes.size, 0);
  assert.equal(s.registry.all().length, 0);
  assert.ok(s.logs.some((l) => l.includes(w.box)));
});

test('unpushed work keeps the box and raises a card naming the branch; once pushed the sweep deletes it', async () => {
  const s = setup('{"readable":true,"uncommitted":0,"unpushed":2,"upstream":1,"branch":"feat/t1"}');
  const w = await s.spawn();
  s.live.delete(w.box);
  const out = await s.wb.onWorkerGone(w.paneId);
  assert.equal(out?.released, false);
  assert.equal(s.p.boxes.size, 1);
  const [card] = s.wb.cards();
  assert.match(card!.title, /feat\/t1/);
  assert.match(card!.summary, new RegExp(`instabox rm ${w.box}`));
  s.setFacts(PUSHED);
  s.tick(31 * 60_000);
  assert.deepEqual(await s.wb.sweep(), [w.box]);
  assert.equal(s.p.boxes.size, 0);
  assert.deepEqual(s.wb.cards(), []);
});

test('an unreadable box is never deleted', async () => {
  const s = setup('{"readable":false}');
  const w = await s.spawn();
  s.live.delete(w.box);
  assert.equal((await s.wb.onWorkerGone(w.paneId))?.released, false);
  assert.equal(s.p.boxes.size, 1);
});

test('sweep: orphans older than the grace go, younger ones, live ones and non-worker boxes stay', async () => {
  const s = setup();
  const live = await s.spawn(1);
  const orphan = await s.spawn(2);
  s.live.delete(orphan.box);
  // a Session's box with no pane is not this sweep's business
  s.p.boxes.set('box-s', { id: 'box-s', name: 'shephrd-r-1', state: 'running', meta: { shephrd: '1', shephrd_session: 'r_1' } });
  assert.deepEqual(await s.wb.sweep(), [], 'inside the grace period');
  s.tick(31 * 60_000);
  assert.deepEqual(await s.wb.sweep(), [orphan.box]);
  assert.deepEqual([...s.p.boxes.keys()].sort(), [live.box, 'box-s'].sort());
});

test('sweep does nothing while herdr cannot be read', async () => {
  const s = setup();
  const w = await s.spawn();
  const wb = new WorkerBoxes({ registry: s.registry, boxes: s.boxes, untrack: () => {}, livePanes: () => null, now: () => 9e12, graceMs: 0 });
  assert.deepEqual(await wb.sweep(), []);
  assert.ok(s.p.boxes.has(w.box));
});

test('the pushed-work check ignores regenerated cloud-parity reports', async () => {
  const { unpushedScript } = await import('./prework.ts');
  const script = unpushedScript('makerdock/shephrd');
  assert.match(script, /grep -v -E ' "\?docs\/reports\/cloud-parity\\\.'/);
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
  const dir = mkdtempSync(`${(await import('node:os')).tmpdir()}/wb-`);
  const git = (...a: string[]) => execFileSync('git', ['-C', dir, ...a], { stdio: 'pipe' });
  git('init', '-q');
  git('-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '--allow-empty', '-m', 'x');
  mkdirSync(`${dir}/docs/reports`, { recursive: true });
  writeFileSync(`${dir}/docs/reports/cloud-parity.html`, 'x');
  const run = () => JSON.parse(execFileSync('bash', ['-c', script.replace(/cd '[^']+'/, `cd '${dir}'`)], { encoding: 'utf8' }).trim().split('\n').at(-1)!);
  assert.equal(run().uncommitted, 0);
  writeFileSync(`${dir}/real.txt`, 'x');
  assert.equal(run().uncommitted, 1);
});

test('two instances share one provider: the sweep of A never deletes B\'s boxes or untagged ones', async () => {
  const p = new FakeProvider();
  p.handlers.push({ match: 'SHEPHRD_PREWORK_OK', reply: () => ({ code: 0, stdout: 'SHEPHRD_PREWORK_OK\n', stderr: '' }) });
  p.handlers.push({ match: 'git rev-list --count', reply: () => ({ code: 0, stdout: `${PUSHED}\n`, stderr: '' }) });
  const mk = (instanceId: string) => new CloudBoxes(p, { instanceId, caps: () => ({ maxBoxes: 9, dailyUsd: 5 }), settings, nomac: async () => null });
  const a = mk('inst-a');
  const b = mk('inst-b');
  const start = (c: CloudBoxes, id: string) => c.start({ sessionId: id, workspaceId: 'wH', parentPaneId: 'wH:p5', branch: `feat/${id}`, base: 'main', repo: 'makerdock/shephrd', brief: 'x' } as never);
  const boxA = (await start(a, 'a1')).box;
  const boxB = (await start(b, 'b1')).box;
  // A worker box with no instance label (made before labels existed), old enough to be swept.
  p.boxes.set('box-old', { id: 'box-old', name: 'shephrd-wk-old', state: 'running', meta: { shephrd: '1', shephrd_role: 'worker' }, createdAt: 1 });
  assert.equal(p.boxes.get(boxA.id)!.meta.shephrd_instance, 'inst-a');
  let t = Date.now();
  const sweepA = new WorkerBoxes({ registry: new WorkerBoxRegistry(null), boxes: a, untrack: () => {}, livePanes: () => new Set(), now: () => t, log: () => {} });
  await sweepA.sweep();
  t += 3 * 3600_000;
  assert.deepEqual(await sweepA.sweep(), [boxA.id]);
  assert.ok(p.boxes.has(boxB.id), "B's box survives A's sweep");
  assert.ok(p.boxes.has('box-old'), 'an untagged box survives');
  // Closing by id is refused for a foreign or untagged box too, even with discard.
  for (const id of [boxB.id, 'box-old']) {
    const out = await a.close(id, 'makerdock/shephrd', { discard: true });
    assert.equal(out.closed, false);
  }
  assert.ok(p.boxes.has(boxB.id) && p.boxes.has('box-old'));
  assert.equal(p.calls.filter((c) => c.op === 'remove').length, 1);
});

test("an untagged box recorded in A's data dir is reaped by A, and never touched by B", async () => {
  const p = new FakeProvider();
  p.handlers.push({ match: 'git rev-list --count', reply: () => ({ code: 0, stdout: `${PUSHED}\n`, stderr: '' }) });
  // Made before the instance label existed: no shephrd_instance. A's registry records it; B's data dir has never seen it.
  p.boxes.set('box-old', { id: 'box-old', name: 'shephrd-wk-old', state: 'running', meta: { shephrd: '1', shephrd_role: 'worker' } });
  p.boxes.set('box-unknown', { id: 'box-unknown', name: 'shephrd-wk-x', state: 'running', meta: { shephrd: '1', shephrd_role: 'worker' } });
  const regA = new WorkerBoxRegistry(null);
  regA.add({ paneId: 'wH:p9', boxId: 'box-old', parentPaneId: 'wH:p5', workspaceId: 'wH', repo: 'makerdock/shephrd', branch: 'feat/old', startedAt: Date.now() });
  const regB = new WorkerBoxRegistry(null);
  const mk = (instanceId: string, reg: WorkerBoxRegistry) => new CloudBoxes(p, { instanceId, recorded: () => new Set(reg.all().map((e) => e.boxId)), settings });
  let t = Date.now();
  const sweep = (c: CloudBoxes, reg: WorkerBoxRegistry) => new WorkerBoxes({ registry: reg, boxes: c, untrack: () => {}, livePanes: () => new Set(), now: () => t, log: () => {} });
  const b = sweep(mk('inst-b', regB), regB);
  const a = sweep(mk('inst-a', regA), regA);
  await b.sweep();
  await a.sweep();
  t += 3 * 3600_000;
  assert.deepEqual(await b.sweep(), []);
  assert.equal(p.boxes.size, 2, 'B deletes nothing');
  assert.deepEqual(await a.sweep(), ['box-old']);
  assert.ok(p.boxes.has('box-unknown'), "an unrecorded untagged box is still left alone by A");
});
