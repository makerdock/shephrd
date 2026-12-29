import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SetupLogin, SetupToolId, SetupToolKind } from '@shephrd/shared';
import { harnessName } from '../hierarchy/harness.ts';
import { type RunResult, run } from './exec.ts';
import { finishClaudeOnboarding, installClaude, installCodex, installGh, installNomac, installParon } from './install.ts';

/** What differs per setup tool: its command, how to ask whether it is signed in, how to install it and sign it in. */

export type Runner = (cmd: string, args: string[], opts?: { timeoutMs?: number; strip?: string[] }) => Promise<RunResult>;

/** Null `signedIn`: couldn't tell (offline, a timeout). */
export interface SignIn {
  signedIn: boolean | null;
  account: string | null;
  /** Why it doesn't count, when that isn't just "signed out". */
  note?: string;
}

export interface SetupToolSpec {
  id: SetupToolId;
  name: string;
  kind: SetupToolKind;
  check: (bin: string, run: Runner) => Promise<SignIn>;
  install?: (signal: AbortSignal) => Promise<void>;
  /** None: nothing to sign in to, so installing it is the whole job (Paron). */
  login?: {
    args: string[];
    /** Environment variables that would make the CLI refuse or skip a real sign-in. */
    strip?: string[];
    /** The page and code it printed so far; null until both are there. */
    parse: (out: string) => SetupLogin | null;
    after?: (bin: string, run: Runner) => Promise<void>;
  };
}

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;

/** The first whole https link (something follows it, so a chunk cut mid-link never counts) on one of `hosts`. */
function link(out: string, hosts: string[]): string | null {
  for (const m of out.matchAll(/https:\/\/\S+(?=\s)/g)) {
    try {
      const host = new URL(m[0]).hostname;
      if (hosts.some((h) => host === h || host.endsWith(`.${h}`))) return m[0];
    } catch {
      // Not a link.
    }
  }
  return null;
}

/** A device-code page: the link, and the code to enter there. */
export function parseDevice(out: string, hosts: string[]): SetupLogin | null {
  const text = out.replace(ANSI, '');
  const url = link(text, hosts);
  const code = /(?:^|\s)([A-Z0-9]{4}-[A-Z0-9]{4,5})(?=\s)/.exec(text)?.[1];
  return url && code ? { url, code, paste: false } : null;
}

/** Claude's page shows the code; it is pasted back into the command. */
export function parseClaude(out: string): SetupLogin | null {
  const url = link(out.replace(ANSI, ''), ['claude.ai', 'claude.com', 'anthropic.com']);
  return url ? { url, code: null, paste: true } : null;
}

const unknown: SignIn = { signedIn: null, account: null };
const out: SignIn = { signedIn: false, account: null };

/** `gh auth token` is offline: no token is signed out. Then GitHub is asked; only its 401 makes the token invalid. */
export async function checkGh(bin: string, run: Runner): Promise<SignIn> {
  const token = await run(bin, ['auth', 'token', '--hostname', 'github.com'], { timeoutMs: 10_000 });
  if (token.timedOut) return unknown;
  if (token.code !== 0 || !token.stdout.trim()) return out;
  const me = await run(bin, ['api', 'user', '--hostname', 'github.com', '--jq', '.login'], { timeoutMs: 15_000 });
  if (me.code === 0) return { signedIn: true, account: me.stdout.trim() || null };
  if (/HTTP 401/.test(me.stderr)) return { ...out, note: 'GitHub refused the saved sign-in: it expired or was revoked.' };
  return unknown;
}

export async function checkClaude(bin: string, run: Runner): Promise<SignIn> {
  const r = await run(bin, ['auth', 'status'], { timeoutMs: 15_000 });
  try {
    const j = JSON.parse(r.stdout) as { loggedIn?: unknown; email?: unknown };
    if (typeof j.loggedIn === 'boolean') return { signedIn: j.loggedIn, account: j.loggedIn && typeof j.email === 'string' ? j.email : null };
  } catch {
    // Not JSON: an older CLI, or it was killed.
  }
  return unknown;
}

/** Shephrd starts Codex with `forced_login_method="chatgpt"` (hierarchy/harness.ts), so an API key doesn't count. */
export async function checkCodex(bin: string, run: Runner): Promise<SignIn> {
  const r = await run(bin, ['login', 'status'], { timeoutMs: 15_000 });
  const text = `${r.stdout}\n${r.stderr}`;
  if (/Logged in using ChatGPT/i.test(text)) return { signedIn: true, account: 'ChatGPT' };
  if (/Not logged in/i.test(text)) return out;
  if (/API key/i.test(text)) return { ...out, note: 'Codex uses an API key here. Shephrd runs it on a ChatGPT sign-in.' };
  return unknown;
}

