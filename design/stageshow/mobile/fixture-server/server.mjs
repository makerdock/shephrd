// Fake Shephrd LAN listener for screenshotting mobile/ in a simulator. Plain Node 24, no dependencies.
// Serves fixtures/*.json on 127.0.0.1:4877 over plain HTTP. Any Bearer token is accepted; any pairing code works.
// Never touches the real server (4848/4849) or any Shephrd data dir.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT ?? 4877);
if ([3000, 4848, 4849].includes(PORT)) throw new Error(`refusing port ${PORT}: reserved for the real server`);

const dir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const load = (name) => JSON.parse(readFileSync(join(dir, name), 'utf8'));

// Fixture timestamps are relative to meta.anchor; shift them so the fleet looks "live" right now.
const { anchor } = load('meta.json');
const shift = Date.now() - anchor;
const TIME_KEY = /^(ts|at)$|At$/;
function rebase(v) {
  if (Array.isArray(v)) return v.map(rebase);
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = TIME_KEY.test(k) && typeof x === 'number' ? x + shift : rebase(x);
    return out;
  }
  return v;
}

const state = rebase(load('state.json'));
const agents = rebase(load('agents.json'));
const known = rebase(load('known.json'));
const lan = rebase(load('lan.json'));
state.updatedAt = Date.now();

// ---- SSE ----
const clients = new Set();
function broadcast(ev) {
  const line = `data: ${JSON.stringify(ev)}\n\n`;
  for (const res of clients) res.write(line);
}

// ---- helpers ----
function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}
async function readBody(req) {
  let s = '';
  for await (const chunk of req) s += chunk;
  try { return s ? JSON.parse(s) : {}; } catch { return null; }
}
const findOrch = (id) => state.workspaces.flatMap((w) => w.orchestrators).find((o) => o.id === id);
let seq = 0;

function fakeReply(wsId, text) {
  const a = agents[wsId];
  const ws = state.workspaces.find((w) => w.id === wsId);
  const paneId = `agent:${wsId}`;
  const sessionId = a.content.sessionId;
  const user = { id: `live-u${++seq}`, role: 'user', text, ts: Date.now() };
  a.content.messages.push(user);
  broadcast({ type: 'messages', paneIds: [paneId], sessionId, messages: [user] });
  a.agent = { ...a.agent, status: 'working', approval: null, lastActivityAt: Date.now() };
  ws.workspaceAgent = a.agent;
  broadcast({ type: 'workspace-agent', agent: a.agent });
  setTimeout(() => {
    const reply = {
      id: `live-a${++seq}`, role: 'assistant', ts: Date.now(),
      text: `On it. I've passed that to the right Session and I'll report back here when it moves.\n\n- Workspace: **${ws.name}**\n- Sessions open: ${ws.orchestrators.filter((o) => !o.completedAt).length}`,
      tools: [{ name: 'message_project', state: 'ok' }],
    };
    a.content.messages.push(reply);
    broadcast({ type: 'messages', paneIds: [paneId], sessionId, messages: [reply] });
    a.agent = { ...a.agent, status: 'idle', lastActivityAt: Date.now() };
    ws.workspaceAgent = a.agent;
    broadcast({ type: 'workspace-agent', agent: a.agent });
  }, 2500);
}

// ---- routes ----
const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const path = url.pathname;
  const m = req.method;
  console.log(m, path);

  if (m === 'POST' && path === '/lan/pair') {
    const body = await readBody(req);
    if (!body || typeof body.code !== 'string' || !body.code) return json(res, 401, { error: 'Wrong or expired code' });
    if (typeof body.deviceName === 'string' && body.deviceName) lan.me.name = body.deviceName;
    return json(res, 200, lan.pair);
  }
  if (!/^Bearer \S+/.test(req.headers.authorization ?? '')) {
    res.setHeader('WWW-Authenticate', 'Bearer');
    return json(res, 401, { error: 'unauthorized' });
  }

  if (m === 'GET' && path === '/api/lan/me') return json(res, 200, lan.me);
  if (m === 'GET' && path === '/api/state') return json(res, 200, { ...state, updatedAt: Date.now() });

  if (m === 'GET' && path === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(`data: ${JSON.stringify({ type: 'state', state: { ...state, updatedAt: Date.now() } })}\n\n`);
    for (const w of state.workspaces) res.write(`data: ${JSON.stringify({ type: 'workspace-agent', agent: w.workspaceAgent })}\n\n`);
    clients.add(res);
    const ping = setInterval(() => res.write(': keep-alive\n\n'), 15_000);
    req.on('close', () => { clearInterval(ping); clients.delete(res); });
    return;
  }

  let r;
  if (m === 'GET' && (r = path.match(/^\/api\/workspaces\/([^/]+)\/agent$/))) {
    const a = agents[decodeURIComponent(r[1])];
    return a ? json(res, 200, a) : json(res, 404, { error: 'No such workspace' });
  }
  if (m === 'POST' && (r = path.match(/^\/api\/workspaces\/([^/]+)\/agent\/messages$/))) {
    const id = decodeURIComponent(r[1]);
    const body = await readBody(req);
    if (!agents[id]) return json(res, 404, { error: 'No such workspace' });
    if (!body || typeof body.text !== 'string' || !body.text.trim()) return json(res, 400, { error: 'text is required' });
    fakeReply(id, body.text.trim());
    return json(res, 200, { ok: true });
  }
  if (m === 'GET' && (r = path.match(/^\/api\/orchestrators\/([^/]+)\/plan$/))) {
    const o = findOrch(decodeURIComponent(r[1]));
    return o?.plan ? json(res, 200, o.plan) : json(res, 404, { error: 'No plan reported yet' });
  }
  if (m === 'GET' && path === '/api/workspaces/known') return json(res, 200, known);
  if (m === 'POST' && path === '/api/workspaces') {
    const body = await readBody(req);
    const root = typeof body?.root === 'string' ? body.root.trim().replace(/\/+$/, '') : '';
    if (!root || root.includes('..')) return json(res, 400, { error: 'Not a path' });
    if (!root.startsWith('~/code/')) return json(res, 403, { error: `${root} is outside your home folder. Open a repo under ~/code/.` });
    const open = state.workspaces.find((w) => w.root === root);
    if (open) return json(res, 409, { error: `${root} is already open`, workspaceId: open.id });
    const name = root.split('/').pop();
    const id = `ws-${name}`;
    state.workspaces.push({
      id, name, root, orchestrators: [], closedSessions: [],
      workspaceAgent: { workspaceId: id, sessionId: null, status: 'starting', queued: 0, error: null, lastActivityAt: Date.now() },
      scheduled: { reminders: [], routines: [] }, profile: { state: 'ready', name },
    });
    agents[id] = { agent: state.workspaces.at(-1).workspaceAgent, paneId: `agent:${id}`, content: { mode: 'transcript', sessionId: `wa-${id}`, messages: [] } };
    known.known = known.known.filter((k) => k.root !== root);
    broadcast({ type: 'state', state: { ...state, updatedAt: Date.now() } });
    return json(res, 200, { workspaceId: id, root });
  }
  return json(res, 404, { error: 'Not found' });
});

server.listen(PORT, HOST, () => {
  console.log(`fake Shephrd LAN server on http://${HOST}:${PORT}`);
  console.log(`pair with: shephrd-mobile://pair?url=http://${HOST}:${PORT}&code=DEMO`);
});
