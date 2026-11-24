import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { FleetState, Workspace } from '@shephrd/shared';
import { StatePublisher } from './state-patch.ts';

// The SSE stream sends a whole `state` (~100 KB) only when it must; a Verdict or activity time sends a patch of the
// fields that changed (docs/plans/speed.md H2).

const ws = (id: string, over: Partial<Workspace> = {}): Workspace =>
  ({ id, name: id, root: `/r/${id}`, orchestrators: [], closedSessions: [{ id: 'big' }], ...over }) as unknown as Workspace;

const fleet = (workspaces: Workspace[], over: Partial<FleetState> = {}): FleetState =>
  ({ herdrConnected: true, herdrVersion: '0.9.5', workspaces, laya: { state: 'idle', problem: null }, updatedAt: 1, ...over }) as FleetState;

test('the first state is whole; an unchanged one sends nothing', () => {
  const p = new StatePublisher();
  assert.equal(p.next(fleet([ws('a')]), 0)?.type, 'state');
  assert.equal(p.next(fleet([ws('a')], { updatedAt: 99 }), 1), null);
});

test('a changed Workspace field sends only that field, as a patch', () => {
  const p = new StatePublisher();
  p.next(fleet([ws('a'), ws('b')]), 0);
  const orchestrators = [{ id: 'a:t1' }] as unknown as Workspace['orchestrators'];
  const ev = p.next(fleet([ws('a'), ws('b', { orchestrators })], { updatedAt: 7 }), 1);
  assert.deepEqual(ev, { type: 'state-patch', workspaces: [{ id: 'b', orchestrators }], updatedAt: 7 });
  // The patch is the new baseline.
  assert.equal(p.next(fleet([ws('a'), ws('b', { orchestrators })]), 2), null);
});

test('a field that went away is sent as null', () => {
  const p = new StatePublisher();
  p.next(fleet([ws('a', { logo: { status: 'found' } as Workspace['logo'] })]), 0);
  const ev = p.next(fleet([ws('a')]), 1);
  assert.deepEqual(ev, { type: 'state-patch', workspaces: [{ id: 'a', logo: null }], updatedAt: 1 });
});

test('Workspaces added, removed or reordered, and herdr or Laya changes, send a whole state', () => {
  const p = new StatePublisher();
  p.next(fleet([ws('a'), ws('b')]), 0);
  assert.equal(p.next(fleet([ws('b'), ws('a')]), 1)?.type, 'state');
  assert.equal(p.next(fleet([ws('b')]), 2)?.type, 'state');
  assert.equal(p.next(fleet([ws('b')], { herdrConnected: false }), 3)?.type, 'state');
  assert.equal(p.next(fleet([ws('b')], { herdrConnected: false, laya: { state: 'ready', problem: null } as FleetState['laya'] }), 4)?.type, 'state');
});

test('the first change after the resync interval is a whole state', () => {
  const p = new StatePublisher(1000);
  p.next(fleet([ws('a')]), 0);
  assert.equal(p.next(fleet([ws('a', { name: 'x' })]), 500)?.type, 'state-patch');
  assert.equal(p.next(fleet([ws('a', { name: 'y' })]), 1500)?.type, 'state');
  assert.equal(p.next(fleet([ws('a', { name: 'z' })]), 1600)?.type, 'state-patch');
});
