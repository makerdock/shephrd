import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import type { LanDevice, LanMe, LanPairResponse } from '@shephrd/shared';
import type { LanDevices } from './devices.ts';
import { RateLimiter, type Pairing } from './pairing.ts';

/**
 * The LAN listener's app: the phone's only way in. It does not use `http/guard.ts` (that guard stays exactly as it is
 * on the localhost listener); it replaces it with stricter rules, in this order:
 *
 * 1. `Host` must be the LAN address the listener is bound to, or one of the `hostnames` the user listed
 *    (`SHEPHRD_REMOTE_HOSTNAMES`, e.g. a MagicDNS name) (no DNS rebinding), and any `Origin` is refused
 *    (the phone app sends none; a web page always does). Preflights are never answered.
 * 2. `POST /lan/pair` is the one route without a token: it trades the Mac's pairing code for a device token,
 *    rate-limited per address and overall.
 * 3. Everything else, GETs included, needs `Authorization: Bearer <token>` (401 otherwise, before any routing,
 *    so an unpaired caller can't even learn which routes exist).
 * 4. Then only `LAN_ALLOWLIST` reaches the API router (the same router instance as the localhost listener, so no
 *    state is duplicated); anything else is 404.
 */

export type AllowedRoute = { method: 'GET' | 'POST'; path: string; pattern: RegExp };

const seg = '[^/]+';
const route = (method: 'GET' | 'POST', path: string): AllowedRoute => ({
  method,
  path,
  // Case-sensitive and exact (an optional trailing slash at most): Express routes case-insensitively, so a looser
  // match here could let `/api/PA/messages` through to a route that isn't listed.
  pattern: new RegExp(`^${path.replace(/:[a-zA-Z]+/g, seg)}/?$`),
});

/**
 * A route and every file under it (`/api/artifacts/:id/*`): one or more plain segments, never `.`/`..`, a dotfile, or an
 * encoded `.`, `/` or `\\` that could be decoded into one. The route still resolves the file inside the artifact's folder.
 */
const subtree = (method: 'GET', path: string): AllowedRoute => ({
  method,
  path: `${path}/*`,
  pattern: new RegExp(`^${path.replace(/:[a-zA-Z]+/g, seg)}(?:/(?!\\.)(?:(?!%2[eEfF]|%5[cC])[^/\\\\])+)+/?$`),
});

/**
 * The routes a paired phone can use: read Workspaces, Sessions and plans, read and write the Workspace agent chat, and
 * open a Workspace on an existing repo under home (list the reopenable ones, open one; workspaces/open.ts checks the
 * path), read one Workspace's "Needs you" feed (the Mac's card; scoped to that Workspace's id, 404 for an unknown one),
 * list and view HTML artifacts (read-only), and read the agents' standups (the Overview page; read-only, each
 * Workspace's cards built from its own facts).
 * view the QA media on cards and in chat (`/api/media`, read-only: image and video files under the data dir or a
 * `/tmp/claude-*` scratch dir), and decide on a delivered plan/ops/answer card (`/attention/outcome`: what a reply in chat would do, but exact).
 * Nothing here merges, discards or spawns: the feed's Merge, Dismiss and Answer stay on the Mac. (An approved plan or a
 * finished ops task then closes the way any delivered Session does: reversibly, never with unsaved work.)
 */
export const LAN_ALLOWLIST: readonly AllowedRoute[] = [
  route('GET', '/api/state'),
  route('GET', '/api/events'),
  route('GET', '/api/workspaces/:id/agent'),
  route('POST', '/api/workspaces/:id/agent/messages'),
  route('GET', '/api/orchestrators/:id/plan'),
  route('GET', '/api/workspaces/:id/logo'),
  // HTML artifacts: the list and the pages (served under ARTIFACT_CSP; the phone's viewer adds the token natively).
  route('GET', '/api/artifacts'),
  route('GET', '/api/artifacts/:id'),
  subtree('GET', '/api/artifacts/:id'),
  route('GET', '/api/lan/me'),
  route('GET', '/api/workspaces/known'),
  route('POST', '/api/workspaces'),
  route('GET', '/api/workspaces/:id/attention'),
  // A delivered plan/ops/answer card's decision (approve / request changes, done / retry, got it): recorded on its
  // request and passed to its Session, as a message would be. Nothing merges, discards or force-closes.
  route('POST', '/api/attention/outcome'),
  route('GET', '/api/standups'),
  // QA media on cards and inline in chat (read-only): only image/video files under the data dir or /tmp/claude-* (media.ts).
  route('GET', '/api/media'),
];

