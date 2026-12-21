import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { KeyActions, KeyEntry, KeyLocation, KeyStore } from '@shephrd/shared';
import { config } from '../config.ts';
import { addLiteralSecret } from '../redact.ts';
import { envFilePath, parseEnvFile } from './env.ts';
import { SecretError, checkValue, removeEnv, upsertEnv } from './envfile.ts';

/**
 * The secrets registry: the one place that knows where each credential the server uses lives, and the one way to read,
 * set, remove and revoke it (Settings → Keys & secrets, docs/API.md "Keys & secrets").
 *
 * Nothing is moved: today's files stay where they are (so a hosted box's systemd `EnvironmentFile`, a Mac's
 * `~/.shephrd/.env`, Composio's and the orchestrator's JSON settings and the CLIs' own sign-ins keep working) and the
 * registry indexes them. Every reader in the server asks `keyValue(id)` (eve, calls, Composio, the orchestrator
 * endpoint, Instabox's REST credential), so the order a key is looked up in is written once, here (`CATALOG`).
 *
 * Values never leave this module except to the reader that needs them: `listKeys` answers metadata only (set or not,
 * where, when it last changed, `…abcd` for a long value), every value set through it is registered with `redact.ts`
 * first, and every file it writes is mode 600. `request_secret` records what it saved (`recordSaved`), so those keys
 * are listed too.
 */

// ── Where values live ────────────────────────────────────────────────────────────────────────────────────────────────

type Env = NodeJS.ProcessEnv;

const home = (env: Env) => env.HOME || os.homedir();
/** `~/.config/shephrd/env`: the hosted server's systemd `EnvironmentFile` (scripts/install-systemd.sh). */
export const hostEnvPath = (env: Env = process.env) => env.SHEPHRD_HOST_ENV_FILE || path.join(home(env), '.config', 'shephrd', 'env');
const xdgConfig = (env: Env) => env.XDG_CONFIG_HOME || path.join(home(env), '.config');
const instaboxCredentials = (env: Env) => path.join(xdgConfig(env), 'instabox', 'credentials.json');
const nomacCredentials = (env: Env) => path.join(home(env), '.nomac', 'credentials.json');
const ghHosts = (env: Env) => path.join(env.GH_CONFIG_DIR || path.join(xdgConfig(env), 'gh'), 'hosts.yml');
const appFile = (name: AppFileName) => path.join(config.dataDir, name);
const indexFile = () => path.join(config.dataDir, 'keys-index.json');

type AppFileName = 'composio.json' | 'orchestrator-model.json';

/** `/Users/me/x` → `~/x`, for display. */
export function tilde(p: string, env: Env = process.env): string {
  const h = home(env);
  return p === h ? '~' : p.startsWith(`${h}/`) ? `~${p.slice(h.length)}` : p;
}

const loc = (kind: KeyStore, label: string, p: string | null, env: Env): KeyLocation => ({ kind, label, path: p ? tilde(p, env) : null });

/** A value found, with where and how it can be written back. */
interface Found {
  value: string;
  location: KeyLocation;
  /** The variable it was found under (eve takes either of two). */
  name: string | null;
  /** The file it can be changed in, or null when it can't be changed from here (the server's own env). */
  file: { kind: 'env'; path: string } | { kind: 'json'; path: string; field: string } | null;
  /** It came through the server's env, loaded from that file at start: a change also goes to `process.env`. */
  viaProcess: boolean;
}

function readEnvNames(file: string, names: readonly string[]): Record<string, string> {
  try {
    return parseEnvFile(fs.readFileSync(file, 'utf8'), names);
  } catch {
    return {};
  }
}

/** Every `NAME=` in an env file (names only). */
function envNames(file: string): string[] {
  try {
    return [...fs.readFileSync(file, 'utf8').matchAll(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/gm)].map((m) => m[1]!);
  } catch {
    return [];
  }
}

function readJsonField(file: string, field: string): string | null {
  try {
    const v = (JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>)[field];
    return typeof v === 'string' && v.trim() ? v.trim() : null;
  } catch {
    return null;
  }
}

function writeJsonField(file: string, field: string, value: string | null) {
  let raw: Record<string, unknown> = {};
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch {
    // A new file.
  }
  if (value === null) delete raw[field];
  else raw[field] = value;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}

/**
 * One variable, in the order every env-style key is looked up: the server's env (reported as the host env file when
 * that file holds the same value, i.e. systemd loaded it), then the app's JSON field if the key has one, then Shephrd's
 * env file, then the host env file.
 */
