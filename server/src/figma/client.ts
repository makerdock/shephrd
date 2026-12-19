import type { FigmaRateObserved, FigmaState } from '@shephrd/shared';
import { redact, addLiteralSecret } from '../redact.ts';
import { keyValue } from '../secrets/registry.ts';

/**
 * The only code that reads FIGMA_TOKEN and the only code that talks to Figma (docs/plans/figma-integration).
 *
 * - Requests go to `https://api.figma.com` and nowhere else; the path must match an allowlisted read endpoint. The token
 *   travels only in the `X-Figma-Token` header of those requests. `download()` fetches an image from Figma's image hosts
 *   (https, host-checked on every redirect) with no credentials at all.
 * - 429: honours `Retry-After`. A short wait is slept and retried; a long one makes every later call fail at once, with no
 *   request, until the time passes (`limitedUntil`). The `X-Figma-Plan-Tier` and `X-Figma-Rate-Limit-Type` headers are kept
 *   as observed for the status view.
 * - Bodies are read with a byte cap; a timeout covers each request. Errors are one redacted line and never carry the token.
 *
 * Nothing here caches or stores: F2 stores what it imports. Response shapes are `unknown` until F2 types the parts it reads.
 */

export const API_ORIGIN = 'https://api.figma.com';
export const LIMITS = { jsonBytes: 64 * 1024 * 1024, imageBytes: 25 * 1024 * 1024, timeoutMs: 20_000, maxWaitMs: 5_000, retries: 2, redirects: 3 } as const;

export type FigmaErrorCode = 'no-token' | 'invalid-token' | 'not-found' | 'rate-limited' | 'too-large' | 'bad-response' | 'network' | 'refused';

export class FigmaError extends Error {
  code: FigmaErrorCode;
  status: number;
  /** For `rate-limited`: seconds until Figma allows another call. */
  retryAfterSec?: number;
  constructor(code: FigmaErrorCode, message: string, status = 502, retryAfterSec?: number) {
    super(redact(message));
    this.code = code;
    this.status = status;
    this.retryAfterSec = retryAfterSec;
  }
}

/** The read endpoints the server may call, as `path` patterns. Anything else is refused before it is sent. */
const ALLOWED: readonly RegExp[] = [
  /^\/v1\/me$/,
  /^\/v1\/files\/[A-Za-z0-9]{10,64}$/,
  /^\/v1\/files\/[A-Za-z0-9]{10,64}\/(nodes|meta|images|components|component_sets|styles|comments)$/,
  /^\/v1\/images\/[A-Za-z0-9]{10,64}$/,
];

/** Exactly the hosts Figma serves render and fill images from (not every figma.com subdomain). A refused host is logged (host only) so the first live import shows a missing one. */
const IMAGE_HOSTS = [/^s3-alpha\.figma\.com$/, /^s3-alpha-sig\.figma\.com$/, /^figma-alpha-api\.s3\.[a-z0-9-]+\.amazonaws\.com$/];
export const isFigmaImageUrl = (raw: string): boolean => {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && !u.username && !u.password && !u.port && IMAGE_HOSTS.some((re) => re.test(u.hostname));
  } catch {
    return false;
  }
};

/** What the status view shows; module-level because the server has one token. */
interface Observed {
  state: FigmaState;
  rate: FigmaRateObserved | null;
  lastError: string | null;
  checkedAt: number | null;
  user: { handle: string; email: string | null } | null;
}
let observed: Observed = { state: 'unknown', rate: null, lastError: null, checkedAt: null, user: null };
export const observedState = (): Observed => ({ ...observed });
export const resetObserved = () => {
  observed = { state: 'unknown', rate: null, lastError: null, checkedAt: null, user: null };
};

