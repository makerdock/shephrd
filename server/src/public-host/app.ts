import fs from 'node:fs';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Artifact, ArtifactComment } from '@shephrd/shared';
import { ARTIFACT_CSP, ARTIFACT_HEADERS, withMetaCsp } from '../artifacts/routes.ts';
import { artifactFile, getArtifact, isArtifactId, listAllArtifacts } from '../artifacts/store.ts';
import { COOKIE, type ViewerAuth } from './auth.ts';
import { COMMENT_LIMITS, CommentError, commentReportText, markDelivered, readComment, storeComment } from './comments.ts';
import { gatePage, indexPage, shellPage } from './pages.ts';
import { RateLimiter } from './ratelimit.ts';

/**
 * The public artifact host's HTTP app (docs/API.md "Public artifact host"). It is its own Express app on its own port,
 * built from nothing but the routes below: it does not mount the main API router, share its guard's bypasses, or touch the
 * LAN allowlist. Everything else answers 404. It reads published artifacts (the store, never a path from the request)
 * and writes one thing, a comment.
 *
 *   GET  /                      the index (password page without the token)
 *   GET  /a/:id                 one artifact: a shell page holding the viewer's token and name, around a sandboxed frame
 *   GET  /c/:cap/:id/<file>     the artifact's own files, under a URL capability (the sandboxed frame sends no cookies)
 *   POST /api/unlock            {password} or {token} → {token} and the cookie
 *   POST /api/comment           one annotation → stored, then handed to the Workspace agent
 *   GET  /_/<asset>             the page scripts, the stylesheet and the vendored Agentation bundle
 */

export interface PublicAppDeps {
  auth: ViewerAuth;
  /** A Workspace's display name for the index. */
  workspaceName: (workspaceId: string) => string;
  /** Hand a `[report]` to a Workspace's agent; false when it can't take one. */
  deliver: (workspaceId: string, text: string) => boolean;
  now?: () => number;
  /** Called after a comment is stored (the Mac's counters). */
  onComment?: (c: ArtifactComment) => void;
}

const ASSETS: Record<string, { file: string; type: string }> = {
  'app.css': { file: 'app.css', type: 'text/css; charset=utf-8' },
  'gate.js': { file: 'gate.js', type: 'text/javascript; charset=utf-8' },
  'index.js': { file: 'index.js', type: 'text/javascript; charset=utf-8' },
  'shell.js': { file: 'shell.js', type: 'text/javascript; charset=utf-8' },
  'agentation.js': { file: 'agentation.js', type: 'text/javascript; charset=utf-8' },
  'agentation.LICENSE': { file: 'agentation.LICENSE', type: 'text/plain; charset=utf-8' },
};
const assetDir = path.join(import.meta.dirname, 'assets');
const assetCache = new Map<string, Buffer>();
const asset = (name: string): Buffer => {
  let b = assetCache.get(name);
  if (!b) assetCache.set(name, (b = fs.readFileSync(path.join(assetDir, ASSETS[name]!.file))));
  return b;
};
// `/_/x.js` serves only these names: the request never builds a path.
const assetName = (raw: string) => (Object.hasOwn(ASSETS, raw) ? raw : null);

/** The shell, gate and index pages: scripts and styles only from this origin, no inline anything, no framing. */
export const PAGE_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-src 'self'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

/** What an artifact's own files are served under: the app viewers' policy (opaque origin, no network), but the shell may frame it. */
export const PUBLIC_ARTIFACT_CSP = ARTIFACT_CSP.replace("frame-ancestors 'none'", "frame-ancestors 'self'");

const PAGE_HEADERS: Record<string, string> = {
  'Content-Security-Policy': PAGE_CSP,
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
};

/** Put Agentation's script at the end of an artifact page, after its own scripts. */
export function withAgentation(html: string): string {
  const tag = '<script src="/_/agentation.js"></script>';
  const at = html.toLowerCase().lastIndexOf('</body>');
  return at >= 0 ? html.slice(0, at) + tag + html.slice(at) : html + tag;
}

