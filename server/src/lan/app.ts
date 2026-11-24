import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import type { LanDevice, LanMe, LanPairResponse, LanPush } from '@shephrd/shared';
import type { LanDevices } from './devices.ts';
import { RateLimiter, type Pairing } from './pairing.ts';

/**
 * The LAN listener's app: the phone's only way in. It does not use `http/guard.ts` (that guard stays exactly as it is
 * on the localhost listener); it replaces it with stricter rules, in this order:
 *
 * 1. `Host` must be the LAN address the listener is bound to (no DNS rebinding), and any `Origin` is refused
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
 * attach images to that chat (`/uploads`: an image file into the data dir, nothing else), open a Workspace on an existing repo under home (list the reopenable ones, open one; workspaces/open.ts checks the
 * path), read one Workspace's "Needs you" feed (the Mac's card; scoped to that Workspace's id, 404 for an unknown one),
 * list and view HTML artifacts (read-only) and run one of an artifact's quick actions (by index), and read the projects' standups (the Overview page; read-only, each
 * Workspace's card built from its own facts).
 * view the QA media on cards and in chat (`/api/media`, read-only: image and video files under the data dir or a
 * `/tmp/claude-*` scratch dir, and images under the Session worktree and screenshot roots), and decide on a delivered plan/ops/answer card (`/attention/outcome`: what a reply in chat would do, but exact).
 * Register this device's APNs token and mute its pushes (`/lan/push`: answered here, about the calling device only).
 * Read and message a Session's own Lead agent (its chat, opened from the todo list), and read a closed one's transcript.
 * Answer a Session's hook-captured prompt (`/prompts/:id/answer`: AskUserQuestion or a permission, by id, while it waits).
 * Squash-merge a card's PR after an explicit confirm on the phone (`/attention/merge`: that card's PR only, gated like
 * the Mac's). Nothing else here merges, and nothing discards or spawns: the feed's Dismiss, and answering a
 * screen-parsed prompt, stay on the Mac. (An approved plan or a finished ops task then closes the way any delivered
 * Session does: reversibly, never with unsaved work.)
 */
export const LAN_ALLOWLIST: readonly AllowedRoute[] = [
  route('GET', '/api/state'),
  route('GET', '/api/events'),
  route('GET', '/api/workspaces/:id/agent'),
  route('POST', '/api/workspaces/:id/agent/messages'),
  // An image for the next message: raw bytes, png/jpeg/heic/webp only, 15 MB, rate-limited, stored under the data dir
  // with its metadata removed (uploads/uploads.ts). It writes one new file there and nothing else.
  route('POST', '/api/workspaces/:id/uploads'),
  route('GET', '/api/orchestrators/:id/plan'),
  // A Session's own chat (tapping a todo): its Lead's transcript and a message to it, scoped to a Session/Project tab's
  // Lead pane (session-chat.ts): no raw pane id, Worker, close or keys. A closed Session's transcript is read-only;
  // reopening one stays a request to the Workspace agent.
  route('GET', '/api/sessions/:id/chat'),
  route('POST', '/api/sessions/:id/messages'),
  route('GET', '/api/closed-sessions/:id/content'),
  route('GET', '/api/workspaces/:id/logo'),
  // HTML artifacts: the list and the pages (served under ARTIFACT_CSP; the phone's viewer adds the token natively).
  route('GET', '/api/artifacts'),
  route('GET', '/api/artifacts/:id'),
  subtree('GET', '/api/artifacts/:id'),
  // An artifact's quick actions: read them, and run one by index. The body is `{index, version}`, never text: the
  // server sends the action's own prompt to the artifact's owner, so the phone can only replay what the artifact offers.
  route('GET', '/api/artifact-actions/:id'),
  route('POST', '/api/artifact-actions/:id'),
  route('GET', '/api/lan/me'),
  route('GET', '/api/workspaces/known'),
  route('POST', '/api/workspaces'),
  route('GET', '/api/workspaces/:id/attention'),
  // A delivered plan/ops/answer card's decision (approve / request changes, done / retry, got it): recorded on its
  // request and passed to its Session, as a message would be. Nothing merges, discards or force-closes.
  route('POST', '/api/attention/outcome'),
  // Answer a Session's AskUserQuestion or permission prompt that its hook is holding open (prompts/pending.ts): by id,
  // only while that prompt is still waiting, as option numbers or text. It sends no keys and can't reach any other pane.
  route('POST', '/api/prompts/:id/answer'),
  // A Needs-you card's Merge, after the phone's explicit confirm tap: the same route the Mac's card uses (no second
  // merge path). It merges only the card's own PR (`url` must match it), in the Workspace's repo, and only when it is
  // open, not a draft, without conflicts and not failing checks (merge-gate.ts). Dismiss, close and discard stay on the Mac.
  route('POST', '/api/attention/merge'),
  route('GET', '/api/standups'),
  // QA media on cards and inline in chat (read-only): only image/video files under the data dir or /tmp/claude-*, and images
  // under the Session worktree and screenshot roots (media.ts).
  route('GET', '/api/media'),
  // The calling device's push notifications: its APNs token and mute switch. Handled in this app, never by the API router.
  route('POST', '/api/lan/push'),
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
  /** An APNs key is configured on the Mac (notify/apns.ts). */
  pushConfigured?: () => boolean;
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
    if (!host || hostname(req.headers.host) !== host) return void res.status(403).json({ error: 'wrong host' });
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
    const body: LanMe = { deviceId: d.id, name: d.name, expiresAt: d.expiresAt, push: pushOf(d.id) };
    res.json(body);
  });

  const pushOf = (id: string): LanPush => ({ ...devices.push(id), configured: opts.pushConfigured?.() ?? false });

  // Only the calling device's own row changes. An APNs token is hex (32 bytes today; Apple says it may grow).
  app.post('/api/lan/push', express.json({ limit: '2kb' }), (req, res) => {
    const d = res.locals.device as LanDevice;
    const b = (req.body ?? {}) as Record<string, unknown>;
    const token = b.token;
    if (token !== undefined && token !== null && !(typeof token === 'string' && /^[0-9a-fA-F]{64,200}$/.test(token))) {
      return void res.status(400).json({ error: 'token must be the APNs device token in hex' });
    }
    if (b.environment !== undefined && b.environment !== 'sandbox' && b.environment !== 'production') {
      return void res.status(400).json({ error: 'environment must be sandbox or production' });
    }
    if (b.muted !== undefined && typeof b.muted !== 'boolean') return void res.status(400).json({ error: 'muted must be true or false' });
    devices.setPush(d.id, {
      token: token === undefined ? undefined : token === null ? null : (token as string).toLowerCase(),
      environment: b.environment as 'sandbox' | 'production' | undefined,
      muted: b.muted as boolean | undefined,
    });
    res.json(pushOf(d.id));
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