function findEnv(name: string, json: { file: AppFileName; field: string } | null, env: Env): Found | null {
  const host = hostEnvPath(env);
  const hostVal = readEnvNames(host, [name])[name]?.trim();
  const proc = env[name]?.trim();
  if (proc) {
    if (hostVal === proc) return { value: proc, name, location: loc('host-env-file', 'Host env file', host, env), file: { kind: 'env', path: host }, viaProcess: true };
    return { value: proc, name, location: loc('server-env', 'Server environment', null, env), file: null, viaProcess: false };
  }
  if (json) {
    const f = appFile(json.file);
    const v = readJsonField(f, json.field);
    if (v) return { value: v, name, location: loc('app-file', 'Shephrd settings', f, env), file: { kind: 'json', path: f, field: json.field }, viaProcess: false };
  }
  const ef = envFilePath(env);
  const fileVal = readEnvNames(ef, [name])[name]?.trim();
  if (fileVal) return { value: fileVal, name, location: loc('env-file', 'Shephrd env file', ef, env), file: { kind: 'env', path: ef }, viaProcess: false };
  if (hostVal) return { value: hostVal, name, location: loc('host-env-file', 'Host env file', host, env), file: { kind: 'env', path: host }, viaProcess: false };
  return null;
}

// ── The catalog ──────────────────────────────────────────────────────────────────────────────────────────────────────

interface Common {
  id: string;
  title: string;
  usedBy: string[];
  breaks: string;
  note?: string;
}

/** A key read from the environment and env files (`findEnv`). */
interface EnvSpec extends Common {
  kind: 'env';
  /** Looked up in this order; `writeName` is the one a new value is saved under. */
  names: string[];
  writeName: string;
  /** Where a new value goes when none is set yet. */
  home: 'env-file' | 'host-env-file' | 'app-file';
  json?: { file: AppFileName; field: string };
  /** A password Shephrd hands out on purpose (the artifact host's): its value is not registered for redaction, so the Mac can show it. */
  shared?: boolean;
}

/** A CLI's own sign-in file. */
interface LoginSpec extends Common {
  kind: 'login';
  file: (env: Env) => string;
  label: string;
  /** Deleting the file is how it is removed here. */
  removable: boolean;
  revoke?: 'instabox-logout';
  revokeNote?: string;
  /** Whether the file counts as signed in (default: it exists and isn't empty). */
  signedIn?: (text: string) => boolean;
}

/** An Instabox Secret: held by Instabox, listed through its CLI. */
interface InstaboxSecretSpec extends Common {
  kind: 'instabox-secret';
  which: 'claude' | 'github';
  defaultName: string;
  envOverride: string;
}

/** A key file named by the server's environment. */
interface KeyFileSpec extends Common {
  kind: 'key-file';
  pathVar: string;
}

type Spec = EnvSpec | LoginSpec | InstaboxSecretSpec | KeyFileSpec;

