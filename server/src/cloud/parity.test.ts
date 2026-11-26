import assert from 'node:assert/strict';
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { after, before, describe, test } from 'node:test';
import express from 'express';

/**
 * The cloud parity contract (#192): every tool the shephrd plugin lists, and every hook event its `hooks.json` names,
 * works from a cloud box the way it works from a local pane, and a tool or event this suite has no fixture for fails it.
 *
 * - Tools: the real plugin MCP server (`plugins/claude-code/mcp/shephrd-mcp.mjs`) runs as Claude Code runs it in a box
 *   (`SHEPHRD_CLOUD=1`, a temp HOME): `tools/list` is the list, each tool is called, its call line goes into the box
 *   outbox, `CloudBridge` over a `FakeProvider` reads it and runs it through `calls.ts runCall` on loopback to this
 *   server's **real routers** (`apiRouter` + `ideasRouter` behind `localOnly`, mounted as `index.ts` mounts them), and the
 *   reply comes back through the inbox to the plugin. The same tool is then called by the same plugin in local mode
 *   (`HERDR_PANE_ID` = the same pane, straight to the routes) and the two results must have the same shape (or the same
 *   error). Where a local call can't happen (request_secret's value only goes into a box), the documented shape is
 *   asserted instead.
 * - Hook events: each command `hooks.json` lists for the event runs as `sh -c` with that event's sample stdin in cloud
 *   mode; every event must put a `hook` line in the outbox that the bridge delivers to `/api/hooks/claude`, and the
 *   prompt.mjs events must round-trip a card through the inbox (answered through the real `/api/prompts/:id/answer`).
 *
 * Results are written to `docs/reports/cloud-parity.{md,html}` (only when they change), so the table can't drift.
 *
 * Only herdr (a fake unix socket speaking its NDJSON protocol) and Instabox (`FakeProvider`, boxes are temp folders:
 * `fake-box.ts`) are stood in. No real box, no herdr, no port 4848, no live `~/.shephrd`: HOME, the data dir, the ideas
 * folder and the herdr socket all live in one temp dir. The headless Workspace agent never starts: the Workspace has
 * no folder except while a spawn runs (`withRoot`), and `report()` returns early for a Workspace with no folder.
 */

const repo = path.resolve(import.meta.dirname, '../../..');
const pluginRoot = path.join(repo, 'plugins/claude-code');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-parity-')));
const macHome = path.join(tmp, 'mac-home');
fs.mkdirSync(macHome, { recursive: true });
process.env.HOME = macHome;
process.env.SHEPHRD_DATA_DIR = path.join(tmp, 'data');
fs.mkdirSync(process.env.SHEPHRD_DATA_DIR, { recursive: true });
process.env.HERDR_SOCKET_PATH = path.join(tmp, 'h.sock');
process.env.SHEPHRD_HERDR_AUTOSTART = '0';
process.env.SHEPHRD_ARTIFACT_TMP_ROOTS = '';
process.env.SHEPHRD_IDEAS_DIR = path.join(macHome, 'ideas');
process.env.SHEPHRD_CLOUD_SNAPSHOT = 'parity-snapshot';
process.env.SHEPHRD_CLOUD_MAX = '20';
delete process.env.SHEPHRD_MEMORY_EMBEDDINGS;
delete process.env.HERDR_PANE_ID;

// The server listens before its modules load, so `config.port` (the cloud singleton's loopback) is this server's port.
const server = http.createServer();
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const port = (server.address() as AddressInfo).port;
process.env.SHEPHRD_PORT = String(port);

const { fakeBoxes, newBoxHome } = await import('./fake-box.ts');
const { CloudBridge } = await import('./bridge.ts');
const { CLOUD_CALLS, NOT_YET, httpLoopback } = await import('./calls.ts');
const { cloud } = await import('./session.ts');
const { localOnly } = await import('../http/guard.ts');
const { apiRouter } = await import('../http/routes.ts');
const { ideasRouter } = await import('../ideas/routes.ts');
const { Fleet } = await import('../fleet.ts');
const { pendingPrompts } = await import('../prompts/pending.ts');
const { secretRequests } = await import('../secrets/requests.ts');
const { BOX_ENV_PATH } = await import('./envwrite.ts');
const { contextJson } = await import('./prework.ts');
const { OUTBOX_PROTOCOL_VERSION } = await import('@shephrd/shared');

// ---- herdr: a fake socket over a live raw snapshot --------------------------------------------------------------

const boxes = fakeBoxes();
const provider = boxes.provider;
const opts = (name: string) => ({ name, snapshot: null, template: 't', vcpus: 2, memMib: 4096, env: {}, secrets: [], meta: { shephrd: '1' }, autoSuspendMin: 10, deleteAfterHours: 24 });
const projectBox = (await provider.create(opts('parity-project'))).id;
const wsBox = (await provider.create(opts('parity-workspace'))).id;
boxes.homes.set(projectBox, newBoxHome(tmp, 'box-project'));
boxes.homes.set(wsBox, newBoxHome(tmp, 'box-workspace'));
const PROJECT_PANE = 'wP:p2';
const WS_PANE = 'wP:p1';

/** The Workspace's checkout: a git repo whose origin names a GitHub repo (never fetched: no branch to look up). */
const wsRoot = path.join(tmp, 'repo');
fs.mkdirSync(wsRoot);
spawnSync('git', ['init', '-q', '-b', 'main', wsRoot]);
spawnSync('git', ['-C', wsRoot, 'remote', 'add', 'origin', 'https://github.com/makerdock/parity-fixture.git']);

