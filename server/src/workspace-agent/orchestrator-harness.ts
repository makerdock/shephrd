import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { OrchestratorHarness, OrchestratorHarnessStatus, OrchestratorHarnessUpdate, TabAgentKind } from '@shephrd/shared';
import { config } from '../config.ts';
import { readHarnessSettings, writeHarnessSettings } from '../settings.ts';
import { db } from '../store/db.ts';
import { envValue } from '../secrets/env.ts';
import { keyValue } from '../secrets/registry.ts';

/**
 * Which driver and harness the headless Workspace agent runs on (docs/plans/orchestrator-harness.md): the embedded
 * Claude Agent SDK (`sdk`, always and only for Claude) or acpx driving Codex or Devin. Default: the primary harness. Settings live in
 * `<dataDir>/orchestrator-harness.json` and are read in `agent.ts`'s `start()`: a running agent finishes its session
 * and the switch lands on its next wake, exactly like the endpoint setting (`orchestrator-model.json`, which keeps
 * deciding Claude's endpoint and model).
 *
 * Claude never runs through acpx: acpx-claude has no user skills, hooks, Composio tools, approval cards or image blocks,
 * a denied native shell and turn-boundary-only delivery, so it is a worse Claude on the same login. Codex and Devin have
 * no SDK here. A file that still says acpx + claude (what picking Claude as primary used to write) reads as `sdk`.
 *
 * A harness switch starts a fresh session with a transcript handoff (a claude conversation cannot
 * resume on codex, and an SDK session resume token means nothing to acpx). What is lost is conversational nuance —
 * the real state lives in the ledger, plans and long-term memory, re-injected with every turn. The ledger records
 * which driver a session id belongs to (`workspace_agents.driver`) so one is never resumed on the wrong harness.
 */

interface Stored {
  driver: 'sdk' | 'acpx' | 'eve' | null;
  harness: OrchestratorHarness | null;
  model: string | null;
}

const file = () => path.join(config.dataDir, 'orchestrator-harness.json');

