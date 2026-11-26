import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { AttentionMedia } from '@shephrd/shared';
import { config } from '../config.ts';
import { db } from '../store/db.ts';
import { CHAT_IMAGE_MAX_BYTES, chatImageUrl, looksLikeImage } from './chat-media.ts';
import { githubRawUrl, storeMediaFile } from './media.ts';

/**
 * PR body images from GitHub, fetched with the user's GitHub login and kept in the media store.
 *
 * A "Needs you" card shows the images in its PR's body (`prBodyMedia`, media.ts). In a private repo none of them load
 * in the apps: `raw.githubusercontent.com` and `github.com/user-attachments/assets/…` answer 404 without a token, so the
 * card showed "Image no longer available" for screenshots that are right there on GitHub. The Session's worktree copy
 * (`cardPrMedia`, chat-media.ts) only helps while the worktree exists, which it doesn't after the PR merges.
 *
 * - `cacheGithubImages(list)`: for each image on `raw.githubusercontent.com` or a `github.com/user-attachments/assets/…`
 *   link, downloads it once with the token `gh` already uses (`gh auth token`, held in memory, never logged), checks it
 *   is an image (by its first bytes) of at most `CHAT_IMAGE_MAX_BYTES`, and stores it with `storeMediaFile`
 *   (`<dataDir>/media/<hash>.<ext>`). The URL → stored copy index is the `github_media` table, so a restart, a deleted
 *   branch or a merged PR doesn't lose it. attention.ts calls it each time it reads a PR and rebuilds the cards when
 *   something new was stored (`githubMediaEvents` `stored`).
 * - `storedGithubImage(url)`: the stored copy for a URL, or null. `githubCardImage(m)` turns a card image with a stored
 *   copy into the same `/api/media?path=<stored>&from=<url>` URL a chat image has (attention.ts `mediaFor`, after
 *   `cardPrMedia`, and on a kept card's saved media).
 *
 * The token goes only to `github.com` and `raw.githubusercontent.com`. Redirects are followed by hand, without it: an
 * attachment redirects to a signed S3 URL. A network error, a 5xx or a 429 is tried again once at once; after that the
 * URL rests for `RETRY_FAILED_MS` (a 404, 401 or 403, or bytes that aren't an image, for `RETRY_MISSING_MS`), so a card
 * re-read every 90 s doesn't hammer GitHub. Only then do the apps show "Image no longer available".
 */

/** A download's answer: the status, a redirect's `Location`, and the body for a 2xx. */
export type GithubResponse = { status: number; location?: string | null; bytes?: Buffer };
/** Does one GET (no redirect following). Tests pass their own. */
export type GithubFetcher = (url: string, headers: Record<string, string>) => Promise<GithubResponse>;

export type GithubMediaOpts = {
  dataDir?: string;
  fetcher?: GithubFetcher;
  /** The token, or a function that gets it. Default `gh auth token`. Null: fetch without one (public repos). */
  token?: string | null | (() => Promise<string | null>);
  now?: number;
  /** Wait before the one retry of a transient failure. */
  retryDelayMs?: number;
};

export type GithubImageOutcome = 'stored' | 'missing' | 'failed' | 'skipped';

/** After a transient failure (network, 5xx, 429) and its retry: try again after this long. */
export const RETRY_FAILED_MS = 2 * 60_000;
/** After a 404/401/403 or bytes that aren't an image: try again after this long (a push may still add the file). */
export const RETRY_MISSING_MS = 30 * 60_000;
const MAX_REDIRECTS = 4;
const TIMEOUT_MS = 20_000;

/** `stored` fires with the URL each time an image is newly stored. */
export const githubMediaEvents = new EventEmitter();

db.exec(`CREATE TABLE IF NOT EXISTS github_media (url TEXT PRIMARY KEY, stored TEXT NOT NULL, at INTEGER NOT NULL)`);
const findStored = db.prepare('SELECT stored FROM github_media WHERE url = ?');
const putStored = db.prepare('INSERT INTO github_media (url, stored, at) VALUES (?, ?, ?) ON CONFLICT (url) DO UPDATE SET stored = excluded.stored, at = excluded.at');

/** Hosts the token may be sent to. */
const TOKEN_HOST = /^(?:github\.com|raw\.githubusercontent\.com)$/i;
const ATTACHMENT = /^https:\/\/github\.com\/user-attachments\/assets\/[\w-]+$/i;
const RAW = /^https:\/\/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/.+/i;

