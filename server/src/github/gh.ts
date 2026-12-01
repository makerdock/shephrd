import { execFile } from 'node:child_process';
import type { GithubOwner, GithubOwnerAccess, GithubOwners, GithubRepo } from '@shephrd/shared';
import { SEARCH_PATH, which } from '../pa/acpx.ts';

/**
 * The GitHub side of "Add a Workspace from GitHub" (docs/API.md "GitHub"): every call goes through the server's own `gh`
 * login (`gh api …`), never a token of ours. `Gh` takes a runner so tests can stand in for `gh` (github.test.ts).
 */

export interface GhResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs `gh <args>` and resolves with its exit code and output (never rejects). */
export type GhRunner = (args: string[], timeoutMs?: number) => Promise<GhResult>;

/** The OAuth app the GitHub CLI signs in as: where a user requests an org's approval for it. */
export const GH_CLI_APP_URL = 'https://github.com/settings/connections/applications/178c6fc778ccc68e1d6a';

export const ghEnv = (): NodeJS.ProcessEnv => ({ ...process.env, PATH: SEARCH_PATH, GH_PROMPT_DISABLED: '1', NO_COLOR: '1', GH_NO_UPDATE_NOTIFIER: '1' });

export const defaultGhRunner: GhRunner = (args, timeoutMs = 20_000) =>
  new Promise((resolve) => {
    execFile('gh', args, { timeout: timeoutMs, env: ghEnv(), maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
      resolve({ code, stdout: String(stdout ?? ''), stderr: err?.killed ? 'timed out' : String(stderr ?? '') || (err?.message ?? '') });
    });
  });

/** An HTTP answer read from `gh api -i` (status line, headers, then the body). */
export interface GhHttp {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

/** Parses `gh api -i` output. A body that isn't JSON is kept as its text. Null when there is no status line. */
export function parseInclude(stdout: string): GhHttp | null {
  const text = stdout.replace(/\r\n/g, '\n');
  const m = /^HTTP\/[\d.]+\s+(\d{3})[^\n]*\n/.exec(text);
  if (!m) return null;
  const rest = text.slice(m[0].length);
  const split = rest.indexOf('\n\n');
  const head = split === -1 ? rest : rest.slice(0, split);
  const raw = split === -1 ? '' : rest.slice(split + 2);
  const headers: Record<string, string> = {};
  for (const line of head.split('\n')) {
    const i = line.indexOf(':');
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  let body: unknown = raw;
  try {
    body = raw.trim() ? JSON.parse(raw) : null;
  } catch {
    // not JSON
  }
  return { status: Number(m[1]), headers, body };
}

/** A GitHub account name (an enterprise-managed one carries `_shortcode`). Checked before it reaches argv or a path. */
export const OWNER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/;

/** `owner/repo` as GitHub allows it, or null. Checked before it reaches argv, a URL or a path. */
export function parseFullName(input: unknown): { owner: string; name: string } | null {
  if (typeof input !== 'string') return null;
  const [owner, name, ...rest] = input.split('/');
  if (rest.length || !owner || !name || !OWNER.test(owner) || !/^[A-Za-z0-9._-]{1,100}$/.test(name)) return null;
  if (name === '.' || name === '..' || name.endsWith('.git')) return null;
  return { owner, name };
}

/** `raw` when it is an https URL on `host`, else null: the app opens or loads it. */
function httpsUrl(raw: unknown, host: RegExp): string | null {
  if (typeof raw !== 'string') return null;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && host.test(u.hostname) && !u.username && !u.password ? u.href : null;
  } catch {
    return null;
  }
}
const GITHUB = /^github\.com$/;
const avatar = (raw: unknown) => httpsUrl(raw, /(^|\.)githubusercontent\.com$/);

/** Why GitHub refused an owner's repos, in plain English, from a `gh api -i` answer. Null when it didn't. */
export function accessFrom(http: GhHttp, owner: string): { access: GithubOwnerAccess; hint: string; url: string | null } | null {
  if (http.status >= 200 && http.status < 300) return null;
  const message = typeof (http.body as { message?: unknown })?.message === 'string' ? (http.body as { message: string }).message : '';
  const sso = http.headers['x-github-sso'];
  if (sso || /SAML/i.test(message)) {
    const url = httpsUrl(/url=([^\s;,]+)/.exec(sso ?? '')?.[1], GITHUB);
    return { access: 'sso', hint: `${owner} uses single sign-on. Authorize the GitHub CLI for ${owner} on GitHub, then check again.`, url: url ?? `https://github.com/orgs/${owner}/sso` };
  }
  if (/OAuth App access restrictions|third-party application/i.test(message)) {
    return { access: 'restricted', hint: `${owner} restricts third-party apps. Request access for the GitHub CLI on GitHub, or ask an owner of ${owner} to approve it.`, url: GH_CLI_APP_URL };
  }
  if (http.status === 429 || /rate limit/i.test(message)) {
    return { access: 'error', hint: 'GitHub is limiting requests from this login right now. Try again in a few minutes.', url: null };
  }
  if (http.status === 404) return { access: 'error', hint: `GitHub didn't find ${owner}, or this login can't see it.`, url: null };
  return { access: 'error', hint: `GitHub wouldn't list ${owner}'s repos right now. Try again in a moment.`, url: null };
}

interface RawRepo {
  full_name?: unknown;
  description?: unknown;
  private?: unknown;
  fork?: unknown;
  archived?: unknown;
  pushed_at?: unknown;
  default_branch?: unknown;
}

/** A GitHub API repo as the wire `GithubRepo` (without `workspace`), or null when its name isn't one. */
export function toRepo(r: RawRepo): GithubRepo | null {
  const parsed = parseFullName(r?.full_name);
  if (!parsed) return null;
  const pushed = typeof r.pushed_at === 'string' ? Date.parse(r.pushed_at) : NaN;
  return {
    fullName: `${parsed.owner}/${parsed.name}`,
    owner: parsed.owner,
    name: parsed.name,
    description: typeof r.description === 'string' && r.description.trim() ? r.description.trim() : null,
    private: r.private === true,
    fork: r.fork === true,
    archived: r.archived === true,
    pushedAt: Number.isFinite(pushed) ? pushed : null,
    defaultBranch: typeof r.default_branch === 'string' ? r.default_branch : null,
    workspace: null,
  };
}

/** Most recently pushed first; never-pushed last, then by name. */
export function byPushed(a: GithubRepo, b: GithubRepo): number {
  return (b.pushedAt ?? -1) - (a.pushedAt ?? -1) || a.name.localeCompare(b.name);
}

/** `q` against name and description, case-insensitive; every word must match. */
export function matches(repo: GithubRepo, q: string): boolean {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  // Not the owner: every repo listed has the same one.
  const hay = `${repo.name} ${repo.description ?? ''}`.toLowerCase();
  return words.every((w) => hay.includes(w));
}

/** At most this many repos are read per owner (100 a page). */
export const MAX_PAGES = 10;
const CACHE_MS = 60_000;

/** Why listing failed: `status` is the HTTP status to answer with. */
export class GithubError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface GhDeps {
  run?: GhRunner;
  /** Whether `gh` is installed (default: on the search path). */
  installed?: () => boolean;
  now?: () => number;
}

/** Owners and repos through `gh`, with each owner's full repo list cached for a minute. */
export class Gh {
  private run: GhRunner;
  private installed: () => boolean;
  private now: () => number;
  private repoCache = new Map<string, { at: number; repos: GithubRepo[]; truncated: boolean }>();
  private kinds = new Map<string, 'user' | 'org'>();

