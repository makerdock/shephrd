import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { AgentStatus, Orchestrator } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { STALLED_MS, SessionStateStore, deriveHealth, rowFrom, toWire, wireSessionState } from './session-state.ts';

let seq = 0;
/** A project-level Orchestrator enough for the projection; unique ids per test by the sequence. */
function orch(over: Partial<Orchestrator> & { id?: string } = {}): Orchestrator {
  const id = over.id ?? `wT:t${++seq}`;
  return {
    id,
    workspaceId: 'wT',
    name: `Session ${id}`,
    leadPaneId: `${id.replace('t', 'p')}`,
    status: 'working',
    level: 'project',
    agents: [],
    spawned: [],
    session: { herdrWorkspaceId: 'wT', branch: 'feat/thing', path: '/x', requestId: 'req_1', kind: 'feature' },
    ...over,
  } as unknown as Orchestrator;
}

/** A fake fleet: an emitter with the snapshot list and a lastMessage. */
function fakeFleet(orchs: Orchestrator[] = [], replies: Record<string, string> = {}) {
  const em = new EventEmitter();
  const fleet = Object.assign(em, {
    orchestrators: () => orchs,
    lastMessage: async (paneId: string) => replies[paneId] ?? null,
  });
  return { fleet: fleet as unknown as Fleet, em, orchs };
}

test('a row is projected from the Orchestrator: name, kind, runner, branch, status', () => {
  const store = new SessionStateStore();
  const o = orch();
  const s = store.ensure(o);
  assert.equal(s.id, o.id);
  assert.equal(s.workspaceId, 'wT');
  assert.equal(s.kind, 'feature');
  assert.equal(s.runner, 'local');
  assert.equal(s.branch, 'feat/thing');
  assert.equal(s.status, 'working');
  assert.equal(s.openTodos, 0);
  assert.equal(s.unreadReports, 0);
  assert.equal(s.lastResponse, null);
  assert.equal(s.prUrl, null);
});

test('a cloud Session projects runner cloud', () => {
  const store = new SessionStateStore();
  const o = orch();
  (o.session as NonNullable<Orchestrator['session']>).cloud = { box: 'box-1', provider: 'instabox' };
  assert.equal(store.ensure(o).runner, 'cloud');
});

test('status events move the projection; working resets the unread count', () => {
  const store = new SessionStateStore();
  const o = orch();
  store.ensure(o);
  store.reported(o.id, 'first report');
  store.reported(o.id, 'second report');
  assert.equal(store.get(o.id)?.unreadReports, 2);
  store.status(o, 'blocked');
  assert.equal(store.get(o.id)?.status, 'blocked');
  assert.equal(store.get(o.id)?.unreadReports, 2);
  store.status(o, 'working');
  assert.equal(store.get(o.id)?.unreadReports, 0);
});

test('a report arrival is the last response and one more unread', () => {
  const store = new SessionStateStore();
  const o = orch();
  store.ensure(o);
  store.reported(o.id, 'opened the PR');
  const s = store.get(o.id)!;
  assert.equal(s.unreadReports, 1);
  assert.equal(s.lastResponse?.text, 'opened the PR');
  assert.ok(s.lastResponse.at > 0);
});

test('the first PR url sticks', () => {
  const store = new SessionStateStore();
  const o = orch();
  store.ensure(o);
  store.prOpened(o.id, 'https://github.com/x/y/pull/1');
  store.prOpened(o.id, 'https://github.com/x/y/pull/2');
  assert.equal(store.get(o.id)?.prUrl, 'https://github.com/x/y/pull/1');
});

test('closing is idempotent and done is final', () => {
  const store = new SessionStateStore();
  const o = orch();
  store.ensure(o);
  assert.ok(store.closed(o.id));
  assert.equal(store.get(o.id)?.status, 'done');
  assert.equal(store.closed(o.id), null);
  // Late events for a closed session don't reopen it: patch applies but closed stays done only when written before.
  store.touched(o.id);
  assert.equal(store.get(o.id)?.status, 'done');
});

