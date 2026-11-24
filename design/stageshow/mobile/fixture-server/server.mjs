// Fake Shephrd LAN listener for screenshotting mobile/ in a simulator. Plain Node 24, no dependencies.
// Serves fixtures/*.json on 127.0.0.1:4877 over plain HTTP. Any Bearer token is accepted; any pairing code works.
// Never touches the real server (4848/4849) or any Shephrd data dir.
import { createServer } from 'node:http';
import { readFileSync, existsSync, statSync, mkdirSync, writeFileSync, readdirSync, copyFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT ?? 4877);
if ([3000, 4848, 4849].includes(PORT)) throw new Error(`refusing port ${PORT}: reserved for the real server`);

const SEND_DELAY_MS = Number(process.env.SEND_DELAY_MS ?? 0);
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
const overview = rebase(load('overview.json'));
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
const MEDIA_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', mp4: 'video/mp4', mov: 'video/quicktime', m4v: 'video/x-m4v', webm: 'video/webm' };
const findOrch = (id) => state.workspaces.flatMap((w) => w.orchestrators).find((o) => o.id === id);
let seq = 0;

// Lines of the user's message that carry an image or video (a markdown image or a bare path), repeated in the reply so
// the agent side of inline chat media can be checked too.
function mediaEcho(text) {
  const lines = text.split('\n').filter((l) => /!\[[^\]]*\]\(|(?:^|\s)(?:\/|~\/)\S+\.(?:png|jpe?g|gif|webp|heic|mp4|mov|m4v|webm)\b/i.test(l));
  return lines.length ? `\n\nHere is what you sent:\n\n${lines.join('\n\n')}` : '';
}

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
      text: `On it. I've passed that to the right Session and I'll report back here when it moves.\n\n- Workspace: **${ws.name}**\n- Sessions open: ${ws.orchestrators.filter((o) => !o.completedAt).length}${mediaEcho(text)}`,
      tools: [{ name: 'message_project', state: 'ok' }],
    };
    a.content.messages.push(reply);
    broadcast({ type: 'messages', paneIds: [paneId], sessionId, messages: [reply] });
    a.agent = { ...a.agent, status: 'idle', lastActivityAt: Date.now() };
    ws.workspaceAgent = a.agent;
    broadcast({ type: 'workspace-agent', agent: a.agent });
  }, 2500);
}

