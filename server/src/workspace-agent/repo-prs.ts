import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AttentionPr, RepoPr, SessionPr } from '@shephrd/shared';
import { readyBlocker } from './merge-gate.ts';
import { prRepo, workspaceRepos } from './scope.ts';

/**
 * Every PR of the Workspace's repo, not only the ones its Sessions raised: the "Other open PRs" sub-section of the Pull
 * requests section and the orchestrators' `pr_list` tool. One `gh pr list` per repo and state, cached, so the sidebar's
 * existing refresh (`GET /workspaces/:id/pull-requests`) and the tool share the same read; nothing polls on its own.
 */

const run = promisify(execFile);
const PATH = `${process.env.PATH ?? ''}:/opt/homebrew/bin:/usr/local/bin`;
const TTL_MS = 60_000;
/** Most PRs one read returns (`gh pr list --limit`). */
const READ_LIMIT = 100;
/** Most other PRs the sidebar carries. */
export const MAX_REPO_PRS = 60;

const FIELDS = 'number,title,author,isDraft,state,reviewDecision,mergeable,mergeStateStatus,statusCheckRollup,additions,deletions,headRefName,baseRefName,createdAt,updatedAt,url';

export type PrListState = 'open' | 'closed' | 'merged' | 'all';

/** The `gh` call, replaced by tests (`setRepoPrRunnerForTest`). Resolves to `gh`'s stdout. */
type GhList = (repo: string, state: PrListState) => Promise<string>;
const realGh: GhList = async (repo, state) =>
  (await run('gh', ['pr', 'list', '--repo', repo, '--state', state, '--limit', String(READ_LIMIT), '--json', FIELDS], { timeout: 30_000, env: { ...process.env, PATH, GH_PROMPT_DISABLED: '1' } })).stdout;
let gh: GhList = realGh;
const cache = new Map<string, { at: number; prs: Promise<RepoPr[]> }>();
/** The last list each `repo|state` read returned: what `repoPrsSoon` answers with when GitHub is slow. */
const lastRead = new Map<string, RepoPr[]>();

/** Replace the `gh pr list` call (and forget what was read); no argument restores it. */
export function setRepoPrRunnerForTest(fn?: GhList): void {
  gh = fn ?? realGh;
  cache.clear();
  lastRead.clear();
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
  baseRefName?: string;
  createdAt?: string;
  updatedAt?: string;
  url?: string;
}

const ms = (s: string | undefined): number | null => (s ? Date.parse(s) || null : null);

/** The checks' summary: failing beats pending beats passing; null when there are none (the same rule as `prInfo`). */
export function checksOf(rollup: GhPr['statusCheckRollup']): AttentionPr['checks'] {
  const checks = rollup ?? [];
  if (!checks.length) return null;
  if (checks.some((c) => ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED'].includes(c.conclusion ?? c.state ?? ''))) return 'failing';
  if (checks.some((c) => (!!c.status && c.status !== 'COMPLETED') || c.state === 'PENDING')) return 'pending';
  return 'passing';
}

/**
 * One `gh pr list` row as a `RepoPr`; null for a row without a number or URL. Its repo is the one in its URL: a renamed
 * repo's old name still answers, with URLs under the new name. `asked` (the name queried) is only the fallback.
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
  };
}

/** Newest activity first. */
const byRecent = (a: RepoPr, b: RepoPr) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || b.number - a.number;

/** One repo's PRs in `state`, newest update first. Cached 60 s; concurrent reads share one `gh` call; a failure is `[]` and not cached. */
export function readRepoPrs(repo: string, state: PrListState = 'open'): Promise<RepoPr[]> {
  const key = `${repo}|${state}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.prs;
  const prs = gh(repo, state)
    .then((out) => {
      const read = (JSON.parse(out) as GhPr[]).flatMap((j) => toRepoPr(j, repo) ?? []).sort(byRecent);
      lastRead.set(key, read);
      return read;
    })
    .catch(() => {
      cache.delete(key);
      return [] as RepoPr[];
    });
  cache.set(key, { at: Date.now(), prs });
  return prs;
}

/** Several reads as one list, newest update first, each PR once: a renamed repo is read under both of its names. */
const merged = (lists: RepoPr[][]): RepoPr[] => [...new Map(lists.flat().map((p) => [p.url.toLowerCase(), p])).values()].sort(byRecent);

/** Every PR in `state` across the Workspace's repos; none when the repo is unknown (no GitHub remote). */
export async function workspaceRepoPrs(root: string | null | undefined, state: PrListState = 'open'): Promise<RepoPr[]> {
  const repos = await workspaceRepos(root);
  return merged(await Promise.all([...repos].map((r) => readRepoPrs(r, state))));
}

/** How long the sidebar's read waits for `gh pr list`: the Sessions' own PRs are in the same reply. */
const SOON_MS = 4_000;

/**
 * The open ones for the sidebar, within `waitMs`: when GitHub is slower, the last list read (empty before the first). The
 * read goes on and is cached, so the next refresh has it.
 */
export async function repoPrsSoon(root: string | null | undefined, waitMs = SOON_MS): Promise<RepoPr[]> {
  const repos = [...(await workspaceRepos(root))];
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<RepoPr[]>((resolve) => {
    timer = setTimeout(() => resolve(merged(repos.map((r) => lastRead.get(`${r}|open`) ?? []))), waitMs);
  });
  return Promise.race([workspaceRepoPrs(root), late]).finally(() => clearTimeout(timer));
}

/**
 * The sub-section's rows: the live repo PRs that are not one of the Session's own, so a PR is never in both groups.
 * Matched by URL, and by repo and number (a PR's URL may differ in case). `names` (`workspaceRepos`) are the names of one
 * repo, so a PR raised before a rename (`old#5`) is the same one GitHub lists now (`new#5`).
 */
export function otherPrs(own: readonly Pick<SessionPr, 'url' | 'number' | 'repo'>[], all: readonly RepoPr[], names: ReadonlySet<string> = new Set(), limit = MAX_REPO_PRS): RepoPr[] {
  const key = (p: { url: string; number: number | null; repo: string | null }) => {
    if (p.number == null || !p.repo) return p.url.toLowerCase();
    const repo = p.repo.toLowerCase();
    return `${names.has(repo) ? '' : repo}#${p.number}`;
  };
  const mine = new Set(own.flatMap((p) => [key(p), p.url.toLowerCase()]));
  return all.filter((p) => (p.state === 'open' || p.state === 'draft') && !mine.has(key(p)) && !mine.has(p.url.toLowerCase())).slice(0, limit);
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
  const repos = [...(await workspaceRepos(root))];
  const all = await workspaceRepoPrs(root, f.state ?? 'open');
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