export function readOrchestratorHarness(): Stored {
  let raw: Partial<Stored> = {};
  try {
    raw = JSON.parse(fs.readFileSync(file(), 'utf8')) as Partial<Stored>;
  } catch {
    // No file yet (or an unreadable one): follow the primary.
  }
  return {
    driver: raw.driver === 'acpx' ? 'acpx' : raw.driver === 'sdk' ? 'sdk' : raw.driver === 'eve' ? 'eve' : null,
    harness: raw.harness === 'codex' || raw.harness === 'claude' || raw.harness === 'devin' || raw.harness === 'eve' ? raw.harness : null,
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

const hasFile = () => fs.existsSync(file());

/**
 * The pre-eve-default resolution of a stored setting: what an install with this file content ran on. Used to pin
 * existing installs and by the live config switch to compare settings.
 */
function statusOf(s: Stored): OrchestratorHarnessStatus {
  // eve (eve-agent/, server/src/eve/): its own driver, never chosen by the primary Session harness. `model` is eve's.
  if (s.driver === 'eve' || (s.harness === 'eve' && s.driver !== 'sdk')) return { driver: 'eve', harness: 'eve', model: s.model };
  const primary = readHarnessSettings().orchestrator;
  // OpenCode can't run a headless Workspace agent: Claude does.
  const harness = s.driver === 'sdk' ? 'claude' : s.harness ?? (primary === 'opencode' ? 'claude' : primary);
  // `model` is acpx's `--model`, or the Claude SDK's model. A leftover from another harness can't reach here: a switch
  // clears it (`updateOrchestratorHarness`), and a legacy acpx + claude file never named a Claude model.
  if (harness === 'claude') return { driver: 'sdk', harness, model: s.driver === 'sdk' ? s.model : null };
  return { driver: 'acpx', harness, model: s.model };
}

/**
 * Can eve run here? It needs a SubQ (or `SHEPHRD_EVE_API_KEY`) key and a usable base URL (`SHEPHRD_EVE_BASE_URL`, else
 * SubQ's own). Same lookups as `eveModelSettings` (eve/settings.ts), which imports this file and so can't be called here.
 */
export function eveRunnable(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!keyValue('eve', env)) return false;
  const base = envValue('SHEPHRD_EVE_BASE_URL', env).value;
  if (!base) return true;
  try {
    return /^https?:$/.test(new URL(base).protocol);
  } catch {
    return false;
  }
}

/** The notice shown when the default would be eve but it can't run (the agent runs on Claude instead). Null otherwise. */
export function eveFallbackNotice(): string | null {
  if (hasFile() || eveRunnable()) return null;
  return 'eve (SubQ) is the default Workspace agent, but no SubQ key is set, so it runs on Claude for now. Add the key in Settings → Keys, or pick a harness in Settings → General.';
}

/**
 * The effective setting: what `start()` runs. With no `orchestrator-harness.json` (a fresh install: `pinExistingInstall`
 * wrote the file for every other) the default is eve on SubQ, or Claude when eve can't run. The fallback is only
 * resolved here, never written, so adding the key switches the default to eve at the next start of a NEW agent.
 */
export function orchestratorHarnessStatus(): OrchestratorHarnessStatus {
  if (!hasFile()) return eveRunnable() ? { driver: 'eve', harness: 'eve', model: null } : { driver: 'sdk', harness: 'claude', model: null };
  return statusOf(readOrchestratorHarness());
}

/**
 * What a given agent starts on. An agent with a recorded session keeps its recorded driver (`workspace_agents.driver`)
 * while the setting is only the default (no file): a changed default never moves it. Only an agent with no session yet
 * resolves the default. An explicit setting (a file) applies to everyone, as before (a switch hands off).
 */
export function orchestratorHarnessFor(recordedDriver: string | null | undefined): OrchestratorHarnessStatus {
  const status = orchestratorHarnessStatus();
  if (hasFile() || !recordedDriver) return status;
  if (recordedDriver === 'sdk') return { driver: 'sdk', harness: 'claude', model: null };
  if (recordedDriver === 'eve') return { driver: 'eve', harness: 'eve', model: null };
  const m = /^acpx-(codex|devin)$/.exec(recordedDriver);
  return m ? { driver: 'acpx', harness: m[1] as OrchestratorHarness, model: null } : status;
}

/**
 * Is this install new? No harness file and none of the state a used install leaves: a Workspace agent row, a playbook (global or per Workspace), or the primary-harness / orchestrator-endpoint settings files.
 * `dataDir` itself isn't a signal: opening the database and logs creates files before any boot code runs.
 */
export function isFreshInstall(dir = config.dataDir, hasAgents: () => boolean = hasAgentRows): boolean {
  if (fs.existsSync(path.join(dir, 'orchestrator-harness.json'))) return false;
  for (const f of ['settings.json', 'orchestrator-model.json']) if (fs.existsSync(path.join(dir, f))) return false;
  try {
    if (fs.readdirSync(path.join(dir, 'playbook')).length > 0) return false;
  } catch {
    // no playbook folder
  }
  return !hasAgents();
}

function hasAgentRows(): boolean {
  try {
    return !!db.prepare(`SELECT 1 FROM workspace_agents LIMIT 1`).get();
  } catch {
    return false; // table not created yet: no agent ever ran
  }
}

/**
 * Boot, before any agent starts: an install that predates the eve default and has no harness file gets one that pins what
 * it runs today (the old resolution), so the new default never reaches it. A fresh install gets none. Idempotent, never
 * overwrites a file. Answers whether it wrote.
 */
export function pinExistingInstall(hasAgents: () => boolean = hasAgentRows): boolean {
  if (hasFile() || isFreshInstall(config.dataDir, hasAgents)) return false;
  const s = statusOf({ driver: null, harness: null, model: null });
  writeOrchestratorHarness({ driver: s.driver, harness: s.harness, model: s.model });
  return true;
}

/**
 * Validate a PUT body: a PATCH of `driver`/`harness`/`model`, each absent, null or a value. Null when the body
 * isn't a PATCH at all.
 */
export function parseOrchestratorHarness(raw: unknown): OrchestratorHarnessUpdate | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { driver, harness, model } = raw as OrchestratorHarnessUpdate;
  const out: OrchestratorHarnessUpdate = {};
  if (driver !== undefined) {
    if (driver !== null && driver !== 'sdk' && driver !== 'acpx' && driver !== 'eve') return null;
    out.driver = driver;
  }
  if (harness !== undefined) {
    if (harness !== null && harness !== 'claude' && harness !== 'codex' && harness !== 'devin' && harness !== 'eve') return null;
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
    const before = orchestratorHarnessStatus();
    writeOrchestratorHarness({
      driver: patch.driver === undefined ? s.driver : patch.driver,
      harness: patch.harness === undefined ? s.harness : patch.harness,
      model: patch.model === undefined ? s.model : patch.model,
    });
    // A model id means nothing on another harness (a Codex id on Claude, an eve id on Codex): moving the harness without
    // naming a model drops the old one. A PATCH that names the model, or leaves the harness where it was, keeps it.
    const after = orchestratorHarnessStatus();
    if (patch.model === undefined && (after.driver !== before.driver || after.harness !== before.harness) && s.model !== null) {
      const cur = readOrchestratorHarness();
      writeOrchestratorHarness({ ...cur, model: null });
    }
  }
  return orchestratorHarnessStatus();
}

