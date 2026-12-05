import { redact } from '../../redact.ts';
import { resolveConnection, type ResolvedConnection } from '../connect.ts';
import type { AdapterQuery, ScanContext, ScanResult, Signal, SourceAdapter } from './types.ts';
import type { DataSource } from '@shephrd/shared';

/**
 * Vercel: reads the linked project's deployments, read-only, every 5 minutes (docs/plans/prod-watch.md §3).
 *
 * - A failed deploy (state `ERROR`) is a `failed-deploy` anomaly signal (`crash: true`, so it is allowed through the 24 h
 *   baseline-learning window). It is raised once: the cursor remembers each deployment id it has seen finish.
 * - Every finished deployment is also reported as a `deploy` signal (time + sha, `VercelScanResult.deploys`) for the
 *   post-deploy windows (T14). This adapter makes no windows.
 * - Two read paths, both through `resolveConnection(source)`: the Vercel REST API with the token (`GET /v6/deployments`),
 *   and Composio limited to the exact slugs in `COMPOSIO_SLUGS` (and still `isReadOnlySlug`, which `resolveConnection` enforces).
 * - The token is only held for the length of one call and never reaches evidence, errors, logs or query output: every
 *   string leaving here goes through `clean()`, which strips the literal token and then `redact()`.
 *
 * Deploy URLs, branch names and commit messages are attacker-influenced text: redacted, collapsed to one line, stripped of
 * backticks (so they can't close the fence the research brief and `prodwatch_query` put them in) and length-capped.
 */

const API = 'https://api.vercel.com';
/** The one Composio tool this adapter calls. Anything else is refused before it is sent. */
export const COMPOSIO_SLUGS: readonly string[] = ['VERCEL_LIST_DEPLOYMENTS'];

const FIRST_SCAN_LOOKBACK_MS = 60 * 60_000;
const PAGE = 100;
const SEEN_KEEP = 200;
const EXCERPT_CHARS = 300;
const MAX_EXCERPTS = 4;
const BASE_BACKOFF_MS = 5 * 60_000;
const MAX_BACKOFF_MS = 60 * 60_000;
export const DEFAULT_CALLS_PER_DAY = 400;
const TERMINAL = new Set(['READY', 'ERROR', 'CANCELED']);

/** What T14 consumes: one finished deployment. `sha` is null unless it is a git sha. */
export interface DeploySignal {
  id: string;
  at: number;
  sha: string | null;
  state: string;
  target: string | null;
}

export interface VercelScanResult extends ScanResult {
  deploys: DeploySignal[];
}

interface Deployment {
  uid?: string;
  id?: string;
  name?: string;
  url?: string;
  created?: number;
  createdAt?: number;
  state?: string;
  readyState?: string;
  target?: string | null;
  errorCode?: string;
  errorMessage?: string;
  meta?: Record<string, unknown>;
}

interface Cursor {
  /** Created-at of the oldest deployment not yet finished (or the newest finished one): the next `since`. */
  t: number;
  /** The newest finished deployments already handled (kept whatever `since` does, so a rescan can't re-raise one). */
  seen: { id: string; c: number }[];
}

export type FetchLike = (url: string, init: { headers: Record<string, string>; signal?: AbortSignal }) => Promise<{ status: number; ok: boolean; headers: { get(n: string): string | null }; json(): Promise<unknown> }>;

export interface VercelDeps {
  fetch?: FetchLike;
  now?: () => number;
  resolve?: (source: DataSource) => ResolvedConnection | null;
  callsPerDay?: number;
}

const dayOf = (t: number) => new Date(t).toISOString().slice(0, 10);