  constructor(deps: GhDeps = {}) {
    this.run = deps.run ?? defaultGhRunner;
    this.installed = deps.installed ?? (() => !!which('gh'));
    this.now = deps.now ?? Date.now;
  }

  /** `gh api -i <path>` → the parsed answer, or a `GithubError` when `gh` itself failed (not signed in, offline). */
  private async api(path: string): Promise<GhHttp> {
    const res = await this.run(['api', '-i', '--hostname', 'github.com', '--', path]);
    const http = parseInclude(res.stdout);
    if (http) return http;
    throw ghFailure(res.stderr);
  }

  async owners(): Promise<Omit<GithubOwners, 'codeDir'>> {
    if (!this.installed()) return { status: 'no-gh', viewer: null, owners: [] };
    // Not `gh auth status`: that also exits 1 offline, which would read as signed out.
    let user: GhHttp;
    try {
      user = await this.api('user');
    } catch (err) {
      if (err instanceof GithubError && err.status === 401) return { status: 'signed-out', viewer: null, owners: [] };
      throw err;
    }
    if (user.status === 401) return { status: 'signed-out', viewer: null, owners: [] };
    const u = user.body as { login?: unknown; name?: unknown; avatar_url?: unknown } | null;
    if (user.status !== 200 || typeof u?.login !== 'string' || !OWNER.test(u.login)) throw new GithubError(502, 'GitHub didn’t answer. Try again in a moment.');
    this.kinds.set(u.login.toLowerCase(), 'user');
    const me: GithubOwner = { login: u.login, name: typeof u.name === 'string' && u.name ? u.name : null, avatarUrl: avatar(u.avatar_url), kind: 'user', access: 'ok', accessHint: null, accessUrl: null };

    // Memberships, not `user/orgs`: they include pending invites, so an org never silently goes missing.
    const mem = await this.api('user/memberships/orgs?per_page=100');
    const list = (h: GhHttp): unknown[] => (h.status === 200 && Array.isArray(h.body) ? h.body : []);
    const toOrg = (o: unknown, state: unknown) => {
      const org = (o ?? {}) as { login?: unknown; avatar_url?: unknown };
      return typeof org.login === 'string' && OWNER.test(org.login) ? [{ login: org.login, avatar: avatar(org.avatar_url), state }] : [];
    };
    let orgs = list(mem).flatMap((m) => toOrg((m as { organization?: unknown } | null)?.organization, (m as { state?: unknown } | null)?.state));
    if (!orgs.length) {
      // A token without `read:org` can't read memberships; `user/orgs` still lists the public ones.
      orgs = list(await this.api('user/orgs?per_page=100')).flatMap((o) => toOrg(o, 'active'));
    }

    const out = await Promise.all(
      orgs.map(async (o): Promise<GithubOwner> => {
        this.kinds.set(o.login.toLowerCase(), 'org');
        const base: GithubOwner = { login: o.login, name: null, avatarUrl: o.avatar, kind: 'org', access: 'ok', accessHint: null, accessUrl: null };
        if (o.state === 'pending') {
          return { ...base, access: 'pending', accessHint: `You have a pending invite to ${o.login}. Accept it on GitHub to see its repos.`, accessUrl: `https://github.com/orgs/${o.login}/invitation` };
        }
        // One repo is enough to learn whether SSO or an app restriction stands in the way.
        try {
          const probe = await this.api(`orgs/${encodeURIComponent(o.login)}/repos?per_page=1`);
          const denied = accessFrom(probe, o.login);
          return denied ? { ...base, access: denied.access, accessHint: denied.hint, accessUrl: denied.url } : base;
        } catch {
          return { ...base, access: 'error', accessHint: `Couldn't check ${o.login} right now. Try again in a moment.` };
        }
      }),
    );
    out.sort((a, b) => a.login.localeCompare(b.login, undefined, { sensitivity: 'base' }));
    return { status: 'signed-in', viewer: u.login, owners: [me, ...out] };
  }

