import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import express, { type Request, type Response } from 'express';
import { localOnly } from '../http/guard.ts';
import type { LanScope, ServerInfo } from '@shephrd/shared';
import { createLanApp, isAllowed, isDeniedForFull, LAN_ALLOWLIST } from './app.ts';
import { IDLE_TTL_MS, LanDevices, SLIDE_MIN_MS, SWEEP_AFTER_MS } from './devices.ts';
import { detectBindHost, detectLanHost, linkHost, remoteHostnames, type LanListener } from './listener.ts';
import { normalizeCode, Pairing, PAIRING_MAX_FAILURES, PAIRING_TTL_MS } from './pairing.ts';
import { lanRouter } from './routes.ts';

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
  // Stopping the Workspace agent is exactly POST …/agent/interrupt; its neighbours are not.
  ['GET', '/api/workspaces/w1/agent/interrupt'],
  ['POST', '/api/workspaces/w1/agent/interrupt/x'],
  ['POST', '/api/workspaces/w1/agent/Interrupt'],
  ['POST', '/api/workspaces/w1/w2/agent/interrupt'],
  ['POST', '/api/workspaces/w1/agent'],
  ['POST', '/api/workspaces/w1/agent/tools/call'],
  ['GET', '/api/workspaces/w1/agent/tools'],
  ['POST', '/api/agents/p1/interrupt'],
  ['POST', '/api/sessions/t1/interrupt'],
  ['POST', '/api/terminals/t1/interrupt'],
  ['POST', '/api/sessions/t1/close'],
  ['POST', '/api/closed-sessions/c1/reopen'],
  ['GET', '/api/closed-sessions/c1'],
  ['GET', '/api/workspaces/w1/agent-sessions'],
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
  // The memory list and its Delete are the Mac's (full scope).
  ['GET', '/api/memory'],
  ['GET', '/api/memory?workspaceId=w1'],
  ['DELETE', '/api/memory/12'],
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
  // GitHub: browsing and cloning only. Nothing else under /github, and no encoded or extra segments.
  ['POST', '/api/github/owners'],
  ['DELETE', '/api/github/clone/c1'],
  ['GET', '/api/github/clone'],
  ['GET', '/api/github/owners/acme/repos/extra'],
  ['GET', '/api/GitHub/owners'],
  ['DELETE', '/api/workspaces'],
  ['GET', '/api/workspaces'],
  ['GET', '/api/workspaces/known/x'],
  // `GET /api/workspaces/:id/logo` is allowlisted (the phone's project icons); its refetch is not.
  ['POST', '/api/workspaces/w1/logo/refetch'],
  // "Needs you" on the LAN: its general Dismiss stays on the Mac, and only one Workspace at a time.
  ['POST', '/api/attention/dismiss'],
  ['POST', '/api/attention/pr-status'],
  ['GET', '/api/attention/x/pr-status'],
  ['GET', '/api/attention/pr-status/x'],
  ['GET', '/api/attention/fix'],
  ['POST', '/api/attention/fix/x'],
  ['POST', '/api/Attention/pr-dismiss'],
  ['POST', '/api/workspaces/w1/attention'],
  ['POST', '/api/attention/summary'],
  ['GET', '/api/attention/summary/x'],
  ['GET', '/api/workspaces/w1/attention/x'],
  ['GET', '/api/workspaces/attention'],
  ['POST', '/api/workspaces/w1/pull-requests'],
  ['GET', '/api/workspaces/w1/pull-requests/x'],
  ['POST', '/api/workspaces/w1/todos'],
  ['GET', '/api/workspaces/w1/todos/x'],
  ['GET', '/api/Workspaces/w1/Attention'],
  // Push registration is one POST about the calling device; nothing else under it.
  ['GET', '/api/lan/push'],
  ['POST', '/api/lan/push/other'],
  // Self-revoke is one DELETE on /lan/me; never an id, never the management route.
  ['DELETE', '/api/lan/me/other'],
  ['DELETE', '/api/lan/me/abc'],
  ['DELETE', '/api/lan/push'],
  ['POST', '/api/lan/me'],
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
  // Calls: start, read, a tool, end; nothing else under them, no list, exact case.
  ['GET', '/api/calls'],
  ['POST', '/api/calls/c1'],
  ['GET', '/api/calls/c1/tool'],
  ['POST', '/api/calls/c1/tool/x'],
  ['POST', '/api/calls/c1/end/x'],
  ['POST', '/api/calls/c1/c2/end'],
  ['DELETE', '/api/calls/c1'],
  ['POST', '/api/Calls'],
  ['POST', '/api/calls/c1/key'],
  ['GET', '/api/calls/c1/resume'],
  ['POST', '/api/calls/c1/resume/x'],
  // (A trailing slash is the same route for every entry here, as Express serves it: not a neighbour.)
  // The Supervisor: only GET /supervisor, POST /supervisor/messages and POST /supervisor/uploads. Every neighbour is 404.
  ['POST', '/api/supervisor/interrupt'],
  ['POST', '/api/supervisor/approval'],
  ['GET', '/api/supervisor/settings'],
  ['PUT', '/api/supervisor/settings'],
  ['GET', '/api/supervisor/harness'],
  ['PUT', '/api/supervisor/harness'],
  ['GET', '/api/supervisor/tools'],
  ['POST', '/api/supervisor/tools'],
  ['POST', '/api/supervisor/tools/call'],
  ['POST', '/api/supervisor/messages/x'],
  ['POST', '/api/supervisor/uploads/x'],
  ['GET', '/api/supervisorx'],
  ['GET', '/api/Supervisor'],
  ['POST', '/api/supervisor'],
  ['PUT', '/api/supervisor'],
  ['DELETE', '/api/supervisor'],
  ['GET', '/api/supervisor/messages'],
  ['GET', '/api/supervisor/uploads'],
  ['PUT', '/api/supervisor/messages'],
  ['GET', '/api/supervisor/messages/../settings'],
  // Prod watch's settings are the Mac's: the phone has no route to them.
  ['PUT', '/api/prodwatch/settings'],
  ['GET', '/api/prodwatch/settings'],
  // Connecting a data source (and its key) is the Mac's: the phone only answers the connect card.
  ['GET', '/api/workspaces/w1/datasources'],
  ['POST', '/api/workspaces/w1/datasources/rescan'],
  ['POST', '/api/datasources/ds_1/connect'],
  ['POST', '/api/datasources/ds_1/decline'],
  ['POST', '/api/datasources/ds_1/undecline'],
  ['POST', '/api/datasources/ds_1/disconnect'],
  // Anomaly actions are the Mac's (the phone answers the card, not these routes).
  ['POST', '/api/anomalies/an_1/mute'],
  ['POST', '/api/anomalies/an_1/dismiss'],
  ['POST', '/api/anomalies/an_1/start-work'],
  ['POST', '/api/anomalies/an_1/open-issue'],
  // Machines: read-only.
  ['POST', '/api/machines'],
  ['DELETE', '/api/machines'],
  ['GET', '/api/machines/x'],
  // Box and NoMac control: full scope only (a phone gets 404 on every one).
  ['POST', '/api/machines/boxes/b1/stop'],
  ['POST', '/api/machines/boxes/b1/resume'],
  ['DELETE', '/api/machines/boxes/b1'],
  ['POST', '/api/machines/nomac/stop'],
  ['PUT', '/api/machines/nomac/cap'],
];