export function createVercelAdapter(deps: VercelDeps = {}): SourceAdapter {
  const doFetch: FetchLike = deps.fetch ?? ((url, init) => fetch(url, { ...init, signal: init.signal ?? AbortSignal.timeout(20_000) }));
  const resolve = deps.resolve ?? ((s: DataSource) => resolveConnection(s));
  const cap = deps.callsPerDay ?? DEFAULT_CALLS_PER_DAY;
  const health = new Map<string, { failures: number; nextAt: number }>();
  const calls = { day: '', n: 0 };

  /** A string safe to store or show: the token out, secrets redacted, one line, no backticks, cut. */
  let knownToken: string | null = null;
  const cleaner = (token: string | null) => (text: string, max = EXCERPT_CHARS) => {
    let t = String(text);
    for (const k of new Set([token, knownToken])) if (k) t = t.split(k).join('[redacted]');
    return redact(t).replace(/`/g, "'").replace(/\s+/g, ' ').trim().slice(0, max);
  };

  const backoff = (sourceId: string, now: number, retryAfterMs: number | null) => {
    const failures = (health.get(sourceId)?.failures ?? 0) + 1;
    const wait = Math.min(MAX_BACKOFF_MS, Math.max(retryAfterMs ?? 0, BASE_BACKOFF_MS * 2 ** (failures - 1)));
    health.set(sourceId, { failures, nextAt: now + wait });
  };

  /** One read of the deployment list, through whichever connection the source has. Counts a call; applies backoff and the day cap. */
  async function list(source: DataSource, now: number, since: number, limit: number): Promise<Deployment[]> {
    const wait = health.get(source.id);
    if (wait && now < wait.nextAt) throw new Error(`Vercel: backing off for ${Math.ceil((wait.nextAt - now) / 1000)}s after ${wait.failures} failed call(s)`);
    const conn = resolve(source);
    if (!conn || conn.via === 'local') throw new Error('Vercel is not connected');
    const day = dayOf(now);
    if (calls.day !== day) Object.assign(calls, { day, n: 0 });
    if (calls.n >= cap) throw new Error(`Vercel: daily call cap (${cap}) reached`);
    calls.n++;

    const projectId = source.evidence.map((e) => /\bprj_[A-Za-z0-9]+/.exec(e)?.[0]).find(Boolean);
    const teamId = source.evidence.map((e) => /\bteam_[A-Za-z0-9]+/.exec(e)?.[0]).find(Boolean);

    if (conn.via === 'composio') {
      try {
        const out = await composioRead(conn, COMPOSIO_SLUGS[0]!, { limit, since, ...(projectId ? { projectId } : {}), ...(teamId ? { teamId } : {}) });
        health.delete(source.id);
        return deploymentsOf(out);
      } catch (err) {
        backoff(source.id, now, null);
        throw new Error(cleaner(null)(`Vercel (Composio) read failed: ${(err as Error).message}`, 200));
      }
    }

    const token = conn.secret(conn.ids[0]!);
    if (!token) throw new Error('Vercel token is not set');
    knownToken = token;
    const clean = cleaner(token);
    const qs = new URLSearchParams({ limit: String(limit), since: String(since) });
    if (projectId) qs.set('projectId', projectId);
    if (teamId) qs.set('teamId', teamId);
    let res;
    try {
      res = await doFetch(`${API}/v6/deployments?${qs}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
    } catch (err) {
      backoff(source.id, now, null);
      throw new Error(clean(`Vercel request failed: ${(err as Error).message}`, 200));
    }
    if (res.status === 429 || res.status >= 500) {
      const ra = Number(res.headers.get('retry-after'));
      backoff(source.id, now, Number.isFinite(ra) && ra > 0 ? ra * 1000 : null);
      throw new Error(`Vercel API ${res.status}${res.status === 429 ? ' (rate limited)' : ''}: backing off`);
    }
    if (!res.ok) {
      // 401/403/404: not transient, but the scanner's own backoff and `error` status surface it. No body is echoed.
      backoff(source.id, now, null);
      throw new Error(`Vercel API ${res.status}${res.status === 401 || res.status === 403 ? ' (token rejected or lacks access)' : ''}`);
    }
    health.delete(source.id);
    return deploymentsOf(await res.json());
  }

  const finished = (d: Deployment) => TERMINAL.has(String(d.state ?? d.readyState ?? '').toUpperCase());
  const stateOf = (d: Deployment) => String(d.state ?? d.readyState ?? 'UNKNOWN').toUpperCase();
  const idOf = (d: Deployment) => d.uid ?? d.id ?? '';
  const createdOf = (d: Deployment) => d.created ?? d.createdAt ?? 0;
  const shaOf = (d: Deployment): string | null => {
    const v = d.meta?.githubCommitSha ?? d.meta?.gitlabCommitSha ?? d.meta?.bitbucketCommitSha;
    return typeof v === 'string' && /^[0-9a-f]{7,40}$/i.test(v) ? v.toLowerCase() : null;
  };
  const describe = (d: Deployment, clean: (t: string, n?: number) => string) => {
    const msg = d.meta?.githubCommitMessage ?? d.meta?.gitlabCommitMessage;
    return clean(
      [
        `vercel deployment ${stateOf(d)}`,
        d.name ? `project ${d.name}` : '',
        d.target ? `target ${d.target}` : '',
        d.errorCode ? `code ${d.errorCode}` : '',
        d.errorMessage ? `error: ${d.errorMessage}` : '',
        shaOf(d) ? `sha ${shaOf(d)!.slice(0, 12)}` : '',
        typeof msg === 'string' ? `commit: ${msg.split('\n')[0]}` : '',
        d.url ? `url ${d.url}` : '',
      ]
        .filter(Boolean)
        .join(' | '),
    );
  };

  return {
    kind: 'vercel',
    minIntervalMs: 5 * 60_000,
    defaultCadenceMs: 5 * 60_000,
    external: true,

    async scan(ctx: ScanContext): Promise<VercelScanResult> {
      const now = deps.now?.() ?? ctx.now;
      const cursor = parseCursor(ctx.cursor);
      const since = cursor ? cursor.t : now - FIRST_SCAN_LOOKBACK_MS;
      const clean = cleaner(null);
      const deployments = (await list(ctx.source, now, since, PAGE)).filter((d) => idOf(d) && createdOf(d) > 0);

      const seen = new Map((cursor?.seen ?? []).map((s) => [s.id, s.c]));
      const fresh = deployments.filter((d) => finished(d) && !seen.has(idOf(d))).sort((a, b) => createdOf(a) - createdOf(b));
      const pending = deployments.filter((d) => !finished(d));

      const failed = fresh.filter((d) => stateOf(d) === 'ERROR');
      const bySig = new Map<string, Signal>();
      for (const d of failed) {
        const signature = clean(`failed deploy: ${d.name ?? 'project'} (${d.target ?? 'preview'})${d.errorCode ? ` ${d.errorCode}` : ''}`, 120);
        const hit = bySig.get(signature);
        if (hit) {
          hit.count++;
          if (hit.evidence.length < MAX_EXCERPTS) hit.evidence.push(describe(d, clean));
          continue;
        }
        bySig.set(signature, { kind: 'failed-deploy', signature, severity: d.target === 'production' ? 'high' : 'medium', count: 1, crash: true, evidence: [describe(d, clean)] });
      }

      for (const d of fresh) seen.set(idOf(d), createdOf(d));
      // Resume from the oldest deployment still building (so its end is seen), else from the newest one handled.
      const newest = Math.max(cursor?.t ?? 0, ...fresh.map(createdOf));
      const t = pending.length ? Math.min(...pending.map(createdOf)) - 1 : newest || since;
      const keep = [...seen].sort((a, b) => b[1] - a[1]).slice(0, SEEN_KEEP);
      const next: Cursor = { t, seen: keep.map(([id, c]) => ({ id, c })) };

      return {
        signals: [...bySig.values()],
        cursor: JSON.stringify(next),
        // A failed deploy is not an error-rate sample: leaving it out keeps the spike maths about runtime errors.
        errorCount: 0,
        deploys: fresh.map((d) => ({ id: idOf(d), at: createdOf(d), sha: shaOf(d), state: stateOf(d), target: typeof d.target === 'string' ? clean(d.target, 32) : null })),
      };
    },

    async query(q: AdapterQuery): Promise<string[]> {
      const clean = cleaner(null);
      const deployments = await list(q.source, q.now, q.now - q.sinceMinutes * 60_000, PAGE);
      const needle = q.query?.toLowerCase();
      return deployments
        .sort((a, b) => createdOf(a) - createdOf(b))
        .map((d) => `${new Date(createdOf(d)).toISOString()} ${describe(d, clean)}`)
        .filter((l) => !needle || l.toLowerCase().includes(needle))
        .slice(-q.limit);
    },
  };
}