export function createPublicApp(deps: PublicAppDeps) {
  const { auth } = deps;
  const now = deps.now ?? Date.now;
  const app = express();
  app.disable('x-powered-by');
  // Behind Tailscale Funnel or another proxy on this machine, the client address comes from its forwarded header, and only from there.
  app.set('trust proxy', 'loopback');

  // Wrong guesses: 5 per client per 10 minutes, and 60 for everyone together, so a spread-out guesser is slowed too.
  const guessesByClient = new RateLimiter(5, 10 * 60_000, now);
  const guessesAll = new RateLimiter(60, 10 * 60_000, now);
  const commentsMinute = new RateLimiter(10, 60_000, now);
  const commentsHour = new RateLimiter(60, 60 * 60_000, now);
  const commentsAll = new RateLimiter(600, 60 * 60_000, now);
  const client = (req: Request) => req.ip ?? req.socket.remoteAddress ?? 'unknown';
  const tooMany = (res: Response, seconds: number, error: string) =>
    void res.status(429).set('Retry-After', String(seconds)).json({ error, retryAfter: seconds });

  const sendPage = (res: Response, status: number, html: string) => void res.status(status).set(PAGE_HEADERS).type('html').send(html);
  const setCookie = (req: Request, res: Response, token: string) =>
    res.append('Set-Cookie', `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${req.secure ? '; Secure' : ''}`);

  // ---- Static assets ---------------------------------------------------------------------------
  app.get('/_/:name', (req, res) => {
    const name = assetName(String(req.params.name));
    if (!name) return void res.status(404).type('text').send('Not found');
    res.status(200).set({ 'Content-Type': ASSETS[name]!.type, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'public, max-age=300', 'Cross-Origin-Resource-Policy': 'cross-origin' }).send(asset(name));
  });

  // ---- The gate --------------------------------------------------------------------------------
  app.post('/api/unlock', express.json({ limit: '1kb' }), (req, res) => {
    const body = (req.body ?? {}) as { password?: unknown; token?: unknown };
    // A token (the page's localStorage copy) is not a guess: 256 bits.
    if (typeof body.token === 'string') {
      if (!auth.checkToken(body.token)) return void res.status(401).json({ error: 'That sign-in is no longer valid.' });
      setCookie(req, res, body.token);
      return void res.json({ ok: true, token: body.token });
    }
    const who = client(req);
    const wait = Math.max(guessesByClient.retryAfter(who), guessesAll.retryAfter('all'));
    if (wait) return tooMany(res, wait, 'Too many wrong passwords. Try again later.');
    const token = auth.token();
    if (!token || !auth.checkPassword(body.password)) {
      guessesByClient.hit(who);
      guessesAll.hit('all');
      return void res.status(401).json({ error: 'Wrong password.' });
    }
    setCookie(req, res, token);
    res.json({ ok: true, token });
  });

  // ---- Pages -----------------------------------------------------------------------------------
  app.get('/', (req, res) => {
    if (!auth.authed(req)) return sendPage(res, 401, gatePage());
    const rows = listAllArtifacts().map((artifact) => ({ artifact, workspace: deps.workspaceName(artifact.workspaceId) }));
    sendPage(res, 200, indexPage(rows));
  });

  app.get('/a/:id', (req, res) => {
    if (!auth.authed(req)) return sendPage(res, 401, gatePage());
    const a = getArtifact(String(req.params.id));
    if (!a) return void res.status(404).type('text').send('No such artifact');
    sendPage(res, 200, shellPage(a, auth.cap(a.id)));
  });

  // ---- The artifact's files --------------------------------------------------------------------
  app.get('/c/:cap/:id{/*file}', (req: Request, res: Response) => {
    const id = String(req.params.id);
    if (!isArtifactId(id) || !auth.checkCap(String(req.params.cap), id)) return void res.status(404).type('text').send('Not found');
    const a: Artifact | null = getArtifact(id);
    if (!a) return void res.status(404).type('text').send('Not found');
    const file = (req.params as { file?: string[] }).file;
    if (!file && !req.path.endsWith('/')) return void res.redirect(301, `${id}/`);
    const full = artifactFile(a, (file ?? []).join('/'));
    if (!full) return void res.status(404).type('text').send('Not found');
    const type = TYPES[path.extname(full).toLowerCase()] ?? 'application/octet-stream';
    // Same hardening as the app's viewer; the frame is sandboxed, so its requests come from an opaque origin: files are cross-origin to it.
    res
      .status(200)
      .set({ ...ARTIFACT_HEADERS, 'Content-Security-Policy': PUBLIC_ARTIFACT_CSP, 'Cross-Origin-Resource-Policy': 'cross-origin', 'Cache-Control': 'no-store' })
      .set('Content-Type', type);
    if (type.startsWith('text/html')) return void res.send(withAgentation(withMetaCsp(fs.readFileSync(full, 'utf8'))));
    res.send(fs.readFileSync(full));
  });

  // ---- Comments --------------------------------------------------------------------------------
  app.post('/api/comment', (req, res, next) => {
    if (!auth.authed(req)) return void res.status(401).json({ error: 'Enter the viewer password first.' });
    // A page on another site can't post here: the browser sends its Origin, and it must be this host.
    const origin = req.headers.origin;
    if (origin) {
      let same = false;
      try {
        same = new URL(origin).host === req.headers.host;
      } catch {
        // malformed
      }
      if (!same) return void res.status(403).json({ error: 'Cross-site comments are not accepted.' });
    }
    const who = client(req);
    const wait = Math.max(commentsMinute.retryAfter(who), commentsHour.retryAfter(who), commentsAll.retryAfter('all'));
    if (wait) return tooMany(res, wait, 'Too many comments. Try again shortly.');
    commentsMinute.hit(who);
    commentsHour.hit(who);
    commentsAll.hit('all');
    next();
  }, express.json({ limit: COMMENT_LIMITS.body }), (req, res) => {
    try {
      const input = readComment(req.body);
      const a = getArtifact(input.artifactId);
      if (!a) throw new CommentError(404, 'No such artifact.');
      const c = storeComment(input, a, now());
      if (deps.deliver(a.workspaceId, commentReportText(c, a))) markDelivered(c);
      deps.onComment?.(c);
      res.json({ ok: true, id: c.id });
    } catch (err) {
      if (err instanceof CommentError) return void res.status(err.status).json({ error: err.message });
      console.error('[public-host] comment failed:', (err as Error).message);
      res.status(500).json({ error: 'Could not save the comment.' });
    }
  });

  // ---- Everything else -------------------------------------------------------------------------
  app.use((_req, res) => void res.status(404).type('text').send('Not found'));
  app.use((err: Error & { status?: number; type?: string }, _req: Request, res: Response, _next: NextFunction) => {
    const status = err.type === 'entity.too.large' ? 413 : err.status && err.status < 500 ? err.status : 500;
    res.status(status).json({ error: status === 413 ? 'That is too big.' : status === 500 ? 'Server error.' : 'Bad request.' });
  });
  return app;
}