/** The status a PATCH would produce, without writing it: what `preflightOrchestratorConfig` checks before anything is saved. */
export function previewOrchestratorHarness(patch: OrchestratorHarnessUpdate): OrchestratorHarnessStatus {
  const s = readOrchestratorHarness();
  return statusOf({
    driver: patch.driver === undefined ? s.driver : patch.driver,
    harness: patch.harness === undefined ? s.harness : patch.harness,
    model: patch.model === undefined ? s.model : patch.model,
  });
}

/**
 * `updateOrchestratorHarness` plus what a harness switch means elsewhere: picking Claude, Codex or Devin also makes it
 * the primary harness new Sessions start on (eve is orchestrator-only and never does). The caller reconfigures the
 * running agents. Shared by `PUT /api/orchestrator/harness` (the Mac) and `PUT /api/settings/phone` (phone-settings.ts).
 */
export function applyOrchestratorHarness(patch: OrchestratorHarnessUpdate): OrchestratorHarnessStatus {
  const status = updateOrchestratorHarness(patch);
  // Only a harness that was picked moves the primary. Clearing both (`null`: "run on the primary agent", how the Mac's
  // General page leaves eve) inherits the primary and must not rewrite it: an OpenCode primary would become Claude.
  if ((patch.driver != null || patch.harness != null) && status.harness !== 'eve') {
    writeHarnessSettings({ ...readHarnessSettings(), orchestrator: status.harness }, 'orchestrator');
  }
  return status;
}

/**
 * The primary harness changed (Settings → General "Primary agent", the phone's `agents.orchestrator`): the Workspace
 * agents follow it, unless they run on eve. eve is a separate choice ("Workspace chats run on"): it stays until the
 * user leaves it, so changing what new Sessions start on never replaces it. OpenCode has no headless driver, so it
 * moves nothing. Answers whether the orchestrator harness setting was written.
 */
export function followPrimaryHarness(primary: TabAgentKind): boolean {
  if (primary === 'opencode' || orchestratorHarnessStatus().harness === 'eve') return false;
  updateOrchestratorHarness({ driver: primary === 'claude' ? 'sdk' : 'acpx', harness: primary, model: null });
  return true;
}

/** The ledger driver key of a running backend: sessions never port across these. */
export function driverKey(driver: 'sdk' | 'acpx' | 'eve', harness: OrchestratorHarness): string {
  return driver === 'sdk' ? 'sdk' : driver === 'eve' ? 'eve' : `acpx-${harness}`;
}

/** ACP owners pin their startup options. Changed models/credentials need a new native session plus a handoff. */
export function backendSessionKey(status: OrchestratorHarnessStatus, model: string | null, env: Record<string, string | undefined>): string {
  if (status.driver === 'sdk') return 'sdk';
  // An eve session is durable in eve's own store and keeps its id across model changes: eve compacts and carries the
  // history itself, and the model is per call. One key, so a model switch resumes the same conversation.
  if (status.driver === 'eve') return 'eve';
  const hash = createHash('sha256').update(JSON.stringify({ model, env })).digest('hex').slice(0, 16);
  // Versioned: older ACP sessions used one name per workspace and must receive a handoff into the new naming scheme.
  return `${driverKey(status.driver, status.harness)}:v2:${hash}`;
}