const ALLOWED: [string, string][] = [
  ['GET', '/api/state'],
  ['GET', '/api/workspaces/w1/agent'],
  ['POST', '/api/workspaces/w1/agent/messages'],
  ['POST', '/api/workspaces/w1/agent/interrupt'],
  ['POST', '/api/workspaces/w1/uploads'],
  ['GET', '/api/supervisor'],
  ['GET', '/api/media?path=%2Fdata%2Fmedia%2Fab12.png'],
  ['POST', '/api/supervisor/messages'],
  ['POST', '/api/supervisor/uploads'],
  ['GET', '/api/orchestrators/t1/plan'],
  ['GET', '/api/sessions/t1/chat'],
  ['POST', '/api/sessions/t1/messages'],
  ['GET', '/api/closed-sessions/c1/content'],
  ['GET', '/api/lan/me'],
  ['GET', '/api/workspaces/known'],
  ['POST', '/api/workspaces'],
  ['GET', '/api/github/owners'],
  ['GET', '/api/github/owners/acme/repos?q=x&page=2'],
  ['POST', '/api/github/clone'],
  ['GET', '/api/github/clone/c1'],
  ['GET', '/api/workspaces/w1/attention'],
  ['GET', '/api/attention/summary'],
  ['GET', '/api/workspaces/w1/pull-requests'],
  ['GET', '/api/workspaces/w1/todos'],
  ['POST', '/api/attention/merge'],
  ['GET', '/api/attention/pr-status?id=pr%3Ahttps%3A%2F%2Fgithub.com%2Fo%2Fr%2Fpull%2F1'],
  ['POST', '/api/attention/fix'],
  ['POST', '/api/attention/pr-dismiss'],
  ['GET', '/api/standups'],
  ['GET', '/api/standups?workspaceId=w1'],
  ['GET', '/api/server'],
  ['POST', '/api/calls'],
  ['GET', '/api/calls/call_1a2b3c4d'],
  ['POST', '/api/calls/call_1a2b3c4d/tool'],
  ['POST', '/api/calls/call_1a2b3c4d/end'],
  ['POST', '/api/calls/call_1a2b3c4d/resume'],
  ['GET', '/api/machines'],
];

/** A stand-in `ServerInfo` for the pairing answer. */
const SERVER: ServerInfo = { id: '0f3c2a4e-1b7d-4e8a-9c6f-2d5b8a1e7c30', name: 'box', hostname: 'box', os: 'linux', version: '0.1.0', herdrVersion: '0.9.5' };

// ---- the LAN listener's app ---------------------------------------------------------------------------------