const projectTokens = { shephrd_parent: 'wP', shephrd_request: 'r_parity', shephrd_kind: 'feature', shephrd_runner: 'cloud', shephrd_box: projectBox };
const wsTokens = { shephrd_level: 'workspace' };
const raw = {
  version: 'test',
  protocol: 19,
  workspaces: [{ workspace_id: 'wP', label: 'parity', number: 1, agent_status: 'working', tab_count: 2, pane_count: 2 }],
  tabs: [
    { tab_id: 'wP:t1', workspace_id: 'wP', label: 'Workspace agent', number: 1, agent_status: 'working', pane_count: 1 },
    { tab_id: 'wP:t2', workspace_id: 'wP', label: '☁︎ Parity Project', number: 2, agent_status: 'working', pane_count: 1 },
  ],
  panes: [
    { pane_id: WS_PANE, tab_id: 'wP:t1', workspace_id: 'wP', cwd: wsRoot, agent_status: 'working', tokens: wsTokens },
    { pane_id: PROJECT_PANE, tab_id: 'wP:t2', workspace_id: 'wP', cwd: wsRoot, agent_status: 'working', tokens: projectTokens },
  ] as Record<string, unknown>[],
  layouts: [],
  agents: [
    { agent: 'claude', agent_status: 'working', cwd: wsRoot, pane_id: WS_PANE, tab_id: 'wP:t1', workspace_id: 'wP', tokens: wsTokens },
    { agent: 'claude', agent_status: 'working', cwd: wsRoot, pane_id: PROJECT_PANE, tab_id: 'wP:t2', workspace_id: 'wP', tokens: projectTokens },
  ] as Record<string, unknown>[],
};
const herdrCalls: string[] = [];
let tabN = 10;
function herdr(method: string, p: Record<string, any>): unknown {
  herdrCalls.push(method);
  switch (method) {
    case 'session.snapshot':
      return { snapshot: raw };
    case 'tab.create': {
      const n = ++tabN;
      const tab = { tab_id: `wP:t${n}`, workspace_id: 'wP', label: p.label ?? '', number: n, agent_status: 'idle', pane_count: 1 };
      raw.tabs.push(tab);
      raw.panes.push({ pane_id: `wP:p${n}`, tab_id: tab.tab_id, workspace_id: 'wP', cwd: p.cwd ?? wsRoot, agent_status: 'idle', tokens: {} });
      return { tab: { tab_id: tab.tab_id }, root_pane: { pane_id: `wP:p${n}` } };
    }
    case 'pane.read':
      return { read: { text: '❯ ' } };
    case 'agent.get':
      return { agent: { agent: 'claude', interactive_ready: true, agent_status: 'idle' } };
    case 'pane.report_metadata':
    case 'pane.report_agent':
    case 'pane.send_text':
    case 'pane.send_keys':
    case 'agent.prompt':
    case 'agent.start':
    case 'tab.close':
    case 'pane.close':
      return {};
    default:
      throw Object.assign(new Error(`fake herdr has no ${method}`), { code: 'unsupported' });
  }
}
const herdrServer = net.createServer((sock) => {
  let buf = '';
  sock.setEncoding('utf8');
  sock.on('data', (chunk: string) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      const req = JSON.parse(line);
      try {
        sock.write(`${JSON.stringify({ id: req.id, result: herdr(req.method, req.params ?? {}) })}\n`);
      } catch (err) {
        sock.write(`${JSON.stringify({ id: req.id, error: { code: (err as { code?: string }).code ?? 'error', message: (err as Error).message } })}\n`);
      }
    }
  });
  sock.on('error', () => {});
});
await new Promise<void>((r) => herdrServer.listen(process.env.HERDR_SOCKET_PATH, r));

// ---- the server: the real Fleet model over that snapshot, the real routers ----------------------------------------

// The process-wide cloud runner (spawned Worker boxes) runs on the fake provider too: made here, before any route can.
const rt = cloud(provider);
const fleet = new Fleet();
// Off: the Workspace profiler (git fetch), the logo finder (a headless Claude run) and Status checks (a model run).
const quiet = fleet as unknown as Record<string, unknown>;
const silence = (o: unknown, methods: string[]) => {
  for (const m of methods) (o as Record<string, unknown>)[m] = () => null;
};
silence(quiet.profiler, ['observe', 'refreshAll']);
silence(quiet.logos, ['observe']);
silence(quiet.statusChecks, ['checkSoon', 'start']);
let refreshes = 0;
fleet.refreshNow = () => void refreshes++;
await fleet.sync();
const ws = fleet.state.workspaces.find((w) => w.id === 'wP')!;
assert.ok(ws, 'the fixture Workspace is built');
assert.equal(fleet.orchestratorOf(WS_PANE)?.level, 'workspace');
assert.equal(fleet.orchestratorOf(PROJECT_PANE)?.level, 'project');
assert.deepEqual(fleet.orchestratorOf(PROJECT_PANE)?.session?.cloud, { box: projectBox, provider: 'instabox' });
ws.root = null as unknown as string;

const app = express();
app.disable('x-powered-by');
/** Every request the app got, whoever made it (the bridge's loopback, a local plugin or hook). */
const appSeen: { pane: string | undefined; method: string; route: string }[] = [];
app.use((req, _res, next) => {
  appSeen.push({ pane: req.headers['x-shephrd-pane'] as string | undefined, method: req.method, route: req.originalUrl });
  next();
});
app.use(localOnly);
const api = apiRouter(fleet);
api.use(ideasRouter(fleet));
app.use('/api', api);
server.on('request', app);

/** Every loopback request the bridge (or a handler) made, as the mirror pane. */
const seen: { paneId: string; method: string; route: string; status: number; event?: string }[] = [];
const real = httpLoopback(() => port);
const bridge = new CloudBridge(provider, {
  loopback: async (req) => {
    const res = await real(req);
    seen.push({ paneId: req.paneId, method: req.method, route: req.route, status: res.status, event: typeof req.body?.event === 'string' ? req.body.event : undefined });
    return res;
  },
  reportState: async () => {},
});
bridge.track(projectBox, PROJECT_PANE);
bridge.track(wsBox, WS_PANE);
const pump = setInterval(() => void bridge.tick(), 30);

