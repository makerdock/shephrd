import fs from 'node:fs';
import path from 'node:path';
import type { OrchestratorModelStatus, OrchestratorModelUpdate } from '@shephrd/shared';
import { config } from '../config.ts';
import { readEnvFile } from '../secrets/env.ts';
import { keyLookup } from '../secrets/registry.ts';

/**
 * Which Anthropic Messages-compatible endpoint the headless Workspace agent runs on: Anthropic by default, or a
 * third-party endpoint (z.ai, Baseten, DeepSeek, MiniMax…) so the orchestrator keeps the Claude Code harness — hooks,
 * the plugin's SessionStart role, Needs-you cards — on a cheaper model.
 *
 * Settings live in `<dataDir>/orchestrator-model.json` (mode 0600, never in a repo) and are read in `agent.ts`'s
 * `start()`: `baseUrl` → `ANTHROPIC_BASE_URL`, `token` → `ANTHROPIC_AUTH_TOKEN`, `model` → the SDK `model` option.
 * Each field can also come from the server's env or the env file (`SHEPHRD_ORCHESTRATOR_BASE_URL`,
 * `SHEPHRD_ORCHESTRATOR_MODEL`, `SHEPHRD_ORCHESTRATOR_AUTH_TOKEN`); like Composio's key, env wins over the file.
 * The token is only ever read here and passed to the agent process: no route, log line or event carries it.
 *
 * A change applies to every Workspace agent's next (re)start: `agent.ts` reads it in `start()`, and a running agent
 * resumes its session on the new settings when it next wakes (idles out after 10 minutes).
 */

interface Stored {
  baseUrl: string | null;
  model: string | null;
  token: string | null;
}

const file = () => path.join(config.dataDir, 'orchestrator-model.json');

const ENV_KEYS = ['SHEPHRD_ORCHESTRATOR_BASE_URL', 'SHEPHRD_ORCHESTRATOR_MODEL', 'SHEPHRD_ORCHESTRATOR_AUTH_TOKEN'] as const;

/** The env-file values for the three override names; `{}` when there is no env file. */
function envFile(env: NodeJS.ProcessEnv): Record<string, string> {
  return readEnvFile([...ENV_KEYS], env);
}

export function readOrchestratorModel(): Stored {
  let raw: Partial<Stored> = {};
  try {
    raw = JSON.parse(fs.readFileSync(file(), 'utf8')) as Partial<Stored>;
  } catch {
    // No file yet (or an unreadable one): Anthropic defaults.
  }
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  return { baseUrl: str(raw.baseUrl), model: str(raw.model), token: str(raw.token) };
}

