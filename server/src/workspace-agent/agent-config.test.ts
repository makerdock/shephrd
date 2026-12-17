import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { Orchestrator } from '@shephrd/shared';
import { config } from '../config.ts';
import { writeHarnessSettings } from '../settings.ts';
import { agentConfigReport, readAutoMoveSessions, writeAutoMoveSessions } from './agent-config.ts';
import type { MigrationJob } from './migration-queue.ts';

const o = (id: string, kind: string, over: Partial<Orchestrator> = {}) => ({ id, workspaceId: 'w', name: id, status: 'idle', agents: [{ kind }], ...over }) as unknown as Orchestrator;
const fleet = (list: Orchestrator[]) => ({ orchestrators: () => list });

describe('agent config report', () => {
  config.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-agentconfig-'));
  writeHarnessSettings({ orchestrator: 'claude', worker: 'claude' });

  it('lists local Sessions on another harness as outdated, and skips cloud, OpenCode and current ones', () => {
    const r = agentConfigReport(fleet([o('a', 'codex'), o('b', 'claude'), o('c', 'codex', { session: { cloud: true } } as never), o('d', 'opencode'), o('e', 'devin', { status: 'working' })]), []);
    assert.equal(r.target, 'claude');
    assert.deepEqual(r.sessions.map((s) => [s.id, s.phase, s.busy]), [['a', 'outdated', false], ['e', 'outdated', true]]);
    assert.equal(r.total, 2);
  });
  it('shows queue state, failures first, and a finished job as gone', () => {
    const jobs: MigrationJob[] = [
      { orchestratorId: 'a', to: 'claude', state: 'queued', error: null },
      { orchestratorId: 'b', to: 'claude', state: 'migrating', error: null },
      { orchestratorId: 'c', to: 'claude', state: 'failed', error: 'login required' },
      { orchestratorId: 'd', to: 'claude', state: 'complete', error: null },
    ];
    const r = agentConfigReport(fleet([o('a', 'codex'), o('b', 'codex'), o('c', 'codex'), o('d', 'claude'), o('e', 'codex')]), jobs);
    assert.deepEqual(r.sessions.map((s) => [s.id, s.phase]), [['c', 'failed'], ['b', 'switching'], ['a', 'queued'], ['e', 'outdated']]);
    assert.equal(r.sessions[0]?.error, 'login required');
  });
  it('reports nothing to move to when the primary is OpenCode', () => {
    writeHarnessSettings({ orchestrator: 'opencode', worker: 'claude' });
    const r = agentConfigReport(fleet([o('a', 'codex')]), []);
    assert.deepEqual([r.target, r.total], [null, 0]);
    writeHarnessSettings({ orchestrator: 'claude', worker: 'claude' });
  });
  it('keeps the auto-move opt-in off by default and across reads', () => {
    assert.equal(readAutoMoveSessions(), false);
    writeAutoMoveSessions(true);
    assert.equal(readAutoMoveSessions(), true);
  });
});