export function isAllowed(method: string, path: string): boolean {
  return LAN_ALLOWLIST.some((r) => r.method === method && r.pattern.test(path));
}

function hostname(hostHeader: string | undefined): string {
  if (!hostHeader) return '';
  return hostHeader.startsWith('[') ? hostHeader.slice(0, hostHeader.indexOf(']') + 1) : hostHeader.split(':')[0]!;
}

export type LanApp = {
  app: express.Express;
  /** Ends every open response (the SSE stream) of a revoked device. */
  endDevice(id: string): void;
};

export function createLanApp(opts: {
  /** The API router, mounted at `/api` behind the allowlist. */
  api: RequestHandler;
  devices: LanDevices;
  pairing: Pairing;
  /** The hostname the phone must use (the bound LAN IP). */
  host: () => string | null;
  /** Extra DNS names that also pass the Host check (lowercase; compared case-insensitively). Only while `host` is set. */
  hostnames?: () => readonly string[];
  now?: () => number;
}): LanApp {
  const { devices, pairing } = opts;
  const now = opts.now ?? Date.now;
  const perAddress = new RateLimiter(5, 60_000, now);
  const overall = new RateLimiter(20, 60_000, now);
  const open = new Map<string, Set<Response>>();

  const app = express();
  app.disable('x-powered-by');
  app.set('etag', false);

  app.use((req: Request, res: Response, next: NextFunction) => {
    const host = opts.host();
    const name = hostname(req.headers.host);
    // The IP exactly; a listed DNS name case-insensitively (a trailing dot is the same name).
    const listed = () => (opts.hostnames?.() ?? []).includes(name.toLowerCase().replace(/\.$/, ''));
    if (!host || (name !== host && !listed())) return void res.status(403).json({ error: 'wrong host' });
    if (req.headers.origin) return void res.status(403).json({ error: 'cross-origin request refused' });
    if (req.method === 'OPTIONS') return void res.status(403).end();
    next();
  });

  app.post('/lan/pair', express.json({ limit: '2kb' }), (req, res) => {
    const addr = req.socket.remoteAddress ?? '?';
    if (!perAddress.hit(addr) || !overall.hit('*')) {
      res.setHeader('Retry-After', '60');
      return void res.status(429).json({ error: 'too many pairing attempts; wait a minute' });
    }
    const code = typeof req.body?.code === 'string' ? req.body.code : '';
    const deviceName = typeof req.body?.deviceName === 'string' ? req.body.deviceName : '';
    if (!code || !pairing.redeem(code)) return void res.status(401).json({ error: 'wrong or expired pairing code' });
    const { device, token } = devices.issue(deviceName);
    const body: LanPairResponse = { token, deviceId: device.id, expiresAt: device.expiresAt };
    res.json(body);
  });

  app.use((req: Request, res: Response, next: NextFunction) => {
    const auth = req.headers.authorization ?? '';
    const m = /^Bearer (\S+)$/.exec(auth);
    const device = m ? devices.verify(m[1]!) : null;
    if (!device) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      return void res.status(401).json({ error: 'pair this device first (Shephrd → Settings → Phone)' });
    }
    res.locals.device = device;
    let set = open.get(device.id);
    if (!set) open.set(device.id, (set = new Set()));
    set.add(res);
    res.on('close', () => set!.delete(res));
    next();
  });

  app.use((req: Request, res: Response, next: NextFunction) => {
    if (!isAllowed(req.method, req.path)) return void res.status(404).json({ error: 'not available over Wi-Fi' });
    next();
  });

  app.get('/api/lan/me', (_req, res) => {
    const d = res.locals.device as LanDevice;
    const body: LanMe = { deviceId: d.id, name: d.name, expiresAt: d.expiresAt };
    res.json(body);
  });

  app.use('/api', opts.api);

  return {
    app,
    endDevice(id: string) {
      for (const res of open.get(id) ?? []) res.end();
      open.delete(id);
    },
  };
}
