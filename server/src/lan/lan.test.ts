import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import express, { type Request, type Response } from 'express';
import { localOnly } from '../http/guard.ts';
import { createLanApp, isAllowed, LAN_ALLOWLIST } from './app.ts';
import { LanDevices } from './devices.ts';
import { detectLanHost } from './listener.ts';
import { normalizeCode, Pairing, PAIRING_MAX_FAILURES, PAIRING_TTL_MS } from './pairing.ts';

// ---- helpers --------------------------------------------------------------------------------------------------

type Reply = { status: number; body: any; headers: http.IncomingHttpHeaders };

function request(
  port: number,
  method: string,
  path: string,
  opts: { host?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const data = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          host: opts.host ?? `127.0.0.1:${port}`,
          ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}),
          ...opts.headers,
        },
      },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          let body: any = text;
          try {
            body = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode!, body, headers: res.headers });
        });
      },
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function listen(app: express.Express): Promise<http.Server> {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

/** A stand-in for the real API router: records what reached it. `/events` stays open like the real SSE route. */
function stubApi(hits: string[]) {
  const r = express.Router();
  r.get('/events', (req: Request, res: Response) => {
    hits.push(`GET ${req.originalUrl}`);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"type":"state"}\n\n');
  });
  r.use((req: Request, res: Response) => {
    hits.push(`${req.method} ${req.originalUrl}`);
    res.json({ ok: true });
  });
  return r;
}

/** Every route of the real API router (server/src/http, workspace-agent, playbook) that must NOT be on the LAN. */
const FORBIDDEN: [string, string][] = [
  ['POST', '/api/orchestrators/t1/close'],
  ['POST', '/api/orchestrators/t1/message'],
  ['POST', '/api/agents/p1/prompt'],
  ['POST', '/api/agents/p1/prompt/answer'],
  ['POST', '/api/agents/p1/keys'],
  ['POST', '/api/hooks/claude/prompt'],
  ['POST', '/api/hooks/claude/prompt/x/poll'],
  ['POST', '/api/hooks/claude/prompt/x/close'],
  ['GET', '/api/agents/p1/screen'],
  ['GET', '/api/agents/p1/content'],
  ['POST', '/api/workspaces/w1/tabs'],
  ['POST', '/api/workspaces/w1/workspace-agent'],
  ['POST', '/api/workspaces/w1/agent/approval'],
  ['POST', '/api/workspaces/w1/agent/interrupt'],
  ['POST', '/api/sessions/t1/close'],
  ['POST', '/api/closed-sessions/c1/reopen'],
  // A Session's chat is reachable only through /sessions/:id/{chat,messages}: never its close, a raw pane or a Worker.
  ['GET', '/api/sessions/t1/close-preview'],
  ['GET', '/api/sessions/t1/chat/x'],
  ['POST', '/api/sessions/t1/chat'],
  ['GET', '/api/sessions/t1/messages'],
  ['POST', '/api/Sessions/t1/messages'],
  ['POST', '/api/closed-sessions/c1/content'],
  ['GET', '/api/closed-sessions/c1/content/x'],
  ['POST', '/api/pa/messages'],
  ['PUT', '/api/playbook'],
  ['POST', '/api/mcp/message'],
  ['GET', '/api/audit'],
  ['GET', '/api/recall?q=x'],
  // Management routes are localhost-only.
  ['GET', '/api/lan'],
  ['PUT', '/api/lan'],
  ['POST', '/api/lan/pairing'],
  ['POST', '/api/lan/devices/abc/revoke'],
  // Express matches routes case-insensitively and with a trailing slash; the allowlist must not.
  ['GET', '/api/STATE'],
  ['POST', '/api/Workspaces/w1/agent/messages'],
  ['POST', '/api/workspaces/w1/agent/messages/../../../pa/messages'],
  ['GET', '/'],
  ['GET', '/api'],
  // Opening a Workspace is allowed; nothing else on /workspaces is (refresh, a known repo's id, other methods).
  ['POST', '/api/workspaces/refresh'],
  ['POST', '/api/workspaces/known'],
  ['DELETE', '/api/workspaces'],
  ['GET', '/api/workspaces'],
  ['GET', '/api/workspaces/known/x'],
  // `GET /api/workspaces/:id/logo` is allowlisted (the phone's project icons); its refetch is not.
  ['POST', '/api/workspaces/w1/logo/refetch'],
  // "Needs you" is read-only on the LAN: its writes (dismiss, merge) stay on the Mac, and only one Workspace at a time.
  ['POST', '/api/attention/dismiss'],
  ['POST', '/api/workspaces/w1/attention'],
  ['GET', '/api/workspaces/w1/attention/x'],
  ['GET', '/api/workspaces/attention'],
  ['GET', '/api/Workspaces/w1/Attention'],
  // Push registration is one POST about the calling device; nothing else under it.
  ['GET', '/api/lan/push'],
  ['POST', '/api/lan/push/other'],
  ['POST', '/api/lan/devices'],
  // Standups are read-only on the LAN, and only the one list route.
  ['POST', '/api/standups'],
  ['GET', '/api/standups/agent:w1'],
  ['GET', '/api/Standups'],
  ['GET', '/api/workspaces/w1/standups'],
  // Uploads: only POST, only one Workspace's collection; never reading or listing them back through this route.
  ['GET', '/api/workspaces/w1/uploads'],
  ['POST', '/api/workspaces/w1/uploads/x'],
  ['DELETE', '/api/workspaces/w1/uploads'],
  ['POST', '/api/Workspaces/w1/Uploads'],
  ['POST', '/api/workspaces/uploads'],
];

