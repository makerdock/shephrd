import express from 'express';
import {
  TAB_AGENT_KINDS,
  type InstaboxStatus,
  type OrchestratorHarness,
  type OrchestratorHarnessUpdate,
  type PhoneSandboxSettings,
  type PhoneSettings,
  type PhoneSettingsUpdate,
  type TabAgentKind,
} from '@shephrd/shared';
import { MAX_BOXES, MAX_DAILY_USD, validDailyUsd, validMaxBoxes } from './cloud/prefs.ts';
import { redact } from './cloud/secrets.ts';
import { type Instabox, InstaboxError } from './cloud/service.ts';
import { DEFAULT_EVE_BASE_URL, DEFAULT_EVE_MODEL } from './eve/settings.ts';
import { envValue } from './secrets/env.ts';
import { keyValue } from './secrets/registry.ts';
import { readHarnessSettings, writeHarnessSettings } from './settings.ts';
import { applyOrchestratorHarness, orchestratorHarnessStatus, previewOrchestratorHarness } from './workspace-agent/orchestrator-harness.ts';
import { preflightOrchestratorConfig, realPreflightDeps, type PreflightDeps } from './workspace-agent/config-preflight.ts';
import { OrchestratorModelError, orchestratorModelStatus, updateOrchestratorModel } from './workspace-agent/model.ts';
import { readSupervisorSettings } from './supervisor/store.ts';

/**
 * The iPhone's Settings page (docs/API.md "Phone settings"): `GET`/`PUT /api/settings/phone`, both on the phone's LAN
 * allowlist. It is a narrow projection of the Mac's settings routes, which stay off the allowlist:
 *
 * - Read: the primary harness per level, the Workspace agent's harness and model, Claude's endpoint *host* and model,
 *   eve's default model and host, and Instabox's switch and caps. Never a secret: an endpoint token, eve's API key and
 *   Instabox's Secrets are only "set / not set"; Instabox's sign-in code and account are left out.
 * - Write: exactly those choices. No endpoint URL (pointing the saved token at another host would hand it over), no
 *   token, no Instabox sign-in or Secret. Every value is checked first (enums, the model-id grammar, the caps' ranges),
 *   an unknown field is refused, and nothing is written unless the whole body is valid.
 */

export const ORCHESTRATOR_HARNESSES: readonly OrchestratorHarness[] = ['claude', 'codex', 'devin', 'eve'];

/** The same model-id grammar as `/api/orchestrator/model` and `/api/orchestrator/harness`: no spaces, URLs or quotes. */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+[\]-]{0,199}$/;

/** The driver each harness runs on (orchestrator-harness.ts): Claude on the SDK, Codex and Devin through acpx, eve on eve. */
const DRIVER: Record<OrchestratorHarness, OrchestratorHarnessUpdate['driver']> = { claude: 'sdk', codex: 'acpx', devin: 'acpx', eve: 'eve' };

