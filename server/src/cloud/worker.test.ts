import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Orchestrator, Workspace } from '@shephrd/shared';
import { describeScope } from '../hierarchy/scope.ts';
import { buildWorkspaces, normalizeSnapshot } from '../herdr/model.ts';
import type { RawHerdrSnapshot } from '../herdr/types.ts';
import { CloudBridge } from './bridge.ts';
import { CloudBoxes, CloudError } from './lifecycle.ts';
import { FakeProvider, type CreateBoxOptions } from './provider.ts';
import { type MirrorHerdr, cloudWorkerFooter, cloudWorkerPanes, startCloudWorker } from './session.ts';

// spawn_worker from a cloud Project, end to end against FakeProvider and a recording herdr: no real box, no herdr.

const settings = () => ({ snapshot: 'shephrd-base-1', template: null, vcpus: 2, memMib: 4096, autoSuspendMin: 10, deleteAfterHours: 48 });
const ws = { id: 'wH', name: 'shephrd', root: '/repo' } as Workspace;

/** A herdr that records tabs and stamps, so the test can rebuild the snapshot herdr would then send. */
function fakeHerdr() {
  let n = 10;
  const tabs: { tabId: string; paneId: string; label: string; tokens: Record<string, string>; closed: boolean; typed: string[] }[] = [];
  const h: MirrorHerdr = {
    createTab: async (_w, _cwd, label) => {
      n++;
      const t = { tabId: `wH:t${n}`, paneId: `wH:p${n}`, label, tokens: {}, closed: false, typed: [] as string[] };
      tabs.push(t);
      return { tabId: t.tabId, paneId: t.paneId };
    },
    stampPane: async (paneId, tokens) => void Object.assign(tabs.find((t) => t.paneId === paneId)!.tokens, tokens),
    closeTab: async (tabId) => void (tabs.find((t) => t.tabId === tabId)!.closed = true),
    waitForShell: async () => {},
    sendText: async (paneId, text) => void tabs.find((t) => t.paneId === paneId)!.typed.push(text),
    sendKeys: async () => {},
    reportWorking: async () => {},
  };
  return { h, tabs };
}

function setup(maxBoxes = 4) {
  const p = new FakeProvider();
  p.handlers.push({ match: 'SHEPHRD_PREWORK_OK', reply: () => ({ code: 0, stdout: 'SHEPHRD_PREWORK_OK\n', stderr: '' }) });
  const boxes = new CloudBoxes(p, { caps: () => ({ maxBoxes, dailyUsd: 5 }), settings });
  const bridge = new CloudBridge(p, { loopback: async () => ({ status: 200, body: {} }), reportState: async () => {} });
  const herdr = fakeHerdr();
  return { p, boxes, bridge, herdr, rt: { boxes, bridge } };
}

/** The parent: a cloud Session's box and its mirror tab (as `spawnCloud` stamps it). */
async function parentSession(s: ReturnType<typeof setup>) {
  const { box } = await s.boxes.start({ sessionId: 'r_parent', workspaceId: 'wH', repo: 'makerdock/shephrd', branch: 'feat/cloud-parent-ab12', base: 'main', brief: 'Project brief' });
  const tab = await s.herdr.h.createTab('wH', '/repo', '☁︎ Cloud parity');
  await s.herdr.h.stampPane(tab.paneId, { shephrd_parent: 'wH', shephrd_request: 'r_parent', shephrd_kind: 'feature', shephrd_branch: 'feat/cloud-parent-ab12', shephrd_runner: 'cloud', shephrd_box: box.id });
  s.bridge.track(box.id, tab.paneId);
  return { box, paneId: tab.paneId };
}

const worker = (parentPaneId: string, n = 1) => ({
  ws,
  parentPaneId,
  workerId: `wk_0000000${n}`,
  title: `Worker ${n}`,
  branch: `feat/worker-${n}`,
  base: 'feat/cloud-parent-ab12',
  repo: 'makerdock/shephrd',
  brief: `Do slice ${n}.${cloudWorkerFooter('Cloud parity', 'feat/cloud-parent-ab12')}`,
});

/** The herdr snapshot the recorded tabs make: every mirror pane runs Claude. */
function snapshotOf(tabs: ReturnType<typeof fakeHerdr>['tabs']): RawHerdrSnapshot {
  const live = tabs.filter((t) => !t.closed);
  return {
    version: 'test',
    protocol: 19,
    workspaces: [{ workspace_id: 'wH', label: 'shephrd', number: 1, agent_status: 'working', tab_count: live.length, pane_count: live.length }],
    tabs: live.map((t, i) => ({ tab_id: t.tabId, workspace_id: 'wH', label: t.label, number: i + 1, agent_status: 'working', pane_count: 1 })),
    panes: live.map((t) => ({ pane_id: t.paneId, tab_id: t.tabId, workspace_id: 'wH', cwd: '/repo', agent_status: 'working', tokens: t.tokens })),
    layouts: [],
    agents: live.map((t) => ({ agent: 'claude', agent_status: 'working', cwd: '/repo', pane_id: t.paneId, tab_id: t.tabId, workspace_id: 'wH', tokens: t.tokens })),
  };
}

