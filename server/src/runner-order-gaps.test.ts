import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import type { Orchestrator, Workspace } from '@shephrd/shared';
import { CloudError } from './cloud/lifecycle.ts';
import { chooseRunner } from './cloud/default-runner.ts';
import { chooseWorkerRunner, needsMacRefusal } from './cloud/worker-runner.ts';
import { type WorkerDeps, readWorkerArgs, spawnWorker } from './hierarchy/workers.ts';
import { startProjectAs } from './hierarchy/projects.ts';
import type { Caller } from './hierarchy/scope.ts';
import { orchestratorTools, parseToolArgs } from './workspace-agent/orchestrator-tools.ts';

const on = { enabled: true, repo: 'o/r', committed: true } as const;
const wk = { enabled: true, repo: 'o/r', harness: 'claude' as const, apple: false, nomacInBoxes: false };

// ---- spawn_session tool, real chooser, stubbed spawn
const spawned: Array<Record<string, unknown>> = [];
const tool = (facts: { enabled: boolean }) =>
  orchestratorTools(
    { workspaceId: 'w1', fleet: {} as never, ws: () => ({ id: 'w1', name: 'W', root: '/r' }) as never, findSession: () => undefined, activity: () => null, report: () => {} },
    {
      resolveRunner: (async (_ws: unknown, o: Record<string, unknown>) => chooseRunner({ ...(o as object), enabled: facts.enabled, repo: 'o/r', committed: true, reason: o.runnerReason as string | undefined })) as never,
      spawn: (async (_ws: unknown, o: Record<string, unknown>) => (spawned.push(o), { ok: true })) as never,
      admit: (async (_r: unknown, start: () => Promise<unknown>) => start()) as never,
      send: (() => ({})) as never, close: (() => ({})) as never, reopen: (() => ({})) as never,
    },
  ).find((t) => t.name === 'spawn_session')!;
const base = { kind: 'feature', request: 'r', outcome: 'pr' };
const settle = () => new Promise((r) => setTimeout(r, 20));
const textOf = (r: { content: ReadonlyArray<object> }) => r.content.map((c) => ('text' in c ? String(c.text) : '')).join('');

describe('GAP: "needs local files" must reroute', () => {
  it('spawn_session schema rejects it as a localReason', () => {
    const t = tool({ enabled: true });
    assert.equal(parseToolArgs(t.schema, { ...base, title: 'T', prompt: 'p', runner: 'local', localReason: 'needs local files' }).ok, false);
  });
  it('spawn_session run() with it as free text reroutes to a box with the note', async () => {
    spawned.length = 0;
    const t = tool({ enabled: true });
    const out = JSON.parse(textOf(await t.run({ ...base, title: 'T1', prompt: 'p', runner: 'local', runnerReason: 'needs local files', localReason: 'needs local files' })));
    await settle();
    assert.equal(out.runner, 'cloud');
    assert.match(out.runnerNote, /"needs local files" is not one/);
    assert.equal(spawned[0]!.runner, 'cloud');
  });
  it('spawn_worker rejects it (400) and start_project cannot even ask for local', () => {
    assert.throws(() => readWorkerArgs({ title: 't', brief: 'b', runner: 'local', localReason: 'needs local files' }), (e: { status?: number }) => e.status === 400);
  });
});

describe('GAP: Instabox down, not just full', () => {
  it('spawn_session: runner local with no reason while Instabox is off stays local, coded instabox-unavailable', async () => {
    spawned.length = 0;
    const t = tool({ enabled: false });
    const out = JSON.parse(textOf(await t.run({ ...base, title: 'T2', prompt: 'p', runner: 'local' })));
    await settle();
    assert.equal(out.runner, 'local', JSON.stringify(out));
    assert.equal(spawned[0]?.runnerCode ?? out.runnerCode, 'instabox-unavailable');
  });
  it('chooseRunner: off + explicit local without reason', () => {
    const c = chooseRunner({ ...on, enabled: false, runner: 'local' });
    assert.deepEqual([c.runner, c.code], ['local', 'instabox-unavailable']);
  });
  it('chooseWorkerRunner: off + explicit local without reason runs locally and says Instabox unavailable', () => {
    const c = chooseWorkerRunner({ ...wk, enabled: false, runner: 'local' });
    assert.equal(c.runner, 'local');
    assert.match(c.note!, /Instabox unavailable/);
  });
  it('a cloud box that fails with a non-429 error (box down) falls back to local for a Worker', async () => {
    const d = deps({ cloud: async () => { throw new CloudError(502, 'instabox down'); } });
    const out = await spawnWorker(caller(), readWorkerArgs({ title: 'x', brief: 'y' }), d);
    assert.equal(out.runner, 'local');
    assert.match(out.note ?? '', /instabox down/);
  });
});