const ALLOWED: [string, string][] = [
  ['GET', '/api/state'],
  ['GET', '/api/workspaces/w1/agent'],
  ['POST', '/api/workspaces/w1/agent/messages'],
  ['POST', '/api/workspaces/w1/uploads'],
  ['GET', '/api/orchestrators/t1/plan'],
  ['GET', '/api/sessions/t1/chat'],
  ['POST', '/api/sessions/t1/messages'],
  ['GET', '/api/closed-sessions/c1/content'],
  ['GET', '/api/lan/me'],
  ['GET', '/api/workspaces/known'],
  ['POST', '/api/workspaces'],
  ['GET', '/api/workspaces/w1/attention'],
  ['POST', '/api/attention/merge'],
  ['GET', '/api/standups'],
  ['GET', '/api/standups?workspaceId=w1'],
];

// ---- the LAN listener's app ---------------------------------------------------------------------------------

describe('LAN listener', () => {
  let clock = 1_000_000;
  const now = () => clock;
  const db = new DatabaseSync(':memory:');
  const devices = new LanDevices(db, { now, ttlMs: 60 * 60_000 });
  const pairing = new Pairing({ now });
  const hits: string[] = [];
  const lan = createLanApp({ api: stubApi(hits), devices, pairing, host: () => '127.0.0.1', now });
  let server: http.Server;
  let port: number;
  let token: string;
  let deviceId: string;

  before(async () => {
    server = await listen(lan.app);
    port = (server.address() as AddressInfo).port;
  });
  after(() => {
    server.closeAllConnections();
    server.close();
  });

  const auth = (t: string) => ({ headers: { authorization: `Bearer ${t}` } });
  const pair = (code: string, deviceName = 'Test iPhone') => request(port, 'POST', '/lan/pair', { body: { code, deviceName } });

  it('answers 401 on every route without a token, GETs included, and never reaches the API', async () => {
    for (const [method, path] of [...ALLOWED, ['GET', '/api/events'] as [string, string], ...FORBIDDEN]) {
      const r = await request(port, method, path, method === 'GET' ? {} : { body: { text: 'hi' } });
      assert.equal(r.status, 401, `${method} ${path}`);
      assert.equal(r.headers['www-authenticate'], 'Bearer');
    }
    for (const bad of ['nope', 'Bearer', 'Bearer x.y', 'Bearer 0123456789abcdef.wrong', 'Basic dXNlcjpwYXNz']) {
      const r = await request(port, 'GET', '/api/state', { headers: { authorization: bad } });
      assert.equal(r.status, 401, bad);
    }
    assert.deepEqual(hits, []);
  });

  it('refuses a wrong Host, any Origin and preflights before anything else', async () => {
    assert.equal((await request(port, 'GET', '/api/state', { host: 'evil.example:4849' })).status, 403);
    assert.equal((await request(port, 'POST', '/lan/pair', { host: 'localhost', body: { code: 'x' } })).status, 403);
    assert.equal((await request(port, 'GET', '/api/state', { headers: { origin: 'http://127.0.0.1' } })).status, 403);
    assert.equal((await request(port, 'OPTIONS', '/api/state')).status, 403);
  });

  it('trades the pairing code for a token once, and only the right code', async () => {
    assert.equal((await pair('AAAAAAAAAA')).status, 401, 'no pairing open');
    const { code } = pairing.start();
    assert.equal((await pair('0000000000')).status, 401, 'wrong code');
    // Typed with a dash and lower case: still the same code.
    const typed = `${code.slice(0, 5)}-${code.slice(5)}`.toLowerCase();
    const ok = await pair(typed, '  Utkarsh\u0007 iPhone  ');
    assert.equal(ok.status, 200);
    assert.match(ok.body.token, /^[0-9a-f]{16}\.[A-Za-z0-9_-]{43}$/);
    assert.equal(ok.body.expiresAt, clock + 60 * 60_000);
    token = ok.body.token;
    deviceId = ok.body.deviceId;
    assert.equal(devices.get(deviceId)!.name, 'Utkarsh iPhone');
    assert.equal((await pair(code)).status, 401, 'single use');
  });

  it('stores only a hash of the token', () => {
    const row = db.prepare('SELECT * FROM lan_devices WHERE id = ?').get(deviceId) as Record<string, unknown>;
    const secret = token.split('.')[1]!;
    assert.ok(!JSON.stringify(row).includes(secret));
    assert.match(String(row.token_hash), /^[0-9a-f]{64}$/);
  });

  it('lets a paired device reach only the allowlisted routes', async () => {
    hits.length = 0;
    for (const [method, path] of ALLOWED) {
      const r = await request(port, method, path, { ...auth(token), ...(method === 'POST' ? { body: { text: 'hi' } } : {}) });
      assert.equal(r.status, 200, `${method} ${path}`);
    }
    assert.deepEqual(hits, ['GET /api/state', 'GET /api/workspaces/w1/agent', 'POST /api/workspaces/w1/agent/messages', 'POST /api/workspaces/w1/uploads', 'GET /api/orchestrators/t1/plan', 'GET /api/sessions/t1/chat', 'POST /api/sessions/t1/messages', 'GET /api/closed-sessions/c1/content', 'GET /api/workspaces/known', 'POST /api/workspaces', 'GET /api/workspaces/w1/attention', 'POST /api/attention/merge', 'GET /api/standups', 'GET /api/standups?workspaceId=w1']);
    const me = await request(port, 'GET', '/api/lan/me', auth(token));
    assert.deepEqual(me.body, {
      deviceId,
      name: 'Utkarsh iPhone',
      expiresAt: clock + 60 * 60_000,
      push: { registered: false, muted: false, configured: false },
    });

    hits.length = 0;
    for (const [method, path] of FORBIDDEN) {
      const r = await request(port, method, path, { ...auth(token), ...(method === 'GET' ? {} : { body: {} }) });
      assert.ok(r.status === 404 || r.status === 403, `${method} ${path} → ${r.status}`);
    }
    assert.deepEqual(hits, [], 'no forbidden route reached the API');
  });

  it('push: the calling device registers its APNs token and mutes itself, and only itself', async () => {
    hits.length = 0;
    const hex = 'ab'.repeat(32);
    const set = (body: unknown, t = token) => request(port, 'POST', '/api/lan/push', { ...auth(t), body });
    let r = await set({ token: hex.toUpperCase(), environment: 'sandbox' });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { registered: true, muted: false, configured: false });
    assert.deepEqual(devices.pushTargets(), [{ deviceId, token: hex, environment: 'sandbox' }]);
    r = await set({ muted: true });
    assert.deepEqual(r.body, { registered: true, muted: true, configured: false });
    assert.deepEqual(devices.pushTargets(), [], 'muted');
    assert.equal((await request(port, 'GET', '/api/lan/me', auth(token))).body.push.muted, true);
    r = await set({ muted: false, token: null });
    assert.deepEqual(r.body, { registered: false, muted: false, configured: false });
    for (const bad of [{ token: 'not hex' }, { token: 'ab' }, { token: 42 }, { environment: 'prod' }, { muted: 'yes' }]) {
      assert.equal((await set(bad)).status, 400, JSON.stringify(bad));
    }
    assert.equal((await set({ token: hex }, 'nope')).status, 401);
    assert.deepEqual(hits, [], 'answered by the LAN app, never the API router');
  });

  it('allowlist entries are exact', () => {
    assert.ok(isAllowed('GET', '/api/state'));
    assert.ok(!isAllowed('POST', '/api/state'));
    assert.ok(!isAllowed('GET', '/api/workspaces/a/b/agent'));
    assert.ok(!isAllowed('GET', '/api/statex'));
    assert.deepEqual(
      LAN_ALLOWLIST.filter((r) => r.method === 'POST').map((r) => r.path),
      ['/api/workspaces/:id/agent/messages', '/api/workspaces/:id/uploads', '/api/sessions/:id/messages', '/api/artifact-actions/:id', '/api/workspaces', '/api/attention/outcome', '/api/prompts/:id/answer', '/api/attention/merge', '/api/lan/push'],
      "nine writes: a message to the Workspace agent or to a Session, an image for such a message, an artifact quick action (by index), opening a Workspace on an existing repo, a decision on a delivered outcome, an answer to a hook-held prompt, a card's confirmed Merge, and the calling device's own push settings",
    );
    assert.ok(isAllowed('GET', '/api/sessions/wA:t1/chat'), 'tab ids carry a colon');
    assert.ok(!isAllowed('POST', '/api/sessions/t1/close'), 'closing stays on the Mac');
    assert.ok(!isAllowed('POST', '/api/closed-sessions/c1/reopen'), 'reopening is asked of the Workspace agent');
    // A hook-held prompt's answer, by id: exact, never the screen-typing routes.
    assert.ok(isAllowed('POST', '/api/prompts/0b6e7c1a-1f2d-4c3b-9a8e-7d6c5b4a3f21/answer'));
    assert.ok(!isAllowed('POST', '/api/prompts/a/b/answer'));
    assert.ok(!isAllowed('POST', '/api/prompts/a/answer/x'));
    assert.ok(!isAllowed('POST', '/api/Prompts/a/answer'));
    assert.ok(!isAllowed('GET', '/api/prompts/a/answer'));
    assert.ok(!isAllowed('POST', '/api/hooks/claude/prompt'), 'the hook routes stay on localhost');
    assert.ok(!isAllowed('POST', '/api/hooks/claude/prompt/a/poll'));
    assert.ok(isAllowed('POST', '/api/attention/outcome'));
    assert.ok(!isAllowed('POST', '/api/attention/dismiss'), 'Dismiss stays on the Mac');
    assert.ok(isAllowed('POST', '/api/workspaces'));
    assert.ok(!isAllowed('POST', '/api/workspaces/w1'));
    assert.ok(!isAllowed('POST', '/api/Workspaces'));
    assert.ok(isAllowed('GET', '/api/workspaces/w1/attention'));
    assert.ok(isAllowed('POST', '/api/attention/merge'), "a card's Merge, after the phone's confirm");
    assert.ok(!isAllowed('POST', '/api/attention/merge/x'));
    assert.ok(!isAllowed('POST', '/api/Attention/merge'));
    assert.ok(!isAllowed('GET', '/api/attention/merge'));
    assert.ok(!isAllowed('POST', '/api/sessions/t1/close'), 'closing stays on the Mac');
    assert.ok(!isAllowed('GET', '/api/workspaces/w1/w2/attention'));
    assert.ok(isAllowed('GET', '/api/standups'), 'the Overview page reads the standups');
    assert.ok(!isAllowed('POST', '/api/standups'));
    assert.ok(!isAllowed('GET', '/api/standups/x'));
    assert.ok(isAllowed('POST', '/api/workspaces/w1/uploads'));
    assert.ok(!isAllowed('GET', '/api/workspaces/w1/uploads'), 'uploads are write-only here; they are read through /api/media');
    assert.ok(!isAllowed('POST', '/api/workspaces/w1/uploads/x'));
  });

  it('artifacts: the list and pages need a token, and only plain paths under an artifact get through', async () => {
    const ok: string[] = [
      '/api/artifacts?workspace=w1',
      '/api/artifacts/art-0123456789ab',
      '/api/artifacts/art-0123456789ab/',
      '/api/artifacts/art-0123456789ab/index.html',
      '/api/artifacts/art-0123456789ab/img/chart.png',
    ];
    for (const p of ok) {
      assert.equal((await request(port, 'GET', p)).status, 401, `${p} without a token`);
      hits.length = 0;
      const r = await request(port, 'GET', p, auth(token));
      assert.equal(r.status, 200, p);
      assert.deepEqual(hits, [`GET ${p}`]);
    }
    for (const p of ok.slice(1)) assert.ok(isAllowed('GET', p.split('?')[0]!), p);
    const refused = [
      '/api/artifacts/art-0123456789ab/../../state',
      '/api/artifacts/art-0123456789ab/a/../../../state',
      '/api/artifacts/art-0123456789ab/%2e%2e/%2e%2e/state',
      '/api/artifacts/art-0123456789ab/%2E%2E%2Fstate',
      '/api/artifacts/art-0123456789ab/a%2fb',
      '/api/artifacts/art-0123456789ab/..%5cstate',
      '/api/artifacts/art-0123456789ab/.env',
      '/api/artifacts/art-0123456789ab//x',
      '/api/Artifacts/art-0123456789ab/',
    ];
    hits.length = 0;
    for (const p of refused) {
      assert.ok(!isAllowed('GET', p), p);
      assert.equal((await request(port, 'GET', p, auth(token))).status, 404, p);
    }
    for (const m of ['POST']) assert.ok(!isAllowed(m, '/api/artifacts/art-0123456789ab/'), `${m} never`);
    assert.ok(!isAllowed('POST', '/api/mcp/artifacts'), 'publishing stays on the Mac');
    assert.ok(!isAllowed('GET', '/api/mcp/artifacts'));
    assert.deepEqual(hits, [], 'no refused path reached the API');
  });

  it('artifact quick actions: read and run one by id, nothing wider', () => {
    assert.ok(isAllowed('GET', '/api/artifact-actions/art-0123456789ab'));
    assert.ok(isAllowed('POST', '/api/artifact-actions/art-0123456789ab'));
    assert.ok(!isAllowed('POST', '/api/artifact-actions'));
    assert.ok(!isAllowed('POST', '/api/artifact-actions/art-0123456789ab/x'));
    assert.ok(!isAllowed('POST', '/api/Artifact-actions/art-0123456789ab'));
  });

  it('revoking a device turns its token away and ends its live stream', async () => {
    const ended = new Promise<number>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, path: '/api/events', headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${token}` } },
        (res) => {
          res.once('data', () => {
            devices.revoke(deviceId);
            lan.endDevice(deviceId);
          });
          res.on('end', () => resolve(res.statusCode!));
          res.resume();
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(await ended, 200);
    assert.ok(devices.get(deviceId)!.revokedAt);
    assert.equal((await request(port, 'GET', '/api/state', auth(token))).status, 401);
  });

  it('a token stops working when it expires', async () => {
    const { code } = pairing.start();
    const r = await pair(code);
    assert.equal(r.status, 200);
    assert.equal((await request(port, 'GET', '/api/state', auth(r.body.token))).status, 200);
    clock += 60 * 60_000;
    assert.equal((await request(port, 'GET', '/api/state', auth(r.body.token))).status, 401);
  });

  it('rate-limits pairing attempts per address', async () => {
    clock += 120_000; // a fresh window
    pairing.start();
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++) statuses.push((await pair('ZZZZZZZZZZ')).status);
    assert.deepEqual(statuses, [401, 401, 401, 401, 401, 429, 429]);
  });
});

// ---- pairing codes and tokens --------------------------------------------------------------------------------

describe('pairing codes', () => {
  it('expire after 5 minutes', () => {
    let t = 0;
    const p = new Pairing({ now: () => t });
    const { code } = p.start();
    t += PAIRING_TTL_MS;
    assert.equal(p.current(), null);
    assert.equal(p.redeem(code), false);
  });

  it('burn after too many wrong guesses', () => {
    const p = new Pairing();
    const { code } = p.start();
    for (let i = 0; i < PAIRING_MAX_FAILURES; i++) assert.equal(p.redeem('0000000000'), false);
    assert.equal(p.redeem(code), false);
  });

  it('a new code replaces the old one', () => {
    const p = new Pairing();
    const first = p.start().code;
    const second = p.start().code;
    assert.equal(p.redeem(first), first === second);
  });

  it('read the way Crockford base32 is typed', () => {
    assert.equal(normalizeCode('abcde-fghjk'), 'ABCDEFGHJK');
    assert.equal(normalizeCode(' o1Il 0 '), '01110');
  });
});

describe('device tokens', () => {
  it('issue, verify, revoke, expire', () => {
    let t = 0;
    const d = new LanDevices(new DatabaseSync(':memory:'), { now: () => t, ttlMs: 1000 });
    const { device, token } = d.issue('Phone');
    assert.equal(d.verify(token)?.id, device.id);
    assert.equal(d.verify(token + 'x'), null);
    assert.equal(d.verify(`${device.id}.`), null);
    t = 999;
    assert.ok(d.verify(token));
    t = 1000;
    assert.equal(d.verify(token), null, 'expired');
    t = 0;
    d.revoke(device.id);
    assert.equal(d.verify(token), null, 'revoked');
    assert.equal(d.list().length, 1);
  });
});

describe('LAN bind address', () => {
  const ifaces = {
    lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    utun3: [{ address: '100.64.1.2', family: 'IPv4', internal: false }],
    en1: [{ address: '10.0.0.5', family: 'IPv4', internal: false }],
    en0: [
      { address: 'fe80::1', family: 'IPv6', internal: false },
      { address: '192.168.1.194', family: 'IPv4', internal: false },
    ],
  } as unknown as NodeJS.Dict<import('node:os').NetworkInterfaceInfo[]>;

  it('picks en0 private IPv4, never a wildcard or loopback', () => {
    assert.equal(detectLanHost({}, ifaces), '192.168.1.194');
    assert.equal(detectLanHost({ SHEPHRD_LAN_HOST: '10.0.0.5' }, ifaces), '10.0.0.5');
    for (const bad of ['0.0.0.0', '127.0.0.1', '::', '8.8.8.8']) assert.equal(detectLanHost({ SHEPHRD_LAN_HOST: bad }, ifaces), null, bad);
    assert.equal(detectLanHost({}, { lo0: ifaces.lo0 }), null);
  });
});

// ---- the localhost listener is unchanged ---------------------------------------------------------------------

describe('localhost listener guard (unchanged)', () => {
  const hits: string[] = [];
  const app = express();
  app.use(localOnly);
  app.use('/api', stubApi(hits));
  let server: http.Server;
  let port: number;
  before(async () => {
    server = await listen(app);
    port = (server.address() as AddressInfo).port;
  });
  after(() => {
    server.closeAllConnections();
    server.close();
  });

  it('answers loopback hosts; writes need X-Shephrd: 1', async () => {
    assert.equal((await request(port, 'GET', '/api/state')).status, 200);
    assert.equal((await request(port, 'GET', '/api/state', { host: `localhost:${port}` })).status, 200);
    assert.equal((await request(port, 'POST', '/api/pa/messages', { body: {} })).status, 403);
    assert.equal((await request(port, 'POST', '/api/pa/messages', { body: {}, headers: { 'x-shephrd': '1' } })).status, 200);
  });

  it('refuses a LAN Host, a foreign Origin, and a bearer token is no substitute for the header', async () => {
    assert.equal((await request(port, 'GET', '/api/state', { host: '192.168.1.194:4848' })).status, 403);
    assert.equal((await request(port, 'GET', '/api/state', { headers: { origin: 'http://evil.example' } })).status, 403);
    const r = await request(port, 'POST', '/api/workspaces/w1/agent/messages', { body: {}, headers: { authorization: 'Bearer x.y' } });
    assert.equal(r.status, 403);
  });
});
