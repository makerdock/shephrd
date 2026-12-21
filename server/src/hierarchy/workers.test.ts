import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Orchestrator, Workspace } from '@shephrd/shared';
import { startProjectAs } from './projects.ts';
import type { Caller } from './scope.ts';
import { CloudError } from '../cloud/lifecycle.ts';
import { type WorkerDeps, readWorkerArgs, spawnWorker } from './workers.ts';

const ws = { id: 'wH', name: 'shephrd', root: '/repo' } as Workspace;
const cloudProject = { id: 'wH:t11', name: 'Cloud parity', session: { branch: 'feat/cloud-parent-ab12', cloud: { box: 'box-1', provider: 'instabox' } } } as unknown as Orchestrator;
const localProject = { id: 'wH:t2', name: 'Local work', session: { branch: 'feat/local-cd34', path: '/wt/local' } } as unknown as Orchestrator;
const caller = (orchestrator: Orchestrator, level: Caller['level'] = 'project', paneId = 'wH:p11'): Caller => ({ paneId, level, workspace: ws, orchestrator });

function deps(over: Partial<WorkerDeps> = {}) {
  const seen: { cloud: unknown[]; local: unknown[] } = { cloud: [], local: [] };
  const d: WorkerDeps = {
    cloud: async (input) => {
      seen.cloud.push(input);
      return { tabId: 'wH:t12', paneId: 'wH:p12', box: 'box-2', warning: null };
    },
    local: async (input) => {
      seen.local.push(input);
      return { workerId: 'wW', paneId: 'wW:p1', tabId: 'wW:t1' };
    },
    repo: async () => 'makerdock/shephrd',
    defaultBase: async () => 'main',
    onOrigin: async () => true,
    currentBranch: async () => 'feat/checked-out',
    id: () => 'abcd1234',
    instaboxOn: () => true,
    workerHarness: () => 'claude',
    nomacInBoxes: () => false,
    ...over,
  };
  return { d, seen };
}

test('a cloud Project spawns a cloud Worker stamped under its own pane, cut from its branch when that is pushed', async () => {
  const { d, seen } = deps();
  const out = await spawnWorker(caller(cloudProject), readWorkerArgs({ title: 'Slice A', brief: 'Do A.' }), d);
  assert.deepEqual(out, { workerId: 'wk_abcd1234', paneId: 'wH:p12', tabId: 'wH:t12', parentPaneId: 'wH:p11', branch: 'feat/slice-a-1234', base: 'feat/cloud-parent-ab12', runner: 'cloud', box: 'box-2', warning: null });
  assert.equal(seen.local.length, 0);
  const input = seen.cloud[0] as { parentPaneId: string; brief: string; repo: string };
  assert.equal(input.parentPaneId, 'wH:p11');
  assert.equal(input.repo, 'makerdock/shephrd');
  assert.match(input.brief, /^Do A\.\n\n---\nYou are a Worker in Shephrd, spawned by the Project agent "Cloud parity"/);
});

test("a cloud Project whose branch isn't on origin cuts the Worker from the default branch; an explicit base wins", async () => {
  const { d } = deps({ onOrigin: async () => false });
  assert.equal((await spawnWorker(caller(cloudProject), readWorkerArgs({ title: 'x', brief: 'y' }), d)).base, 'main');
  assert.equal((await spawnWorker(caller(cloudProject), readWorkerArgs({ title: 'x', brief: 'y', base: 'release/1', branch: 'feat/mine' }), d)).base, 'release/1');
});

test('a local Project spawns its Worker on an Instabox box by default, cut from its branch when that is pushed', async () => {
  const { d, seen } = deps();
  const out = await spawnWorker(caller(localProject, 'project', 'wH:p2'), readWorkerArgs({ title: 'Slice B', brief: 'Do B.', branch: 'fix/b' }), d);
  assert.deepEqual(out, { workerId: 'wk_abcd1234', paneId: 'wH:p12', tabId: 'wH:t12', parentPaneId: 'wH:p2', branch: 'fix/b', base: 'feat/local-cd34', runner: 'cloud', box: 'box-2', warning: null });
  assert.equal(seen.local.length, 0);
  assert.equal((seen.cloud[0] as { parentPaneId: string }).parentPaneId, 'wH:p2');
});