/** The only way this adapter calls Composio: an exact allowlist on top of `resolveConnection`'s `isReadOnlySlug` check. */
export async function composioRead(conn: Extract<ResolvedConnection, { via: 'composio' }>, slug: string, args: Record<string, unknown>): Promise<unknown> {
  if (!COMPOSIO_SLUGS.includes(slug)) throw new Error(`Prod watch's Vercel adapter does not call ${slug}`);
  return conn.execute<unknown>(slug, args);
}

function parseCursor(raw: string | null): Cursor | null {
  if (!raw) return null;
  try {
    const c = JSON.parse(raw) as Cursor;
    if (typeof c.t === 'number' && Array.isArray(c.seen)) return { t: c.t, seen: c.seen.filter((s) => typeof s?.id === 'string' && typeof s.c === 'number') };
  } catch {
    // An unreadable cursor restarts from the lookback window.
  }
  return null;
}

/** The deployments array from a REST body (`{deployments}`) or a Composio result (`{data: {deployments}}`). */
function deploymentsOf(body: unknown): Deployment[] {
  const o = body as { deployments?: unknown; data?: unknown } | null;
  if (Array.isArray(o)) return o as Deployment[];
  if (Array.isArray(o?.deployments)) return o!.deployments as Deployment[];
  if (o?.data) return deploymentsOf(o.data);
  return [];
}

export const adapter: SourceAdapter = createVercelAdapter();