export const CATALOG: readonly Spec[] = [
  {
    kind: 'env',
    id: 'eve',
    title: 'SubQ API key',
    names: ['SHEPHRD_EVE_API_KEY', 'SUBQ_API_KEY'],
    writeName: 'SUBQ_API_KEY',
    home: 'env-file',
    usedBy: ['Workspace agent (eve)'],
    breaks: 'A Workspace agent on the eve harness can\'t start: it has no model key.',
    note: 'SHEPHRD_EVE_API_KEY wins over SUBQ_API_KEY when both are set. eve restarts on its own with the new key.',
  },
  {
    kind: 'env',
    id: 'claude-token',
    title: 'Claude Code token',
    names: ['CLAUDE_CODE_OAUTH_TOKEN'],
    writeName: 'CLAUDE_CODE_OAUTH_TOKEN',
    home: 'host-env-file',
    usedBy: ['Claude', 'Workspace agent', 'Sessions (hosted server)'],
    breaks: 'On a hosted server, Claude Code in the Workspace agent and in new Sessions is signed out. A Mac signed in to Claude Code doesn\'t need it.',
    note: 'herdr\'s panes read it at start: after a change, restart herdr.service (Sessions already running keep the old one).',
  },
  {
    kind: 'env',
    id: 'orchestrator-token',
    title: 'Orchestrator endpoint token',
    names: ['SHEPHRD_ORCHESTRATOR_AUTH_TOKEN'],
    writeName: 'SHEPHRD_ORCHESTRATOR_AUTH_TOKEN',
    home: 'app-file',
    json: { file: 'orchestrator-model.json', field: 'token' },
    usedBy: ['Workspace agent (third-party endpoint)'],
    breaks: 'A Workspace agent set to a third-party endpoint (Settings → Orchestrator) gets 401s; on Anthropic\'s default it isn\'t used.',
    note: 'Running Workspace agents restart on a change.',
  },
  {
    kind: 'env',
    id: 'composio',
    title: 'Composio API key',
    names: ['COMPOSIO_API_KEY'],
    writeName: 'COMPOSIO_API_KEY',
    home: 'app-file',
    json: { file: 'composio.json', field: 'apiKey' },
    usedBy: ['Composio', 'Apps for agents', 'Slack summary'],
    breaks: 'Agents lose their Composio app tools, and the Overview\'s Slack summary stops.',
  },
  {
    kind: 'env',
    id: 'figma',
    title: 'Figma personal access token',
    names: ['FIGMA_TOKEN'],
    writeName: 'FIGMA_TOKEN',
    home: 'env-file',
    usedBy: ['Design canvas (Figma files, read on the server only)'],
    breaks: 'Figma files can\'t be opened or updated in the design canvas; files already imported stay readable. Agents never see the token.',
    note: 'Create it at figma.com/settings → Security → Personal access tokens, with the read scopes file_content:read and file_metadata:read (and current_user:read so the status check can name the account).',
  },
  {
    kind: 'env',
    id: 'prodwatch-vercel',
    title: 'Vercel token',
    names: ['VERCEL_TOKEN'],
    writeName: 'VERCEL_TOKEN',
    home: 'env-file',
    usedBy: ['Prod watch (Vercel, read on the server only)'],
    breaks: 'Prod watch stops scanning Vercel for this key until it is set again; agents never see it.',
  },
  {
    kind: 'env',
    id: 'prodwatch-posthog',
    title: 'PostHog personal API key',
    names: ['POSTHOG_PERSONAL_API_KEY'],
    writeName: 'POSTHOG_PERSONAL_API_KEY',
    home: 'env-file',
    usedBy: ['Prod watch (PostHog, read on the server only)'],
    breaks: 'Prod watch stops scanning PostHog for this key until it is set again; agents never see it.',
  },
  {
    kind: 'env',
    id: 'prodwatch-sentry',
    title: 'Sentry auth token',
    names: ['SENTRY_AUTH_TOKEN'],
    writeName: 'SENTRY_AUTH_TOKEN',
    home: 'env-file',
    usedBy: ['Prod watch (Sentry, read on the server only)'],
    breaks: 'Prod watch stops scanning Sentry for this key until it is set again; agents never see it.',
  },
  {
    kind: 'env',
    id: 'prodwatch-datadog-api',
    title: 'Datadog API key',
    names: ['DD_API_KEY'],
    writeName: 'DD_API_KEY',
    home: 'env-file',
    usedBy: ['Prod watch (Datadog, read on the server only)'],
    breaks: 'Prod watch stops scanning Datadog for this key until it is set again; agents never see it.',
  },
  {
    kind: 'env',
    id: 'prodwatch-datadog-app',
    title: 'Datadog application key',
    names: ['DD_APP_KEY'],
    writeName: 'DD_APP_KEY',
    home: 'env-file',
    usedBy: ['Prod watch (Datadog, read on the server only)'],
    breaks: 'Prod watch stops scanning Datadog for this key until it is set again; agents never see it.',
  },
  {
    kind: 'env',
    id: 'prodwatch-betterstack',
    title: 'Better Stack token',
    names: ['BETTERSTACK_API_TOKEN'],
    writeName: 'BETTERSTACK_API_TOKEN',
    home: 'env-file',
    usedBy: ['Prod watch (Better Stack, read on the server only)'],
    breaks: 'Prod watch stops scanning Better Stack for this key until it is set again; agents never see it.',
  },
  {
    kind: 'env',
    id: 'prodwatch-axiom',
    title: 'Axiom token',
    names: ['AXIOM_TOKEN'],
    writeName: 'AXIOM_TOKEN',
    home: 'env-file',
    usedBy: ['Prod watch (Axiom, read on the server only)'],
    breaks: 'Prod watch stops scanning Axiom for this key until it is set again; agents never see it.',
  },
  {
    kind: 'env',
    id: 'prodwatch-supabase',
    title: 'Supabase access token',
    names: ['SUPABASE_ACCESS_TOKEN'],
    writeName: 'SUPABASE_ACCESS_TOKEN',
    home: 'env-file',
    usedBy: ['Prod watch (Supabase, read on the server only)'],
    breaks: 'Prod watch stops scanning Supabase for this key until it is set again; agents never see it.',
  },
  {
    kind: 'env',
    id: 'prodwatch-cloudflare',
    title: 'Cloudflare API token',
    names: ['CLOUDFLARE_API_TOKEN'],
    writeName: 'CLOUDFLARE_API_TOKEN',
    home: 'env-file',
    usedBy: ['Prod watch (Cloudflare, read on the server only)'],
    breaks: 'Prod watch stops scanning Cloudflare for this key until it is set again; agents never see it.',
  },
  {
    kind: 'env',
    id: 'prodwatch-appstore',
    title: 'App Store Connect API key',
    names: ['ASC_API_KEY_P8_BASE64'],
    writeName: 'ASC_API_KEY_P8_BASE64',
    home: 'env-file',
    usedBy: ['Prod watch (App Store Connect, read on the server only)'],
    breaks: 'Prod watch stops scanning App Store Connect for this key until it is set again; agents never see it.',
    note: 'The .p8 file, base64 encoded on one line (`base64 -i AuthKey.p8 | tr -d "\\n"`).',
  },
  {
    kind: 'env',
    id: 'openai',
    title: 'OpenAI API key',
    names: ['OPENAI_API_KEY'],
    writeName: 'OPENAI_API_KEY',
    home: 'env-file',
    usedBy: ['Voice calls'],
    breaks: 'Voice calls with a Workspace agent can\'t start.',
  },
  {
    kind: 'env',
    id: 'instabox-api-key',
    title: 'Instabox API key',
    names: ['INSTABOX_API_KEY'],
    writeName: 'INSTABOX_API_KEY',
    home: 'env-file',
    usedBy: ['Instabox'],
    breaks: 'Box activity leases fall back to the API key or access token in the Instabox CLI sign-in; without any of them, idle boxes may pause under a working Session.',
    note: 'Revoke it at the source on Instabox\'s API keys page (dashboard.instabox.sh/api-keys).',
  },
  {
    kind: 'env',
    id: 'public-host-password',
    title: 'Artifact host password',
    names: ['SHEPHRD_PUBLIC_HOST_PASSWORD'],
    writeName: 'SHEPHRD_PUBLIC_HOST_PASSWORD',
    home: 'env-file',
    shared: true,
    usedBy: ['Public artifact host'],
    breaks: 'Nobody can open the public artifact pages until a new password is set (the host makes one when it starts and none is set).',
    note: 'The one password every viewer types once; changing it signs every viewer out. Settings → Artifact host shows it.',
  },
  {
    kind: 'login',
    id: 'instabox-login',
    title: 'Instabox sign-in',
    file: instaboxCredentials,
    label: 'Instabox CLI sign-in',
    removable: true,
    revoke: 'instabox-logout',
    revokeNote: 'Signs this server out of Instabox and revokes the sign-in (instabox logout).',
    usedBy: ['Instabox', 'Sessions in boxes'],
    breaks: 'Sessions can\'t start in Instabox boxes and running boxes can\'t be reached until you sign in again (Settings → Instabox). A sign-in with an API key also serves box activity leases.',
  },
  {
    kind: 'instabox-secret',
    id: 'instabox-secret-claude',
    title: 'Claude token for boxes',
    which: 'claude',
    defaultName: 'CLAUDE_CODE_OAUTH_TOKEN',
    envOverride: 'SHEPHRD_CLOUD_CLAUDE_SECRET',
    usedBy: ['Instabox', 'Claude in boxes'],
    breaks: 'Claude Code in new Instabox boxes is signed out.',
  },
  {
    kind: 'instabox-secret',
    id: 'instabox-secret-github',
    title: 'GitHub token for boxes',
    which: 'github',
    defaultName: 'GH_TOKEN',
    envOverride: 'SHEPHRD_CLOUD_GH_SECRET',
    usedBy: ['Instabox', 'GitHub in boxes'],
    breaks: 'New Instabox boxes can\'t clone or push.',
    note: 'Set it in Settings → Instabox: it is checked against your repos first.',
  },
  {
    kind: 'login',
    id: 'nomac',
    title: 'NoMac sign-in',
    file: nomacCredentials,
    label: 'NoMac CLI sign-in',
    removable: true,
    usedBy: ['NoMac', 'Cloud Mac builds'],
    breaks: 'Sessions on this server can\'t build, test or screenshot on cloud Macs until you sign in again (Settings → Setup).',
    note: 'NoMac has no sign-out command: Remove deletes this server\'s sign-in. Revoke the device on nomac.app.',
  },
  {
    kind: 'login',
    id: 'github-cli',
    title: 'GitHub CLI sign-in',
    file: ghHosts,
    label: 'gh sign-in',
    removable: false,
    signedIn: (t) => /github\.com/.test(t),
    usedBy: ['GitHub', 'PRs, merges and clones'],
    breaks: 'Shephrd can\'t read or merge PRs or clone repos.',
    note: 'Your own gh sign-in: manage it with gh auth (Settings → Setup). Shephrd never removes it.',
  },
  {
    kind: 'key-file',
    id: 'apns',
    title: 'APNs push key',
    pathVar: 'SHEPHRD_APNS_KEY_PATH',
    usedBy: ['iPhone push notifications'],
    breaks: 'Paired phones get no push notifications.',
    note: 'Configured in the server\'s environment (SHEPHRD_APNS_KEY_PATH, _KEY_ID, _TEAM_ID).',
  },
];