/** A request to the app as the Mac app or a phone would make it (no pane). */
async function appCall(method: string, route: string, body?: unknown, pane?: string): Promise<{ status: number; body: any }> {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Shephrd': '1', ...(pane ? { 'X-Shephrd-Pane': pane } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

// ---- the plugin, as Claude Code runs it -------------------------------------------------------------------------

interface Mcp {
  rpc(method: string, params?: unknown): Promise<any>;
  call(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }>;
  child: ChildProcess;
}
const children: ChildProcess[] = [];
function plugin(env: Record<string, string>, cwd: string): Mcp {
  const child = spawn(process.execPath, [path.join(pluginRoot, 'mcp/shephrd-mcp.mjs')], { env: { PATH: process.env.PATH, ...env }, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  children.push(child);
  child.stderr!.on('data', () => {});
  const lines = readline.createInterface({ input: child.stdout! });
  const waiting = new Map<number, (v: any) => void>();
  lines.on('line', (l) => {
    const msg = JSON.parse(l);
    waiting.get(msg.id)?.(msg);
  });
  let n = 0;
  const rpc = (method: string, params?: unknown) =>
    new Promise<any>((resolve) => {
      const id = ++n;
      waiting.set(id, resolve);
      child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  return {
    rpc,
    child,
    call: async (name, args) => {
      const out = await rpc('tools/call', { name, arguments: args });
      return { text: out.result.content[0].text as string, isError: out.result.isError === true };
    },
  };
}
const inBox = (box: string) => plugin({ HOME: boxes.homes.get(box)!, SHEPHRD_CLOUD: '1' }, boxes.homes.get(box)!);
const local = (pane: string) => plugin({ HOME: macHome, HERDR_PANE_ID: pane, SHEPHRD_PORT: String(port) }, wsRoot);
const mcp = {
  cloud: { project: inBox(projectBox), workspace: inBox(wsBox) },
  local: { project: local(PROJECT_PANE), workspace: local(WS_PANE) },
};

// ---- result shapes ----------------------------------------------------------------------------------------------

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return { text: text.split('\n')[0]! };
  }
};

/** Where two results differ in shape: key sets and leaf types, recursively; `null` and `[]` match anything. */
function shapeDiff(a: unknown, b: unknown, ignore: string[], at = '$'): string | null {
  if (a === null || b === null || a === undefined || b === undefined) return null;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return `${at}: array vs ${Array.isArray(a) ? typeof b : typeof a}`;
    return a.length && b.length ? shapeDiff(a[0], b[0], ignore, `${at}[0]`) : null;
  }
  if (typeof a !== typeof b) return `${at}: ${typeof a} vs ${typeof b}`;
  if (typeof a !== 'object') return null;
  const keys = (o: object) => Object.keys(o).filter((k) => !ignore.includes(k) && (o as Record<string, unknown>)[k] !== undefined).sort();
  const ka = keys(a as object);
  const kb = keys(b as object);
  if (ka.join() !== kb.join()) return `${at}: keys [${ka.join(', ')}] vs [${kb.join(', ')}]`;
  for (const k of ka) {
    const d = shapeDiff((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], ignore, `${at}.${k}`);
    if (d) return d;
  }
  return null;
}

/** A route as the report shows it: query dropped, ids generalised. */
const routeOf = (r: string) =>
  r
    .split('?')[0]!
    .replace(/\/rm-[A-Za-z0-9-]+/g, '/:id')
    .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '/:id')
    .replace(/\/(?:wP|w\w+)%3A\w+/g, '/:pane')
    .replace(/\/ideas\/[^/]+\/graduate/, '/ideas/:id/graduate');

// ---- the fixture table: one entry per tool --------------------------------------------------------------------

type Caller = 'project' | 'workspace';
interface Ctx {
  n: number;
  secret: string;
}
interface Fixture {
  /** Whose box calls it: a Project agent's, or (for the Workspace-only tools) the Workspace agent's. */
  caller: Caller;
  args(ctx: Ctx): Record<string, unknown> | Promise<Record<string, unknown>>;
  /** Args for the local call when they must differ (a box path vs inline content). Default: a fresh `args`. */
  localArgs?(ctx: Ctx): Record<string, unknown> | Promise<Record<string, unknown>>;
  /** The expected outcome in a box. An error is only parity when the local call gives the same error. */
  expect: 'ok' | { error: RegExp };
  /** `false`: no local call is possible; `check` asserts the documented shape instead. */
  local?: false;
  /** Keys whose presence legitimately differs between the two calls (named in the notes). */
  ignore?: string[];
  /** The Workspace has its folder for this call (spawning needs a checkout to clone from). */
  withRoot?: boolean;
  /** Runs beside the cloud call (answering a card the call waits on). */
  during?(ctx: Ctx): Promise<void>;
  check?(result: any, ctx: Ctx): void;
  /** Undo what a successful call made (both the box's and the local one). */
  cleanup?(result: any): Promise<void>;
  kind?: string;
  note: string;
}

const until = async <T>(f: () => T | null | undefined | Promise<T | null | undefined>, ms = 15_000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 25));
  }
};