export interface ClientDeps {
  fetch?: typeof fetch;
  token?: () => string | null;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const clip = (v: string | null, n = 40): string | null => (v ? v.replace(/[^\x20-\x7e]/g, '').slice(0, n) || null : null);

export function createFigmaClient(deps: ClientDeps = {}) {
  const doFetch = deps.fetch ?? fetch;
  const token = deps.token ?? (() => keyValue('figma'));
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  const note = (patch: Partial<Observed>) => {
    observed = { ...observed, ...patch, checkedAt: now() };
  };

  function seeRate(h: Headers, limitedUntil: number | null) {
    const planTier = clip(h.get('x-figma-plan-tier'));
    const limitType = clip(h.get('x-figma-rate-limit-type'));
    if (planTier || limitType || limitedUntil) observed.rate = { planTier: planTier ?? observed.rate?.planTier ?? null, limitType: limitType ?? observed.rate?.limitType ?? null, limitedUntil, observedAt: now() };
  }

  function fail(e: FigmaError): never {
    const state: FigmaState = e.code === 'invalid-token' ? 'invalid' : e.code === 'rate-limited' ? 'limited' : e.code === 'no-token' ? 'unconfigured' : observed.state;
    note({ state, lastError: e.message.split('\n')[0]!.slice(0, 200) });
    throw e;
  }

  async function readCapped(res: Response, cap: number): Promise<Buffer> {
    const len = Number(res.headers.get('content-length'));
    if (Number.isFinite(len) && len > cap) throw new FigmaError('too-large', 'Figma sent more than the size cap');
    if (!res.body) return Buffer.alloc(0);
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) {
      total += c.byteLength;
      if (total > cap) throw new FigmaError('too-large', 'Figma sent more than the size cap');
      chunks.push(Buffer.from(c));
    }
    return Buffer.concat(chunks);
  }

