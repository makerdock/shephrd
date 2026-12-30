import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AttentionPr, RepoPr, SessionPr } from '@shephrd/shared';
import { readyBlocker } from './merge-gate.ts';
import { prRepo, workspaceRepos } from './scope.ts';

/**
 * Every PR of the Workspace's repo, not only the ones its Sessions raised: the repo rows of the Pull requests list (every
 * other open PR, then the ones merged or closed in the last 14 days) and the orchestrators' `pr_list` tool. One
 * `gh pr list` per repo and state, cached 60 s, so the list's refresh (`GET /workspaces/:id/pull-requests`) and the tool
 * share the same read; nothing polls on its own. The list never waits on `gh` (`peekRepoPrs` serves the cache and
 * refreshes it in the background); a failed read keeps the last good list and backs off (30 s doubling to 10 min).
 */

const run = promisify(execFile);
const PATH = `${process.env.PATH ?? ''}:/opt/homebrew/bin:/usr/local/bin`;
const TTL_MS = 60_000;
/** A failed read waits this long before the next try, doubling per failure up to `MAX_BACKOFF_MS`. */
const BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 10 * 60_000;
/** Most PRs one read returns (`gh pr list --limit`). */
const READ_LIMIT = 100;
/** Most other open PRs the Pull requests list carries. */
export const MAX_REPO_PRS = 60;
/** How far back the list's "recently merged or closed" group reaches. */
export const RECENT_DAYS = 14;
/** Most recently merged or closed PRs the list carries. */
export const MAX_RECENT_PRS = 100;

const FIELDS = 'number,title,author,isDraft,state,reviewDecision,mergeable,mergeStateStatus,statusCheckRollup,additions,deletions,headRefName,headRefOid,baseRefName,createdAt,updatedAt,url';
/** A settled PR's read leaves out the checks and mergeability: they no longer matter, and the rollup is the heavy part. */
const SETTLED_FIELDS = 'number,title,author,isDraft,state,reviewDecision,additions,deletions,headRefName,baseRefName,createdAt,updatedAt,mergedAt,closedAt,url';

/**
 * `recent` is the list's own read: every PR merged or closed in the last `RECENT_DAYS` (`gh pr list --state closed`
 * includes merged ones), newest first. The others are `gh pr list --state`.
 */
export type PrListState = 'open' | 'closed' | 'merged' | 'all' | 'recent';

/** The `gh` call, replaced by tests (`setRepoPrRunnerForTest`). Resolves to `gh`'s stdout. */
type GhList = (repo: string, state: PrListState) => Promise<string>;
const realGh: GhList = async (repo, state) => {
  const since = new Date(Date.now() - RECENT_DAYS * 86_400_000).toISOString().slice(0, 10);
  const args =
    state === 'recent'
      ? ['--state', 'closed', '--search', `closed:>=${since} sort:updated-desc`, '--json', SETTLED_FIELDS]
      : ['--state', state, '--json', state === 'open' ? FIELDS : `${FIELDS},mergedAt,closedAt`];
  return (await run('gh', ['pr', 'list', '--repo', repo, '--limit', String(READ_LIMIT), ...args], { timeout: 30_000, env: { ...process.env, PATH, GH_PROMPT_DISABLED: '1' } })).stdout;
};
let gh: GhList = realGh;

/**
 * One repo and state's read. `prs` is the last good read (kept through failures, so a flaky `gh` serves the old list);
 * `at` when it landed; `fails` and `retryAt` are the backoff after failed reads; `inflight` is a read under way.
 */
interface Entry {
  prs: RepoPr[] | null;
  at: number;
  fails: number;
  retryAt: number;
  inflight: Promise<RepoPr[]> | null;
}
const cache = new Map<string, Entry>();
/** Every PR any read returned, by URL (lower case): the Session tracker's PR chips read state from here and from `prInfo`. */
const byUrl = new Map<string, RepoPr>();

/** Replace the `gh pr list` call (and forget what was read); no argument restores it. */
export function setRepoPrRunnerForTest(fn?: GhList): void {
  gh = fn ?? realGh;
  cache.clear();
  byUrl.clear();
}

interface GhPr {
  number?: number;
  title?: string;
  author?: { login?: string } | null;
  isDraft?: boolean;
  state?: string;
  reviewDecision?: string;
  mergeable?: string;
  mergeStateStatus?: string;
  statusCheckRollup?: { conclusion?: string; state?: string; status?: string }[] | null;
  additions?: number;
  deletions?: number;
  headRefName?: string;
  headRefOid?: string;
  baseRefName?: string;
  createdAt?: string;
  updatedAt?: string;
  mergedAt?: string | null;
  closedAt?: string | null;
  url?: string;
}