test('spawn_worker from a box: a second, sibling box labelled with its parent, its own stamped mirror tab, tracked by the bridge', async () => {
  const s = setup();
  const parent = await parentSession(s);
  const out = await startCloudWorker(worker(parent.paneId), s.rt, s.herdr.h);

  // A second box, made by the core through the provider (not inside the first: the parent box ran no create).
  assert.equal(s.p.boxes.size, 2);
  assert.notEqual(out.box, parent.box.id);
  const creates = s.p.calls.filter((c) => c.op === 'create').map((c) => c.args[0] as CreateBoxOptions);
  assert.equal(creates.length, 2);
  assert.deepEqual(creates[1]!.meta, { shephrd: '1', shephrd_session: 'wk_00000001', shephrd_workspace: 'wH', shephrd_role: 'worker', shephrd_parent_pane: parent.paneId });
  assert.equal(creates[1]!.env.SHEPHRD_PARENT_PANE, parent.paneId);
  assert.equal(creates[1]!.env.SHEPHRD_ROLE, 'worker');
  // The box gets Secret names only: no Instabox credential, nothing that could make a box.
  assert.deepEqual(creates[1]!.secrets, ['CLAUDE_CODE_OAUTH_TOKEN', 'GH_TOKEN']);
  assert.ok(!Object.keys(creates[1]!.env).some((k) => /INSTABOX/i.test(k)));
  // Prework cut the Worker's branch from the Project's.
  const prework = s.p.calls.filter((c) => c.op === 'exec' && c.args[0] === out.box).map((c) => c.args[1] as string)[0]!;
  assert.match(prework, /git switch --quiet -c 'feat\/worker-1' 'origin\/feat\/cloud-parent-ab12'/);
  // Its context.json says Worker (#191: session-start.mjs prints the Worker line in the box).
  const ctx = [...prework.matchAll(/echo '([A-Za-z0-9+/=]+)' \| base64 -d > "\$HOME\/\.shephrd\/context\.json"/g)].map((m) => JSON.parse(Buffer.from(m[1]!, 'base64').toString('utf8')));
  assert.deepEqual(ctx.map((c) => [c.level, c.parent]), [['worker', parent.paneId]]);

  // Its own ☁︎ mirror tab, stamped as the Project's Worker (fleet_parent), attached to its own box.
  const tab = s.herdr.tabs.find((t) => t.paneId === out.paneId)!;
  assert.equal(tab.label, '☁︎ Worker 1');
  assert.deepEqual(tab.tokens, { fleet_parent: parent.paneId, fleet_role: 'task', shephrd_branch: 'feat/worker-1', shephrd_runner: 'cloud', shephrd_box: out.box });
  assert.equal((tab.tokens as Record<string, string>).shephrd_parent, undefined, 'a Worker is not a Session of the Workspace');
  assert.deepEqual(tab.typed, [`fake-ssh ${out.box} -- tmux new-session -A -s agent`]);

  // The bridge tracks both boxes, each with its own pane.
  assert.deepEqual(
    s.bridge.tracked().map((t) => [t.boxId, t.paneId]),
    [
      [parent.box.id, parent.paneId],
      [out.box, out.paneId],
    ],
  );
});

test('the hierarchy shows the box Worker under its Project, and its pane resolves as a Worker', async () => {
  const s = setup();
  const parent = await parentSession(s);
  const out = await startCloudWorker(worker(parent.paneId), s.rt, s.herdr.h);
  const [built] = buildWorkspaces(normalizeSnapshot(snapshotOf(s.herdr.tabs)), () => 0, () => false);
  // One Orchestrator (the cloud Session): the Worker's tab is not a Project of its own.
  assert.deepEqual(
    built!.orchestrators.map((o) => o.leadPaneId),
    [parent.paneId],
  );
  const project = built!.orchestrators[0]! as Orchestrator;
  assert.deepEqual(project.session?.cloud, { box: parent.box.id, provider: 'instabox' });
  assert.deepEqual(
    project.spawned.map((w) => [w.paneId, w.role]),
    [[out.paneId, 'task']],
  );
  const view = describeScope({ paneId: parent.paneId, level: 'project', workspace: built!, orchestrator: project });
  assert.deepEqual(view.projects[0]!.workers, [{ paneId: out.paneId, kind: 'claude', role: 'task', status: 'working', topic: '' }]);
  // Boot finds the Worker panes (not Orchestrators) to re-track them and keep the reaper off their boxes.
  assert.deepEqual(cloudWorkerPanes(normalizeSnapshot(snapshotOf(s.herdr.tabs))), [{ boxId: out.box, paneId: out.paneId, parentPaneId: parent.paneId, state: 'working' }]);
});

test('caps: a Worker past SHEPHRD_CLOUD_MAX is refused with the reason, before any create and without a tab', async () => {
  const s = setup(2);
  const parent = await parentSession(s);
  await startCloudWorker(worker(parent.paneId, 1), s.rt, s.herdr.h);
  const tabsBefore = s.herdr.tabs.length;
  await assert.rejects(startCloudWorker(worker(parent.paneId, 2), s.rt, s.herdr.h), (err: Error) => {
    assert.ok(err instanceof CloudError);
    assert.equal(err.status, 429);
    assert.match(err.message, /SHEPHRD_CLOUD_MAX=2/);
    return true;
  });
  assert.equal(s.p.calls.filter((c) => c.op === 'create').length, 2);
  assert.equal(s.p.boxes.size, 2);
  assert.equal(s.herdr.tabs.length, tabsBefore);
  assert.equal(s.bridge.tracked().length, 2);
});

test('a mirror tab that fails to come up deletes the Worker box and closes the tab', async () => {
  const s = setup();
  const parent = await parentSession(s);
  s.herdr.h.sendText = async () => {
    throw new Error('pane went away');
  };
  await assert.rejects(startCloudWorker(worker(parent.paneId), s.rt, s.herdr.h), /Starting the cloud Worker's tab failed: pane went away/);
  assert.deepEqual([...s.p.boxes.keys()], [parent.box.id]);
  assert.equal(s.herdr.tabs.at(-1)!.closed, true);
  assert.equal(s.bridge.tracked().length, 1);
});