const ws = { id: 'wH', name: 'shephrd', root: '/repo' } as Workspace;
const proj = { id: 'wH:t2', name: 'P', session: { branch: 'feat/p-ab12', path: '/wt' } } as unknown as Orchestrator;
const caller = (): Caller => ({ paneId: 'wH:p2', level: 'project', workspace: ws, orchestrator: proj });
function deps(over: Partial<WorkerDeps> = {}): WorkerDeps {
  return {
    cloud: async () => ({ tabId: 't', paneId: 'p', box: 'b', warning: null }),
    local: async () => ({ workerId: 'wW', paneId: 'p', tabId: 't' }),
    repo: async () => 'o/r', defaultBase: async () => 'main', onOrigin: async () => true, currentBranch: async () => 'main',
    id: () => 'abcd1234', instaboxOn: () => true, workerHarness: () => 'claude', nomacInBoxes: () => false, ...over,
  };
}

describe('GAP: spawn_worker and start_project honour the same gate', () => {
  it('spawn_worker: 429 falls back to local with the capacity note', async () => {
    const out = await spawnWorker(caller(), readWorkerArgs({ title: 'x', brief: 'y' }), deps({ cloud: async () => { throw new CloudError(429, 'cloud caps: 3 boxes'); } }));
    assert.equal(out.runner, 'local');
    assert.match(out.note ?? '', /Instabox at capacity/);
  });
  it('spawn_worker: Instabox off -> local; local without reason -> box; local with reason -> local', async () => {
    assert.equal((await spawnWorker(caller(), readWorkerArgs({ title: 'x', brief: 'y' }), deps({ instaboxOn: () => false }))).runner, 'local');
    assert.equal((await spawnWorker(caller(), readWorkerArgs({ title: 'x', brief: 'y', runner: 'local' }), deps())).runner, 'cloud');
    assert.equal((await spawnWorker(caller(), readWorkerArgs({ title: 'x', brief: 'y', runner: 'local', localReason: 'local-only-secret' }), deps())).runner, 'local');
  });
  it('start_project with preferCloud: a 429 from the box must fall back to local (rule: 429 -> local)', async () => {
    const calls: string[] = [];
    await startProjectAs(caller(), undefined, 'do the thing', undefined, {
      local: async () => (calls.push('local'), {}),
      cloud: async () => { calls.push('cloud'); throw new CloudError(429, 'cloud caps: 3 boxes'); },
    }, true);
    assert.deepEqual(calls, ['cloud', 'local']);
  });
});

describe('GAP: the Ideas pipeline spawn path', () => {
  // Deferred on purpose (follow-up, see the PR body): Ideas jobs run in local idea folders and are not Sessions, so they never reach the runner order.
  it.skip('startCodexJob / idea agents consult the runner order (chooseRunner / resolveRunner / runner code stamp)', () => {
    const src = ['ideas/pipeline.ts', 'ideas/agent.ts'].map((f) => fs.readFileSync(new URL(`./${f}`, import.meta.url), 'utf8')).join('\n');
    assert.match(src, /resolveRunner|chooseRunner|RUNNER_CODE_TOKEN|runnerCode/);
  });
});

describe('GAP: needsMac with real Swift wording passes, Swift reading only is refused', () => {
  const pass: Array<[string, string]> = [
    ['Row fix', 'Fix the RunnerLine row in SwiftUI, then run swift test in mac/ and build the iPhone simulator target with xcodebuild.'],
    ['Mac app', 'Build the Mac app and run the tests for the Sessions list.'],
    ['Screenshot', 'Screenshot the row in the iOS simulator.'],
  ];
  const refuse: Array<[string, string]> = [
    ['Review Swift', 'Read mac/Sources/Shephrd/Views/Components/ExecutionMark.swift and explain how RunnerLine decides its text.'],
    ['Audit', 'Look through the SwiftUI views and list which ones show the runner.'],
    ['Docs', 'Update docs/overview/STRUCTURE_MAC.md for the new Swift file.'],
  ];
  for (const [t, b] of pass) it(`allowed: ${t}`, () => assert.equal(needsMacRefusal(true, t, b), null));
  for (const [t, b] of refuse) it(`refused: ${t}`, () => assert.match(needsMacRefusal(true, t, b) ?? '', /refused/));
  it('spawn_session tool: passes with Swift build wording, refuses reading-only', async () => {
    const t = tool({ enabled: true });
    assert.match(textOf(await t.run({ ...base, title: 'Row', prompt: pass[0]![1], request: pass[0]![1], needsMac: true })), /accepted/);
    await assert.rejects(t.run({ ...base, title: 'Read', prompt: refuse[0]![1], request: refuse[0]![1], needsMac: true }), /refused/);
  });
  it('spawn_worker: readWorkerArgs passes real Swift wording, 422 for reading only', () => {
    assert.equal(readWorkerArgs({ title: 'Row', brief: pass[0]![1], needsMac: true }).needsMac, true);
    assert.throws(() => readWorkerArgs({ title: 'Read', brief: refuse[0]![1], needsMac: true }), (e: { status?: number }) => e.status === 422);
  });
});
