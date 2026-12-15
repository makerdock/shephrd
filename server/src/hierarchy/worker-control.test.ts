import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Orchestrator, SpawnedAgent, Workspace } from '@shephrd/shared';
import { type WorkerControlDeps, closeWorker, messageWorker } from './worker-control.ts';
import type { Caller } from './scope.ts';

const worker = (over: Partial<SpawnedAgent>) => ({ paneId: 'wH:p36', workspaceId: 'wH', kind: 'claude', harness: 'claude', role: 'task', status: 'idle', topic: '', runner: 'cloud', box: 'box-1', ...over }) as SpawnedAgent;
const caller = (spawned: SpawnedAgent[], level: Caller['level'] = 'project'): Caller => ({ paneId: 'wH:p5', level, workspace: { id: 'wH' } as Workspace, orchestrator: { id: 'wH:t5', workspaceId: 'wH', spawned } as unknown as Orchestrator });

function deps(over: Partial<WorkerControlDeps> = {}) {
  const calls: string[] = [];
  const d: WorkerControlDeps = {
    release: async (box, o) => (calls.push(`release ${box} ${o.discard}`), { released: true, deleted: true }),
    unsaved: async () => [],
    cwdOf: () => '/wt',
    closePane: async (p) => void calls.push(`closePane ${p}`),
    removeWorktree: async (w) => void calls.push(`removeWorktree ${w}`),
    scratch: (where) => (calls.push(`scratch ${JSON.stringify(where)}`), () => void calls.push('free scratch')),
    prompt: async (p, t) => void calls.push(`prompt ${p} ${t}`),
    acted: () => {},
    ...over,
  };
  return { d, calls };
}

test('close_worker releases the box and closes the pane', async () => {
  const { d, calls } = deps();
  const out = await closeWorker(caller([worker({})]), { worker: 'wH:p36' }, d);
  assert.deepEqual(calls, ['release box-1 false', 'closePane wH:p36']);
  assert.equal(out.boxDeleted, true);
});

test('close_worker refuses with 409 on unpushed work and leaves the pane; discard overrides', async () => {
  const { d, calls } = deps({ release: async (b, o) => (o.discard ? { released: true, deleted: true } : { released: false, reason: 'the cloud box has 2 unpushed commits. Have it commit, push and open a PR, or close with discard: true to drop it.', branch: 'feat/t1' }) });
  await assert.rejects(closeWorker(caller([worker({})]), { worker: 'wH:p36' }, d), (e: { status: number; message: string }) => e.status === 409 && /2 unpushed commits on feat\/t1/.test(e.message));
  assert.deepEqual(calls, []);
  await closeWorker(caller([worker({})]), { worker: 'wH:p36', discard: true }, d);
  assert.deepEqual(calls, ['closePane wH:p36']);
});

test('close_worker on a local Worker checks its worktree', async () => {
  const local = worker({ runner: 'local', box: undefined, workspaceId: 'wW' });
  const dirty = deps({ unsaved: async () => ['1 uncommitted file'] });
  await assert.rejects(closeWorker(caller([local]), { worker: 'wH:p36' }, dirty.d), (e: { status: number }) => e.status === 409);
  const clean = deps();
  await closeWorker(caller([local]), { worker: 'wH:p36' }, clean.d);
  assert.deepEqual(clean.calls, ['scratch {"pane":"wH:p36","workspace":"wW"}', 'removeWorktree wW', 'free scratch']);
});

test('only a Project agent, only its own Workers', async () => {
  const { d } = deps();
  await assert.rejects(closeWorker(caller([worker({})], 'worker'), { worker: 'wH:p36' }, d), (e: { status: number }) => e.status === 403);
  await assert.rejects(closeWorker(caller([worker({})]), { worker: 'wH:p99' }, d), (e: { status: number }) => e.status === 404);
  await assert.rejects(messageWorker(caller([]), { worker: 'wH:p36', text: 'hi' }, d), (e: { status: number }) => e.status === 404);
});

test('message_worker types the text into the Worker', async () => {
  const { d, calls } = deps();
  const out = await messageWorker(caller([worker({})]), { worker: 'wH:p36', text: ' rebase on main ' }, d);
  assert.equal(out.delivered, 'wH:p36');
  assert.deepEqual(calls, ['prompt wH:p36 [shephrd] Message from your Project agent: rebase on main']);
});
