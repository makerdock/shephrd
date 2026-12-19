import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { LOCAL_REASONS } from '@shephrd/shared';
import { orchestratorTools, type OrchestratorToolContext } from '../workspace-agent/orchestrator-tools.ts';
import type { Fleet } from '../fleet.ts';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

test('docs/API.md, the plugin tool text and the Swift labels match runner-policy.ts', () => {
  // `--check` exits 1 naming the files that differ; fix with `node scripts/runner-docs.ts`.
  execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(root, 'scripts/runner-docs.ts'), '--check'], { cwd: root, stdio: 'pipe' });
});

test('the spawn_session tool text and schema carry every local reason from the same source', () => {
  const ctx = { workspaceId: 'w', fleet: {} as Fleet, ws: () => ({}) as never, findSession: () => undefined, activity: () => null, report: () => {} } as OrchestratorToolContext;
  const spawn = orchestratorTools(ctx).find((t) => t.name === 'spawn_session')!;
  const runner = (spawn.schema as { runner: { description?: string } }).runner.description ?? '';
  for (const r of LOCAL_REASONS) assert.ok(runner.includes(`\`${r}\``), r);
});
