import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { InstaboxSettingsRequest, InstaboxStatus, InstaboxTokenResponse } from '@shephrd/shared';
import { readCaps } from './caps.ts';
import { type CliResult, CliMissingError, boxState, installCli, runCli, spawnCli } from './instabox.ts';
import { APP_META } from './lifecycle.ts';
import { type BoxPlan, MAX_BOXES, MAX_DAILY_USD, readInstaboxPrefs, validDailyUsd, validMaxBoxes, writeInstaboxPrefs } from './prefs.ts';
import { redact, secretNames } from './secrets.ts';

const execGh = promisify(execFile);

/**
 * Settings → Instabox, behind `cloud/routes.ts`: the account the CLI is signed in to, the two Secrets a box needs, and
 * the switch that sends the orchestrator's Sessions to boxes.
 *
 * A pasted token is checked, piped to `instabox secrets set` on stdin (never argv) and forgotten: Shephrd stores none,
 * and the box only ever sees a placeholder its egress proxy swaps on the Secret's hosts.
 */

export class InstaboxError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(redact(message));
    this.status = status;
  }
}

const GITHUB_HOSTS = ['github.com', 'api.github.com'];
const CLAUDE_HOSTS = ['api.anthropic.com'];
const LOGIN_TIMEOUT_MS = 15 * 60_000;
const LOGIN_CODE_WAIT_MS = 20_000;

/** The page and code `instabox login` prints on stderr, once both are there. Only Instabox's own https pages count. */
export function parseLogin(stderr: string): { url: string; code: string } | null {
  const url = /https:\/\/(?:[a-z0-9-]+\.)*instabox\.sh(?:\/[^\s]*)?(?=\s|$)/.exec(stderr)?.[0];
  const code = /\bcode:\s*([A-Z0-9]{3,8}-[A-Z0-9]{3,8})\b/.exec(stderr)?.[1];
  return url && code ? { url, code } : null;
}

/** What the plan allows when it isn't the usual small box: a free account has one size and a fixed 30 min idle pause. */
export function planOf(me: { allowedSpecs?: { vcpus: number; memMiB: number }[]; org?: { tier?: string } }): BoxPlan | null {
  const specs = me.allowedSpecs ?? [];
  const free = me.org?.tier === 'free';
  const small = !specs.length || specs.some((s) => s.vcpus === 2 && s.memMiB === 4096);
  if (small && !free) return null;
  const spec = small ? { vcpus: 2, memMiB: 4096 } : specs[0]!;
  return { vcpus: spec.vcpus, memMib: spec.memMiB, autoSuspendMin: free ? 30 : 10 };
}

interface Whoami {
  login?: string;
  allowedSpecs?: { vcpus: number; memMiB: number }[];
  org?: { tier?: string };
}

export interface InstaboxDeps {
  run: (args: string[], opts?: { stdin?: string; timeoutMs?: number }) => Promise<CliResult>;
  spawn: typeof spawnCli;
  install: () => Promise<void>;
  fetch: typeof fetch;
  /** The `gh` CLI's own sign-in (an OAuth token for every org the user is in); throws when signed out. */
  ghToken: () => Promise<string>;
}

async function ghToken(): Promise<string> {
  // Without these, `gh auth token` would echo an env token instead of the sign-in.
  const { GH_TOKEN: _a, GITHUB_TOKEN: _b, ...env } = process.env;
  const { stdout } = await execGh('gh', ['auth', 'token', '--hostname', 'github.com'], { timeout: 10_000, env: { ...env, PATH: `${process.env.PATH ?? ''}:/opt/homebrew/bin:/usr/local/bin` } });
  return stdout.trim();
}

type LoginChild = ReturnType<typeof spawnCli>;

export class Instabox {
  private readonly deps: InstaboxDeps;
  private pending: { child: LoginChild; login: { url: string; code: string } | null; ready: Promise<void> } | null = null;
  private loginError: string | null = null;
  /** Installing the CLI, then starting the sign-in. A cancel replaces it, so a late finish starts nothing. */
  private installing: Promise<void> | null = null;