  /** One authenticated GET of an allowlisted read endpoint; returns the parsed JSON. */
  async function getJson(path: string, query: Record<string, string | number | boolean | undefined> = {}): Promise<unknown> {
    if (!ALLOWED.some((re) => re.test(path))) fail(new FigmaError('refused', `Figma path not allowed: ${path.slice(0, 80)}`, 400));
    const tok = token();
    if (!tok) fail(new FigmaError('no-token', 'FIGMA_TOKEN is not set', 409));
    addLiteralSecret(tok);
    const until = observed.rate?.limitedUntil ?? null;
    if (until && until > now()) fail(new FigmaError('rate-limited', 'Figma is rate limiting this token', 429, Math.ceil((until - now()) / 1000)));
    const url = new URL(path, API_ORIGIN);
    for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, String(v));

    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await doFetch(url, { headers: { 'X-Figma-Token': tok, Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(LIMITS.timeoutMs) });
      } catch (e) {
        if (attempt < 1) {
          await sleep(500);
          continue;
        }
        fail(new FigmaError('network', `Figma request failed: ${(e as Error).name}`));
      }
      seeRate(res.headers, null);
      if (res.status === 429) {
        const sec = Math.max(1, Math.min(Number(res.headers.get('retry-after')) || 60, 24 * 3600));
        if (sec * 1000 <= LIMITS.maxWaitMs && attempt < LIMITS.retries) {
          await sleep(sec * 1000);
          continue;
        }
        seeRate(res.headers, now() + sec * 1000);
        fail(new FigmaError('rate-limited', `Figma rate limit: try again in ${sec}s`, 429, sec));
      }
      if (res.status >= 500 && attempt < 1) {
        await sleep(500 * (attempt + 1));
        continue;
      }
      const body = await readCapped(res, LIMITS.jsonBytes).catch((e) => fail(e instanceof FigmaError ? e : new FigmaError('network', 'Figma response failed')));
      const text = body.toString('utf8');
      if (res.status === 403) {
        // A token that works but lacks a scope says so; a bad token says "Invalid token".
        const scope = /scope/i.test(text);
        fail(new FigmaError(scope ? 'refused' : 'invalid-token', scope ? 'The token lacks a scope this call needs' : 'Figma refused the token', 403));
      }
      if (res.status === 401) fail(new FigmaError('invalid-token', 'Figma refused the token', 401));
      if (res.status === 404) fail(new FigmaError('not-found', 'Figma file or node not found, or the token cannot see it', 404));
      if (!res.ok) fail(new FigmaError('bad-response', `Figma answered ${res.status}`));
      try {
        const json = JSON.parse(text) as unknown;
        note({ state: 'ok', lastError: null });
        if (observed.rate?.limitedUntil) observed.rate = { ...observed.rate, limitedUntil: null };
        return json;
      } catch {
        fail(new FigmaError('bad-response', 'Figma sent something that is not JSON'));
      }
    }
  }

  /** An image from Figma's image hosts (render URLs, image fills). No credentials are sent; every redirect is host-checked. */
  async function download(rawUrl: string): Promise<{ bytes: Buffer; contentType: string }> {
    let url = rawUrl;
    for (let hop = 0; hop <= LIMITS.redirects; hop++) {
      if (!isFigmaImageUrl(url)) {
        let host = 'unparseable';
        try {
          host = new URL(url).hostname.slice(0, 100);
        } catch {
          /* keep the placeholder */
        }
        console.warn(`[figma] refused an image URL on host ${host} (not in the Figma image-host list)`);
        throw new FigmaError('refused', 'Image URL is not on a Figma image host', 400);
      }
      let res: Response;
      try {
        res = await doFetch(url, { redirect: 'manual', signal: AbortSignal.timeout(LIMITS.timeoutMs), headers: { Accept: 'image/*' } });
      } catch (e) {
        throw new FigmaError('network', `Image download failed: ${(e as Error).name}`);
      }
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        url = new URL(res.headers.get('location')!, url).toString();
        continue;
      }
      if (!res.ok) throw new FigmaError('bad-response', `Image host answered ${res.status}`);
      const contentType = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
      if (!/^image\/(png|jpeg|gif|webp)$/.test(contentType)) throw new FigmaError('bad-response', 'Image host sent a type that is not png, jpeg, gif or webp');
      return { bytes: await readCapped(res, LIMITS.imageBytes), contentType };
    }
    throw new FigmaError('refused', 'Too many redirects', 400);
  }

  return {
    getJson,
    download,
    me: async () => {
      const j = (await getJson('/v1/me').catch((e) => {
        // A token without `current_user:read` still works for files; say so rather than "invalid".
        if (e instanceof FigmaError && e.code === 'refused' && e.status === 403) {
          note({ state: 'ok', lastError: null });
          return null;
        }
        throw e;
      })) as { handle?: unknown; email?: unknown } | null;
      const user = j && typeof j.handle === 'string' ? { handle: j.handle.slice(0, 100), email: typeof j.email === 'string' ? j.email.slice(0, 200) : null } : null;
      note({ user });
      return user;
    },
    fileMeta: (key: string) => getJson(`/v1/files/${key}/meta`),
    file: (key: string, q: { depth?: number; ids?: string; geometry?: 'paths'; version?: string } = {}) => getJson(`/v1/files/${key}`, q),
    fileNodes: (key: string, ids: string[], q: { depth?: number; geometry?: 'paths' } = {}) => getJson(`/v1/files/${key}/nodes`, { ids: ids.join(','), ...q }),
    renderImages: (key: string, ids: string[], q: { format?: 'png' | 'svg' | 'jpg' | 'pdf'; scale?: number; version?: string } = {}) => getJson(`/v1/images/${key}`, { ids: ids.join(','), format: q.format ?? 'png', scale: q.scale, version: q.version }),
    fileImages: (key: string) => getJson(`/v1/files/${key}/images`),
    fileComponents: (key: string) => getJson(`/v1/files/${key}/components`),
  };
}

export type FigmaClient = ReturnType<typeof createFigmaClient>;