describe('LAN listener', () => {
  let clock = 1_000_000;
  const now = () => clock;
  const db = new DatabaseSync(':memory:');
  const devices = new LanDevices(db, { now, ttlMs: 60 * 60_000 });
  const pairing = new Pairing({ now });
  const hits: string[] = [];
  const lan = createLanApp({ api: stubApi(hits), devices, pairing, host: () => '127.0.0.1', server: () => SERVER, now });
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
    assert.deepEqual(ok.body.server, SERVER, 'the answer says which server this is');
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
    assert.deepEqual(hits, ['GET /api/state', 'GET /api/workspaces/w1/agent', 'POST /api/workspaces/w1/agent/messages', 'POST /api/workspaces/w1/agent/interrupt', 'POST /api/workspaces/w1/uploads', 'GET /api/supervisor', 'GET /api/media?path=%2Fdata%2Fmedia%2Fab12.png', 'POST /api/supervisor/messages', 'POST /api/supervisor/uploads', 'GET /api/orchestrators/t1/plan', 'GET /api/sessions/t1/chat', 'POST /api/sessions/t1/messages', 'GET /api/closed-sessions/c1/content', 'GET /api/workspaces/known', 'POST /api/workspaces', 'GET /api/github/owners', 'GET /api/github/owners/acme/repos?q=x&page=2', 'POST /api/github/clone', 'GET /api/github/clone/c1', 'GET /api/workspaces/w1/attention', 'GET /api/attention/summary', 'GET /api/workspaces/w1/pull-requests', 'GET /api/workspaces/w1/todos', 'POST /api/attention/merge', 'GET /api/attention/pr-status?id=pr%3Ahttps%3A%2F%2Fgithub.com%2Fo%2Fr%2Fpull%2F1', 'POST /api/attention/fix', 'POST /api/attention/pr-dismiss', 'GET /api/standups', 'GET /api/standups?workspaceId=w1', 'GET /api/server', 'POST /api/calls', 'GET /api/calls/call_1a2b3c4d', 'POST /api/calls/call_1a2b3c4d/tool', 'POST /api/calls/call_1a2b3c4d/end', 'POST /api/calls/call_1a2b3c4d/resume', 'GET /api/machines']);
    const me = await request(port, 'GET', '/api/lan/me', auth(token));
    assert.deepEqual(me.body, {
      deviceId,
      name: 'Utkarsh iPhone',
      expiresAt: clock + 60 * 60_000,
      scope: 'phone',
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

  it('DELETE /api/lan/me: a phone revokes only its own token; the next request is 401', async () => {
    hits.length = 0;
    clock += 120_000; // a fresh pairing window
    const mine = await pair(pairing.start().code, 'Phone to forget');
    const mineToken = mine.body.token as string;
    assert.equal((await request(port, 'DELETE', '/api/lan/me')).status, 401, 'unauthenticated');
    assert.equal((await request(port, 'DELETE', '/api/lan/me', auth('nope'))).status, 401);
    const r = await request(port, 'DELETE', '/api/lan/me', auth(mineToken));
    assert.equal(r.status, 204);
    assert.ok(devices.get(mine.body.deviceId)!.revokedAt);
    assert.equal((await request(port, 'GET', '/api/lan/me', auth(mineToken))).status, 401);
    assert.equal((await request(port, 'DELETE', '/api/lan/me', auth(mineToken))).status, 401, 'twice');
    assert.equal((await request(port, 'GET', '/api/lan/me', auth(token))).status, 200, "another device's token is untouched");
    assert.deepEqual(hits, [], 'answered by the LAN app, never the API router');
  });

  it('allowlist entries are exact', () => {
    assert.ok(isAllowed('GET', '/api/state'));
    assert.ok(!isAllowed('POST', '/api/state'));
    assert.ok(!isAllowed('GET', '/api/workspaces/a/b/agent'));
    assert.ok(!isAllowed('GET', '/api/statex'));
    // Canvases: reads only for the phone (list, one canvas, versions, an image); every write stays on localhost.
    for (const p of ['/api/workspaces/w1/canvases', '/api/workspaces/w1/canvases/cnv-0123456789ab', '/api/workspaces/w1/canvases/cnv-0123456789ab/versions', '/api/workspaces/w1/canvases/cnv-0123456789ab/assets/abc']) assert.ok(isAllowed('GET', p), p);
    for (const [m, p] of [['POST', '/api/workspaces/w1/canvases'], ['PUT', '/api/workspaces/w1/canvases/cnv-0123456789ab'], ['DELETE', '/api/workspaces/w1/canvases/cnv-0123456789ab'], ['POST', '/api/workspaces/w1/canvases/cnv-0123456789ab/restore'], ['PUT', '/api/workspaces/w1/canvases/cnv-0123456789ab/assets/abc']] as const) assert.ok(!isAllowed(m, p), `${m} ${p}`);
    assert.deepEqual(
      LAN_ALLOWLIST.filter((r) => r.method === 'POST').map((r) => r.path),
      ['/api/workspaces/:id/agent/messages', '/api/workspaces/:id/agent/interrupt', '/api/workspaces/:id/uploads', '/api/supervisor/messages', '/api/supervisor/uploads', '/api/sessions/:id/messages', '/api/artifact-actions/:id', '/api/artifacts/:id/decision', '/api/workspaces', '/api/github/clone', '/api/attention/outcome', '/api/prompts/:id/answer', '/api/screen-prompts/:id/answer', '/api/secrets/:id/answer', '/api/secrets/:id/file', '/api/attention/merge', '/api/attention/fix', '/api/attention/pr-dismiss', '/api/attention/snooze', '/api/attention/unsnooze', '/api/slack-summary/refresh', '/api/slack-summary/items/:id/work', '/api/slack-summary/items/:id/dismiss', '/api/composio/connect', '/api/calls', '/api/calls/:id/tool', '/api/calls/:id/resume', '/api/calls/:id/end', '/api/lan/push', '/api/ideas', '/api/ideas/uploads', '/api/ideas/notes', '/api/ideas/:id/start', '/api/ideas/:id/agent', '/api/ideas/:id/messages', '/api/system/slots/cancel', '/api/system/slots/move-to-cloud', '/api/ideas/:id/answer', '/api/ideas/:id/pipeline', '/api/ideas/:id/rename', '/api/ideas/:id/suggest-name', '/api/ideas/:id/archive', '/api/ideas/:id/graduate'],
      "the writes: cloning a GitHub repo by its owner/repo name (the server builds the URL and folder), a message to the Supervisor (and an image for it, as for the Workspace agent), a message to the Workspace agent or to a Session, stopping the Workspace agent's current turn (never the Supervisor's), an image for such a message, an artifact quick action (by index), opening a Workspace on an existing repo, a decision on a delivered outcome, an answer to a hook-held prompt, an answer to a stuck agent's screen prompt (by its card's prompt id), a pasted secret an agent asked for, a card's confirmed Merge, a card's Fix conflicts / Fix checks (its own Session, a fixed message), dismissing a merged or closed PR's card or an agent's feedback card, snoozing and unsnoozing a card, re-reading the Overview's Slack card (reads Slack only, at most once a minute), a voice call's start, tool, resume (a fresh secret for the same call after a dropped socket) and end (its tools only do what this list already allows, after a spoken yes), a Composio sign-in link (it changes nothing until the user signs in on Composio's page), the calling device's own push settings, and for ideas: a new idea from a description (a new folder in the ideas folder, never a Workspace), an image for it, starting its planning agent, a message to that agent, answering an idea card, archiving or unarchiving an idea (a flag in the store; its folder is never touched), and graduating a 4/4 idea to a Workspace; and note ideas (#96): jotting one (no folder) and starting its checklist; and the local-agent queue: cancelling a queued launch or moving it to a cloud box (the limit itself stays on the Mac)",
    );
    // Note ideas (#96): editing and deleting a note are the only PATCH and DELETE over Wi-Fi (a folder idea is refused).
    assert.deepEqual(
      LAN_ALLOWLIST.filter((r) => r.method === 'PATCH' || r.method === 'DELETE').map((r) => `${r.method} ${r.path}`),
      ['DELETE /api/lan/me', 'PATCH /api/ideas/:id', 'DELETE /api/ideas/:id'],
    );
    assert.ok(isAllowed('DELETE', '/api/ideas/note-0a1b2c3d'));
    assert.ok(!isAllowed('DELETE', '/api/ideas/a/files/x.png'));
    assert.ok(isAllowed('GET', '/api/sessions/wA:t1/chat'), 'tab ids carry a colon');
    assert.ok(!isAllowed('POST', '/api/sessions/t1/close'), 'closing stays on the Mac');
    assert.ok(!isAllowed('POST', '/api/closed-sessions/c1/reopen'), 'reopening is asked of the Workspace agent');
    // A hook-held prompt's answer, by id: exact, never the screen-typing routes.
    assert.ok(isAllowed('POST', '/api/prompts/0b6e7c1a-1f2d-4c3b-9a8e-7d6c5b4a3f21/answer'));
    assert.ok(!isAllowed('POST', '/api/prompts/a/b/answer'));
    assert.ok(!isAllowed('POST', '/api/prompts/a/answer/x'));
    assert.ok(!isAllowed('POST', '/api/Prompts/a/answer'));
    assert.ok(!isAllowed('GET', '/api/prompts/a/answer'));
    // A stuck agent's screen prompt, by its card's id: exact; raw keys and the pane-addressed prompt answer stay on the Mac.
    assert.ok(isAllowed('POST', '/api/screen-prompts/sp_0123456789ab/answer'));
    assert.ok(!isAllowed('POST', '/api/screen-prompts/a/b/answer'));
    assert.ok(!isAllowed('GET', '/api/screen-prompts/sp_0123456789ab/answer'));
    assert.ok(!isAllowed('POST', '/api/agents/w1:p1/keys'), 'raw keys stay on the Mac');
    assert.ok(!isAllowed('POST', '/api/agents/w1:p1/prompt/answer'));
    assert.ok(!isAllowed('POST', '/api/hooks/claude/prompt'), 'the hook routes stay on localhost');
    assert.ok(!isAllowed('POST', '/api/hooks/claude/prompt/a/poll'));
    assert.ok(isAllowed('POST', '/api/attention/outcome'));
    assert.ok(!isAllowed('POST', '/api/attention/dismiss'), 'Dismiss stays on the Mac');
    assert.ok(isAllowed('POST', '/api/workspaces'));
    assert.ok(!isAllowed('POST', '/api/workspaces/w1'));
    assert.ok(!isAllowed('POST', '/api/Workspaces'));
    assert.ok(isAllowed('GET', '/api/github/owners/acme/repos'));
    assert.ok(!isAllowed('POST', '/api/github/owners/acme/repos'));
    assert.ok(!isAllowed('GET', '/api/github/owners/acme/repos/x'));
    assert.ok(isAllowed('GET', '/api/workspaces/w1/attention'));
    assert.ok(isAllowed('GET', '/api/workspaces/w1/pull-requests'));
    assert.ok(isAllowed('GET', '/api/workspaces/w1/pull-requests/455'), "the PR viewer's detail, read-only");
    assert.ok(isAllowed('GET', '/api/workspaces/w1/pull-requests/455/diff'));
    assert.ok(!isAllowed('GET', '/api/workspaces/w1/pull-requests/455/x'));
    assert.ok(!isAllowed('GET', '/api/workspaces/w1/pull-requests/45a'));
    for (const w of ['comments', 'review-comments', 'review-comments/9/replies', 'reviews', 'threads/T_1/resolve', 'threads/T_1/unresolve', 'merge']) {
      assert.ok(!isAllowed('POST', `/api/workspaces/w1/pull-requests/455/${w}`), `the viewer's ${w} write stays on the Mac`);
    }
    assert.ok(isAllowed('GET', '/api/workspaces/w1/attention/recovering'), 'what agents are fixing, read-only');
    assert.ok(!isAllowed('POST', '/api/workspaces/w1/attention/recovering'));
    assert.ok(isAllowed('POST', '/api/attention/merge'), "a card's Merge, after the phone's confirm");
    assert.ok(!isAllowed('POST', '/api/attention/merge/x'));
    assert.ok(!isAllowed('POST', '/api/Attention/merge'));
    assert.ok(!isAllowed('GET', '/api/attention/merge'));
    assert.ok(!isAllowed('POST', '/api/sessions/t1/close'), 'closing stays on the Mac');
    assert.ok(!isAllowed('GET', '/api/workspaces/w1/w2/attention'));
    assert.ok(isAllowed('GET', '/api/standups'), 'the Overview page reads the standups');
    // Skills: the two GETs only (T3); every write under /api/skills and a Workspace's skills is not on the phone.
    assert.ok(isAllowed('GET', '/api/skills'));
    assert.ok(isAllowed('GET', '/api/workspaces/w1/skills'));
    for (const [m, p] of [
      ['POST', '/api/skills/import'],
      ['POST', '/api/skills/copy'],
      ['POST', '/api/skills/s1/enable'],
      ['POST', '/api/skills/s1/disable'],
      ['POST', '/api/skills/s1/update'],
      ['POST', '/api/skills/s1/update/check'],
      ['DELETE', '/api/skills/s1'],
      ['GET', '/api/skills/s1/review'],
      ['GET', '/api/skills/catalog'],
      ['GET', '/api/skills/catalog/o/r/s'],
      ['POST', '/api/workspaces/w1/skills/rescan'],
      ['POST', '/api/workspaces/w1/skills'],
      ['PUT', '/api/workspaces/w1/skills'],
      ['GET', '/api/Skills'],
      ['GET', '/api/workspaces/w1/Skills'],
      ['GET', '/api/workspaces/w1/skills/rescan'],
    ] as const) assert.ok(!isAllowed(m, p), `${m} ${p} is not a phone route`);
    assert.ok(!isAllowed('POST', '/api/standups'));
    assert.ok(!isAllowed('GET', '/api/standups/x'));
    assert.ok(isAllowed('POST', '/api/calls'), 'a standup tap starts a call');
    assert.ok(isAllowed('GET', '/api/calls/call_1a2b3c4d'));
    assert.ok(isAllowed('POST', '/api/calls/call_1a2b3c4d/tool'));
    assert.ok(isAllowed('POST', '/api/calls/call_1a2b3c4d/end'));
    assert.ok(isAllowed('POST', '/api/calls/call_1a2b3c4d/resume'), 'a dropped call comes back');
    assert.ok(!isAllowed('GET', '/api/calls'), 'no list of calls');
    assert.ok(!isAllowed('POST', '/api/calls/a/b/tool'));
    assert.ok(!isAllowed('POST', '/api/Calls'));
    assert.ok(isAllowed('POST', '/api/workspaces/w1/uploads'));
    assert.ok(!isAllowed('GET', '/api/workspaces/w1/uploads'), 'uploads are write-only here; they are read through /api/media');
    assert.ok(!isAllowed('POST', '/api/workspaces/w1/uploads/x'));
  });

  it('settings: the phone page and the primary harness, never the endpoint, tokens or Instabox sign-in', () => {
    assert.deepEqual(
      LAN_ALLOWLIST.filter((r) => r.method === 'PUT').map((r) => r.path),
      ['/api/settings', '/api/settings/phone'],
      'the only PUTs over Wi-Fi: the primary harness and the phone Settings page (phone-settings.ts validates both)',
    );
    assert.ok(isAllowed('GET', '/api/settings/phone'));
    assert.ok(isAllowed('PUT', '/api/settings/phone'));
    assert.ok(!isAllowed('POST', '/api/settings/phone'));
    assert.ok(!isAllowed('PUT', '/api/settings/phone/x'));
    assert.ok(!isAllowed('PUT', '/api/Settings/phone'));
    for (const [m, p] of [
      ['GET', '/api/orchestrator/model'],
      ['PUT', '/api/orchestrator/model'],
      ['GET', '/api/orchestrator/harness'],
      ['PUT', '/api/orchestrator/harness'],
      ['GET', '/api/orchestrator/models'],
      ['GET', '/api/instabox'],
      ['POST', '/api/instabox/login'],
      ['PUT', '/api/instabox/github'],
      ['POST', '/api/instabox/github/cli'],
      ['PUT', '/api/instabox/claude'],
      ['PUT', '/api/instabox/settings'],
      ['PUT', '/api/composio'],
    ] as const) {
      assert.ok(!isAllowed(m, p), `${m} ${p} stays on the Mac`);
    }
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

  it('supervisor: exactly three phone routes, every neighbour is a 404 with a phone token', async () => {
    hits.length = 0;
    for (const [m, p] of [['GET', '/api/supervisor'], ['POST', '/api/supervisor/messages'], ['POST', '/api/supervisor/uploads']] as const) {
      assert.ok(isAllowed(m, p), `${m} ${p}`);
      const r = await request(port, m, p, { ...auth(token), ...(m === 'POST' ? { body: { text: 'hi' } } : {}) });
      assert.equal(r.status, 200, `${m} ${p}`);
    }
    assert.deepEqual(hits, ['GET /api/supervisor', 'POST /api/supervisor/messages', 'POST /api/supervisor/uploads']);
    assert.deepEqual(
      LAN_ALLOWLIST.filter((r) => r.path.startsWith('/api/supervisor')).map((r) => `${r.method} ${r.path}`),
      ['GET /api/supervisor', 'POST /api/supervisor/messages', 'POST /api/supervisor/uploads'],
    );
    hits.length = 0;
    for (const [m, p] of FORBIDDEN.filter(([, p]) => p.toLowerCase().startsWith('/api/supervisor'))) {
      assert.ok(!isAllowed(m, p), `${m} ${p}`);
      const r = await request(port, m, p, { ...auth(token), ...(m === 'GET' ? {} : { body: {} }) });
      assert.equal(r.status, 404, `${m} ${p} → ${r.status}`);
    }
    assert.deepEqual(hits, [], 'no neighbour reached the API');
  });

  it('artifact quick actions: read and run one by id, nothing wider', () => {
    assert.ok(isAllowed('GET', '/api/artifact-actions/art-0123456789ab'));
    assert.ok(isAllowed('POST', '/api/artifact-actions/art-0123456789ab'));
    assert.ok(isAllowed('GET', '/api/artifacts/art-0123456789ab/decision'));
    assert.ok(isAllowed('POST', '/api/artifacts/art-0123456789ab/decision'));
    assert.ok(!isAllowed('POST', '/api/artifacts/art-0123456789ab/other'));
    assert.ok(!isAllowed('POST', '/api/artifact-actions'));
    assert.ok(!isAllowed('POST', '/api/artifact-actions/art-0123456789ab/x'));
    assert.ok(!isAllowed('POST', '/api/Artifact-actions/art-0123456789ab'));
  });

  it('ideas: list, read, start, upload, files, agent and chat by idea id, nothing wider', () => {
    for (const [m, p] of [
      ['GET', '/api/ideas'],
      ['POST', '/api/ideas'],
      ['POST', '/api/ideas/uploads'],
      ['GET', '/api/ideas/streamer-reaction-extension'],
      ['GET', '/api/ideas/my-idea/files/docs/PRD.md'],
      ['GET', '/api/ideas/my-idea/files/design/brand/logo-1.png'],
      ['POST', '/api/ideas/my-idea/agent'],
      ['GET', '/api/ideas/my-idea/chat'],
      ['POST', '/api/ideas/my-idea/messages'],
      ['GET', '/api/ideas/my-idea/graduate'],
      ['POST', '/api/ideas/my-idea/graduate'],
    ] as const) assert.ok(isAllowed(m, p), `${m} ${p}`);
    for (const [m, p] of [
      ['GET', '/api/ideas/my-idea/files'],
      ['GET', '/api/ideas/my-idea/files/../../x.png'],
      ['GET', '/api/ideas/my-idea/files/docs/%2e%2e/x.md'],
      ['GET', '/api/ideas/my-idea/files/docs%2fPRD.md'],
      ['GET', '/api/ideas/my-idea/files/.git/config'],
      ['GET', '/api/ideas/my-idea/files/docs/.env'],
      ['POST', '/api/ideas/my-idea/files/docs/PRD.md'],
      ['GET', '/api/ideas/my-idea/agent'],
      ['POST', '/api/ideas/my-idea'],
      ['POST', '/api/ideas/a/b/agent'],
      ['GET', '/api/Ideas'],
      ['GET', '/api/ideas/uploads/x'],
      ['POST', '/api/mcp/ideas'],
      ['POST', '/api/ideas/a/b/graduate'],
      ['POST', '/api/ideas/my-idea/graduate/x'],
    ] as const) assert.ok(!isAllowed(m, p), `${m} ${p}`);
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

// ---- device scopes (phone | full) ---------------------------------------------------------------------------

describe('LAN device scopes', () => {
  let clock = 5_000_000;
  const now = () => clock;
  const db = new DatabaseSync(':memory:');
  const devices = new LanDevices(db, { now, ttlMs: 60 * 60_000 });
  const pairing = new Pairing({ now });
  const hits: string[] = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-lan-scopes-'));
  const auditFile = path.join(dir, 'remote-audit.jsonl');
  const settings: boolean[] = [];
  // The real management router over a stand-in listener: what `lanRouter` calls, recorded.
  let lan!: ReturnType<typeof createLanApp>;
  const listener = {
    pairing,
    status: () => ({ pairing: pairing.current(), devices: devices.list() }),
    setEnabled: async (on: boolean) => void settings.push(on),
    startPairing: (scope: LanScope = 'phone') => pairing.start(scope),
    revoke: (id: string) => {
      const d = devices.revoke(id);
      lan.endDevice(id);
      return d;
    },
  } as unknown as LanListener;
  lan = createLanApp({ api: stubApi(hits), manage: lanRouter(listener), auditFile, devices, pairing, host: () => '127.0.0.1', now });
  let server: http.Server;
  let port: number;
  let phone: string;
  let full: string;
  let fullId: string;

  before(async () => {
    server = await listen(lan.app);
    port = (server.address() as AddressInfo).port;
  });
  after(() => {
    server.closeAllConnections();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const auth = (t: string) => ({ headers: { authorization: `Bearer ${t}` } });
  const pairAs = async (scope: LanScope, deviceName: string) => {
    const { code } = pairing.start(scope);
    const r = await request(port, 'POST', '/lan/pair', { body: { code, deviceName } });
    assert.equal(r.status, 200);
    return r.body as { token: string; deviceId: string; expiresAt: number; scope: LanScope };
  };
  const auditLines = () =>
    fs.existsSync(auditFile) ? fs.readFileSync(auditFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];

  it('GET /api/public-host/artifacts (the Mac\'s Workspace artifact list): full scope 200, phone 404, no token 401', async () => {
    const p = '/api/public-host/artifacts?workspace=w1';
    const phoneToken = (await pairAs('phone', 'Phone for artifacts')).token;
    const fullToken = (await pairAs('full', 'Mac for artifacts')).token;
    hits.length = 0;
    assert.equal((await request(port, 'GET', p)).status, 401);
    assert.equal((await request(port, 'GET', p, auth(phoneToken))).status, 404);
    assert.deepEqual(hits, [], 'a phone never reaches it');
    assert.equal((await request(port, 'GET', p, auth(fullToken))).status, 200);
    assert.deepEqual(hits, [`GET ${p}`]);
    assert.ok(!isAllowed('GET', '/api/public-host/artifacts'), 'not on the phone allowlist');
    assert.ok(!isAllowed('GET', '/api/public-host'), 'the password route stays off too');
  });

  it('DELETE /api/lan/me: a full device revokes itself (audited); the next request is 401', async () => {
    const mine = await pairAs('full', 'Mac to forget');
    const before = auditLines().length;
    assert.equal((await request(port, 'DELETE', '/api/lan/me', auth(mine.token))).status, 204);
    assert.equal((await request(port, 'GET', '/api/lan/me', auth(mine.token))).status, 401);
    const added = auditLines().slice(before);
    assert.deepEqual(added.map((l) => [l.deviceId, l.method, l.path]), [[mine.deviceId, 'DELETE', '/api/lan/me']]);
  });

  it('a code redeems into a device of its scope; full tokens get the same idle window as phones', async () => {
    const p = await pairAs('phone', 'iPhone');
    assert.equal(p.scope, 'phone');
    assert.equal(p.expiresAt, clock + 60 * 60_000);
    phone = p.token;
    const f = await pairAs('full', 'MacBook');
    assert.equal(f.scope, 'full');
    assert.equal(f.expiresAt, clock + 60 * 60_000, 'the same window as a phone (this harness sets it to an hour)');
    assert.equal(IDLE_TTL_MS, 90 * 24 * 60 * 60_000);
    full = f.token;
    fullId = f.deviceId;
    assert.equal(devices.get(fullId)!.scope, 'full');
    const me = await request(port, 'GET', '/api/lan/me', auth(full));
    // `push` arrived with notifications (main #43); a full device starts unregistered like any other.
    assert.deepEqual(me.body, {
      deviceId: fullId,
      name: 'MacBook',
      expiresAt: clock + 60 * 60_000,
      scope: 'full',
      push: { registered: false, muted: false, configured: false },
    });
    assert.equal((await request(port, 'GET', '/api/lan/me', auth(phone))).body.scope, 'phone');
  });

  it('a phone token gets 404 on a full-only route; a full token reaches it', async () => {
    for (const [method, p] of [
      ['POST', '/api/workspaces/w1/tabs'],
      ['POST', '/api/orchestrators/t1/close'],
      ['POST', '/api/agents/p1/keys'],
      ['GET', '/api/lan'],
      ['POST', '/api/lan/pairing'],
    ] as [string, string][]) {
      hits.length = 0;
      assert.equal((await request(port, method, p, { ...auth(phone), body: {} })).status, 404, `phone ${method} ${p}`);
      assert.deepEqual(hits, []);
    }
    hits.length = 0;
    assert.equal((await request(port, 'POST', '/api/workspaces/w1/tabs', { ...auth(full), body: { name: 'x' } })).status, 200);
    assert.equal((await request(port, 'POST', '/api/orchestrators/t1/close', { ...auth(full), body: {} })).status, 200);
    assert.equal((await request(port, 'GET', '/api/agents/p1/screen', auth(full))).status, 200);
    assert.equal((await request(port, 'GET', '/api/memory?q=x', auth(full))).status, 200);
    assert.equal((await request(port, 'DELETE', '/api/memory/12', auth(full))).status, 200);
    assert.deepEqual(hits, ['POST /api/workspaces/w1/tabs', 'POST /api/orchestrators/t1/close', 'GET /api/agents/p1/screen', 'GET /api/memory?q=x', 'DELETE /api/memory/12']);
    // Nothing outside /api, even with a full token.
    assert.equal((await request(port, 'GET', '/', auth(full))).status, 404);
    assert.equal((await request(port, 'GET', '/state', auth(full))).status, 404);
  });

  it('the server log (Dev mode) is for a full-scope device only: no token 401, a phone 404, a full token reaches it', async () => {
    hits.length = 0;
    assert.ok(!isAllowed('GET', '/api/dev/logs'), 'not a phone route');
    assert.equal((await request(port, 'GET', '/api/dev/logs')).status, 401);
    assert.equal((await request(port, 'GET', '/api/dev/logs', auth('not-a-token'))).status, 401);
    assert.equal((await request(port, 'GET', '/api/dev/logs?since=0', auth(phone))).status, 404);
    assert.equal((await request(port, 'GET', '/api/DEV/logs', auth(phone))).status, 404);
    assert.deepEqual(hits, [], 'the router never saw those');
    assert.equal((await request(port, 'GET', '/api/dev/logs?since=0', auth(full))).status, 200);
    assert.deepEqual(hits, ['GET /api/dev/logs?since=0']);
  });

  it('both scopes reach GET /api/server; neither can write to it', async () => {
    hits.length = 0;
    assert.equal((await request(port, 'GET', '/api/server', auth(phone))).status, 200);
    assert.equal((await request(port, 'GET', '/api/server', auth(full))).status, 200);
    assert.deepEqual(hits, ['GET /api/server', 'GET /api/server']);
    assert.equal((await request(port, 'POST', '/api/server', { ...auth(phone), body: {} })).status, 404);
    assert.ok(!isAllowed('GET', '/api/Server'), 'exact, case-sensitive');
  });

  it('a pairing answer carries the server identity for either scope', async () => {
    clock += 61_000; // a fresh pairing rate-limit window (5 a minute per address), so later tests can still pair
    for (const scope of ['phone', 'full'] as LanScope[]) {
      const { code } = pairing.start(scope);
      const r = await request(port, 'POST', '/lan/pair', { body: { code, deviceName: `id-${scope}` } });
      assert.equal(r.status, 200);
      // No `server` option given here: the app falls back to this server's own identity.
      assert.match(r.body.server.id, /^[0-9a-f-]{36}$/);
      assert.equal(typeof r.body.server.name, 'string');
      assert.equal(r.body.server.os, process.platform);
    }
  });

  it('a full token is refused PUT /api/lan in every spelling, and the listener setting never changes', async () => {
    for (const p of ['/api/lan', '/api/lan/', '/api/LAN', '/api//lan', '/api/l%61n', '/api/Lan//']) {
      const r = await request(port, 'PUT', p, { ...auth(full), body: { enabled: false } });
      assert.equal(r.status, 403, p);
    }
    for (const m of ['POST', 'PATCH', 'DELETE']) assert.equal((await request(port, m, '/api/lan', { ...auth(full), body: {} })).status, 403, m);
    assert.deepEqual(settings, []);
    assert.ok(isDeniedForFull('PUT', '/api/lan'));
    assert.ok(isDeniedForFull('PUT', '/api/%ZZ'), 'an undecodable path is refused');
    assert.ok(!isDeniedForFull('GET', '/api/lan'));
    assert.ok(!isDeniedForFull('POST', '/api/lan/pairing'));
    // Reading the status is fine.
    const status = await request(port, 'GET', '/api/lan', auth(full));
    assert.equal(status.status, 200);
    assert.ok(Array.isArray(status.body.devices));
  });

  it('a full token can open a pairing code of either scope, and a bad scope is refused', async () => {
    let r = await request(port, 'POST', '/api/lan/pairing', { ...auth(full), body: { scope: 'phone' } });
    assert.equal(r.status, 200);
    assert.equal(pairing.current()!.scope, 'phone');
    const code = pairing.current()!.code;
    const p = await request(port, 'POST', '/lan/pair', { body: { code, deviceName: 'Second iPhone' } });
    assert.equal(p.body.scope, 'phone');
    r = await request(port, 'POST', '/api/lan/pairing', { ...auth(full), body: {} });
    assert.equal(pairing.current()!.scope, 'phone', 'phone by default');
    r = await request(port, 'POST', '/api/lan/pairing', { ...auth(full), body: { scope: 'full' } });
    assert.equal(pairing.current()!.scope, 'full');
    r = await request(port, 'POST', '/api/lan/pairing', { ...auth(full), body: { scope: 'root' } });
    assert.equal(r.status, 400);
    assert.equal((await request(port, 'DELETE', '/api/lan/pairing', auth(full))).status, 200);
    assert.equal(pairing.current(), null);
  });

  it('Origin is refused and a wrong Host is 403 for both scopes', async () => {
    for (const t of [phone, full]) {
      const h = { authorization: `Bearer ${t}` };
      assert.equal((await request(port, 'GET', '/api/state', { headers: { ...h, origin: 'http://127.0.0.1' } })).status, 403);
      assert.equal((await request(port, 'POST', '/api/lan/pairing', { headers: { ...h, origin: 'https://evil.example' }, body: {} })).status, 403);
      assert.equal((await request(port, 'GET', '/api/state', { host: 'evil.example:4849', headers: h })).status, 403);
      assert.equal((await request(port, 'OPTIONS', '/api/state', { headers: h })).status, 403);
    }
  });

  it('logs full-scope writes only: device, method, path and time, never the body, query or token', async () => {
    fs.rmSync(auditFile, { force: true });
    await request(port, 'GET', '/api/state', auth(full));
    await request(port, 'POST', '/api/workspaces/w1/agent/messages', { ...auth(phone), body: { text: 'phone says hi' } });
    await request(port, 'POST', '/api/pa/messages?secret=q', { ...auth(full), body: { text: 'top secret body' } });
    await request(port, 'PUT', '/api/lan', { ...auth(full), body: { enabled: false } });
    const lines = auditLines();
    assert.deepEqual(
      lines.map((l) => `${l.method} ${l.path}`),
      ['POST /api/pa/messages', 'PUT /api/lan'],
      'GETs and phone writes are not logged; a refused write is',
    );
    assert.deepEqual(Object.keys(lines[0]).sort(), ['at', 'deviceId', 'method', 'name', 'path']);
    assert.equal(lines[0].deviceId, fullId);
    assert.equal(lines[0].name, 'MacBook');
    assert.equal(lines[0].at, new Date(clock).toISOString());
    const raw = fs.readFileSync(auditFile, 'utf8');
    for (const leak of ['top secret body', 'secret=q', full.split('.')[1]!]) assert.ok(!raw.includes(leak), leak);
    assert.equal(fs.statSync(auditFile).mode & 0o777, 0o600);
  });

  it('a full-scope write is refused when the audit log cannot be written', async () => {
    const noLog = createLanApp({ api: stubApi([]), devices, pairing, host: () => '127.0.0.1', now });
    const s = await listen(noLog.app);
    const p = (s.address() as AddressInfo).port;
    try {
      assert.equal((await request(p, 'POST', '/api/pa/messages', { ...auth(full), body: {} })).status, 503);
      assert.equal((await request(p, 'GET', '/api/state', auth(full))).status, 200);
    } finally {
      s.closeAllConnections();
      s.close();
    }
  });

  it("revoke ends a full device's open SSE stream, through the management route", async () => {
    const other = await pairAs('full', 'Other Mac');
    const ended = new Promise<number>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, path: '/api/events', headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${full}` } },
        (res) => {
          res.once('data', () => {
            void request(port, 'POST', `/api/lan/devices/${fullId}/revoke`, { ...auth(other.token), body: {} });
          });
          res.on('end', () => resolve(res.statusCode!));
          res.resume();
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(await ended, 200);
    assert.ok(devices.get(fullId)!.revokedAt);
    assert.equal((await request(port, 'GET', '/api/state', auth(full))).status, 401);
  });
});

describe('device scope migration', () => {
  it('adds the scope column once; rows from before scopes read as phone', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`CREATE TABLE lan_devices (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL, created_at INTEGER NOT NULL,
      last_seen_at INTEGER, expires_at INTEGER NOT NULL, revoked_at INTEGER
    )`);
    db.prepare(`INSERT INTO lan_devices (id, name, token_hash, created_at, expires_at) VALUES ('0123456789abcdef', 'Old iPhone', 'x', 1, 9000000000000)`).run();
    const d = new LanDevices(db);
    assert.equal(d.get('0123456789abcdef')!.scope, 'phone');
    new LanDevices(db); // a second start doesn't try to add it again
    const { device } = d.issue('Mac', 'full');
    assert.equal(device.scope, 'full');
    assert.equal(d.issue('Phone').device.scope, 'phone');
  });
});

// ---- guard.ts is untouched -----------------------------------------------------------------------------------

describe('localhost guard file', () => {
  it('is byte-for-byte what main shipped (the LAN work must never loosen it)', () => {
    const file = new URL('../http/guard.ts', import.meta.url);
    const hash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    assert.equal(hash, 'bd9e7e43d2dc1ffc1c0010f0e60c327f14fc9bc768be63cb397043ff246db84d');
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
  it('issue, verify, revoke, lapse', () => {
    let t = 0;
    const d = new LanDevices(new DatabaseSync(':memory:'), { now: () => t, ttlMs: 1000, slideMinMs: 1_000_000 });
    const { device, token } = d.issue('Phone');
    assert.equal(d.verify(token)?.id, device.id);
    assert.equal(d.verify(token + 'x'), null);
    assert.equal(d.verify(`${device.id}.`), null);
    t = 999;
    assert.ok(d.verify(token));
    t = 1000;
    assert.equal(d.verify(token), null, 'idle past the window: lapsed (no slide with this throttle)');
    t = 0;
    d.revoke(device.id);
    assert.equal(d.verify(token), null, 'revoked');
    assert.equal(d.list().length, 1);
  });

  it('slides expiry on use, at most once per SLIDE_MIN_MS', () => {
    let t = 0;
    const d = new LanDevices(new DatabaseSync(':memory:'), { now: () => t });
    const { device, token } = d.issue('Mac', 'full');
    assert.equal(device.expiresAt, IDLE_TTL_MS);
    t = SLIDE_MIN_MS - 1;
    assert.ok(d.verify(token));
    assert.equal(d.get(device.id)!.expiresAt, IDLE_TTL_MS, 'less than an hour stale: no write');
    t = SLIDE_MIN_MS;
    assert.ok(d.verify(token));
    assert.equal(d.get(device.id)!.expiresAt, SLIDE_MIN_MS + IDLE_TTL_MS, 'an hour stale: moves');
    t = SLIDE_MIN_MS + 5 * 60_000;
    assert.ok(d.verify(token));
    assert.equal(d.get(device.id)!.expiresAt, SLIDE_MIN_MS + IDLE_TTL_MS, 'throttled again');
  });

  it('a device used every 80 days never lapses; one idle 90 days does', () => {
    let t = 0;
    const d = new LanDevices(new DatabaseSync(':memory:'), { now: () => t });
    const used = d.issue('Used');
    const idle = d.issue('Idle');
    const day = 24 * 60 * 60_000;
    for (let i = 0; i < 5; i++) {
      t += 80 * day;
      assert.ok(d.verify(used.token), `used still valid at day ${t / day}`);
    }
    assert.equal(d.verify(idle.token), null, 'idle for 90 days');
  });

  it('a revoked or lapsed token is never extended or revived', () => {
    let t = 0;
    const d = new LanDevices(new DatabaseSync(':memory:'), { now: () => t });
    const a = d.issue('Revoked');
    t = 2 * SLIDE_MIN_MS;
    d.revoke(a.device.id);
    assert.equal(d.verify(a.token), null);
    assert.equal(d.get(a.device.id)!.expiresAt, IDLE_TTL_MS, 'revoked row not extended');
    const b = d.issue('Lapsed');
    const bExpires = b.device.expiresAt;
    t = bExpires;
    assert.equal(d.verify(b.token), null);
    t += 1000;
    assert.equal(d.verify(b.token), null, 'stays dead');
    assert.equal(d.get(b.device.id)!.expiresAt, bExpires);
  });

  it('sweeps rows revoked or lapsed 30 days ago, keeps the rest', () => {
    let t = 0;
    const d = new LanDevices(new DatabaseSync(':memory:'), { now: () => t });
    const revoked = d.issue('Revoked');
    const lapsed = d.issue('Lapsed');
    d.revoke(revoked.device.id);
    t = SWEEP_AFTER_MS - 1;
    assert.equal(d.sweep(), 0, 'not yet');
    t = SWEEP_AFTER_MS;
    assert.equal(d.sweep(), 1, 'the revoked row');
    assert.equal(d.get(revoked.device.id), null);
    assert.ok(d.get(lapsed.device.id), 'unused but not yet lapsed');
    t = IDLE_TTL_MS + SWEEP_AFTER_MS;
    assert.equal(d.sweep(), 1, 'lapsed 30 days ago');
    assert.equal(d.list().length, 0);
  });;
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

describe('remote bind address (Linux over Tailscale)', () => {
  type Ifaces = NodeJS.Dict<import('node:os').NetworkInterfaceInfo[]>;
  const v4 = (address: string, internal = false) => ({ address, family: 'IPv4', internal });
  const linux = {
    lo: [v4('127.0.0.1', true)],
    eth0: [v4('203.0.113.7')],
    tailscale0: [v4('100.101.102.103'), { address: 'fd7a:115c:a1e0::1', family: 'IPv6', internal: false }],
  } as unknown as Ifaces;

  it('binds tailscale0 when there is no private LAN address, and SHEPHRD_REMOTE=1 prefers it', () => {
    assert.deepEqual(detectBindHost({}, linux), { host: '100.101.102.103', via: 'tailscale' });
    const both = { ...linux, eth1: [v4('10.1.2.3')] } as unknown as Ifaces;
    assert.equal(detectLanHost({}, both), '10.1.2.3');
    assert.deepEqual(detectBindHost({ SHEPHRD_REMOTE: '1' }, both), { host: '100.101.102.103', via: 'tailscale' });
  });

  it('a Mac on Wi-Fi with Tailscale (utun) still binds en0; utun is used only without a LAN', () => {
    const mac = { en0: [v4('192.168.1.194')], utun4: [v4('100.80.0.9')] } as unknown as Ifaces;
    assert.deepEqual(detectBindHost({}, mac), { host: '192.168.1.194', via: 'lan' });
    assert.equal(detectLanHost({}, { utun4: mac.utun4 }), '100.80.0.9');
  });

  it('only 100.64.0.0/10 counts as Tailscale, never a public address or another interface', () => {
    for (const out of ['100.63.255.1', '100.128.0.1', '100.1.2.3']) {
      assert.equal(detectLanHost({}, { tailscale0: [v4(out)] } as unknown as Ifaces), null, out);
    }
    for (const inRange of ['100.64.0.1', '100.127.255.254']) {
      assert.equal(detectLanHost({}, { tailscale0: [v4(inRange)] } as unknown as Ifaces), inRange, inRange);
    }
    // A CGNAT address on a cellular or ISP interface is not Tailscale.
    assert.equal(detectLanHost({}, { wwan0: [v4('100.70.1.1')] } as unknown as Ifaces), null);
    assert.equal(detectLanHost({}, { lo: linux.lo, eth0: linux.eth0 }), null);
  });

  it('SHEPHRD_REMOTE_HOST binds exactly there (even outside RFC 1918), or nowhere', () => {
    assert.deepEqual(detectBindHost({ SHEPHRD_REMOTE_HOST: '100.101.102.103' }, linux), { host: '100.101.102.103', via: 'remote-host' });
    assert.deepEqual(detectBindHost({ SHEPHRD_REMOTE_HOST: ' 203.0.113.7 ' }, linux), { host: '203.0.113.7', via: 'remote-host' });
    for (const bad of ['100.101.102.104', '0.0.0.0', '127.0.0.1', '::', 'fd7a:115c:a1e0::1']) {
      assert.equal(detectLanHost({ SHEPHRD_REMOTE_HOST: bad }, linux), null, bad);
    }
    // It wins over SHEPHRD_LAN_HOST and auto-detection.
    assert.equal(detectLanHost({ SHEPHRD_REMOTE_HOST: '203.0.113.7', SHEPHRD_LAN_HOST: '100.101.102.103', SHEPHRD_REMOTE: '1' }, linux), '203.0.113.7');
  });

  it('SHEPHRD_REMOTE_HOSTNAMES: trimmed, lowercased, deduplicated DNS names only', () => {
    assert.deepEqual(remoteHostnames({}), []);
    assert.deepEqual(
      remoteHostnames({ SHEPHRD_REMOTE_HOSTNAMES: ' Box.Tail1234.ts.net. , box ,box.tail1234.ts.net,, bad name, evil.example:443, -x ' }),
      ['box.tail1234.ts.net', 'box'],
    );
  });

  it('pairing links name the MagicDNS host on Tailscale (ATS), the IP on the LAN', () => {
    const names = ['box', 'box.tail1234.ts.net'];
    assert.equal(linkHost('100.101.102.103', 'tailscale', names), 'box.tail1234.ts.net');
    assert.equal(linkHost('100.101.102.103', 'remote-host', names), 'box.tail1234.ts.net');
    assert.equal(linkHost('100.101.102.103', 'tailscale', ['box']), '100.101.102.103');
    assert.equal(linkHost('192.168.1.5', 'lan', names), '192.168.1.5');
  });
});

describe('LAN Host check with remote hostnames', () => {
  const db = new DatabaseSync(':memory:');
  const devices = new LanDevices(db);
  const pairing = new Pairing();
  const hits: string[] = [];
  let bound: string | null = '127.0.0.1';
  const lan = createLanApp({ api: stubApi(hits), devices, pairing, host: () => bound, hostnames: () => (bound ? ['box.tail1234.ts.net'] : []) });
  let server: http.Server;
  let port: number;
  let token: string;
  before(async () => {
    server = await listen(lan.app);
    port = (server.address() as AddressInfo).port;
    token = devices.issue('Mac').token;
  });
  after(() => {
    server.closeAllConnections();
    server.close();
  });
  const get = (host: string) => request(port, 'GET', '/api/state', { host, headers: { authorization: `Bearer ${token}` } });

  it('accepts the bound IP and a listed hostname (any case, with a port or a trailing dot); any other host is 403', async () => {
    for (const ok of [`127.0.0.1:${port}`, 'box.tail1234.ts.net', 'BOX.Tail1234.TS.NET:4849', 'box.tail1234.ts.net.:4849']) {
      assert.equal((await get(ok)).status, 200, ok);
    }
    for (const bad of ['box', 'evil.example', 'box.tail1234.ts.net.evil.example', 'tail1234.ts.net', '127.0.0.2', '[::1]:4849']) {
      assert.equal((await get(bad)).status, 403, bad);
    }
    // A listed name still needs the token, and still can't send an Origin.
    assert.equal((await request(port, 'GET', '/api/state', { host: 'box.tail1234.ts.net' })).status, 401);
    assert.equal((await request(port, 'GET', '/api/state', { host: 'box.tail1234.ts.net', headers: { authorization: `Bearer ${token}`, origin: 'http://box.tail1234.ts.net' } })).status, 403);
  });

  it('refuses every host, listed names included, while not listening', async () => {
    bound = null;
    assert.equal((await get('box.tail1234.ts.net')).status, 403);
    bound = '127.0.0.1';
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