  constructor(deps: Partial<InstaboxDeps> = {}) {
    this.deps = { run: runCli, spawn: spawnCli, install: installCli, fetch, ghToken, ...deps };
  }

  async status(): Promise<InstaboxStatus> {
    const prefs = readInstaboxPrefs();
    const names = secretNames();
    const out: InstaboxStatus = {
      cli: 'ok',
      installing: !!this.installing,
      account: null,
      login: this.pending?.login ?? null,
      github: { set: false, name: names.github },
      claude: { set: false, name: names.claude },
      ready: false,
      enabled: prefs.enabled,
      ...readCaps(process.env, prefs),
      boxes: null,
      error: this.loginError,
    };
    let me: CliResult;
    try {
      me = await this.deps.run(['whoami', '--json'], { timeoutMs: 20_000 });
    } catch (err) {
      const missing = err instanceof CliMissingError;
      return { ...out, cli: missing ? 'missing' : 'ok', error: missing ? this.loginError : redact((err as Error).message) };
    }
    if (me.code !== 0) {
      // Signed out is a state, not an error; anything else (offline, an outage) is.
      return me.code === 3 || me.stdout.includes('not_logged_in') ? out : { ...out, error: cliError(me, 'instabox whoami') };
    }
    const who = parse<Whoami>(me.stdout) ?? {};
    out.account = { login: who.login ?? 'signed in', plan: who.org?.tier ?? null };
    const plan = planOf(who);
    if (JSON.stringify(plan) !== JSON.stringify(prefs.plan)) writeInstaboxPrefs({ plan });
    const [secrets, boxes] = await Promise.all([this.deps.run(['secrets', 'ls', '--json'], { timeoutMs: 20_000 }), this.deps.run(['ls', '--meta', `${APP_META}=1`, '--json'], { timeoutMs: 20_000 })]);
    if (secrets.code === 0) {
      const items = parse<{ items?: { name: string; hosts?: string[] }[] }>(secrets.stdout)?.items ?? [];
      const has = (name: string, hosts: string[]) => items.some((s) => s.name === name && (s.hosts?.includes('*') || hosts.every((h) => s.hosts?.includes(h))));
      out.github.set = has(names.github, GITHUB_HOSTS);
      out.claude.set = has(names.claude, CLAUDE_HOSTS);
    } else {
      out.error = cliError(secrets, 'instabox secrets ls');
    }
    const list = boxes.code === 0 ? parse<{ state?: string }[]>(boxes.stdout) : null;
    if (Array.isArray(list)) out.boxes = list.filter((b) => boxState(b.state) !== 'gone').length;
    out.ready = out.github.set && out.claude.set;
    return out;
  }

  /**
   * Start `instabox login` (device code) and answer once it printed its page and code. A running one is reused. Without
   * the CLI, answers at once with `installing` and starts the sign-in when the install is done: poll `status`.
   */
  async login(): Promise<InstaboxStatus> {
    const before = await this.status();
    if (before.cli === 'missing') {
      this.installing ??= this.installThenLogin();
      return this.status();
    }
    if (before.account) return before;
    // Assigned synchronously, so two clicks at once share one sign-in.
    this.pending ??= this.startLogin();
    await this.pending.ready;
    return this.status();
  }

  cancelLogin(): void {
    this.pending?.child.kill('SIGTERM');
    this.pending = null;
    this.installing = null;
    this.loginError = null;
  }

  private installThenLogin(): Promise<void> {
    this.loginError = null;
    const run: Promise<void> = this.deps.install().then(
      () => {
        if (this.installing !== run) return; // cancelled meanwhile: the CLI is there, nothing more
        this.pending ??= this.startLogin();
        // The page and code are on their way; `installing` holds until then so a poll never sees neither.
        return this.pending.ready.catch((err: Error) => void (this.loginError = redact(err.message)));
      },
      (err: Error) => {
        if (this.installing === run) this.loginError = redact(`Couldn't install the instabox CLI: ${err.message.split('\n').slice(0, 3).join(' ').slice(0, 300)}`);
      },
    ).finally(() => {
      if (this.installing === run) this.installing = null;
    });
    return run;
  }

