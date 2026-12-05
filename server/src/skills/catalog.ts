import type { CatalogDetail, CatalogResult, CatalogSkill } from '@shephrd/shared';
import { parseSkillPage } from './audits.ts';

/**
 * The skills.sh adapter (D4). skills.sh has no documented API: `GET /api/search?q=&limit=` was observed to answer
 * `{skills:[{id, source, skillId, name, installs}], count}`, so the shape is validated and unknown rows dropped. Every
 * request goes to skills.sh (or its `www.` redirect target) and nowhere else, with an 8 s timeout, a 5 min cache that is
 * served stale when the site fails, and a per-process rate limit. Total failure is an empty result with an `error` word,
 * never a throw. Only search and page reads are sent: no telemetry, no other host.
 */

export const CATALOG_HOSTS: readonly string[] = ['skills.sh', 'www.skills.sh'];
const SEARCH_URL = 'https://skills.sh/api/search';
const PAGE_BASE = 'https://skills.sh';
const TIMEOUT_MS = 8000;
const CACHE_MS = 5 * 60_000;
const MAX_BODY = 2_000_000;
const MAX_QUERY = 100;
const MAX_LIMIT = 50;
const MAX_ENTRIES = 200;
const RATE_PER_MIN = 30;
const MAX_REDIRECTS = 3;

export type CatalogError = 'unreachable' | 'bad-response' | 'rate-limited';
export type CatalogSearch = CatalogResult & { error?: CatalogError };
export type CatalogPage = { detail?: CatalogDetail; stale?: boolean; error?: CatalogError | 'not-found' };

export interface CatalogOptions {
  fetch?: typeof fetch;
  now?: () => number;
}

const REPO_PART = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const SKILL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export const validCatalogRef = (owner: string, repo: string, skillId: string): boolean =>
  REPO_PART.test(owner) && REPO_PART.test(repo) && SKILL_ID.test(skillId) && owner !== '..' && repo !== '..';

/** Keep only well-formed rows; anything else from skills.sh is dropped. */
export function parseSearch(body: unknown): CatalogResult | null {
  if (!body || typeof body !== 'object' || !Array.isArray((body as { skills?: unknown }).skills)) return null;
  const skills: CatalogSkill[] = [];
  for (const row of (body as { skills: unknown[] }).skills) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    if (typeof r.source !== 'string' || typeof r.skillId !== 'string' || typeof r.name !== 'string') continue;
    const [owner, repo, ...rest] = r.source.split('/');
    if (!owner || !repo || rest.length || !validCatalogRef(owner, repo, r.skillId)) continue;
    const installs = typeof r.installs === 'number' && Number.isFinite(r.installs) && r.installs >= 0 ? Math.floor(r.installs) : 0;
    skills.push({ id: `${r.source}/${r.skillId}`, source: r.source, skillId: r.skillId, name: r.name.slice(0, 200), installs });
  }
  return { skills, count: skills.length };
}

export function createCatalog(opts: CatalogOptions = {}) {
  const doFetch = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now;
  const cache = new Map<string, { at: number; value: unknown }>();
  let windowStart = 0;
  let used = 0;

  const allow = (): boolean => {
    const t = now();
    if (t - windowStart >= 60_000) {
      windowStart = t;
      used = 0;
    }
    return ++used <= RATE_PER_MIN;
  };

  /** One bounded GET; redirects are followed by hand and only within skills.sh. */
  async function get(url: string): Promise<{ status: number; text: string }> {
    let u = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (!CATALOG_HOSTS.includes(new URL(u).hostname)) throw new Error('host');
      const res = await doFetch(u, { redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: 'application/json, text/html' } });
      const loc = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && loc) {
        u = new URL(loc, u).toString();
        continue;
      }
      const text = (await res.text()).slice(0, MAX_BODY);
      return { status: res.status, text };
    }
    throw new Error('redirects');
  }

  function remember(key: string, value: unknown) {
    cache.set(key, { at: now(), value });
    while (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value as string);
  }

  /** Cached value (fresh), else `load()`, else the stale value, else `fail`. */
  async function cached<T extends { stale?: boolean }>(key: string, load: () => Promise<T | CatalogError | 'not-found'>, fail: (e: CatalogError | 'not-found') => T): Promise<T> {
    const hit = cache.get(key);
    if (hit && now() - hit.at < CACHE_MS) return hit.value as T;
    let result: T | CatalogError | 'not-found';
    if (!allow()) result = 'rate-limited';
    else
      try {
        result = await load();
      } catch {
        result = 'unreachable';
      }
    if (typeof result !== 'string') {
      remember(key, result);
      return result;
    }
    if (hit && result !== 'not-found') return { ...(hit.value as T), stale: true };
    return fail(result);
  }

  return {
    search(q: string, limit = 20): Promise<CatalogSearch> {
      const query = q.trim().slice(0, MAX_QUERY);
      const n = Math.min(Math.max(Math.floor(limit) || 20, 1), MAX_LIMIT);
      const key = `search\n${query.toLowerCase()}\n${n}`;
      return cached<CatalogSearch>(
        key,
        async () => {
          const { status, text } = await get(`${SEARCH_URL}?q=${encodeURIComponent(query)}&limit=${n}`);
          if (status !== 200) return 'unreachable';
          let body: unknown;
          try {
            body = JSON.parse(text);
          } catch {
            return 'bad-response';
          }
          const parsed = parseSearch(body);
          return parsed ? { ...parsed, skills: parsed.skills.slice(0, n), count: Math.min(parsed.count, n) } : 'bad-response';
        },
        (error) => ({ skills: [], count: 0, error: error === 'not-found' ? 'unreachable' : error }),
      );
    },

    detail(owner: string, repo: string, skillId: string): Promise<CatalogPage> {
      if (!validCatalogRef(owner, repo, skillId)) return Promise.resolve({ error: 'not-found' });
      return cached<CatalogPage>(
        `page\n${owner}/${repo}/${skillId}`,
        async () => {
          const { status, text } = await get(`${PAGE_BASE}/${owner}/${repo}/${skillId}`);
          if (status === 404) return 'not-found';
          if (status !== 200) return 'unreachable';
          const facts = parseSkillPage(text, now());
          const source = `${owner}/${repo}`;
          return { detail: { id: `${source}/${skillId}`, source, skillId, name: skillId, installs: 0, ...facts } };
        },
        (error) => ({ error }),
      );
    },
  };
}

export type Catalog = ReturnType<typeof createCatalog>;
