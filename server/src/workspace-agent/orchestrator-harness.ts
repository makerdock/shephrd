import fs from 'node:fs';
import path from 'node:path';
import type { OrchestratorHarness, OrchestratorHarnessStatus, OrchestratorHarnessUpdate } from '@shephrd/shared';
import { config } from '../config.ts';

/**
 * Which driver and harness the headless Workspace agent runs on (docs/plans/orchestrator-harness.md): the embedded
 * Claude Agent SDK (`sdk`, the default) or acpx driving Claude Code or Codex. Settings live in
 * `<dataDir>/orchestrator-harness.json` and are read in `agent.ts`'s `start()`: a running agent finishes its session
 * and the switch lands on its next wake, exactly like the endpoint setting (`orchestrator-model.json`, which keeps
 * deciding the endpoint and model either way — for acpx-claude its env composes into the harness unchanged).
 *
 * A harness switch starts a fresh session: conversations don't port across harnesses (a claude conversation cannot
 * resume on codex, and an SDK session resume token means nothing to acpx). What is lost is conversational nuance —
 * the real state lives in the ledger, plans and long-term memory, re-injected with every turn. The ledger records
 * which driver a session id belongs to (`workspace_agents.driver`) so one is never resumed on the wrong harness.
 */

interface Stored {
  driver: 'sdk' | 'acpx' | null;
  harness: 'claude' | 'codex' | null;
  model: string | null;
}

const file = () => path.join(config.dataDir, 'orchestrator-harness.json');

export function readOrchestratorHarness(): Stored {
  let raw: Partial<Stored> = {};
  try {
    raw = JSON.parse(fs.readFileSync(file(), 'utf8')) as Partial<Stored>;
  } catch {
    // No file yet (or an unreadable one): the SDK default.
  }
  return {
    driver: raw.driver === 'acpx' ? 'acpx' : raw.driver === 'sdk' ? 'sdk' : null,
    harness: raw.harness === 'codex' ? 'codex' : raw.harness === 'claude' ? 'claude' : null,
    model: typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : null,
  };
}

function writeOrchestratorHarness(s: Stored) {
  fs.mkdirSync(config.dataDir, { recursive: true });
  const tmp = `${file()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(s, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file());
  fs.chmodSync(file(), 0o600);
}

/** The effective setting: what `start()` runs. */
export function orchestratorHarnessStatus(): OrchestratorHarnessStatus {
  const s = readOrchestratorHarness();
  return { driver: s.driver ?? 'sdk', harness: s.harness ?? 'claude', model: s.model };
}

/**
 * Validate a PUT body: a PATCH of `driver`/`harness`/`model`, each absent, null or a value. Null when the body
 * isn't a PATCH at all.
 */
export function parseOrchestratorHarness(raw: unknown): OrchestratorHarnessUpdate | null {
  if (!raw || typeof raw !== 'object') return null;
  const { driver, harness, model } = raw as OrchestratorHarnessUpdate;
  const out: OrchestratorHarnessUpdate = {};
  if (driver !== undefined) {
    if (driver !== null && driver !== 'sdk' && driver !== 'acpx') return null;
    out.driver = driver;
  }
  if (harness !== undefined) {
    if (harness !== null && harness !== 'claude' && harness !== 'codex') return null;
    out.harness = harness;
  }
  if (model !== undefined) {
    if (model !== null && (typeof model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/@+[\]-]{0,199}$/.test(model.trim()))) return null;
    out.model = typeof model === 'string' ? model.trim() || null : null;
  }
  return out;
}

/** Apply a validated PATCH and answer the new status. */
export function updateOrchestratorHarness(patch: OrchestratorHarnessUpdate): OrchestratorHarnessStatus {
  const s = readOrchestratorHarness();
  if (patch.driver !== undefined || patch.harness !== undefined || patch.model !== undefined) {
    writeOrchestratorHarness({
      driver: patch.driver === undefined ? s.driver : patch.driver,
      harness: patch.harness === undefined ? s.harness : patch.harness,
      model: patch.model === undefined ? s.model : patch.model,
    });
  }
  return orchestratorHarnessStatus();
}

/** The ledger driver key of a running backend: sessions never port across these. */
export function driverKey(driver: 'sdk' | 'acpx', harness: OrchestratorHarness): string {
  return driver === 'sdk' ? 'sdk' : `acpx-${harness}`;
}