const specOf = (id: string) => CATALOG.find((s) => s.id === id) ?? null;

// ── Reading (for the server's own readers) ───────────────────────────────────────────────────────────────────────────

function findSpec(spec: EnvSpec, env: Env): Found | null {
  for (const name of spec.names) {
    const f = findEnv(name, spec.json ?? null, env);
    if (f) return f;
  }
  return null;
}

/** An env-style key's value and where it came from. The one lookup every reader in the server uses. */
export function keyLookup(id: string, env: Env = process.env): { value: string; location: KeyLocation } | null {
  const spec = specOf(id);
  if (!spec || spec.kind !== 'env') throw new Error(`not an env key: ${id}`);
  const f = findSpec(spec, env);
  return f ? { value: f.value, location: f.location } : null;
}

/** An env-style key's value, or null. Never logged. */
export const keyValue = (id: string, env: Env = process.env): string | null => keyLookup(id, env)?.value ?? null;

/** A CLI sign-in file's text, or null (Instabox's REST credential reads its access token through this). */
export function loginFileText(id: 'instabox-login' | 'nomac', env: Env = process.env): string | null {
  const spec = specOf(id) as LoginSpec;
  try {
    return fs.readFileSync(spec.file(env), 'utf8');
  } catch {
    return null;
  }
}