  /** Every repo of `owner` this login can see (≤ `MAX_PAGES` × 100), most recently pushed first. */
  async repos(owner: string): Promise<{ repos: GithubRepo[]; truncated: boolean }> {
    if (!OWNER.test(owner)) throw new GithubError(400, 'That isn’t a GitHub account name.');
    const key = owner.toLowerCase();
    const hit = this.repoCache.get(key);
    if (hit && this.now() - hit.at < CACHE_MS) return hit;
    if (!this.kinds.has(key)) await this.owners().catch(() => null);
    const kind = this.kinds.get(key);
    const base = kind === 'user' ? 'user/repos?affiliation=owner' : kind === 'org' ? `orgs/${encodeURIComponent(owner)}/repos?type=all` : `users/${encodeURIComponent(owner)}/repos?type=owner`;
    const repos: GithubRepo[] = [];
    let truncated = false;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const http = await this.api(`${base}&sort=pushed&per_page=100&page=${page}`);
      if (http.status === 401) throw new GithubError(401, SIGNED_OUT);
      const denied = accessFrom(http, owner);
      if (denied) throw new GithubError(http.status === 404 ? 404 : 403, denied.hint);
      const list = Array.isArray(http.body) ? (http.body as RawRepo[]) : [];
      for (const r of list) {
        const repo = toRepo(r);
        if (repo) repos.push(repo);
      }
      if (list.length < 100) break;
      truncated = page === MAX_PAGES;
    }
    repos.sort(byPushed);
    const entry = { at: this.now(), repos, truncated };
    this.repoCache.set(key, entry);
    return entry;
  }

  /** The URL to clone `fullName` from, over the protocol `gh` is set to use. */
  async cloneUrl(fullName: string): Promise<string> {
    const res = await this.run(['config', 'get', 'git_protocol', '--host', 'github.com']);
    return res.code === 0 && res.stdout.trim() === 'ssh' ? `git@github.com:${fullName}.git` : `https://github.com/${fullName}.git`;
  }
}

const SIGNED_OUT = 'GitHub isn’t signed in. Run gh auth login, then try again.';

/** `gh` failed before GitHub answered: signed out, offline, or something else, in plain English. */
export function ghFailure(stderr: string): GithubError {
  if (/not logged|gh auth login|authentication/i.test(stderr)) return new GithubError(401, SIGNED_OUT);
  if (/error connecting|internet connection|resolve host|dial tcp|network|timed? ?out|connection (refused|reset)|no such host|offline/i.test(stderr)) {
    return new GithubError(503, 'Couldn’t reach GitHub. Check your internet connection and try again.');
  }
  return new GithubError(502, 'GitHub didn’t answer. Try again in a moment.');
}
