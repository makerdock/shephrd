import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { Orchestrator } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { MigrationQueue } from './migration-queue.ts';
import type { MigrationRecord } from './migration.ts';

function fixture() {
  const o = { id: 'queue-tab', leadPaneId: 'old', status: 'working', agents: [{ kind: 'claude' }] } as unknown as Orchestrator;
  const fleet = { orchestrators: () => [o] } as unknown as Fleet;
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'migration-queue-')), 'jobs.json');
  return { o, fleet, file };
}

test('primary switches wait for active turns and persist their queued state', async () => {
  const f = fixture();
  let called = 0;
  const queue = new MigrationQueue(f.fleet, { file: f.file, poll: false, migrate: async () => { called++; return { paneId: 'new' } as MigrationRecord; } });
  queue.applyPrimary('codex');
  assert.equal(called, 0);
  assert.equal(JSON.parse(fs.readFileSync(f.file, 'utf8'))[0].state, 'queued');
  f.o.status = 'idle';
  await queue.tick();
  assert.equal(called, 1);
  assert.equal(queue.list()[0]?.state, 'complete');
});

test('a second settings change during migration is applied after the new pane reaches the fleet', async () => {
  const f = fixture();
  f.o.status = 'idle';
  let release!: (value: MigrationRecord) => void;
  const targets: string[] = [];
  const queue = new MigrationQueue(f.fleet, { file: f.file, poll: false, migrate: async (_fleet, _o, to) => {
    targets.push(to);
    if (targets.length === 1) return new Promise<MigrationRecord>((resolve) => { release = resolve; });
    return { paneId: 'next' } as MigrationRecord;
  } });
  queue.applyPrimary('codex');
  queue.applyPrimary('devin');
  release({ paneId: 'new' } as MigrationRecord);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(queue.list()[0]?.to, 'devin');
  await queue.tick();
  assert.deepEqual(targets, ['codex'], 'wait for the fleet to stop pointing at the old pane');
  f.o.leadPaneId = 'new';
  f.o.agents[0]!.kind = 'codex';
  await queue.tick();
  assert.deepEqual(targets, ['codex', 'devin']);
});

test('failures remain visible and are not automatically retried', async () => {
  const f = fixture();
  f.o.status = 'idle';
  let called = 0;
  const queue = new MigrationQueue(f.fleet, { file: f.file, poll: false, migrate: async () => { called++; throw new Error('destination login required'); } });
  queue.enqueue(f.o.id, 'codex');
  await new Promise((resolve) => setImmediate(resolve));
  await queue.tick();
  assert.equal(called, 1);
  assert.equal(queue.list()[0]?.error, 'destination login required');
  const restored = new MigrationQueue(f.fleet, { file: f.file, poll: false });
  assert.equal(restored.list()[0]?.state, 'failed');
});

test('a queued switch can be cancelled; one that is moving cannot', async () => {
  const f = fixture();
  const queue = new MigrationQueue(f.fleet, { file: f.file, poll: false, migrate: async () => ({ paneId: 'new' }) as MigrationRecord });
  queue.enqueue(f.o.id, 'codex'); // the lead is working, so it stays queued
  assert.equal(queue.cancel(f.o.id), true);
  assert.deepEqual(queue.list(), []);
  assert.equal(queue.cancel(f.o.id), false, 'nothing left to cancel');
});