// Chat attachments (`POST /api/workspaces/:id/uploads`, server/src/uploads/uploads.ts): the raw bytes are stored as is
// (the real server also converts HEIC and strips metadata) under a /tmp/claude-* dir, so `/api/media` serves them back.
// UPLOAD_DELAY_MS slows each upload down (to see the progress ring); UPLOAD_FAIL=n fails every n-th upload with a 500
// (to see retry).
const UPLOADS = '/tmp/claude-shephrd-fixture/uploads';
// Sample images for the media viewers (chat images, a Needs-you card's screenshots): media/ is copied under the /tmp/claude-*
// root `/api/media` serves, so fixtures can name them as `/tmp/claude-shephrd-fixture/media/<file>`.
const MEDIA = '/tmp/claude-shephrd-fixture/media';
mkdirSync(MEDIA, { recursive: true });
for (const f of readdirSync(join(dirname(fileURLToPath(import.meta.url)), 'media'))) {
  copyFileSync(join(dirname(fileURLToPath(import.meta.url)), 'media', f), join(MEDIA, f));
}
const UPLOAD_DELAY_MS = Number(process.env.UPLOAD_DELAY_MS ?? 0);
const UPLOAD_FAIL = Number(process.env.UPLOAD_FAIL ?? 0);
let uploadCount = 0;
async function readRaw(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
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
    const attachments = Array.isArray(body?.attachments) ? body.attachments : [];
    if (attachments.some((p) => typeof p !== 'string' || !p.startsWith(`${UPLOADS}/${id}/`) || p.includes('..'))) return json(res, 400, { error: 'no such upload' });
    const text = typeof body?.text === 'string' ? body.text.trim() : '';
    if (!text && !attachments.length) return json(res, 400, { error: 'text is required' });
    // A message with "fail send" in it is refused after SEND_DELAY_MS (default 0), so the composer's restore + Retry can be shot.
    if (SEND_DELAY_MS) await new Promise((r) => setTimeout(r, SEND_DELAY_MS));
    if (/fail send/i.test(text)) return json(res, 409, { error: "The Workspace agent isn't running." });
    // As the real server's `withAttachments`: the text, a blank line, then each path on its own line.
    fakeReply(id, [text, attachments.join('\n')].filter(Boolean).join('\n\n'));
    return json(res, 200, { ok: true });
  }
  if (m === 'POST' && (r = path.match(/^\/api\/workspaces\/([^/]+)\/uploads$/))) {
    const id = decodeURIComponent(r[1]);
    if (!agents[id]) return json(res, 404, { error: 'Workspace not found' });
    const type = (req.headers['content-type'] ?? '').split(';')[0].trim();
    const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/heic': 'jpg', 'image/webp': 'png' }[type];
    if (!ext) return json(res, 415, { error: 'Content-Type must be one of image/png, image/jpeg, image/heic, image/webp' });
    const bytes = await readRaw(req);
    if (bytes.length > 15 * 1024 * 1024) return json(res, 413, { error: 'over 15 MB' });
    if (UPLOAD_DELAY_MS) await new Promise((r) => setTimeout(r, UPLOAD_DELAY_MS));
    if (UPLOAD_FAIL && ++uploadCount % UPLOAD_FAIL === 0) return json(res, 500, { error: 'fixture: failed on purpose (UPLOAD_FAIL)' });
    mkdirSync(`${UPLOADS}/${id}`, { recursive: true });
    const file = `${UPLOADS}/${id}/${randomBytes(8).toString('hex')}.${ext}`;
    writeFileSync(file, bytes);
    return json(res, 200, { id: file.split('/').pop().split('.')[0], path: file, url: `/api/media?path=${encodeURIComponent(file)}`, contentType: ext === 'png' ? 'image/png' : 'image/jpeg', bytes: bytes.length, width: null, height: null });
  }
  if (m === 'GET' && (r = path.match(/^\/api\/orchestrators\/([^/]+)\/plan$/))) {
    const o = findOrch(decodeURIComponent(r[1]));
    return o?.plan ? json(res, 200, o.plan) : json(res, 404, { error: 'No plan reported yet' });
  }
  // QA media (`/api/media?path=`), with the real server's rule (server/src/media/media.ts): only image and video files
  // under a /tmp/claude-* scratch dir; anything else is a 404.
  if (m === 'GET' && path === '/api/media') {
    const file = url.searchParams.get('path') ?? '';
    const type = MEDIA_TYPES[file.split('.').pop()?.toLowerCase() ?? ''];
    if (!type || !/^\/(?:private\/)?tmp\/claude-[^/]+\//.test(file) || file.includes('..') || !existsSync(file) || !statSync(file).isFile()) {
      return json(res, 404, { error: 'Not found' });
    }
    res.writeHead(200, { 'Content-Type': type });
    return res.end(readFileSync(file));
  }
  // The Overview's feeds (fixtures/overview.json): "Needs you" per Workspace, standups, artifacts.
  if (m === 'GET' && (r = path.match(/^\/api\/workspaces\/([^/]+)\/attention$/))) {
    return json(res, 200, overview.attention[decodeURIComponent(r[1])] ?? []);
  }
  // A card's Merge (the real route: server/src/workspace-agent/routes.ts). Refuses a blocked PR or a different `url`, like the
  // real one; a PR whose title has "fail merge" in it fails, so the inline error can be shot. A merged card leaves the feed.
  if (m === 'POST' && path === '/api/attention/merge') {
    const body = await readBody(req);
    const ws = Object.keys(overview.attention).find((k) => overview.attention[k].some((i) => i.id === body?.id));
    const item = ws ? overview.attention[ws].find((i) => i.id === body.id) : null;
    if (!item?.pr) return json(res, 400, { error: 'not a PR item' });
    if (body.url && body.url !== item.pr.url) return json(res, 400, { error: `That card's PR is ${item.pr.url}, not ${body.url}.` });
    if (item.mergeBlocker) return json(res, 400, { error: `It can't be merged: ${item.mergeBlocker}.` });
    await new Promise((ok) => setTimeout(ok, 1500));
    if (/fail merge/i.test(item.pr.title)) return json(res, 400, { error: 'Pull request is not mergeable: the base branch policy requires a review.' });
    overview.attention[ws] = overview.attention[ws].filter((i) => i.id !== item.id);
    broadcast({ type: 'attention', workspaceId: ws, items: overview.attention[ws] });
    return json(res, 200, { ok: true, output: `Merged ${item.pr.url}` });
  }
  if (m === 'GET' && path === '/api/standups') return json(res, 200, overview.standups);
  if (m === 'GET' && path === '/api/artifacts') return json(res, 200, overview.artifacts[url.searchParams.get('workspace')] ?? []);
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
