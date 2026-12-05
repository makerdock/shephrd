import type { LatestRelease, ReleaseAsset, ReleaseDownload, ReleaseInfo } from '@shephrd/shared';
import { defaultGhRunner, type GhRunner } from '../github/gh.ts';
import { redact } from '../redact.ts';

/**
 * App releases (docs/API.md "App releases"): the Mac app installs GitHub Releases itself, but a private repo needs a login
 * it doesn't have. This reads the newest release through the server's own `gh` login and hands the app metadata, and for
 * one asset a short-lived signed address. The token itself never leaves this process: it is used for one request to
 * api.github.com and is not in any answer, log line or error.
 */

export const RELEASE_REPO = 'makerdock/shephrd';
const CACHE_MS = 60_000;
/** Where GitHub sends a release asset's signed download: nothing else is passed on to the app. */
const SIGNED_HOST = /(^|\.)githubusercontent\.com$/;

export class ReleaseError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(redact(message));
    this.status = status;
  }
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** One release of GitHub's REST answer, cut down to what the app needs. Null for a draft, a pre-release or a tag that isn't `vX.Y.Z`. */
export function parseRelease(raw: unknown): ReleaseInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const tag = str(r.tag_name);
  const m = /^v(\d+\.\d+\.\d+)$/.exec(tag);
  if (!m || r.draft === true || r.prerelease === true) return null;
  const assets: ReleaseAsset[] = (Array.isArray(r.assets) ? r.assets : []).flatMap((a: unknown) => {
    const x = (a ?? {}) as Record<string, unknown>;
    const id = num(x.id);
    return id && str(x.name) ? [{ id, name: str(x.name), size: num(x.size), url: str(x.browser_download_url) }] : [];
  });
  return { tag, version: m[1]!, name: str(r.name) || tag, notes: str(r.body), publishedAt: str(r.published_at) || null, url: str(r.html_url), assets };
}

export interface ReleaseDeps {
  gh: GhRunner;
  fetch: typeof fetch;
  repo: string;
  now: () => number;
}

export class Releases {
  private readonly deps: ReleaseDeps;
  private cached: { at: number; value: LatestRelease } | null = null;

  constructor(deps: Partial<ReleaseDeps> = {}) {
    this.deps = { gh: defaultGhRunner, fetch: globalThis.fetch, repo: RELEASE_REPO, now: Date.now, ...deps };
  }

  async latest(): Promise<LatestRelease> {
    if (this.cached && this.deps.now() - this.cached.at < CACHE_MS) return this.cached.value;
    const r = await this.deps.gh(['api', `repos/${this.deps.repo}/releases/latest`], 20_000);
    let value: LatestRelease;
    if (r.code === 0) {
      let raw: unknown = null;
      try {
        raw = JSON.parse(r.stdout);
      } catch {
        throw new ReleaseError(502, 'GitHub answered with something that is not a release.');
      }
      value = { release: parseRelease(raw) };
    } else if (/HTTP 404|Not Found/i.test(r.stderr)) {
      value = { release: null };
    } else {
      throw new ReleaseError(502, `Couldn't read the releases through gh: ${r.stderr.trim().split('\n').pop() ?? ''}`.slice(0, 300));
    }
    this.cached = { at: this.deps.now(), value };
    return value;
  }

  /** A signed address for one asset of the newest release. The asset has to be one of its own: nothing else is fetched. */
  async download(id: string): Promise<ReleaseDownload> {
    if (!/^\d{1,15}$/.test(id)) throw new ReleaseError(400, 'Not an asset id.');
    const { release } = await this.latest();
    if (!release?.assets.some((a) => a.id === Number(id))) throw new ReleaseError(404, 'No such asset in the newest release.');
    const t = await this.deps.gh(['auth', 'token'], 10_000);
    const token = t.stdout.trim();
    if (t.code !== 0 || !token) throw new ReleaseError(502, "This server isn't signed in to GitHub (gh auth login).");
    let res: Response;
    try {
      res = await this.deps.fetch(`https://api.github.com/repos/${this.deps.repo}/releases/assets/${id}`, {
        redirect: 'manual',
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/octet-stream', 'User-Agent': 'shephrd-server', 'X-GitHub-Api-Version': '2022-11-28' },
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err) {
      throw new ReleaseError(502, `Couldn't reach GitHub: ${(err as Error).message}`);
    }
    // Not the body: only where it is. Cancel so the (large) asset isn't read through this server.
    void res.body?.cancel().catch(() => {});
    const location = res.headers.get('location');
    let host = '';
    try {
      const u = location ? new URL(location) : null;
      host = u?.protocol === 'https:' ? u.hostname : '';
    } catch {
      // no address
    }
    if (res.status < 300 || res.status >= 400 || !SIGNED_HOST.test(host)) throw new ReleaseError(502, `GitHub didn't give a download address (HTTP ${res.status}).`);
    return { url: location!, expiresInSeconds: 300 };
  }
}

export const releases = new Releases();