test("a local Project's unpushed branch can't be cut from in a box: the Worker is cut from the default branch, with a warning", async () => {
  const { d } = deps({ onOrigin: async () => false });
  const out = await spawnWorker(caller(localProject), readWorkerArgs({ title: 'x', brief: 'y' }), d);
  assert.equal(out.runner, 'cloud');
  assert.equal(out.base, 'main');
  assert.match(out.warning ?? '', /feat\/local-cd34 isn't on origin/);
});

test('runner: local forces this machine, from its own branch, with the reason stamped', async () => {
  const { d, seen } = deps();
  const out = await spawnWorker(caller(cloudProject, 'project', 'wH:p2'), readWorkerArgs({ title: 'Slice B', brief: 'Do B.', branch: 'fix/b', runner: 'local', localReason: 'user-asked' }), d);
  assert.equal(out.runner, 'local');
  assert.equal(out.base, 'feat/cloud-parent-ab12');
  assert.match(out.note ?? '', /local on purpose \(user-asked\)/);
  assert.equal(seen.cloud.length, 0);
  assert.equal((seen.local[0] as { note: string }).note, out.note);
});

test('Instabox off, no GitHub origin, or another harness: local, saying why', async () => {
  for (const [over, re] of [
    [{ instaboxOn: () => false }, /turned off in Settings/],
    [{ repo: async () => null }, /no GitHub origin/],
    [{ workerHarness: () => 'codex' as const }, /Claude Code only/],
  ] as const) {
    const { d, seen } = deps(over);
    const out = await spawnWorker(caller(localProject), readWorkerArgs({ title: 'x', brief: 'y' }), d);
    assert.equal(out.runner, 'local');
    assert.match(out.note ?? '', re);
    assert.equal(seen.cloud.length, 0);
    assert.equal(seen.local.length, 1);
  }
});

test('over the caps or a failing box start falls back to local with that reason; an explicit runner: cloud errors instead', async () => {
  const { d, seen } = deps({
    cloud: async () => {
      throw new CloudError(429, '4 cloud boxes are already running');
    },
  });
  const out = await spawnWorker(caller(localProject), readWorkerArgs({ title: 'x', brief: 'y' }), d);
  assert.equal(out.runner, 'local');
  assert.match(out.note ?? '', /Instabox at capacity \(4 cloud boxes are already running\)/);
  assert.equal(seen.local.length, 1);
  await assert.rejects(spawnWorker(caller(localProject), readWorkerArgs({ title: 'x', brief: 'y', runner: 'cloud' }), d), /already running/);
});

test('Swift work stays local when NoMac is not signed in here (brief points at docs/nomac.md); with a key it goes to a box, whose brief explains NoMac', async () => {
  const brief = 'Fix the tab strip in mac/Sources and run swift build.';
  const a = deps();
  const local = await spawnWorker(caller(localProject), readWorkerArgs({ title: 'Tab strip', brief }), a.d);
  assert.equal(local.runner, 'local');
  assert.match(local.note ?? '', /needs NoMac/);
  assert.match((a.seen.local[0] as { brief: string }).brief, /docs\/nomac\.md/);
  // The Linux iOS simulator is named before NoMac in a local brief (it runs the iPhone app for less); a box has no Instabox sign-in, so its brief has none.
  const localBrief = (a.seen.local[0] as { brief: string }).brief;
  assert.ok(localBrief.indexOf('docs/linuxsim.md') > 0 && localBrief.indexOf('docs/linuxsim.md') < localBrief.indexOf('docs/nomac.md'));
  const b = deps({ nomacInBoxes: () => true });
  const cloud = await spawnWorker(caller(localProject), readWorkerArgs({ title: 'Tab strip', brief }), b.d);
  assert.equal(cloud.runner, 'cloud');
  const input = b.seen.cloud[0] as { brief: string };
  assert.match(input.brief, /NOMAC_API_KEY.*never print/);
  assert.ok(!input.brief.includes('linuxsim'));
});

test("scope decides, unchanged: a Worker can't spawn Workers, the Workspace agent starts Projects instead", async () => {
  const { d, seen } = deps();
  await assert.rejects(spawnWorker(caller(cloudProject, 'worker', 'wH:p12'), readWorkerArgs({ title: 'x', brief: 'y' }), d), (e: Error & { status?: number }) => e.status === 403 && /Worker can't spawn/.test(e.message));
  await assert.rejects(spawnWorker(caller(localProject, 'workspace'), readWorkerArgs({ title: 'x', brief: 'y' }), d), (e: Error & { status?: number }) => e.status === 403 && /start_project/.test(e.message));
  assert.equal(seen.cloud.length + seen.local.length, 0);
});

test('args from a box are validated: title and brief required, brief capped, branch names checked, never main', () => {
  for (const [body, re] of [
    [{ brief: 'y' }, /title is required/],
    [{ title: 'x' }, /brief is required/],
    [{ title: 'x', brief: 'y'.repeat(20_001) }, /over 20000/],
    [{ title: 'x', brief: 'y', branch: '-rf' }, /branch: not a valid/],
    [{ title: 'x', brief: 'y', branch: 'a/../b' }, /branch: not a valid/],
    [{ title: 'x', brief: 'y', branch: 'main' }, /never works on main/],
    [{ title: 'x', brief: 'y', base: "x' ; rm" }, /base: not a valid/],
    [{ title: 'x', brief: 'y', runner: 'mars' }, /runner: 'local' or 'cloud'/],
  ] as const) {
    assert.throws(() => readWorkerArgs(body), (e: Error & { status?: number }) => e.status === 400 && re.test(e.message), JSON.stringify(body).slice(0, 60));
  }
  assert.equal(readWorkerArgs({ title: '  a\n  long   title ' + 'z'.repeat(200), brief: ' b ' }).title.length, 80);
});

test('start_project from a box starts a cloud Session; from a local pane, the local tab', async () => {
  const calls: string[] = [];
  const starters = {
    local: async () => void calls.push('local'),
    cloud: async (_ws: Workspace, p: { title: string; prompt: string; request: string }) => void calls.push(`cloud:${p.title}:${p.request}`),
  };
  await startProjectAs({ workspace: ws, orchestrator: cloudProject }, 'claude', 'Build the thing\nmore', 'Thing', starters);
  await startProjectAs({ workspace: ws, orchestrator: localProject }, 'claude', 'Build it', undefined, starters);
  assert.deepEqual(calls, ['cloud:Thing:Build the thing', 'local']);
  assert.throws(() => startProjectAs({ workspace: ws, orchestrator: cloudProject }, 'codex', 'x', undefined, starters), /Claude Code only/);
});

test('start_project from a local pane goes to a box when Instabox is on for Sessions', async () => {
  const calls: string[] = [];
  const starters = { local: async () => void calls.push('local'), cloud: async () => void calls.push('cloud') };
  await startProjectAs({ workspace: ws, orchestrator: localProject }, undefined, 'Build it', undefined, starters, true);
  await startProjectAs({ workspace: ws, orchestrator: localProject }, undefined, 'Build it', undefined, starters, false);
  assert.deepEqual(calls, ['cloud', 'local']);
});

test('todoId: validated, and handed to the box or the local Worker so its pane is stamped shephrd_todo', async () => {
  assert.equal(readWorkerArgs({ title: 'x', brief: 'y' }).todoId, undefined);
  assert.equal(readWorkerArgs({ title: 'x', brief: 'y', todoId: '' }).todoId, undefined);
  assert.equal(readWorkerArgs({ title: 'x', brief: 'y', todoId: 'CAP-331' }).todoId, 'CAP-331');
  assert.throws(() => readWorkerArgs({ title: 'x', brief: 'y', todoId: 'T 2' }), /todoId/);
  assert.throws(() => readWorkerArgs({ title: 'x', brief: 'y', todoId: 'x'.repeat(65) }), /todoId/);
  assert.throws(() => readWorkerArgs({ title: 'x', brief: 'y', todoId: 7 }), /todoId/);

  const cloud = deps();
  await spawnWorker(caller(cloudProject), readWorkerArgs({ title: 'T2 rows', brief: 'y', todoId: 'T2' }), cloud.d);
  assert.equal((cloud.seen.cloud[0] as { todoId?: string }).todoId, 'T2');
  const local = deps();
  await spawnWorker(caller(localProject), readWorkerArgs({ title: 'T2 rows', brief: 'y', todoId: 'T2', runner: 'local', localReason: 'user-asked' }), local.d);
  assert.equal((local.seen.local[0] as { todoId?: string }).todoId, 'T2');
});