// ── Change times and request_secret's saves ──────────────────────────────────────────────────────────────────────────

interface Index {
  changed: Record<string, number>;
  saved: { name: string; path: string; at: number }[];
}

function readIndex(): Index {
  try {
    const raw = JSON.parse(fs.readFileSync(indexFile(), 'utf8')) as Partial<Index>;
    return {
      changed: raw.changed && typeof raw.changed === 'object' ? raw.changed : {},
      saved: Array.isArray(raw.saved) ? raw.saved.filter((s) => s && typeof s.name === 'string' && typeof s.path === 'string') : [],
    };
  } catch {
    return { changed: {}, saved: [] };
  }
}

function writeIndex(ix: Index) {
  fs.mkdirSync(config.dataDir, { recursive: true });
  const tmp = `${indexFile()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(ix, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, indexFile());
  fs.chmodSync(indexFile(), 0o600);
}

const fileKeyId = (file: string, name: string) => `file-${crypto.createHash('sha256').update(`${file}#${name}`).digest('hex').slice(0, 12)}`;

function touch(id: string) {
  const ix = readIndex();
  ix.changed[id] = Date.now();
  writeIndex(ix);
}

/** `request_secret` saved `name` into `file` (a local env file): list it, and remember when. */
export function recordSaved(name: string, file: string) {
  const ix = readIndex();
  ix.saved = ix.saved.filter((s) => !(s.name === name && s.path === file));
  ix.saved.push({ name, path: file, at: Date.now() });
  ix.changed[fileKeyId(file, name)] = Date.now();
  writeIndex(ix);
  emitChange(fileKeyId(file, name));
}

// ── Listeners (a change restarts what holds the old value) ───────────────────────────────────────────────────────────

const listeners = new Set<(id: string) => void>();
/** Called after a key is set, removed or revoked through the registry. */
export function onKeyChange(fn: (id: string) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
function emitChange(id: string) {
  for (const fn of listeners) {
    try {
      fn(id);
    } catch (err) {
      console.error('[keys] change listener failed:', (err as Error).message);
    }
  }
}

// ── Listing ──────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Instabox, through its CLI (`cloud/service.ts`). Injected so tests and Linux boxes without the CLI work. */
export interface InstaboxKeys {
  /** The org Secrets' names; null when the CLI is missing, signed out or didn't answer. */
  secretNames(): Promise<string[] | null>;
  setSecret(which: 'claude' | 'github', value: string): Promise<void>;
  removeSecret(name: string): Promise<void>;
  logout(): Promise<void>;
}

const MIN_HINT = 16;
/** `…abcd` for a value 16 characters or longer; nothing for a shorter one (4 characters of 10 is too much). */
export const hintOf = (v: string): string | null => (v.length >= MIN_HINT ? `…${v.slice(-4)}` : null);

const NO_ACTIONS: KeyActions = { set: false, remove: false, revoke: false };

function mtime(file: string): number | null {
  try {
    return Math.round(fs.statSync(file).mtimeMs);
  } catch {
    return null;
  }
}

const instaboxSecretName = (s: InstaboxSecretSpec, env: Env) => env[s.envOverride] || s.defaultName;

function envEntry(spec: EnvSpec, ix: Index, env: Env): KeyEntry {
  const f = findSpec(spec, env);
  const sources: KeyLocation[] = [];
  for (const name of spec.names) {
    sources.push(loc('server-env', `Server environment (${name})`, null, env));
    if (spec.json) sources.push(loc('app-file', 'Shephrd settings', appFile(spec.json.file), env));
    sources.push(loc('env-file', `Shephrd env file (${name})`, envFilePath(env), env));
    sources.push(loc('host-env-file', `Host env file (${name})`, hostEnvPath(env), env));
  }
  const pinned = !!f && !f.file;
  const filePath = f?.file?.path ?? null;
  return {
    id: spec.id,
    title: spec.title,
    name: f?.name ?? spec.writeName,
    usedBy: spec.usedBy,
    set: !!f,
    hint: f ? hintOf(f.value) : null,
    location: f?.location ?? null,
    sources: sources.filter((s, i) => sources.findIndex((t) => t.kind === s.kind && t.path === s.path && t.label === s.label) === i),
    changedAt: ix.changed[spec.id] ?? (filePath ? mtime(filePath) : null),
    breaks: spec.breaks,
    actions: { set: !pinned, remove: !!f && !pinned, revoke: false },
    revokeNote: null,
    note: pinned ? `Set in the server's environment (${f!.name}): change or remove it where the server is started.${spec.note ? ` ${spec.note}` : ''}` : (spec.note ?? null),
  };
}

