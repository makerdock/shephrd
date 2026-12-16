import fs from 'node:fs';
import path from 'node:path';
import { AGENT_CONFIG_ROWS_MAX, type AgentConfigReport, type SessionConfigHarness, type SessionConfigPhase, type SessionConfigRow } from '@shephrd/shared';
import { config } from '../config.ts';
import type { Fleet } from '../fleet.ts';
import { readHarnessSettings } from '../settings.ts';
import type { MigrationJob } from './migration-queue.ts';
import { migrationHarness } from './migration.ts';

/**
 * Which running Sessions are on an older config than Settings → General → Agents names (docs/plans/live-agent-config.md,
 * shared `agent-config.ts`). Derived on every read from the Sessions' own harness and the migration queue, never stored,
 * so an ignored banner is still there after a restart. Nothing here moves a Session: `routes.ts` does that on a click.
 */

const file = () => path.join(config.dataDir, 'agent-config.json');

export function readAutoMoveSessions(): boolean {
  try { return (JSON.parse(fs.readFileSync(file(), 'utf8')) as { autoMoveSessions?: unknown }).autoMoveSessions === true; } catch { return false; }
}

export function writeAutoMoveSessions(on: boolean) {
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.writeFileSync(`${file()}.tmp`, JSON.stringify({ autoMoveSessions: on }), { mode: 0o600 });
  fs.renameSync(`${file()}.tmp`, file());
}

const ORDER: Record<SessionConfigPhase, number> = { failed: 0, switching: 1, queued: 2, outdated: 3 };
const IDLE = new Set(['idle', 'done']);

/** The primary harness as a migration target, or null (OpenCode has no migration). */
export function configTarget(): SessionConfigHarness | null {
  const primary = readHarnessSettings().orchestrator;
  return migrationHarness(primary) ? primary : null;
}

export function agentConfigReport(fleet: Pick<Fleet, 'orchestrators'>, jobs: readonly MigrationJob[]): AgentConfigReport {
  const target = configTarget();
  const rows: SessionConfigRow[] = [];
  if (target) {
    const byId = new Map(jobs.map((j) => [j.orchestratorId, j]));
    for (const o of fleet.orchestrators()) {
      const kind = o.agents[0]?.kind;
      if (o.session?.cloud || !migrationHarness(kind)) continue;
      const job = byId.get(o.id);
      // A finished job leaves the Session on the target: nothing to show. A failed one stays until retried or dismissed.
      let phase: SessionConfigPhase | null = null;
      if (job?.state === 'migrating') phase = 'switching';
      else if (job?.state === 'queued' && kind !== job.to) phase = 'queued';
      else if (job?.state === 'failed' && kind !== target) phase = 'failed';
      else if (kind !== target) phase = 'outdated';
      if (!phase) continue;
      rows.push({
        id: o.id,
        workspaceId: o.workspaceId,
        name: o.name,
        harness: kind,
        phase,
        busy: !IDLE.has(o.status) || !!o.pendingPrompt,
        error: phase === 'failed' ? job?.error ?? null : null,
      });
    }
  }
  rows.sort((a, b) => ORDER[a.phase] - ORDER[b.phase] || a.name.localeCompare(b.name));
  return { target, autoMoveSessions: readAutoMoveSessions(), sessions: rows.slice(0, AGENT_CONFIG_ROWS_MAX), total: rows.length };
}
