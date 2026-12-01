import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../config.ts';
import type { Orchestrator } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import type { HerdrSnapshot } from '../herdr/types.ts';
import { MIGRATION_HARNESSES, migrateSession, migrationBrief, waitForMigrationTarget, type MigrationDeps, type MigrationHarness, type MigrationRecord } from './migration.ts';

function fixture(from: MigrationHarness = 'claude') {
  const o = {
    id: 'tab', workspaceId: 'ws', name: 'Continue the feature', leadPaneId: 'source', status: 'idle',
    agents: [{ paneId: 'source', kind: from, sessionId: 'native-old' }], plan: { title: 'Keep my plan' },
    session: { branch: 'feat/existing', requestId: 'req' },
  } as unknown as Orchestrator;
  const snapshot = {
    panes: [{ pane_id: 'source', cwd: '/existing/worktree', tokens: { shephrd_request: 'req' } },
      { pane_id: 'worker', tokens: { fleet_parent: 'source', fleet_role: 'task' } }],
    agents: [{ pane_id: 'source', agent: from, agent_status: 'idle' }],
  } as unknown as HerdrSnapshot;
  const calls: string[] = [];
  const saved: MigrationRecord[] = [];
  const deps: MigrationDeps = {
    snapshot: async () => snapshot,
    content: async () => ({ mode: 'transcript', sessionId: 'native-old', messages: [{ id: 'm', role: 'user', text: 'Keep the existing implementation', ts: 0 }] }),
    installed: () => true,
    split: async (_id, cwd) => { assert.equal(cwd, '/existing/worktree'); calls.push('split'); return 'target'; },
    start: async (_id, kind) => { calls.push(`start:${kind}`); },
    ready: async () => { calls.push('ready'); return true; },
    close: async (id) => { calls.push(`close:${id}`); },
    stamp: async (id, tokens) => { calls.push(`stamp:${id}:${tokens.fleet_parent ?? ''}`); },
    prompt: async (id, text) => { calls.push(`prompt:${id}`); assert.match(text, /handoff/); },
    save: (record) => { saved.push(structuredClone(record)); calls.push(`save:${record.state}`); },
    brief: (_id, text) => { assert.match(text, /Keep the existing implementation/); assert.match(text, /feat\/existing/); return '/handoff.md'; },
    relink: () => { calls.push('relink'); },
  };
  return { o, snapshot, calls, saved, deps };
}

for (const from of MIGRATION_HARNESSES) for (const to of MIGRATION_HARNESSES) {
  if (from === to) continue;
  test(`migrates ${from} to ${to} with context, same tab/worktree, and worker ownership`, async () => {
    const f = fixture(from);
    const result = await migrateSession({} as Fleet, f.o, to, f.deps);
    assert.equal(result.state, 'complete');
    assert.equal(result.orchestratorId, 'tab');
    assert.equal(result.sourceSessionId, 'native-old');
    assert.equal(result.paneId, 'target');
    assert.equal(result.sourceClosed, true);
    assert.ok(f.calls.indexOf('save:prepared') < f.calls.indexOf('split'));
    assert.ok(f.calls.indexOf('ready') < f.calls.indexOf('close:source'));
    assert.ok(f.calls.indexOf('close:source') < f.calls.indexOf('prompt:target'));
    assert.ok(f.calls.includes('stamp:worker:target'));
    assert.ok(!f.calls.includes('close:worker'));
    assert.match(migrationBrief(f.o, result), /native session is new/);
  });
}

test('startup failure removes only the replacement, leaving the original and its saved context', async () => {
  const f = fixture();
  f.deps.start = async () => { throw new Error('login failed'); };
  await assert.rejects(migrateSession({} as Fleet, f.o, 'codex', f.deps), /login failed/);
  assert.ok(f.calls.includes('close:target'));
  assert.ok(!f.calls.includes('close:source'));
  assert.equal(f.saved.at(-1)?.state, 'failed');
  assert.ok(f.saved.at(-1)?.content);
});

test('blocked destination cannot replace the original', async () => {
  const f = fixture();
  f.deps.ready = async () => false;
  await assert.rejects(migrateSession({} as Fleet, f.o, 'devin', f.deps), /startup prompt/);
  assert.ok(!f.calls.includes('close:source'));
});

test('legacy panes with no metadata do not send an invalid empty metadata update', async () => {
  const f = fixture();
  delete f.snapshot.panes[0]!.tokens;
  await migrateSession({} as Fleet, f.o, 'codex', f.deps);
  assert.ok(!f.calls.some((c) => c.startsWith('stamp:target:')));
  assert.ok(f.calls.includes('close:source'));
});

test('busy source and unavailable destination cause no mutations', async () => {
  const f = fixture();
  f.snapshot.agents[0]!.agent_status = 'working';
  await assert.rejects(migrateSession({} as Fleet, f.o, 'codex', f.deps), /current turn/);
  assert.deepEqual(f.calls, []);
  f.deps.installed = () => false;
  await assert.rejects(migrateSession({} as Fleet, f.o, 'devin', f.deps), /not installed/);
  assert.deepEqual(f.calls, []);
});