function loginEntry(spec: LoginSpec, ix: Index, env: Env, canRevoke: boolean): KeyEntry {
  const file = spec.file(env);
  let text: string | null = null;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    // Not signed in.
  }
  const set = text !== null && (spec.signedIn ? spec.signedIn(text) : text.trim().length > 0);
  return {
    id: spec.id,
    title: spec.title,
    name: null,
    usedBy: spec.usedBy,
    set,
    hint: null,
    location: set ? loc('cli-login', spec.label, file, env) : null,
    sources: [loc('cli-login', spec.label, file, env)],
    changedAt: ix.changed[spec.id] ?? (set ? mtime(file) : null),
    breaks: spec.breaks,
    actions: { set: false, remove: set && spec.removable, revoke: set && !!spec.revoke && canRevoke },
    revokeNote: spec.revokeNote ?? null,
    note: spec.note ?? (spec.revoke && !canRevoke && set ? 'The Instabox CLI isn\'t installed here, so it can only be removed locally.' : null),
  };
}

function instaboxSecretEntry(spec: InstaboxSecretSpec, ix: Index, env: Env, names: string[] | null): KeyEntry {
  const name = instaboxSecretName(spec, env);
  const set = names ? names.includes(name) : null;
  return {
    id: spec.id,
    title: spec.title,
    name,
    usedBy: spec.usedBy,
    set,
    hint: null,
    location: set ? loc('instabox-secret', 'Instabox Secrets', null, env) : null,
    sources: [loc('instabox-secret', 'Instabox Secrets', null, env)],
    changedAt: ix.changed[spec.id] ?? null,
    breaks: spec.breaks,
    actions: { set: names !== null && spec.which === 'claude', remove: false, revoke: !!set },
    revokeNote: `Deletes the ${name} Secret from Instabox (instabox secrets rm).`,
    note: names === null ? 'Couldn\'t ask Instabox (the CLI is missing, signed out or didn\'t answer).' : (spec.note ?? null),
  };
}