/** A reminder made through the real route, for the tools that act on one. */
const reminder = async (ctx: Ctx) => {
  const r = await appCall('POST', '/api/mcp/reminders', { title: `Parity reminder ${++ctx.n}`, task: 'check the suite', when: '3d' }, WS_PANE);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return String(r.body.id ?? r.body.reminder?.id);
};
/** An alignment interview of the Project, started the way the app starts one. */
const alignment = async () => {
  const r = await appCall('POST', '/api/alignments', { orchestratorId: 'wP:t2', topic: 'Parity' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return String(r.body.id);
};
/** A box file to publish or attach. */
const boxFile = (rel: string, data: string | Buffer) => {
  const full = path.join(boxes.homes.get(projectBox)!, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, data);
  return full;
};
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

const FIXTURES: Record<string, Fixture> = {
  hierarchy: { caller: 'project', args: () => ({}), expect: 'ok', check: (r) => assert.deepEqual([r.you.paneId, r.you.level], [PROJECT_PANE, 'project']), note: 'Scope as the mirror pane: the box is the Project agent.' },
  read_agent: { caller: 'project', args: () => ({ paneId: PROJECT_PANE, lines: 20 }), expect: 'ok', note: 'Its own pane; read through herdr.' },
  message_project: { caller: 'workspace', args: () => ({ orchestrator: 'wP:t2', text: 'Parity check: carry on.' }), expect: 'ok', check: (r) => assert.equal(r.delivered, PROJECT_PANE), note: 'Workspace-level caller (Workspace-only tool).' },
  start_project: {
    caller: 'workspace',
    args: (c) => ({ prompt: `Parity child Project ${++c.n}`, label: `Parity child ${c.n}` }),
    expect: 'ok',
    withRoot: true,
    check: (r) => assert.match(r.paneId, /^wP:p\d+$/),
    note: 'Workspace-level caller (403 for a Project caller, locally too: asserted separately). Detached handler.',
  },
  spawn_worker: {
    caller: 'project',
    args: (c) => ({ title: `Parity slice ${++c.n}`, brief: 'Do the parity slice.' }),
    expect: 'ok',
    withRoot: true,
    check: (r) => assert.match(String(r.box), /^box-\d+$/),
    note: 'From a cloud Project both ways: a sibling Worker box (FakeProvider) and its ☁︎ tab. Detached handler.',
  },
  start_idea_from_description: {
    caller: 'project',
    args: (c) => ({ description: 'A parity idea: check every tool from a box.', name: `parity-idea-${++c.n}` }),
    expect: 'ok',
    note: 'Named, so no model call; its planning agent fails to start on the fake herdr (agentError), the same both ways.',
  },
  graduate_idea: { caller: 'project', args: () => ({ id: 'parity-idea-1' }), expect: { error: /HTTP 404/ }, note: 'Same as local (pre-existing 404: the plugin calls a route the server does not mount).' },
  report_plan: { caller: 'project', args: () => ({ title: 'Parity plan', waves: [{ title: 'Wave 1', todos: [{ id: 't1', title: 'Parity', status: 'running' }] }] }), expect: 'ok', check: (r) => assert.equal(r.todos, 1), note: '' },
  report_to_workspace: {
    caller: 'project',
    args: () => ({ status: 'started', summary: 'Parity suite running.', media: [boxFile('shots/parity.png', PNG)] }),
    localArgs: () => ({ status: 'started', summary: 'Parity suite running.' }),
    expect: 'ok',
    ignore: ['media', 'mediaSkipped', 'warning'],
    check: (r) => assert.equal(r.media, 1, 'the box screenshot was pulled into the media store'),
    note: 'In the box with a media path (pulled from the box); locally without (`media` / `warning` differ by design).',
  },
  answer_question: { caller: 'workspace', args: () => ({ question: 'Is parity checked?', answer: 'Yes, by this suite.' }), expect: 'ok', note: 'Workspace-level caller (Workspace-only tool).' },
  ask_decision: {
    caller: 'workspace',
    args: () => ({ question: 'Ship the parity suite to the root branch today?', choices: [{ label: 'Ship', recommended: true }, { label: 'Wait' }] }),
    localArgs: () => ({ question: 'Which colour should the billing page header use?', choices: [{ label: 'Blue', recommended: true }, { label: 'Green' }] }),
    expect: 'ok',
    note: 'Workspace-level caller (Workspace-only tool). Two unrelated questions, so neither call dedupes into the other’s card.',
  },
  list_open_cards: { caller: 'project', args: () => ({}), expect: 'ok', note: '' },
  request_secret: {
    caller: 'project',
    args: () => ({ name: 'PARITY_API_KEY', why: 'The parity suite needs a key.' }),
    expect: 'ok',
    local: false,
    during: async (c) => {
      const req = await until(() => secretRequests.forWorkspace('wP')[0]);
      const r = await appCall('POST', `/api/secrets/${req.id}/answer`, { value: c.secret });
      assert.equal(r.status, 200, JSON.stringify(r.body));
    },
    check: (r, c) => {
      assert.deepEqual(r, { saved: true, name: 'PARITY_API_KEY', path: BOX_ENV_PATH });
      const env = fs.readFileSync(path.join(boxes.homes.get(projectBox)!, '.config/shephrd/env'), 'utf8');
      assert.ok(env.includes(`PARITY_API_KEY=${c.secret}`), 'the value is in the box env file');
    },
    kind: 'handler (open → poll → close)',
    note: 'No local twin: for a cloud caller the value only goes into the box. Answered through the SecretRequests API; documented shape `{saved, name, path}`.',
  },
  publish_artifact: {
    caller: 'project',
    args: () => ({ title: 'Parity page', path: boxFile('site/index.html', '<!doctype html><h1>Parity</h1>') }),
    localArgs: () => ({ title: 'Parity page', content: '<!doctype html><h1>Parity</h1>' }),
    expect: 'ok',
    check: (r) => assert.match(r.id ?? r.artifact?.id, /^art-/),
    note: 'In the box by `path` (pulled from the box); locally by `content`.',
  },
  list_artifacts: { caller: 'project', args: () => ({}), expect: 'ok', note: '' },
  add_routine: {
    caller: 'project',
    args: () => ({ title: 'Parity routine', question: 'Is the parity suite green?', everyMin: 60 }),
    expect: 'ok',
    // A new routine is due at once and a question check is a model run: cancelled straight away, before the 30 s tick.
    cleanup: async (r) => void (await appCall('POST', `/api/routines/${r.id}/cancel`)),
    note: 'Cancelled right after each call (a question check would run a model at the next tick).',
  },
  add_reminder: { caller: 'workspace', args: (c) => ({ title: `Parity reminder ${++c.n}`, task: 'check the suite', when: '3d' }), expect: 'ok', note: 'Workspace-level caller (reminders are the Workspace agent’s).' },
  list_reminders: { caller: 'workspace', args: () => ({}), expect: 'ok', note: 'Workspace-level caller.' },
  cancel_reminder: { caller: 'workspace', args: async (c) => ({ id: await reminder(c) }), expect: 'ok', note: 'Workspace-level caller; a fresh reminder each way.' },
  snooze_reminder: { caller: 'workspace', args: async (c) => ({ id: await reminder(c), for: '1h' }), expect: 'ok', note: 'Workspace-level caller; a fresh reminder each way.' },
  recall: { caller: 'project', args: () => ({ query: 'parity', limit: 3 }), expect: 'ok', note: '' },
  ask_alignment_question: { caller: 'project', args: async () => ({ alignmentId: await alignment(), text: 'Which tool first?', options: ['hierarchy', 'recall'] }), expect: 'ok', note: 'A fresh interview each way, started as the app starts one.' },
  finish_alignment: { caller: 'project', args: async () => ({ alignmentId: await alignment(), outcome: 'saved' }), expect: 'ok', note: 'A fresh interview each way.' },
  book_meeting: { caller: 'project', args: () => ({ kind: 'review', title: 'Parity review', startsAt: '2030-01-07T10:00:00Z' }), expect: 'ok', note: '' },
  read_playbook: { caller: 'project', args: () => ({ scope: 'global' }), expect: 'ok', note: '' },
  update_playbook: { caller: 'workspace', args: (c) => ({ op: 'append-rule', section: 'Parity', rule: `Parity rule ${++c.n}`, reason: 'the parity suite' }), expect: 'ok', note: 'Workspace-level caller (Workspace-only write).' },
};

// ---- the hook events: one sample stdin per event ------------------------------------------------------------------

const QUESTION = {
  tool_name: 'AskUserQuestion',
  tool_input: { questions: [{ question: 'Which DB?', header: 'DB', multiSelect: false, options: [{ label: 'Postgres', description: 'relational' }, { label: 'SQLite', description: 'file' }] }] },
};
const EVENTS: Record<string, Record<string, unknown>> = {
  SessionStart: { source: 'startup' },
  UserPromptSubmit: { prompt: 'Run the parity suite.' },
  PreToolUse: QUESTION,
  PostToolUse: { tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_response: { stdout: 'ok' } },
  Notification: { message: 'Claude needs your permission to use Bash' },
  PreCompact: { trigger: 'auto' },
  Stop: { stop_hook_active: false },
  SubagentStop: { stop_hook_active: false },
  PermissionRequest: { tool_name: 'Bash', tool_input: { command: 'npm test' }, permission_suggestions: [] },
};

// ---- the report ---------------------------------------------------------------------------------------------------

interface Row {
  name: string;
  route: string;
  kind: string;
  ok: boolean;
  notes: string;
}
const toolRows: Row[] = [];
const hookRows: Row[] = [];

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const mdCell = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');

function writeReport() {
  const all = [...toolRows, ...hookRows];
  const passed = all.filter((r) => r.ok).length;
  const head = `${passed} of ${all.length} green (${toolRows.length} tools from the plugin's \`tools/list\`, ${hookRows.length} hook events from \`hooks/hooks.json\`).`;
  const mdTable = (rows: Row[]) =>
    ['| Name | Route | Kind | Cloud | Notes |', '| --- | --- | --- | --- | --- |', ...rows.map((r) => `| \`${r.name}\` | ${r.route ? `\`${mdCell(r.route)}\`` : ''} | ${mdCell(r.kind)} | ${r.ok ? '✓' : '✗'} | ${mdCell(r.notes)} |`)].join('\n');
  const md = `# Cloud parity\n\nGenerated by \`server/src/cloud/parity.test.ts\` (part of \`npm test\`); do not edit by hand.\n\n${head}\n\nA tool is ✓ when, called from a cloud box (plugin with \`SHEPHRD_CLOUD=1\` → outbox → \`CloudBridge\` over \`FakeProvider\` → \`runCall\` on loopback to the real routers → inbox → plugin), it gives the expected outcome **and** the same result shape (or the same error) as the same tool called locally from the same pane. Workspace-only tools are called from a second box tracked as the Workspace agent's pane. A hook event is ✓ when every command \`hooks.json\` lists for it ran in cloud mode, its outbox lines were delivered through the bridge (a \`hook\` line to \`/api/hooks/claude\`; prompt events: the card round-tripped through the inbox), and every route the same commands reach from a local pane was reached from the box too.\n\n## Tools\n\n${mdTable(toolRows)}\n\n## Hook events\n\n${mdTable(hookRows)}\n`;
  const htmlRows = (rows: Row[]) =>
    rows.map((r) => `<tr><td><code>${esc(r.name)}</code></td><td>${r.route ? `<code>${esc(r.route)}</code>` : ''}</td><td>${esc(r.kind)}</td><td class="${r.ok ? 'ok' : 'bad'}">${r.ok ? '✓' : '✗'}</td><td>${esc(r.notes)}</td></tr>`).join('\n');
  const table = (title: string, rows: Row[]) => `<h2>${title}</h2>\n<table>\n<thead><tr><th>Name</th><th>Route</th><th>Kind</th><th>Cloud</th><th>Notes</th></tr></thead>\n<tbody>\n${htmlRows(rows)}\n</tbody>\n</table>`;
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Cloud parity</title>
<style>
:root { color-scheme: light dark; --bg: #fbfbfa; --fg: #1d1d1f; --muted: #6e6e73; --line: #e3e3e0; --head: #f2f2ef; --ok: #1a7f37; --bad: #cf222e; --code: #efefec; }
@media (prefers-color-scheme: dark) { :root { --bg: #161618; --fg: #ececee; --muted: #9a9aa0; --line: #2c2c30; --head: #1f1f22; --ok: #3fb950; --bad: #f85149; --code: #26262a; } }
* { box-sizing: border-box; }
body { margin: 0; padding: 32px 40px 48px; background: var(--bg); color: var(--fg); font: 14px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; }
h1 { font-size: 22px; margin: 0 0 4px; }
h2 { font-size: 16px; margin: 28px 0 10px; }
p { color: var(--muted); margin: 6px 0; max-width: 980px; }
.sum { color: var(--fg); font-weight: 600; }
table { border-collapse: collapse; width: 100%; max-width: 1280px; }
th, td { text-align: left; vertical-align: top; padding: 7px 10px; border-bottom: 1px solid var(--line); }
th { background: var(--head); font-weight: 600; font-size: 12px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); }
td:nth-child(4) { font-weight: 700; text-align: center; width: 56px; }
td.ok { color: var(--ok); } td.bad { color: var(--bad); }
code { font: 12px ui-monospace, SFMono-Regular, Menlo, monospace; background: var(--code); padding: 1px 5px; border-radius: 4px; }
</style>
</head>
<body>
<h1>Cloud parity</h1>
<p class="sum">${esc(head.replace(/`/g, ''))}</p>
<p>Generated by <code>server/src/cloud/parity.test.ts</code> (part of <code>npm test</code>). A tool is ✓ when, called from a cloud box through the outbox, the bridge and the real routers, it gives the expected outcome and the same result shape (or the same error) as the same tool called locally from the same pane. Workspace-only tools are called from a second box tracked as the Workspace agent's pane. A hook event is ✓ when every command <code>hooks.json</code> lists for it ran in cloud mode, its outbox lines were delivered through the bridge (a <code>hook</code> line to <code>/api/hooks/claude</code>; prompt events: the card round-tripped through the inbox), and every route the same commands reach from a local pane was reached from the box too.</p>
${table('Tools', toolRows)}
${table('Hook events', hookRows)}
</body>
</html>
`;
  const dir = path.join(repo, 'docs/reports');
  fs.mkdirSync(dir, { recursive: true });
  for (const [file, text] of [
    ['cloud-parity.md', md],
    ['cloud-parity.html', html],
  ] as const) {
    const p = path.join(dir, file);
    const old = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
    if (old !== text) fs.writeFileSync(p, text);
  }
}

// ---- the suite ----------------------------------------------------------------------------------------------------

let tools: { name: string }[] = [];
before(async () => {
  for (const m of [...Object.values(mcp.cloud), ...Object.values(mcp.local)]) await m.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'parity', version: '0' } });
  tools = (await mcp.cloud.project.rpc('tools/list', {})).result.tools;
});

after(async () => {
  clearInterval(pump);
  rt.bridge.stop();
  writeReport();
  for (const c of children) {
    c.stdin?.end();
    c.kill();
  }
  server.closeAllConnections();
  server.close();
  herdrServer.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  // The real routers start timers of their own (the calendar, routines, a Project's delivery wait) that would keep this
  // file's process alive after its last test.
  setTimeout(() => process.exit(), 100).unref?.();
  setTimeout(() => process.exit(), 2000);
});

describe('cloud parity: every tool in tools/list', () => {
  test('every listed tool has a fixture and a cloud path, and every fixture names a listed tool', () => {
    const names = tools.map((t) => t.name);
    assert.ok(names.length > 20, `tools/list returned ${names.length} tools`);
    const missing = names.filter((n) => !Object.hasOwn(FIXTURES, n));
    assert.deepEqual(missing, [], `tools with no parity fixture (add one to FIXTURES in parity.test.ts): ${missing.join(', ')}`);
    const stale = Object.keys(FIXTURES).filter((n) => !names.includes(n));
    assert.deepEqual(stale, [], `fixtures for tools the plugin no longer lists: ${stale.join(', ')}`);
    const noPath = names.filter((n) => !Object.hasOwn(CLOUD_CALLS, n) || NOT_YET.has(n));
    assert.deepEqual(noPath, [], `tools with no cloud path (calls.ts CLOUD_CALLS / NOT_YET): ${noPath.join(', ')}`);
  });

  test('the local plugin lists the same tools', async () => {
    const localNames = (await mcp.local.project.rpc('tools/list', {})).result.tools.map((t: { name: string }) => t.name);
    assert.deepEqual(localNames, tools.map((t) => t.name));
  });

  const ctx: Ctx = { n: 0, secret: `parity-${randomBytes(8).toString('hex')}` };
  // Generated per tool at run time: a tool the plugin lists with no fixture gets a failing test of its own too.
  test('each tool from a box: expected outcome, and the same shape as locally', async (t) => {
    for (const { name } of tools) {
      await t.test(name, async () => {
        const fx = FIXTURES[name];
        const row: Row = { name, route: '', kind: '', ok: false, notes: fx?.note ?? 'no fixture' };
        toolRows.push(row);
        assert.ok(fx, `${name}: no parity fixture`);
        const spec = CLOUD_CALLS[name]!;
        row.kind = fx.kind ?? (spec?.handler ? (spec.timeoutMs && spec.timeoutMs > 60_000 ? 'handler (detached)' : 'handler') : spec?.method === 'GET' ? 'request/response' : 'one-way (POST, reply back)');
        if (fx.caller === 'workspace') row.notes = row.notes || 'Workspace-level caller.';
        const pane = fx.caller === 'project' ? PROJECT_PANE : WS_PANE;
        if (fx.withRoot) ws.root = wsRoot;
        try {
          const before = seen.length;
          const args = await fx.args(ctx);
          const [cloudOut] = await Promise.all([mcp.cloud[fx.caller].call(name, args), fx.during?.(ctx)]);
          const ran = seen.slice(before).filter((s) => s.paneId === pane && !s.route.startsWith('/api/hooks/claude'));
          row.route = [...new Set(ran.map((s) => `${s.method} ${routeOf(s.route)}`))].join(', ');
          assert.ok(ran.length > 0, `${name}: the call reached no route`);
          const cloudRes = parse(cloudOut.text);
          if (fx.expect === 'ok') {
            assert.equal(cloudOut.isError, false, `${name} in a box: ${cloudOut.text}`);
            assert.ok(!(cloudRes as { pending?: boolean }).pending, `${name} in a box: no reply in time`);
            fx.check?.(cloudRes, ctx);
            await fx.cleanup?.(cloudRes);
          } else {
            assert.equal(cloudOut.isError, true, `${name} in a box should fail: ${cloudOut.text}`);
            assert.match(cloudOut.text, fx.expect.error);
          }
          assert.doesNotMatch(cloudOut.text, /not yet available in a cloud Session|Unknown tool/, `${name}: no cloud path`);
          if (fx.local !== false) {
            const localOut = await mcp.local[fx.caller].call(name, await (fx.localArgs ?? fx.args)(ctx));
            if (!localOut.isError) await fx.cleanup?.(parse(localOut.text));
            assert.equal(localOut.isError, cloudOut.isError, `${name}: local ${localOut.isError ? 'failed' : 'worked'} (${localOut.text.slice(0, 300)}), the box ${cloudOut.isError ? 'failed' : 'worked'}`);
            if (cloudOut.isError) assert.equal(localOut.text, cloudOut.text, `${name}: a different error locally`);
            else {
              const diff = shapeDiff(cloudRes, parse(localOut.text), fx.ignore ?? []);
              assert.equal(diff, null, `${name}: result shape differs from local at ${diff}\n box:   ${cloudOut.text.slice(0, 400)}\n local: ${localOut.text.slice(0, 400)}`);
            }
          }
          row.ok = true;
        } finally {
          if (fx.withRoot) ws.root = null as unknown as string;
        }
      });
    }
  });

  test('start_project from a Project caller is 403 from a box, as it is locally', async () => {
    const args = { prompt: 'Not mine to start', label: 'Nope' };
    const [box, here] = [await mcp.cloud.project.call('start_project', args), await mcp.local.project.call('start_project', args)];
    assert.equal(box.isError, true);
    assert.match(box.text, /only the Workspace agent can start Projects/);
    assert.equal(box.text, here.text);
    assert.ok(seen.some((s) => s.route === '/api/mcp/projects' && s.paneId === PROJECT_PANE && s.status === 403));
  });
});

describe('cloud parity: every hook event in hooks.json', () => {
  const hooksJson = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'hooks/hooks.json'), 'utf8')).hooks as Record<string, { matcher?: string; hooks: { type: string; command: string; timeout: number }[] }[]>;
  const home = boxes.homes.get(projectBox)!;
  fs.writeFileSync(path.join(home, '.shephrd/context.json'), contextJson({ level: 'project', workspace: 'parity', parent: 'wP', skill: 'shephrd-project' }));
  const outboxLines = () =>
    fs
      .readFileSync(path.join(home, '.shephrd/outbox.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));

  /** A hook command as Claude Code runs it: in the box (cloud mode), or in a local pane straight to the routes. */
  const boxEnv = { HOME: home, SHEPHRD_CLOUD: '1' };
  const paneEnv = { HOME: macHome, HERDR_PANE_ID: PROJECT_PANE, SHEPHRD_PORT: String(port) };
  const run = (command: string, input: unknown, env: Record<string, string>) =>
    new Promise<{ code: number | null; stdout: string; script: string }>((resolve) => {
      const child = spawn('sh', ['-c', command], { env: { PATH: process.env.PATH, CLAUDE_PLUGIN_ROOT: pluginRoot, SHEPHRD_PROMPT_WAIT_S: '20', ...env }, cwd: home, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stdin.end(JSON.stringify(input));
      child.on('exit', (code) => resolve({ code, stdout, script: /hooks\/([\w-]+\.mjs)/.exec(command)?.[1] ?? command }));
    });

  test('every event has a sample input, and every sample names an event hooks.json lists', () => {
    const events = Object.keys(hooksJson);
    assert.deepEqual(events.filter((e) => !Object.hasOwn(EVENTS, e)), [], 'hook events with no parity fixture (add one to EVENTS in parity.test.ts)');
    assert.deepEqual(Object.keys(EVENTS).filter((e) => !events.includes(e)), [], 'fixtures for events hooks.json no longer lists');
  });

  test('each event from a box: an outbox hook line delivered to /api/hooks/claude, prompts through the inbox', async (t) => {
    for (const event of Object.keys(hooksJson)) {
      await t.test(event, async () => {
        const row: Row = { name: event, route: '', kind: 'hook', ok: false, notes: '' };
        hookRows.push(row);
        const sample = EVENTS[event];
        assert.ok(sample, `${event}: no sample input`);
        const input = { session_id: 'parity', hook_event_name: event, cwd: home, ...sample };
        const commands = hooksJson[event]!.filter((g) => !g.matcher || new RegExp(`^(?:${g.matcher})$`).test(String(sample.tool_name ?? ''))).flatMap((g) => g.hooks.filter((h) => h.type === 'command').map((h) => h.command));
        assert.ok(commands.length > 0, `${event}: no command ran`);
        // Hooks fire during a turn: the box is working (after a Stop the bridge only lists an idle box, never reads it,
        // until the Mac sends it something; that is the bridge's design, not a hook path).
        bridge.markWorking(PROJECT_PANE);
        const linesBefore = outboxLines().length;
        const seenBefore = seen.length;
        const prompts = commands.some((c) => c.includes('prompt.mjs'));
        // Claude Code runs an event's hooks side by side; a prompt hook waits on the card, answered here from the app.
        const answer = async () => {
          if (!prompts) return;
          const p = await until(() => pendingPrompts.all().find((x) => x.paneId === PROJECT_PANE));
          const body = p.kind === 'question' ? { answers: p.questions.map((q) => ({ choices: [q.options.at(-1)!.n] })) } : { answers: [{ choices: [p.options.find((o) => o.effect === 'allow')!.n] }] };
          const r = await appCall('POST', `/api/prompts/${p.id}/answer`, body);
          assert.equal(r.status, 200, JSON.stringify(r.body));
        };
        const runAll = async (env: Record<string, string>) => (await Promise.all([Promise.all(commands.map((c) => run(c, input, env))), answer()]))[0];
        const results = await runAll(boxEnv);
        const scripts = [...new Set(results.map((r) => r.script))];
        for (const r of results) assert.equal(r.code, 0, `${event}: ${r.script} exited ${r.code}`);

        const mine = outboxLines().slice(linesBefore);
        assert.ok(mine.length > 0 && mine.every((l) => l.v === OUTBOX_PROTOCOL_VERSION), `${event}: no versioned outbox line`);
        if (scripts.includes('activity.mjs')) {
          assert.ok(mine.some((l) => l.kind === 'hook' && l.body?.event === event), `${event}: no hook line in the outbox`);
          const delivered = await until(() => seen.slice(seenBefore).find((s) => s.route === '/api/hooks/claude' && s.event === event && s.paneId === PROJECT_PANE));
          assert.equal(delivered.status, 200, `${event}: /api/hooks/claude answered ${delivered.status}`);
        }
        if (prompts) assert.ok(mine.some((l) => l.kind === 'call' && l.tool === 'hook_prompt'), `${event}: the prompt hook wrote no hook_prompt call`);
        // Everything that went up was answered 2xx.
        for (const s of seen.slice(seenBefore).filter((x) => x.paneId === PROJECT_PANE)) assert.ok(s.status >= 200 && s.status < 300, `${event}: ${s.method} ${s.route} answered ${s.status}`);
        const routes = [...new Set(seen.slice(seenBefore).filter((s) => s.paneId === PROJECT_PANE).map((s) => `${s.method} ${routeOf(s.route)}`))];
        row.route = routes.join(', ');
        const notes = [`Ran ${scripts.join(', ')}.`];

        // The same commands from a local pane: every route they reach, the box reached too (box-only extras are fine:
        // SessionStart / PreToolUse / PreCompact go upstream only from a box).
        const appBefore = appSeen.length;
        const localResults = await runAll(paneEnv);
        for (const r of localResults) assert.equal(r.code, 0, `${event} locally: ${r.script} exited ${r.code}`);
        const localRoutes = [...new Set(appSeen.slice(appBefore).filter((s) => s.pane === PROJECT_PANE).map((s) => `${s.method} ${routeOf(s.route)}`))];
        // session-start.mjs asks `hierarchy` for the level locally; a box has no Shephrd to ask and reads the same level
        // from ~/.shephrd/context.json (prework, #191), so the output, not the route, is what must match.
        const substituted = scripts.includes('session-start.mjs') ? ['GET /api/mcp/hierarchy'] : [];
        assert.deepEqual(localRoutes.filter((r) => !routes.includes(r) && !substituted.includes(r)), [], `${event}: routes a local pane reaches that the box did not`);
        if (substituted.length) {
          const box = results.find((r) => r.script === 'session-start.mjs')!.stdout;
          assert.deepEqual(JSON.parse(box), JSON.parse(localResults.find((r) => r.script === 'session-start.mjs')!.stdout), `${event}: session-start.mjs prints a different level line than locally`);
          notes.push('Locally it asks GET /api/mcp/hierarchy; the box prints the same level line from context.json.');
        }
        else notes.push(localRoutes.length ? `Local pane reaches the same ${localRoutes.length === routes.length ? 'routes' : `${localRoutes.length} of them (the rest go up from a box only)`}.` : 'A local pane posts nothing for it (box-only upstream).');
        if (prompts) assert.deepEqual(JSON.parse(localResults.find((r) => r.script === 'prompt.mjs')!.stdout), JSON.parse(results.find((r) => r.script === 'prompt.mjs')!.stdout), `${event}: prompt.mjs output differs from local`);

        if (scripts.includes('session-start.mjs')) {
          const out = JSON.parse(results.find((r) => r.script === 'session-start.mjs')!.stdout);
          assert.equal(out.hookSpecificOutput.hookEventName, 'SessionStart');
          assert.match(out.hookSpecificOutput.additionalContext, /you are a Project agent in parity/);
        }
        if (prompts) {
          const out = JSON.parse(results.find((r) => r.script === 'prompt.mjs')!.stdout);
          notes.push('prompt.mjs printed the same decision as locally.');
          assert.ok(routes.includes('POST /api/hooks/claude/prompt') && routes.includes('POST /api/hooks/claude/prompt/:id/poll'), `${event}: the card went up and was polled: ${routes.join(', ')}`);
          if (event === 'PermissionRequest') assert.equal(out.hookSpecificOutput.decision.behavior, 'allow');
          else assert.equal(out.hookSpecificOutput.updatedInput.answers['Which DB?'], 'SQLite');
          notes.push(event === 'PermissionRequest' ? 'Card answered “allow” from the app; the decision came back through the inbox.' : 'AskUserQuestion card answered from the app; the answer came back through the inbox.');
        }
        row.notes = notes.join(' ');
        row.ok = true;
      });
    }
  });
});