export class PhoneSettingsError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** A URL's host only ("api.z.ai"); "custom" for anything that doesn't parse. Never its path, query or credentials. */
function host(url: string): string {
  try {
    return new URL(url).host || 'custom';
  } catch {
    return 'custom';
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function onlyKeys(obj: Record<string, unknown>, allowed: readonly string[], where: string) {
  const extra = Object.keys(obj).filter((k) => !allowed.includes(k));
  if (extra.length) throw new PhoneSettingsError(400, `${where}: unknown field${extra.length > 1 ? 's' : ''} ${extra.join(', ')}`);
}

function modelId(v: unknown, field: string): string | null {
  if (v === null) return null;
  if (typeof v !== 'string') throw new PhoneSettingsError(400, `${field} must be a model id or null`);
  const t = v.trim();
  if (!t) return null;
  if (!MODEL_ID.test(t)) throw new PhoneSettingsError(400, `${field} is not a valid model id`);
  return t;
}

/** Validate a PUT body. Throws a 400 `PhoneSettingsError` naming the first bad field. */
export function parsePhoneSettingsUpdate(raw: unknown): PhoneSettingsUpdate {
  if (!isObject(raw)) throw new PhoneSettingsError(400, 'expected an object');
  onlyKeys(raw, ['agents', 'orchestrator', 'sandbox'], 'body');
  const out: PhoneSettingsUpdate = {};

  if (raw.agents !== undefined) {
    if (!isObject(raw.agents)) throw new PhoneSettingsError(400, 'agents must be an object');
    onlyKeys(raw.agents, ['orchestrator', 'worker'], 'agents');
    out.agents = {};
    for (const level of ['orchestrator', 'worker'] as const) {
      const v = raw.agents[level];
      if (v === undefined) continue;
      if (!TAB_AGENT_KINDS.includes(v as TabAgentKind)) throw new PhoneSettingsError(400, `agents.${level} must be one of ${TAB_AGENT_KINDS.join(', ')}`);
      out.agents[level] = v as TabAgentKind;
    }
  }

  if (raw.orchestrator !== undefined) {
    const o = raw.orchestrator;
    if (!isObject(o)) throw new PhoneSettingsError(400, 'orchestrator must be an object');
    onlyKeys(o, ['harness', 'model', 'endpointModel'], 'orchestrator');
    out.orchestrator = {};
    if (o.harness !== undefined) {
      if (!ORCHESTRATOR_HARNESSES.includes(o.harness as OrchestratorHarness)) {
        throw new PhoneSettingsError(400, `orchestrator.harness must be one of ${ORCHESTRATOR_HARNESSES.join(', ')}`);
      }
      out.orchestrator.harness = o.harness as OrchestratorHarness;
    }
    if (o.model !== undefined) out.orchestrator.model = modelId(o.model, 'orchestrator.model');
    if (o.endpointModel !== undefined) out.orchestrator.endpointModel = modelId(o.endpointModel, 'orchestrator.endpointModel');
  }

  if (raw.sandbox !== undefined) {
    const s = raw.sandbox;
    if (!isObject(s)) throw new PhoneSettingsError(400, 'sandbox must be an object');
    onlyKeys(s, ['enabled', 'maxBoxes', 'dailyUsd'], 'sandbox');
    out.sandbox = {};
    if (s.enabled !== undefined) {
      if (typeof s.enabled !== 'boolean') throw new PhoneSettingsError(400, 'sandbox.enabled must be true or false');
      out.sandbox.enabled = s.enabled;
    }
    if (s.maxBoxes !== undefined) {
      if (!validMaxBoxes(s.maxBoxes)) throw new PhoneSettingsError(400, `sandbox.maxBoxes must be a whole number from 1 to ${MAX_BOXES}`);
      out.sandbox.maxBoxes = s.maxBoxes;
    }
    if (s.dailyUsd !== undefined) {
      if (!validDailyUsd(s.dailyUsd)) throw new PhoneSettingsError(400, `sandbox.dailyUsd must be above 0 and at most ${MAX_DAILY_USD}`);
      out.sandbox.dailyUsd = s.dailyUsd;
    }
  }
  return out;
}

/** Instabox as the phone may see it: the switch, caps and "set / not set". No account, sign-in code or Secret name. */
export function sandboxView(s: InstaboxStatus): PhoneSandboxSettings {
  return {
    installed: s.cli === 'ok',
    signedIn: s.account !== null,
    githubSet: s.github.set,
    claudeSet: s.claude.set,
    ready: s.ready,
    enabled: s.enabled,
    maxBoxes: s.maxBoxes,
    dailyUsd: s.dailyUsd,
    maxBoxesLimit: MAX_BOXES,
    dailyUsdLimit: MAX_DAILY_USD,
    boxes: s.boxes,
    error: s.error ? redact(s.error) : null,
  };
}

export function phoneSettings(sandbox: InstaboxStatus | null, env: NodeJS.ProcessEnv = process.env): PhoneSettings {
  const h = orchestratorHarnessStatus();
  const m = orchestratorModelStatus(env);
  const v = (name: string) => envValue(name, env).value;
  return {
    agents: readHarnessSettings(),
    agentKinds: [...TAB_AGENT_KINDS],
    orchestrator: {
      harness: h.harness,
      driver: h.driver,
      harnesses: [...ORCHESTRATOR_HARNESSES],
      model: h.model,
      endpoint: {
        provider: m.baseUrl ? host(m.baseUrl) : 'Anthropic',
        model: m.model,
        tokenSet: m.tokenSource !== null,
        modelPinned: m.envOverrides?.model === true,
      },
      eve: {
        defaultModel: v('SHEPHRD_EVE_MODEL') ?? DEFAULT_EVE_MODEL,
        provider: host(v('SHEPHRD_EVE_BASE_URL') ?? DEFAULT_EVE_BASE_URL),
        keySet: !!keyValue('eve', env),
      },
    },
    sandbox: sandbox ? sandboxView(sandbox) : null,
    supervisorWrites: readSupervisorSettings().phoneWrites,
  };
}

export interface PhoneSettingsDeps {
  instabox: Pick<Instabox, 'status' | 'setSettings'>;
  /** Running Workspace agents pick up a harness or model change at the end of their current turn. */
  reconfigure: () => void;
  env?: NodeJS.ProcessEnv;
  /** What the config check looks at (tests); the real PATH, key store and network by default. */
  preflight?: PreflightDeps;
}

async function readSandbox(svc: PhoneSettingsDeps['instabox']): Promise<InstaboxStatus | null> {
  try {
    return await svc.status();
  } catch {
    return null;
  }
}

/**
 * Apply a validated update. The checks that can still refuse (the harness/model pairing, a pinned endpoint model,
 * enabling Instabox before it is ready) all run before the first write.
 */
export async function applyPhoneSettings(u: PhoneSettingsUpdate, deps: PhoneSettingsDeps): Promise<PhoneSettings> {
  const env = deps.env ?? process.env;
  const o = u.orchestrator;
  // The harness after this body: its own pick, else the primary it sets (OpenCode can't run a Workspace agent), else today's.
  const current = orchestratorHarnessStatus().harness;
  // eve stays when the primary changes (`followPrimaryHarness`), so a new primary names the next harness only off eve.
  const fromPrimary = current !== 'eve' && u.agents?.orchestrator && u.agents.orchestrator !== 'opencode' && u.agents.orchestrator !== readHarnessSettings().orchestrator ? u.agents.orchestrator : undefined;
  const nextHarness: OrchestratorHarness = o?.harness ?? fromPrimary ?? current;
  if (o?.model && nextHarness === 'claude') {
    throw new PhoneSettingsError(400, "orchestrator.model is for Codex, Devin or eve; Claude's model is orchestrator.endpointModel");
  }
  // The primary harness and a non-eve orchestrator harness are one setting (each write moves the other, routes.ts's
  // listener and `applyOrchestratorHarness`), so a body that sets them to different values is a contradiction.
  const primary = u.agents?.orchestrator;
  if (primary !== undefined && o?.harness !== undefined && o.harness !== 'eve' && o.harness !== primary) {
    throw new PhoneSettingsError(400, `agents.orchestrator (${primary}) and orchestrator.harness (${o.harness}) disagree; send one, or eve as the orchestrator harness`);
  }
  if (o?.endpointModel !== undefined && orchestratorModelStatus(env).envOverrides?.model) {
    throw new PhoneSettingsError(409, 'The Claude model comes from SHEPHRD_ORCHESTRATOR_MODEL on the server; change it there.');
  }

  // The new harness must be able to run before anything is written (a missing CLI, no eve key): 422, nothing changed.
  if (o?.harness !== undefined || fromPrimary) {
    const harness = o?.harness ?? fromPrimary!;
    const next = previewOrchestratorHarness({ driver: DRIVER[harness], harness });
    const failure = await preflightOrchestratorConfig(next, {}, deps.preflight ?? { ...realPreflightDeps, key: (id) => keyValue(id, env) });
    if (failure) throw new PhoneSettingsError(422, failure.reason);
  }

  // Instabox first: turning it on is refused (409) before anything else is written when it isn't ready.
  let sandbox: InstaboxStatus | null = null;
  const s = u.sandbox;
  if (s && (s.enabled !== undefined || s.maxBoxes !== undefined || s.dailyUsd !== undefined)) {
    sandbox = await deps.instabox.setSettings(s);
  }

  // The primary harness first: a change also moves the orchestrator harness to it (and reconfigures the agents), so an
  // explicit `orchestrator.harness` (eve) in the same body is applied after it and stays. An orchestrator already on
  // eve is not moved by the primary at all.
  if (u.agents && (u.agents.orchestrator !== undefined || u.agents.worker !== undefined)) {
    writeHarnessSettings({ ...readHarnessSettings(), ...u.agents });
  }
  let changed = false;
  if (o?.harness !== undefined || o?.model !== undefined) {
    const patch: OrchestratorHarnessUpdate = {};
    if (o.harness !== undefined) {
      patch.driver = DRIVER[o.harness];
      patch.harness = o.harness;
      // A Codex model id means nothing to eve (and the reverse): a switch starts on the new harness's default.
      if (o.model === undefined && o.harness !== orchestratorHarnessStatus().harness) patch.model = null;
    }
    if (o.model !== undefined) patch.model = nextHarness === 'claude' ? null : o.model;
    applyOrchestratorHarness(patch);
    changed = true;
  }
  if (o?.endpointModel !== undefined) {
    try {
      updateOrchestratorModel({ model: o.endpointModel }, env);
    } catch (err) {
      if (err instanceof OrchestratorModelError) throw new PhoneSettingsError(409, err.message);
      throw err;
    }
    changed = true;
  }
  if (changed) deps.reconfigure();
  return phoneSettings(sandbox ?? (await readSandbox(deps.instabox)), env);
}

export function phoneSettingsRouter(deps: PhoneSettingsDeps) {
  const r = express.Router();
  r.get('/settings/phone', async (_req, res) => {
    res.json(phoneSettings(await readSandbox(deps.instabox), deps.env));
  });
  r.put('/settings/phone', async (req, res) => {
    try {
      res.json(await applyPhoneSettings(parsePhoneSettingsUpdate(req.body), deps));
    } catch (err) {
      const status = err instanceof PhoneSettingsError || err instanceof InstaboxError ? err.status : 500;
      res.status(status).json({ error: redact((err as Error).message) });
    }
  });
  return r;
}