function keyFileEntry(spec: KeyFileSpec, ix: Index, env: Env): KeyEntry {
  const p = env[spec.pathVar]?.trim() || null;
  const set = !!p && fs.existsSync(p);
  return {
    id: spec.id,
    title: spec.title,
    name: spec.pathVar,
    usedBy: spec.usedBy,
    set,
    hint: null,
    location: set ? loc('key-file', 'Key file', p, env) : null,
    sources: [loc('server-env', `Server environment (${spec.pathVar})`, null, env)],
    changedAt: ix.changed[spec.id] ?? (set ? mtime(p!) : null),
    breaks: spec.breaks,
    actions: NO_ACTIONS,
    revokeNote: null,
    note: spec.note ?? null,
  };
}

/** A name that holds a credential (not a setting such as `SHEPHRD_CALL_DAILY_CAP_USD`). */
const SECRETISH = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH)/;

/**
 * Keys outside the catalog: what `request_secret` saved (the index), plus credential-named lines already in Shephrd's
 * env file and the host env file from before the index existed.
 */
function fileEntries(ix: Index, env: Env): KeyEntry[] {
  const known = new Set(CATALOG.flatMap((s) => (s.kind === 'env' ? s.names : [])));
  const shared = [envFilePath(env), hostEnvPath(env)];
  const rows = new Map<string, { name: string; file: string; at: number | null; requested: boolean }>();
  for (const s of ix.saved) {
    if (known.has(s.name) && shared.includes(s.path)) continue;
    rows.set(fileKeyId(s.path, s.name), { name: s.name, file: s.path, at: s.at, requested: true });
  }
  for (const file of shared) {
    for (const name of envNames(file)) {
      if (known.has(name) || !SECRETISH.test(name)) continue;
      const id = fileKeyId(file, name);
      if (!rows.has(id)) rows.set(id, { name, file, at: null, requested: false });
    }
  }
  const out: KeyEntry[] = [];
  for (const [id, r] of rows) {
    const value = readEnvNames(r.file, [r.name])[r.name]?.trim() ?? null;
    const kind: KeyStore = r.file === envFilePath(env) ? 'env-file' : r.file === hostEnvPath(env) ? 'host-env-file' : 'project-env';
    const label = kind === 'env-file' ? 'Shephrd env file' : kind === 'host-env-file' ? 'Host env file' : 'Env file';
    const where = loc(kind, label, r.file, env);
    out.push({
      id,
      title: r.name,
      name: r.name,
      usedBy: [r.requested ? 'An agent (request_secret)' : 'Agents and tools reading this file'],
      set: !!value,
      hint: value ? hintOf(value) : null,
      location: value ? where : null,
      sources: [where],
      changedAt: ix.changed[id] ?? r.at ?? (value ? mtime(r.file) : null),
      breaks: 'Whatever loads this file and reads this name (an agent\'s script, a test) loses it.',
      actions: { set: true, remove: !!value, revoke: false },
      revokeNote: null,
      note: null,
    });
  }
  return out.sort((a, b) => a.title.localeCompare(b.title));
}

/** Every key, metadata only. */
export async function listKeys(opts: { instabox?: InstaboxKeys | null; env?: Env } = {}): Promise<KeyEntry[]> {
  const env = opts.env ?? process.env;
  const ix = readIndex();
  const names = opts.instabox ? await opts.instabox.secretNames().catch(() => null) : null;
  const out: KeyEntry[] = [];
  for (const spec of CATALOG) {
    if (spec.kind === 'env') out.push(envEntry(spec, ix, env));
    else if (spec.kind === 'login') out.push(loginEntry(spec, ix, env, !!opts.instabox && names !== null));
    else if (spec.kind === 'instabox-secret') out.push(instaboxSecretEntry(spec, ix, env, names));
    else out.push(keyFileEntry(spec, ix, env));
  }
  return [...out, ...fileEntries(ix, env)];
}