test('source receives work while target starts: migration rolls back', async () => {
  const f = fixture();
  f.deps.start = async () => { f.snapshot.agents[0]!.agent_status = 'working'; };
  await assert.rejects(migrateSession({} as Fleet, f.o, 'codex', f.deps), /source session changed/);
  assert.ok(!f.calls.includes('close:source'));
  assert.ok(f.calls.includes('close:target'));
});

test('failure after source closes keeps destination and recoverable handoff', async () => {
  const f = fixture();
  f.deps.prompt = async () => { throw new Error('delivery failed'); };
  await assert.rejects(migrateSession({} as Fleet, f.o, 'codex', f.deps), /delivery failed/);
  assert.ok(!f.calls.includes('close:target'));
  assert.equal(f.saved.at(-1)?.sourceClosed, true);
});

test('work arriving while workers are reparented aborts the switch and restores worker ownership', async () => {
  const f = fixture();
  const stamp = f.deps.stamp;
  f.deps.stamp = async (id, tokens) => {
    await stamp(id, tokens);
    if (id === 'worker' && tokens.fleet_parent === 'target') f.snapshot.agents[0]!.agent_status = 'working';
  };
  await assert.rejects(migrateSession({} as Fleet, f.o, 'codex', f.deps), /before replacement/);
  assert.ok(f.calls.includes('stamp:worker:source'));
  assert.ok(!f.calls.includes('close:source'));
});

test('duplicate requests cannot race to replace the same lead', async () => {
  const f = fixture();
  let release!: () => void;
  f.deps.start = () => new Promise<void>((resolve) => { release = resolve; });
  const first = migrateSession({} as Fleet, f.o, 'codex', f.deps);
  while (!release) await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(migrateSession({} as Fleet, f.o, 'devin', f.deps), /already running/);
  release();
  await first;
});

test('destination readiness waits through startup rather than mistaking working for ready', async () => {
  let now = 0;
  const ready = await waitForMigrationTarget('codex', {
    agent: async () => ({ agent: 'codex', interactive_ready: now >= 1000, agent_status: now >= 1000 ? 'idle' : 'working' }),
    screen: async () => '', ownsFolder: async () => true, keys: async () => { throw new Error('no menu'); },
    now: () => now, wait: async () => { now += 500; },
  });
  assert.equal(ready, true);
  assert.equal(now, 1000);
});

test('unknown login/approval prompts time out without being answered', async () => {
  let now = 0;
  const ready = await waitForMigrationTarget('devin', {
    agent: async () => ({ agent: 'devin', interactive_ready: false, agent_status: 'blocked' }),
    screen: async () => 'Sign in to continue', ownsFolder: async () => true, keys: async () => { throw new Error('must not answer'); },
    now: () => now, wait: async () => { now += 500; },
  }, 1000);
  assert.equal(ready, false);
});

test('legacy herdr without interactive_ready accepts only a settled Codex composer', async () => {
  let now = 0;
  const ready = await waitForMigrationTarget('codex', {
    agent: async () => ({ agent: 'codex', agent_status: 'working' }),
    screen: async () => '› Ask Codex to do anything\nGPT-6 high · ? for shortcuts',
    ownsFolder: async () => true, keys: async () => { throw new Error('no menu'); },
    now: () => now, wait: async () => { now += 500; },
  }, 2000);
  assert.equal(ready, true);
  assert.equal(now, 500);
});

test('retry after replacement delivers the preserved handoff without replacing the pane again', async () => {
  const f = fixture('codex');
  const previousDir = config.dataDir;
  config.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'migration-recovery-'));
  try {
    const dir = path.join(config.dataDir, 'session-migrations');
    fs.mkdirSync(dir);
    const record: MigrationRecord = {
      id: 'recovery', orchestratorId: f.o.id, from: 'devin', to: 'codex', sourcePaneId: 'old',
      sourceSessionId: 'old-native', paneId: 'source', cwd: '/existing/worktree', at: 1,
      state: 'failed', sourceClosed: true, error: 'delivery failed', plan: f.o.plan, session: f.o.session ?? null,
      content: await f.deps.content('source'),
    };
    fs.writeFileSync(path.join(dir, 'recovery.json'), JSON.stringify(record));
    const result = await migrateSession({} as Fleet, f.o, 'codex', f.deps);
    assert.equal(result.state, 'complete');
    assert.equal(result.error, null);
    assert.equal(result.sourceSessionId, 'old-native');
    assert.ok(f.calls.includes('prompt:source'));
    assert.ok(!f.calls.includes('split'));
    assert.ok(!f.calls.some((c) => c.startsWith('close:')));
  } finally { config.dataDir = previousDir; }
});
