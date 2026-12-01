import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Orchestrator, Workspace } from '@shephrd/shared';
import { startProjectAs } from './projects.ts';
import type { Caller } from './scope.ts';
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

test('a local Project spawns a local Worker from its own branch', async () => {
  const { d, seen } = deps();
  const out = await spawnWorker(caller(localProject, 'project', 'wH:p2'), readWorkerArgs({ title: 'Slice B', brief: 'Do B.', branch: 'fix/b' }), d);
  assert.deepEqual(out, { workerId: 'wW', paneId: 'wW:p1', tabId: 'wW:t1', parentPaneId: 'wH:p2', branch: 'fix/b', base: 'feat/local-cd34', runner: 'local' });
  assert.equal(seen.cloud.length, 0);
  assert.equal((seen.local[0] as { parentPaneId: string }).parentPaneId, 'wH:p2');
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
