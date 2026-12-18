import fs from 'node:fs';
import path from 'node:path';
import type { SupervisorHarness, SupervisorHarnessStatus, SupervisorHarnessUpdate } from '@shephrd/shared';
import { config } from '../config.ts';
import { backendSessionKey, driverKey } from '../workspace-agent/orchestrator-harness.ts';

/**
 * Which driver, harness and model the Supervisor runs on: its own setting (`<dataDir>/supervisor-harness.json`, 0600,
 * written atomically), no longer the Workspace agents' (`orchestrator-harness.json`). Read in `SupervisorAgent.start()`.
 * Default: the embedded Claude SDK on `claude-fable-5-2`. eve is not offered: its app reads its instructions from a
 * Workspace route. The endpoint (base URL, token) still comes from `orchestratorModelEnv()`; only the model is the Supervisor's.
 */

export const SUPERVISOR_DEFAULT_MODEL = 'claude-fable-5-2';

interface Stored {
  harness: SupervisorHarness | null;
  model: string | null;
}

const file = () => path.join(config.dataDir, 'supervisor-harness.json');

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+[\]-]{0,199}$/;

function readStored(): Stored {
  let raw: Partial<Stored> = {};
  try {
    raw = JSON.parse(fs.readFileSync(file(), 'utf8')) as Partial<Stored>;
  } catch {
    // No file yet (or an unreadable one): the defaults.
  }
  return {
    harness: raw.harness === 'claude' || raw.harness === 'codex' || raw.harness === 'devin' ? raw.harness : null,
    model: typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : null,
  };
}

function writeStored(s: Stored) {
  fs.mkdirSync(config.dataDir, { recursive: true });
  const tmp = `${file()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(s, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file());
  fs.chmodSync(file(), 0o600);
}

/** The effective setting: what `start()` runs. Claude is always the SDK, Codex and Devin always acpx. */
export function supervisorHarnessStatus(): SupervisorHarnessStatus {
  const s = readStored();
  const harness = s.harness ?? 'claude';
  if (harness === 'claude') return { driver: 'sdk', harness, model: s.model ?? SUPERVISOR_DEFAULT_MODEL, defaultModel: SUPERVISOR_DEFAULT_MODEL };
  return { driver: 'acpx', harness, model: s.model, defaultModel: null };
}

/** Validate a PUT body: a PATCH of `driver`/`harness`/`model`. Null when it isn't one (eve is rejected). */
export function parseSupervisorHarness(raw: unknown): SupervisorHarnessUpdate | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { driver, harness, model } = raw as SupervisorHarnessUpdate;
  const out: SupervisorHarnessUpdate = {};
  if (driver !== undefined) {
    if (driver !== null && driver !== 'sdk' && driver !== 'acpx') return null;
    out.driver = driver;
  }
  if (harness !== undefined) {
    if (harness !== null && harness !== 'claude' && harness !== 'codex' && harness !== 'devin') return null;
    out.harness = harness;
  }
  if (model !== undefined) {
    if (model !== null && (typeof model !== 'string' || !MODEL_ID.test(model.trim()))) return null;
    out.model = typeof model === 'string' ? model.trim() || null : null;
  }
  return out;
}

/** Apply a validated PATCH and answer the new status. `driver: 'sdk'` means Claude; a harness switch drops the old model unless the PATCH names one. */
export function updateSupervisorHarness(patch: SupervisorHarnessUpdate): SupervisorHarnessStatus {
  const s = readStored();
  const before = supervisorHarnessStatus();
  let harness = patch.harness === undefined ? s.harness : patch.harness;
  if (patch.harness === undefined && patch.driver === 'sdk') harness = 'claude';
  if (patch.harness === undefined && patch.driver === 'acpx' && (harness ?? 'claude') === 'claude') harness = null;
  const model = patch.model === undefined ? s.model : patch.model;
  writeStored({ harness, model });
  const after = supervisorHarnessStatus();
  if (patch.model === undefined && after.harness !== before.harness && s.model !== null) writeStored({ harness, model: null });
  return supervisorHarnessStatus();
}

/**
 * The key a saved Supervisor session is filed under: a session resumes only on the same driver AND model, otherwise it
 * starts fresh with a transcript handoff. acpx reuses `backendSessionKey` (it pins the model); the SDK adds the model,
 * since a Claude session resumed on an endpoint that rejects its model would fail.
 */
export function supervisorSessionKey(status: SupervisorHarnessStatus, model: string | null): string {
  if (status.driver === 'sdk') return `sdk:${model ?? 'default'}`;
  return backendSessionKey(status, model, {});
}

/**
 * Everything that makes a running Supervisor stale: driver key + model. SEAM (PR #532, "move running agents onto changed
 * agent config"): when that lands, its change detection takes this string as the Supervisor's input; until then the PUT route
 * applies a change at the next turn boundary (`SupervisorAgent.applyConfig`).
 */
export function supervisorConfigFingerprint(status: SupervisorHarnessStatus = supervisorHarnessStatus()): string {
  return `${driverKey(status.driver, status.harness)}|${status.model ?? ''}`;
}