function writeOrchestratorModel(s: Stored) {
  fs.mkdirSync(config.dataDir, { recursive: true });
  const tmp = `${file()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(s, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file());
  fs.chmodSync(file(), 0o600);
}

const ENV_BASE_URL = 'SHEPHRD_ORCHESTRATOR_BASE_URL';
const ENV_MODEL = 'SHEPHRD_ORCHESTRATOR_MODEL';
const ENV_TOKEN = 'SHEPHRD_ORCHESTRATOR_AUTH_TOKEN';

/** One field's effective value and where it came from (`env` covers the server's env and the env file). */
function resolve(stored: string | null, proc: string | undefined, fromFile: string | undefined): { value: string | null; env: boolean } {
  const p = proc?.trim();
  if (p) return { value: p, env: true };
  if (stored) return { value: stored, env: false };
  const f = fromFile?.trim();
  if (f) return { value: f, env: true };
  return { value: null, env: false };
}

interface Resolved {
  baseUrl: { value: string | null; env: boolean };
  model: { value: string | null; env: boolean };
  token: { value: string | null; env: boolean };
}

function tokenOf(env: NodeJS.ProcessEnv): { value: string | null; env: boolean } {
  const k = keyLookup('orchestrator-token', env);
  return k ? { value: k.value, env: k.location.kind !== 'app-file' } : { value: null, env: false };
}

function resolved(stored: Stored, env: NodeJS.ProcessEnv = process.env): Resolved {
  const f = envFile(env);
  return {
    baseUrl: resolve(stored.baseUrl, env[ENV_BASE_URL], f[ENV_BASE_URL]),
    model: resolve(stored.model, env[ENV_MODEL], f[ENV_MODEL]),
    // The token's lookup order lives in the secrets registry (`secrets/registry.ts` `orchestrator-token`).
    token: tokenOf(env),
  };
}

/**
 * The env merge and model for `query()` in `agent.ts`: `ANTHROPIC_BASE_URL` only when set, and
 * `ANTHROPIC_AUTH_TOKEN` only along with it.
 * A configured model also goes to `ANTHROPIC_DEFAULT_{HAIKU,SONNET,OPUS}_MODEL` — Claude Code uses those for its
 * haiku-tier calls (titles, compaction, subagent defaults), which would otherwise hit a third-party endpoint with a
 * `claude-*` slug and fail. A configured token also drops a stray `ANTHROPIC_API_KEY` — on a third-party endpoint
 * that key belongs to Anthropic and would be sent to the wrong place.
 */
export function orchestratorModelEnv(env: NodeJS.ProcessEnv = process.env): { env: Record<string, string | undefined>; model: string | null } {
  const r = resolved(readOrchestratorModel(), env);
  const out: Record<string, string | undefined> = {};
  if (r.baseUrl.value) out.ANTHROPIC_BASE_URL = r.baseUrl.value;
  // Without an endpoint the agent runs on the local Claude login; a leftover endpoint token would replace it (a 401).
  if (r.token.value && r.baseUrl.value) {
    out.ANTHROPIC_AUTH_TOKEN = r.token.value;
    out.ANTHROPIC_API_KEY = undefined;
  }
  if (r.model.value) {
    out.ANTHROPIC_DEFAULT_HAIKU_MODEL = r.model.value;
    out.ANTHROPIC_DEFAULT_SONNET_MODEL = r.model.value;
    out.ANTHROPIC_DEFAULT_OPUS_MODEL = r.model.value;
  }
  return { env: out, model: r.model.value };
}

/** What the app sees: the endpoint and model in effect and where the token came from — never the token itself. */
export function orchestratorModelStatus(env: NodeJS.ProcessEnv = process.env): OrchestratorModelStatus {
  const r = resolved(readOrchestratorModel(), env);
  return {
    baseUrl: r.baseUrl.value,
    model: r.model.value,
    tokenSource: r.token.value ? r.token.env ? (env[ENV_TOKEN]?.trim() ? 'env' : 'env-file') : 'file' : null,
    envOverrides: { baseUrl: r.baseUrl.env, model: r.model.env, token: r.token.env },
  };
}

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+[\]-]{0,199}$/;

/**
 * Validate a PUT body: a PATCH of `baseUrl`/`model`/`token`, each absent, null or a string. `baseUrl` must be an
 * http(s) URL when set; `model` an id without spaces; `token` any non-empty string. Null when the body isn't a
 * PATCH at all.
 */
export function parseOrchestratorModel(raw: unknown): OrchestratorModelUpdate | null {
  if (!raw || typeof raw !== 'object') return null;
  const { baseUrl, model, token } = raw as OrchestratorModelUpdate;
  const out: OrchestratorModelUpdate = {};
  if (baseUrl !== undefined) {
    if (baseUrl !== null && !/^https?:\/\/\S+$/.test(baseUrl.trim())) return null;
    out.baseUrl = baseUrl?.trim() || null;
  }
  if (model !== undefined) {
    if (model !== null && (typeof model !== 'string' || !MODEL_ID.test(model.trim()))) return null;
    out.model = typeof model === 'string' ? model.trim() || null : null;
  }
  if (token !== undefined) {
    if (token !== null && (typeof token !== 'string' || !token.trim())) return null;
    out.token = typeof token === 'string' ? token.trim() || null : null;
  }
  return out;
}

/** A PUT tried to change a field the server's env or env file decides. The route answers 409. */
export class OrchestratorModelError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrchestratorModelError';
  }
}

/**
 * Apply a validated PATCH and answer the new status. A field the env or env file pins can't change from the app
 * (Composio's convention): patching one is a 409 naming the env var to set instead.
 */
export function updateOrchestratorModel(patch: OrchestratorModelUpdate, env: NodeJS.ProcessEnv = process.env): OrchestratorModelStatus {
  const s = readOrchestratorModel();
  const r = resolved(s, env);
  const pinned = (field: 'baseUrl' | 'model' | 'token', name: string) => {
    if ((patch[field] !== undefined) && r[field].env) throw new OrchestratorModelError(`${field} comes from ${name} in the server environment or env file; change it there.`);
  };
  pinned('baseUrl', ENV_BASE_URL);
  pinned('model', ENV_MODEL);
  pinned('token', ENV_TOKEN);
  if (patch.baseUrl !== undefined || patch.model !== undefined || patch.token !== undefined) {
    writeOrchestratorModel({
      baseUrl: patch.baseUrl === undefined ? s.baseUrl : patch.baseUrl,
      model: patch.model === undefined ? s.model : patch.model,
      token: patch.token === undefined ? s.token : patch.token,
    });
  }
  return orchestratorModelStatus(env);
}