  private startLogin() {
    this.loginError = null;
    const child = this.deps.spawn(['login', '--no-browser', '--json']);
    let err = '';
    let done = () => {};
    const ready = new Promise<void>((resolve, reject) => {
      const wait = setTimeout(() => fail(new InstaboxError(504, 'instabox login printed no sign-in code.')), LOGIN_CODE_WAIT_MS);
      const fail = (e: Error) => {
        child.kill('SIGTERM');
        reject(e);
      };
      done = () => {
        clearTimeout(wait);
        resolve();
      };
      child.on('error', (e) => {
        clearTimeout(wait);
        if (this.pending === entry) this.pending = null;
        reject(new InstaboxError(502, `couldn't run instabox login: ${e.message}`));
      });
    });
    ready.catch(() => {}); // A cancel with nobody waiting is not an unhandled rejection.
    const entry: { child: LoginChild; login: { url: string; code: string } | null; ready: Promise<void> } = { child, login: null, ready };
    child.stdout!.resume();
    child.stderr!.setEncoding('utf8').on('data', (d: string) => {
      err = (err + d).slice(-4000);
      if (!entry.login && (entry.login = parseLogin(err))) done();
    });
    const kill = setTimeout(() => child.kill('SIGTERM'), LOGIN_TIMEOUT_MS);
    kill.unref?.();
    child.on('close', (code) => {
      clearTimeout(kill);
      done();
      if (this.pending !== entry) return; // cancelled, or replaced
      this.pending = null;
      if (code !== 0) this.loginError = 'Instabox sign-in did not finish. Try again.';
    });
    return entry;
  }

  /** Check a GitHub PAT with GitHub, save it as the account's GitHub Secret, and say which of `repos` it can't see. */
  async setGithub(token: string, repos: string[]): Promise<InstaboxTokenResponse> {
    const t = token.trim();
    if (!/^(gh[pousr]_|github_pat_)[A-Za-z0-9_]{16,255}$/.test(t)) throw new InstaboxError(400, "That doesn't look like a GitHub token (ghp_… or github_pat_…).");
    const who = await this.github(t, '/user');
    if (who.status === 401) throw new InstaboxError(400, 'GitHub refused that token: it is wrong, expired or revoked.');
    if (who.status !== 200) throw new InstaboxError(502, `GitHub couldn't check that token (HTTP ${who.status}).`);
    const orgs = await this.github(t, '/user/orgs?per_page=100');
    const seen = await Promise.all([...new Set(repos)].map(async (r) => [r, (await this.github(t, `/repos/${r}`)).status] as const));
    await this.saveSecret(secretNames().github, t, GITHUB_HOSTS);
    return { status: await this.status(), unreachable: seen.filter(([, s]) => s === 404 || s === 403).map(([r]) => r).sort(), owners: [who.body, ...(Array.isArray(orgs.body) ? orgs.body : [])].map((o) => (o as { login?: unknown } | null)?.login).filter((l): l is string => typeof l === 'string') };
  }

  /** The same, with the `gh` sign-in on this machine: one click, and every org the user is in. */
  async setGithubFromCli(repos: string[]): Promise<InstaboxTokenResponse> {
    // The failure's text is dropped: it can quote the command's output.
    const token = await this.deps.ghToken().catch(() => {
      throw new InstaboxError(409, 'GitHub CLI is not signed in on this machine. Run `gh auth login`, or paste a token.');
    });
    return this.setGithub(token, repos);
  }

  /** Save a `claude setup-token` token as the account's Claude Secret. */
  async setClaude(token: string): Promise<InstaboxTokenResponse> {
    const t = token.trim();
    if (!/^sk-ant-oat[A-Za-z0-9_-]{16,500}$/.test(t)) throw new InstaboxError(400, 'Paste the token `claude setup-token` prints (sk-ant-oat…).');
    await this.saveSecret(secretNames().claude, t, CLAUDE_HOSTS);
    return { status: await this.status(), unreachable: [], owners: [] };
  }