/** A GitHub image that may need the user's login to load: a raw repo file or an uploaded attachment. */
export const isGithubImage = (m: Pick<AttentionMedia, 'kind' | 'url'>) => m.kind === 'image' && (RAW.test(githubRawUrl(m.url)) || ATTACHMENT.test(m.url));

/** The stored copy of a GitHub image URL, when one was stored and is still on disk. */
export function storedGithubImage(url: string): string | null {
  const row = findStored.get(githubRawUrl(url)) as { stored: string } | undefined;
  return row && fs.existsSync(row.stored) ? row.stored : null;
}

/** A card image with a stored GitHub copy, as that copy's URL (`from` keeps the GitHub URL); anything else as it is. */
export function githubCardImage(m: AttentionMedia): AttentionMedia {
  if (!isGithubImage(m)) return m;
  const stored = storedGithubImage(m.url);
  return stored ? { ...m, url: chatImageUrl(stored, m.url) } : m;
}

// ---- The token -----------------------------------------------------------------------------

const run = promisify(execFile);
const PATH = `${process.env.PATH ?? ''}:/opt/homebrew/bin:/usr/local/bin`;
let tokenCache: { at: number; token: string | null } | null = null;
const TOKEN_TTL_MS = 10 * 60_000;

/** The token `gh` is logged in with, or null (not installed, not logged in). Kept in memory only; never logged. */
export async function ghToken(now = Date.now()): Promise<string | null> {
  if (tokenCache && now - tokenCache.at < TOKEN_TTL_MS) return tokenCache.token;
  let token: string | null = null;
  try {
    token = (await run('gh', ['auth', 'token'], { timeout: 10_000, env: { ...process.env, PATH, GH_PROMPT_DISABLED: '1' } })).stdout.trim() || null;
  } catch {
    token = null;
  }
  tokenCache = { at: now, token };
  return token;
}

// ---- Fetching ------------------------------------------------------------------------------

const defaultFetcher: GithubFetcher = async (url, headers) => {
  const res = await fetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel();
    return { status: res.status, location: res.headers.get('location') };
  }
  if (res.status < 200 || res.status >= 300) {
    await res.body?.cancel();
    return { status: res.status };
  }
  const len = Number(res.headers.get('content-length') ?? 0);
  if (len > CHAT_IMAGE_MAX_BYTES) {
    await res.body?.cancel();
    return { status: 413 };
  }
  return { status: res.status, bytes: Buffer.from(await res.arrayBuffer()) };
};

class Transient extends Error {}

/** One download, redirects followed by hand: the token only on GitHub's own hosts. */
async function download(url: string, token: string | null, fetcher: GithubFetcher): Promise<Buffer | null> {
  let at = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const u = new URL(at);
    if (u.protocol !== 'https:') return null;
    const headers: Record<string, string> = { 'User-Agent': 'shephrd', Accept: 'image/*,*/*;q=0.5' };
    if (token && TOKEN_HOST.test(u.hostname)) headers.Authorization = `token ${token}`;
    let res: GithubResponse;
    try {
      res = await fetcher(at, headers);
    } catch (err) {
      throw new Transient((err as Error).message);
    }
    if (res.status >= 300 && res.status < 400) {
      if (!res.location) return null;
      at = new URL(res.location, at).toString();
      continue;
    }
    if (res.status === 429 || res.status >= 500) throw new Transient(`HTTP ${res.status}`);
    if (res.status < 200 || res.status >= 300 || !res.bytes) return null;
    return res.bytes;
  }
  return null;
}

/** The extension the image's first bytes name. */
function imageExt(b: Buffer): string {
  if (b[0] === 0x89) return '.png';
  if (b[0] === 0xff) return '.jpg';
  if (b.subarray(0, 3).toString('latin1') === 'GIF') return '.gif';
  if (b.subarray(0, 4).toString('latin1') === 'RIFF') return '.webp';
  return '.heic';
}

/** The bytes are SVG markup: an image `looksLikeImage` doesn't know, and the apps can't draw it either (ImageIO has no SVG). */
function looksLikeSvg(b: Buffer): boolean {
  const s = b.subarray(0, 4096).toString('latin1').trimStart();
  return s.startsWith('<svg') || ((s.startsWith('<?xml') || s.startsWith('<!DOCTYPE')) && /<svg[\s>]/.test(s));
}