test('serialization: the wire shape carries health and never closedAt', () => {
  const store = new SessionStateStore();
  const o = orch({ status: 'idle' as AgentStatus });
  store.ensure(o);
  const s = store.get(o.id)!;
  assert.equal(s.health, 'ok');
  assert.ok(!('closedAt' in s));
  const listed = store.list('wT').find((x) => x.id === o.id);
  assert.deepEqual(listed, s);
  // Another workspace doesn't list it.
  assert.equal(store.list('wOTHER').some((x) => x.id === o.id), false);
});

test('health is derived at read time: working with nothing heard reads stalled', () => {
  assert.equal(deriveHealth({ status: 'working', lastEventAt: 1000 }, 1000), 'ok');
  assert.equal(deriveHealth({ status: 'working', lastEventAt: 1000 }, 1000 + STALLED_MS + 1), 'stalled');
  assert.equal(deriveHealth({ status: 'idle', lastEventAt: 1000 }, 1000 + STALLED_MS * 4), 'ok');
  assert.equal(deriveHealth({ status: 'unknown', lastEventAt: 1 }, 2), 'unknown');
});

test('rowFrom and toWire are pure and round-trip', () => {
  const o = orch();
  const row = rowFrom(o, 5000);
  assert.equal(row.lastEventAt, 5000);
  const wire = toWire(row, 5000);
  assert.equal(wire.health, 'ok');
  assert.ok(!('closedAt' in wire));
});

test('fleet events drive the projection: added, status with reply, removed', async () => {
  const o = orch();
  const { fleet, em } = fakeFleet([o], { [o.leadPaneId]: 'done with the thing' });
  const store = new SessionStateStore();
  wireSessionState(fleet, store);

  em.emit('orchestrator-added', { orchestrator: o });
  assert.equal(store.get(o.id)?.status, 'working');

  em.emit('agent-status', { orchestrator: o, agent: { paneId: o.leadPaneId }, from: 'working', to: 'idle' });
  assert.equal(store.get(o.id)?.status, 'idle');
  // The closing reply arrives over the async lastMessage read.
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(store.get(o.id)?.lastResponse?.text, 'done with the thing');

  // A worker moving bumps liveness but not the status.
  const before = store.get(o.id)!;
  em.emit('worker-status', { orchestrator: o, worker: { paneId: 'wT:p99' }, from: null, to: 'working' });
  assert.equal(store.get(o.id)?.status, 'idle');
  assert.ok(store.get(o.id)!.lastEventAt >= before.lastEventAt);

  em.emit('pr-opened', { orchestrator: o, paneId: o.leadPaneId, url: 'https://github.com/x/y/pull/7' });
  assert.equal(store.get(o.id)?.prUrl, 'https://github.com/x/y/pull/7');

  em.emit('orchestrator-removed', { id: o.id, name: o.name, workspaceId: 'wT' });
  assert.equal(store.get(o.id)?.status, 'done');
});

test('workspace-level orchestrators are not projected', () => {
  const o = orch({ level: 'workspace' } as Partial<Orchestrator>);
  const { fleet, em } = fakeFleet([o]);
  const store = new SessionStateStore();
  wireSessionState(fleet, store);
  em.emit('orchestrator-added', { orchestrator: o });
  assert.equal(store.get(o.id), null);
});

test('reconcile closes rows whose tab is gone and leaves live ones', () => {
  const store = new SessionStateStore();
  const live = orch();
  const gone = orch();
  store.ensure(live);
  store.ensure(gone);
  const { fleet } = fakeFleet([live]);
  // (Rows of earlier tests share this process's db and close too — what matters is these two.)
  const out = store.reconcile(fleet);
  assert.ok(out.closed >= 1);
  assert.equal(store.get(gone.id)?.status, 'done');
  assert.notEqual(store.get(live.id)?.status, 'done');
  // Idempotent: the same rows never close twice.
  assert.equal(store.reconcile(fleet).closed, 0);
});

test('every write emits the wire row to listeners', () => {
  const store = new SessionStateStore();
  const seen: string[] = [];
  const off = store.onChange((s) => seen.push(`${s.id}:${s.status}`));
  const o = orch();
  store.ensure(o);
  store.status(o, 'idle');
  assert.deepEqual(seen, [`${o.id}:working`, `${o.id}:idle`]);
  off();
  store.status(o, 'working');
  assert.equal(seen.length, 2);
});