/** The phone's view: the same rows without hints. */
export const phoneView = (keys: KeyEntry[]): KeyEntry[] => keys.map((k) => ({ ...k, hint: null }));

// ── Changing ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/** A request_secret-saved or indexed env line, by id. */
function fileRow(id: string, env: Env): { name: string; file: string } | null {
  if (!id.startsWith('file-')) return null;
  const ix = readIndex();
  for (const s of ix.saved) if (fileKeyId(s.path, s.name) === id) return { name: s.name, file: s.path };
  for (const file of [envFilePath(env), hostEnvPath(env)]) for (const name of envNames(file)) if (fileKeyId(file, name) === id) return { name, file };
  return null;
}

function writeEnvFile(file: string, name: string, value: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  upsertEnv(file, name, value);
}

/** Set or replace a key. The value is written (mode 600) and never returned. */
export async function setKey(id: string, raw: unknown, opts: { instabox?: InstaboxKeys | null; env?: Env } = {}): Promise<void> {
  const env = opts.env ?? process.env;
  const value = checkValue(raw);
  const spec = specOf(id);
  if (!(spec?.kind === 'env' && spec.shared)) addLiteralSecret(value);
  if (!spec) {
    const row = fileRow(id, env);
    if (!row) throw new SecretError(404, 'No such key.');
    writeEnvFile(row.file, row.name, value);
  } else if (spec.kind === 'env') {
    const f = findSpec(spec, env);
    if (f && !f.file) throw new SecretError(409, `${f.name} is set in the server's environment: change it where the server is started.`);
    if (f?.file?.kind === 'json') writeJsonField(f.file.path, f.file.field, value);
    else if (f?.file?.kind === 'env') {
      writeEnvFile(f.file.path, f.name!, value);
      if (f.viaProcess) env[f.name!] = value;
    } else if (spec.home === 'app-file' && spec.json) writeJsonField(appFile(spec.json.file), spec.json.field, value);
    else {
      const file = spec.home === 'host-env-file' ? hostEnvPath(env) : envFilePath(env);
      writeEnvFile(file, spec.writeName, value);
    }
  } else if (spec.kind === 'instabox-secret' && spec.which === 'claude') {
    if (!opts.instabox) throw new SecretError(503, 'Instabox isn\'t available on this server.');
    await opts.instabox.setSecret('claude', value);
  } else {
    throw new SecretError(405, `${spec.title} can't be set here.`);
  }
  touch(id);
  emitChange(id);
}

/** Remove a key here: its line, its settings field, or the CLI's sign-in file. Nothing at the provider changes. */
export async function removeKey(id: string, opts: { env?: Env } = {}): Promise<void> {
  const env = opts.env ?? process.env;
  const spec = specOf(id);
  if (!spec) {
    const row = fileRow(id, env);
    if (!row || !removeEnv(row.file, row.name)) throw new SecretError(404, 'Not set.');
  } else if (spec.kind === 'env') {
    const f = findSpec(spec, env);
    if (!f) throw new SecretError(404, 'Not set.');
    if (!f.file) throw new SecretError(409, `${f.name} is set in the server's environment: remove it where the server is started.`);
    if (f.file.kind === 'json') writeJsonField(f.file.path, f.file.field, null);
    else {
      removeEnv(f.file.path, f.name!);
      if (f.viaProcess) delete env[f.name!];
    }
  } else if (spec.kind === 'login' && spec.removable) {
    const file = spec.file(env);
    if (!fs.existsSync(file)) throw new SecretError(404, 'Not signed in.');
    fs.rmSync(file, { force: true });
  } else {
    throw new SecretError(405, `${spec.title} can't be removed here.`);
  }
  touch(id);
  emitChange(id);
}

/** Revoke a key at its provider. The caller has confirmed (`{confirm: true}`). */
export async function revokeKey(id: string, opts: { instabox?: InstaboxKeys | null; env?: Env } = {}): Promise<void> {
  const env = opts.env ?? process.env;
  const spec = specOf(id);
  if (!spec || (spec.kind !== 'instabox-secret' && !(spec.kind === 'login' && spec.revoke))) throw new SecretError(405, 'This key can\'t be revoked at its provider from here.');
  if (!opts.instabox) throw new SecretError(503, 'Instabox isn\'t available on this server.');
  if (spec.kind === 'instabox-secret') await opts.instabox.removeSecret(instaboxSecretName(spec, env));
  else await opts.instabox.logout();
  touch(id);
  emitChange(id);
}