  async setSettings(p: InstaboxSettingsRequest): Promise<InstaboxStatus> {
    for (const [k, v, ok] of [
      ['enabled', p.enabled, (x: unknown) => typeof x === 'boolean'],
      ['maxBoxes', p.maxBoxes, validMaxBoxes],
      ['dailyUsd', p.dailyUsd, validDailyUsd],
    ] as const) {
      if (v !== undefined && !ok(v)) throw new InstaboxError(400, k === 'enabled' ? 'enabled must be true or false' : `${k} must be ${k === 'maxBoxes' ? `a whole number from 1 to ${MAX_BOXES}` : `above 0 and at most ${MAX_DAILY_USD}`}`);
    }
    // Turning it off must always work, even offline or signed out.
    if (p.enabled && !(await this.status()).ready) throw new InstaboxError(409, 'Sign in to Instabox and add the GitHub and Claude tokens first.');
    writeInstaboxPrefs({
      ...(p.enabled !== undefined ? { enabled: p.enabled } : {}),
      ...(p.maxBoxes !== undefined ? { maxBoxes: p.maxBoxes } : {}),
      ...(p.dailyUsd !== undefined ? { dailyUsd: p.dailyUsd } : {}),
    });
    return this.status();
  }

  /**
   * The keys page (`secrets/registry.ts`): the org Secrets' names (metadata only, `secrets ls`), null when the CLI is
   * missing, signed out or didn't answer. Short timeout: the page must not hang on an offline CLI.
   */
  async secretNamesList(): Promise<string[] | null> {
    try {
      const r = await this.deps.run(['secrets', 'ls', '--json'], { timeoutMs: 8_000 });
      if (r.code !== 0) return null;
      return (parse<{ items?: { name: string }[] }>(r.stdout)?.items ?? []).map((i) => i.name);
    } catch {
      return null;
    }
  }

  /** Delete an org Secret at Instabox (`secrets rm NAME --yes`). Boxes made after it lose it. */
  async removeSecret(name: string): Promise<void> {
    if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(name)) throw new InstaboxError(400, 'bad Secret name');
    const r = await this.deps.run(['secrets', 'rm', name, '--yes', '--json'], { timeoutMs: 30_000 });
    if (r.code !== 0) throw new InstaboxError(502, `Instabox didn't delete the Secret: ${cliError(r, 'instabox secrets rm')}`);
  }

  /** Sign this server out of Instabox: `instabox logout` revokes the sign-in and forgets it. */
  async logout(): Promise<void> {
    const r = await this.deps.run(['logout', '--json'], { timeoutMs: 30_000 });
    if (r.code !== 0) throw new InstaboxError(502, `Instabox didn't sign out: ${cliError(r, 'instabox logout')}`);
  }

  private async saveSecret(name: string, value: string, hosts: string[]): Promise<void> {
    const r = await this.deps.run(['secrets', 'set', name, ...hosts.flatMap((h) => ['--host', h]), '--json'], { stdin: value, timeoutMs: 30_000 });
    if (r.code !== 0) throw new InstaboxError(502, `Instabox didn't save the token: ${cliError(r, 'instabox secrets set')}`);
  }

  private async github(token: string, route: string): Promise<{ status: number; body: unknown }> {
    try {
      const res = await this.deps.fetch(`https://api.github.com${route}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'shephrd' }, signal: AbortSignal.timeout(15_000) });
      return { status: res.status, body: await res.json().catch(() => null) };
    } catch {
      throw new InstaboxError(502, "Couldn't reach GitHub to check the token.");
    }
  }
}

function parse<T>(s: string): T | null {
  try {
    return JSON.parse(s) as T;
  } catch {
    return null;
  }
}

function cliError(r: CliResult, what: string): string {
  const msg = parse<{ error?: { message?: string } }>(r.stdout)?.error?.message ?? r.stderr.trim().split('\n').at(-1) ?? '';
  return redact(`${what} failed (exit ${r.code})${msg ? `: ${msg.slice(0, 300)}` : ''}`);
}

export const instabox = new Instabox();