const ms = (s: string | undefined): number | null => (s ? Date.parse(s) || null : null);

export type CheckClass = 'passing' | 'failing' | 'pending';

/**
 * One rollup entry as passing, failing or pending. An allowlist: only SUCCESS, NEUTRAL and SKIPPED pass; a check that has
 * not finished (or has no conclusion yet) is pending; everything else fails, so STARTUP_FAILURE, ACTION_REQUIRED, STALE
 * and any value GitHub adds later never read as green. Check runs carry `status` + `conclusion`, commit statuses `state`.
 */
export function classifyCheck(c: { conclusion?: string | null; state?: string | null; status?: string | null }): CheckClass {
  const v = (c.conclusion || c.state || '').toUpperCase();
  if (['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(v)) return 'passing';
  if (c.status && c.status.toUpperCase() !== 'COMPLETED') return 'pending';
  if (!v || v === 'PENDING' || v === 'EXPECTED') return 'pending';
  return 'failing';
}

/** Passing / failing / pending counts of a rollup. */
export function countChecks(rollup: GhPr['statusCheckRollup']): { passing: number; failing: number; pending: number } {
  const n = { passing: 0, failing: 0, pending: 0 };
  for (const c of rollup ?? []) n[classifyCheck(c)]++;
  return n;
}

/** The checks' summary: failing beats pending beats passing; null when there are none (the same rule as `prInfo`). */
export function checksOf(rollup: GhPr['statusCheckRollup']): AttentionPr['checks'] {
  if (!rollup?.length) return null;
  const n = countChecks(rollup);
  return n.failing ? 'failing' : n.pending ? 'pending' : 'passing';
}

/**
 * One `gh pr list` row as a `RepoPr`; null for a row without a number or URL. Its `repo` is the one in its URL (`gh`
 * answers a renamed repo's old name with the new one's PRs), `repo` (the name asked for) only when the URL has none.
 */
export function toRepoPr(j: GhPr, asked: string): RepoPr | null {
  if (typeof j.number !== 'number' || !j.url) return null;
  const repo = prRepo(j.url) ?? asked;
  const state: RepoPr['state'] = j.state === 'MERGED' ? 'merged' : j.state === 'CLOSED' ? 'closed' : j.isDraft ? 'draft' : 'open';
  const checks = checksOf(j.statusCheckRollup);
  const mergeable = j.mergeable === 'MERGEABLE' ? true : j.mergeable === 'CONFLICTING' ? false : null;
  const gate: AttentionPr = {
    url: j.url, number: j.number, repo, title: j.title ?? j.url, additions: j.additions ?? null, deletions: j.deletions ?? null,
    author: j.author?.login ?? null, state, checks, reviewDecision: j.reviewDecision || null, mergeable, mergeState: j.mergeStateStatus || null,
    base: j.baseRefName ?? null, head: j.headRefName ?? null,
  };
  const blocker = readyBlocker(gate);
  return {
    url: j.url, number: j.number, repo, title: gate.title, author: gate.author, state, checks, mergeable, reviewDecision: gate.reviewDecision,
    ready: state === 'open' && blocker === null, blocker, additions: gate.additions, deletions: gate.deletions, head: gate.head ?? null,
    createdAt: ms(j.createdAt), updatedAt: ms(j.updatedAt),
    mergedAt: state === 'merged' ? ms(j.mergedAt ?? undefined) : null,
    closedAt: state === 'merged' || state === 'closed' ? ms(j.closedAt ?? undefined) : null,
    mergeState: gate.mergeState ?? null,
    base: gate.base ?? null,
    headSha: j.headRefOid ?? null,
  };
}

/** Newest activity first. */
const byRecent = (a: RepoPr, b: RepoPr) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || b.number - a.number;

/** When a settled PR settled (merged, else closed), else its last update: the recent group's order. */
const settledAt = (p: RepoPr) => p.mergedAt ?? p.closedAt ?? p.updatedAt ?? 0;
const bySettled = (a: RepoPr, b: RepoPr) => settledAt(b) - settledAt(a) || b.number - a.number;

/** Start a read of one repo and state (or join the one under way). Lands in the cache; a failure keeps the last good list. */
function refresh(repo: string, state: PrListState): Promise<RepoPr[]> {
  const key = `${repo}|${state}`;
  const e: Entry = cache.get(key) ?? { prs: null, at: 0, fails: 0, retryAt: 0, inflight: null };
  cache.set(key, e);
  if (e.inflight) return e.inflight;
  // `.catch` after `.then`: an unreadable answer (not JSON) is a failure too, never a rejection.
  const read = gh(repo, state)
    .then((out) => {
      const prs = (JSON.parse(out) as GhPr[]).flatMap((j) => toRepoPr(j, repo) ?? []).sort(state === 'recent' ? bySettled : byRecent);
      Object.assign(e, { prs, at: Date.now(), fails: 0, retryAt: 0 });
      for (const p of prs) byUrl.set(p.url.toLowerCase(), p);
      return prs;
    })
    .catch((err: Error) => {
      e.fails += 1;
      e.retryAt = Date.now() + Math.min(BACKOFF_MS * 2 ** (e.fails - 1), MAX_BACKOFF_MS);
      console.error(`[repo-prs] gh pr list ${repo} ${state} failed (${e.fails}x, next try in ${Math.round((e.retryAt - Date.now()) / 1000)} s):`, err.message?.split('\n')[0]);
      return e.prs ?? [];
    });
  e.inflight = read.finally(() => {
    e.inflight = null;
  });
  return e.inflight;
}

/** Whether an entry should be read again now: stale, and not waiting out a failure's backoff. */
const due = (e: Entry | undefined) => !e || (Date.now() - e.at >= TTL_MS && Date.now() >= e.retryAt);

/**
 * One repo's PRs in `state`, newest update first (`recent`: newest merged or closed first). Cached 60 s; concurrent reads
 * share one `gh` call. A failed read serves the last good list (or `[]`) and is not tried again until its backoff ends.
 */
export function readRepoPrs(repo: string, state: PrListState = 'open'): Promise<RepoPr[]> {
  const e = cache.get(`${repo}|${state}`);
  if (e?.inflight) return e.inflight;
  if (!due(e)) return Promise.resolve(e!.prs ?? []);
  return refresh(repo, state);
}

/**
 * The PRs section's refresh button (`POST /workspaces/:id/pull-requests/refresh`): read the Workspace's open and recent
 * PRs again now, past the 60 s cache (joining a read under way). A failed read keeps the last good list, as always.
 */
export async function forceWorkspaceRepoPrs(root: string | null | undefined): Promise<void> {
  const repos = await listedRepos(root);
  await Promise.all(repos.flatMap((r) => (['open', 'recent'] as const).map((state) => refresh(r, state))));
}

/**
 * The cached read, never waiting on `gh`: the last good list (however old), or null before the first read has landed.
 * A stale or missing entry starts a read in the background, so the next ask has it. The Pull requests route uses this,
 * so a cold `gh pr list` never holds up its own Session PRs.
 */
export function peekRepoPrs(repo: string, state: PrListState = 'open'): RepoPr[] | null {
  const e = cache.get(`${repo}|${state}`);
  if (due(e) && !e?.inflight) void refresh(repo, state);
  // A first read that failed is an empty list (not "still loading"), so the apps stop waiting for it.
  return e?.prs ?? (e && e.fails > 0 ? [] : null);
}

/** A PR as the last repo read saw it, by URL; undefined when no read listed it. Never calls `gh`. */
export const cachedRepoPr = (url: string): RepoPr | undefined => byUrl.get(url.toLowerCase());

/**
 * The repo to list a Workspace's PRs from: what `gh` resolved the remote to (added last), else the remote as written.
 * One name, never both: a renamed repo's two names list the same PRs. Empty when there is no GitHub remote.
 */
export async function listedRepos(root: string | null | undefined): Promise<string[]> {
  const last = [...(await workspaceRepos(root))].at(-1);
  return last ? [last] : [];
}

/** Every PR in `state` across the Workspace's repo; none when the repo is unknown (no GitHub remote). */
export async function workspaceRepoPrs(root: string | null | undefined, state: PrListState = 'open'): Promise<RepoPr[]> {
  const repos = await listedRepos(root);
  return (await Promise.all(repos.map((r) => readRepoPrs(r, state)))).flat().sort(byRecent);
}

/**
 * A PR's identity across reads: repo and number (a PR's URL may differ in case), else its URL. `names` (`workspaceRepos`)
 * are the names of one repo, so a PR raised before a rename (`old#5`) is the same one GitHub lists now (`new#5`).
 */
const prKeyIn = (names: ReadonlySet<string>) => (p: { url: string; number: number | null; repo: string | null }) => {
  if (p.number == null || !p.repo) return p.url.toLowerCase();
  const repo = p.repo.toLowerCase();
  return `${names.has(repo) ? '' : repo}#${p.number}`;
};

/**
 * The open rows: the live repo PRs that are not one of the Session's own, so a PR is never in both groups.
 * Matched by URL, and by repo and number (`prKeyIn`, rename-aware with `names`).
 */
export function otherPrs(own: readonly Pick<SessionPr, 'url' | 'number' | 'repo'>[], all: readonly RepoPr[], names: ReadonlySet<string> = new Set(), limit = MAX_REPO_PRS): RepoPr[] {
  const key = prKeyIn(names);
  const mine = new Set(own.flatMap((p) => [key(p), p.url.toLowerCase()]));
  return all.filter((p) => (p.state === 'open' || p.state === 'draft') && !mine.has(key(p)) && !mine.has(p.url.toLowerCase())).slice(0, limit);
}

/** A Session a PR's head branch names: the tracker's rows (live, closed) by branch. */
export type SessionByBranch = ReadonlyMap<string, SessionPr['session']>;
/** Branches that are never one Session's own (a Project on the primary checkout reports these). */
const SHARED_BRANCHES = new Set(['main', 'master', 'develop', 'trunk', 'dev']);

/** A repo PR as a Session's own row: what the list shows for a PR whose branch is a Session's but no ledger, plan or transcript linked. */
export function repoAsSessionPr(p: RepoPr, session: SessionPr['session']): SessionPr {
  return {
    url: p.url, number: p.number, repo: p.repo, title: p.title, state: p.state, checks: p.checks, ready: p.ready, blocker: p.blocker,
    additions: p.additions, deletions: p.deletions, session, worker: null, mergedAt: p.mergedAt ?? null, updatedAt: p.updatedAt,
  };
}

/**
 * The Pull requests list's repo groups, after the Session PRs (`own`):
 * - `owned`: repo PRs whose head branch is a Session's (`sessions`), not already in `own`: they join the Session PRs, tagged;
 * - `repoPrs`: every other open PR (newest update first, at most `MAX_REPO_PRS`), then every other PR merged or closed in
 *   the last `RECENT_DAYS` (newest first, at most `MAX_RECENT_PRS`). Never a PR that is in `own` or `owned`.
 */
export function repoGroups(
  own: readonly Pick<SessionPr, 'url' | 'number' | 'repo'>[],
  open: readonly RepoPr[],
  recent: readonly RepoPr[],
  sessions: SessionByBranch = new Map(),
  now = Date.now(),
  names: ReadonlySet<string> = new Set(),
): { owned: SessionPr[]; repoPrs: RepoPr[] } {
  const prKey = prKeyIn(names);
  const mine = new Set(own.flatMap((p) => [prKey(p), p.url.toLowerCase()]));
  const owned: SessionPr[] = [];
  const rest = (list: readonly RepoPr[]) =>
    list.filter((p) => {
      const k = prKey(p);
      if (mine.has(k) || mine.has(p.url.toLowerCase())) return false;
      mine.add(k);
      mine.add(p.url.toLowerCase());
      const s = p.head && !SHARED_BRANCHES.has(p.head) ? sessions.get(p.head) : undefined;
      if (s) owned.push(repoAsSessionPr(p, s));
      return !s;
    });
  const since = now - RECENT_DAYS * 86_400_000;
  const openRows = rest(open.filter((p) => p.state === 'open' || p.state === 'draft')).slice(0, MAX_REPO_PRS);
  const recentRows = rest(recent.filter((p) => (p.state === 'merged' || p.state === 'closed') && settledAt(p) >= since)).slice(0, MAX_RECENT_PRS);
  return { owned, repoPrs: [...openRows, ...recentRows] };
}

/**
 * The Workspace's open and recent repo PRs from the cache, never waiting on `gh` (`peekRepoPrs`); `pending` while a
 * repo's first read is still out (the apps ask again shortly).
 */
export async function cachedWorkspaceRepoPrs(root: string | null | undefined): Promise<{ open: RepoPr[]; recent: RepoPr[]; pending: boolean }> {
  const repos = await listedRepos(root);
  let pending = false;
  const take = (state: PrListState) =>
    repos.flatMap((r) => {
      const got = peekRepoPrs(r, state);
      if (!got) pending = true;
      return got ?? [];
    });
  const open = take('open').sort(byRecent);
  const recent = take('recent').sort(bySettled);
  return { open, recent, pending };
}

export interface PrListFilter {
  state?: PrListState;
  author?: string;
  checks?: 'passing' | 'failing' | 'pending' | 'none';
  mergeable?: boolean;
  /** Only PRs ready to merge (or only those that are not). */
  ready?: boolean;
  draft?: boolean;
  /** Case-insensitive match on title, branch or number. */
  query?: string;
  limit?: number;
}

/** `pr_list`'s filter over one read, pure. */
export function filterPrs(prs: readonly RepoPr[], f: PrListFilter): RepoPr[] {
  const q = f.query?.trim().toLowerCase().replace(/^#/, '');
  const author = f.author?.trim().toLowerCase().replace(/^@/, '');
  return prs
    .filter((p) => {
      if (author && p.author?.toLowerCase() !== author) return false;
      if (f.checks && (p.checks ?? 'none') !== f.checks) return false;
      // null (GitHub hasn't worked it out, as just after a merge to the base) is neither mergeable nor conflicting.
      if (f.mergeable !== undefined && p.mergeable !== f.mergeable) return false;
      if (f.ready !== undefined && p.ready !== f.ready) return false;
      if (f.draft !== undefined && (p.state === 'draft') !== f.draft) return false;
      if (q && !`${p.title} ${p.head ?? ''} #${p.number}`.toLowerCase().includes(q)) return false;
      return true;
    })
    .slice(0, Math.min(Math.max(f.limit ?? 50, 1), 100));
}

/** What `pr_list` returns: the filtered PRs and how many matched before the limit. */
export interface PrListResult {
  repos: string[];
  total: number;
  prs: RepoPr[];
}

/** `pr_list` / `GET /mcp/prs`: the Workspace's repo PRs in `state` (default open), filtered. */
export async function listPrs(root: string | null | undefined, f: PrListFilter): Promise<PrListResult> {
  const repos = await listedRepos(root);
  const all = (await Promise.all(repos.map((r) => readRepoPrs(r, f.state ?? 'open')))).flat().sort(byRecent);
  return { repos, total: filterPrs(all, { ...f, limit: 100 }).length, prs: filterPrs(all, f) };
}

/** Raw tool arguments (a query string or a tool call) as a validated filter; throws `Error` on a bad value. */
export function parsePrFilter(a: Record<string, unknown>): PrListFilter {
  const f: PrListFilter = {};
  const bool = (k: string): boolean | undefined => (a[k] === undefined || a[k] === '' ? undefined : a[k] === true || a[k] === 'true' ? true : a[k] === false || a[k] === 'false' ? false : (() => { throw new Error(`${k}: true or false`); })());
  if (a.state !== undefined && a.state !== '') {
    if (a.state !== 'open' && a.state !== 'closed' && a.state !== 'merged' && a.state !== 'all') throw new Error('state: open, closed, merged or all');
    f.state = a.state;
  }
  if (typeof a.author === 'string' && a.author) f.author = a.author;
  if (a.checks !== undefined && a.checks !== '') {
    if (a.checks !== 'passing' && a.checks !== 'failing' && a.checks !== 'pending' && a.checks !== 'none') throw new Error('checks: passing, failing, pending or none');
    f.checks = a.checks;
  }
  f.mergeable = bool('mergeable');
  f.ready = bool('ready');
  f.draft = bool('draft');
  if (typeof a.query === 'string' && a.query) f.query = a.query.slice(0, 200);
  if (a.limit !== undefined && a.limit !== '') f.limit = Number(a.limit) || undefined;
  return f;
}

export const PR_LIST_HELP =
  'Every PR in this Workspace\'s repo, not only your own Session\'s: number, title, author, draft, checks (passing/failing/pending/none), mergeable (false = conflicts, null = GitHub has not worked it out), reviewDecision, ready (merge would go through) with its blocker, head branch, createdAt/updatedAt (ms). Newest update first. Filters: `state` (open default, closed, merged, all), `author` (GitHub login), `checks`, `mergeable`, `ready`, `draft`, `query` (title, branch or number), `limit` (50, max 100). Read from GitHub through the server\'s cached `gh pr list` (≤ 60 s old): use it instead of shelling out to `gh` to answer "what is open in this repo right now".';