/**
 * SVG → PNG bytes with macOS `sips` (the same ImageIO route uploads.ts uses for HEIC/WebP): attachments can be vector
 * diagrams, so the stored copy is a render the apps can draw. Null where sips can't.
 */
async function rasterizeSvg(b: Buffer): Promise<Buffer | null> {
  if (!fs.existsSync('/usr/bin/sips')) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-gh-svg-'));
  try {
    const src = path.join(dir, 'in.svg');
    const out = path.join(dir, 'out.png');
    fs.writeFileSync(src, b);
    try {
      await run('/usr/bin/sips', ['-s', 'format', 'png', src, '--out', out], { timeout: 30_000 });
    } catch {
      return null;
    }
    if (!fs.existsSync(out)) return null;
    const png = fs.readFileSync(out);
    return looksLikeImage(png.subarray(0, 16)) ? png : null;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** When each URL last failed and how, so it rests before the next try. */
const attempts = new Map<string, { at: number; outcome: 'missing' | 'failed' }>();
/** The download running for each URL, so two PR reads share one. */
const inflight = new Map<string, Promise<GithubImageOutcome>>();

/** Forget failed attempts and the token (tests). */
export function resetGithubMedia(): void {
  attempts.clear();
  inflight.clear();
  tokenCache = null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Download and store one GitHub image (see the top of this file). */
export async function cacheGithubImage(url: string, opts: GithubMediaOpts = {}): Promise<GithubImageOutcome> {
  // A github.com blob/raw link is fetched and indexed under the raw file it names — the key prBodyMedia produces.
  url = githubRawUrl(url);
  if (!isGithubImage({ kind: 'image', url })) return 'skipped';
  if (storedGithubImage(url)) return 'stored';
  const now = opts.now ?? Date.now();
  const last = attempts.get(url);
  if (last && now - last.at < (last.outcome === 'missing' ? RETRY_MISSING_MS : RETRY_FAILED_MS)) return last.outcome;
  const running = inflight.get(url);
  if (running) return running;
  const job = (async (): Promise<GithubImageOutcome> => {
    const token = typeof opts.token === 'function' ? await opts.token() : opts.token === undefined ? await ghToken(now) : opts.token;
    const fetcher = opts.fetcher ?? defaultFetcher;
    let bytes: Buffer | null = null;
    try {
      try {
        bytes = await download(url, token, fetcher);
      } catch (err) {
        if (!(err instanceof Transient)) throw err;
        // One retry for a dropped connection, a 5xx or a rate limit.
        await sleep(opts.retryDelayMs ?? 500);
        bytes = await download(url, token, fetcher);
      }
    } catch (err) {
      if (!(err instanceof Transient)) throw err;
      attempts.set(url, { at: now, outcome: 'failed' });
      return 'failed';
    }
    if (!bytes || !bytes.length || bytes.length > CHAT_IMAGE_MAX_BYTES) {
      attempts.set(url, { at: now, outcome: 'missing' });
      return 'missing';
    }
    let out = bytes;
    let ext: string | null = null;
    if (looksLikeImage(bytes.subarray(0, 16))) {
      ext = imageExt(bytes);
    } else if (looksLikeSvg(bytes)) {
      const png = await rasterizeSvg(bytes);
      if (png) {
        out = png;
        ext = '.png';
      }
    }
    if (!ext) {
      attempts.set(url, { at: now, outcome: 'missing' });
      return 'missing';
    }
    const stored = storeMediaFile(`github${ext}`, opts.dataDir ?? config.dataDir, out);
    putStored.run(url, stored, now);
    attempts.delete(url);
    githubMediaEvents.emit('stored', url);
    return 'stored';
  })().finally(() => inflight.delete(url));
  inflight.set(url, job);
  return job;
}

/** `cacheGithubImage` on each GitHub image in a card's list, one at a time. Never throws; returns how many are stored. */
export async function cacheGithubImages(list: readonly Pick<AttentionMedia, 'kind' | 'url'>[], opts: GithubMediaOpts = {}): Promise<number> {
  let stored = 0;
  for (const m of list) {
    if (!isGithubImage(m)) continue;
    try {
      if ((await cacheGithubImage(m.url, opts)) === 'stored') stored++;
    } catch (err) {
      console.error('[shephrd] GitHub image not stored:', (err as Error).message);
    }
  }
  return stored;
}