export async function checkDevin(bin: string, run: Runner): Promise<SignIn> {
  const r = await run(bin, ['auth', 'status'], { timeoutMs: 15_000 });
  const text = `${r.stdout}\n${r.stderr}`;
  if (/Not logged in/i.test(text)) return out;
  if (/Logged in/i.test(text)) return { signedIn: true, account: /^\s*Email:\s+(\S+)/m.exec(text)?.[1] ?? null };
  return unknown;
}

/**
 * OpenCode's saved providers, counted and never read: `opencode auth list` would start its background service. The
 * `credential` table (v2) or `auth.json` (v1). A provider set up in its config instead can't be judged from here.
 */
export function checkOpencode(
  data: string = path.join(process.env.XDG_DATA_HOME ?? path.join(os.homedir(), '.local', 'share'), 'opencode'),
  config: string = path.join(process.env.OPENCODE_CONFIG_DIR ?? path.join(os.homedir(), '.config', 'opencode'), 'opencode.json'),
): SignIn {
  try {
    if (Object.keys(JSON.parse(fs.readFileSync(path.join(data, 'auth.json'), 'utf8')) as object).length) return { signedIn: true, account: null };
  } catch {
    // None.
  }
  try {
    const db = new DatabaseSync(path.join(data, 'opencode.db'), { readOnly: true });
    try {
      const n = (db.prepare('SELECT count(*) AS n FROM credential').get() as { n: number }).n;
      if (n > 0) return { signedIn: true, account: null };
    } finally {
      db.close();
    }
  } catch {
    // No database, or one from before that table.
  }
  try {
    if (/"provider"\s*:/.test(fs.readFileSync(config, 'utf8'))) return unknown;
  } catch {
    // No config.
  }
  return out;
}

export async function checkNomac(bin: string, run: Runner): Promise<SignIn> {
  const r = await run(bin, ['whoami'], { timeoutMs: 15_000 });
  if (r.code === 0) return { signedIn: true, account: /^org:\s+(.+?)(?:\s+\(org_\w+\))?\s*$/m.exec(r.stdout)?.[1] ?? null };
  return /Not logged in/i.test(`${r.stdout}\n${r.stderr}`) ? out : unknown;
}

const GH_ENV = ['GH_TOKEN', 'GITHUB_TOKEN'];

export const SETUP_TOOLS: readonly SetupToolSpec[] = [
  {
    id: 'gh',
    name: 'GitHub CLI',
    kind: 'github',
    check: checkGh,
    install: installGh,
    login: {
      args: ['auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--web'],
      strip: GH_ENV,
      parse: (s) => parseDevice(s, ['github.com']),
      // git clones and pushes over HTTPS with the same sign-in.
      after: async (bin, r) => void (await r(bin, ['auth', 'setup-git', '--hostname', 'github.com'], { timeoutMs: 15_000 })),
    },
  },
  {
    id: 'codex',
    name: harnessName('codex'),
    kind: 'harness',
    check: checkCodex,
    install: installCodex,
    login: { args: ['login', '--device-auth'], parse: (s) => parseDevice(s, ['auth.openai.com']) },
  },
  {
    id: 'claude',
    name: harnessName('claude'),
    kind: 'harness',
    check: checkClaude,
    install: installClaude,
    login: { args: ['auth', 'login', '--claudeai'], parse: parseClaude, after: async () => finishClaudeOnboarding() },
  },
  { id: 'devin', name: harnessName('devin'), kind: 'harness', check: checkDevin },
  { id: 'opencode', name: harnessName('opencode'), kind: 'harness', check: async () => checkOpencode() },
  {
    id: 'nomac',
    name: 'NoMac',
    kind: 'extra',
    check: checkNomac,
    install: installNomac,
    login: { args: ['login'], parse: (s) => parseDevice(s, ['nomac.app']) },
  },
  // No account: being there is being ready. The server installs it by itself (`Setup.ensure`, index.ts).
  { id: 'paron', name: 'Paron', kind: 'extra', check: async () => ({ signedIn: true, account: null }), install: installParon },
];

export const setupRun: Runner = run;
