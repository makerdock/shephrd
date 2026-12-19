import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { OUTBOX_PROTOCOL_VERSION } from '@shephrd/shared';
import express from 'express';
import { localOnly } from '../http/guard.ts';
import { CloudBridge } from './bridge.ts';
import { CLOUD_CALLS, MAX_REPLY_BYTES, httpLoopback } from './calls.ts';
import { MAX_ARG_STRING } from './outbox.ts';
import { inboxWriteScript } from './prework.ts';
import { FakeProvider } from './provider.ts';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const pluginDir = path.join(repo, 'plugins/claude-code/mcp');

/**
 * A fake box backed by a real directory: its "home" holds the outbox the plugin writes and the inbox the bridge's exec
 * scripts write into. The read script's offset and the write script's base64 payloads are parsed back out of the
 * scripts, so what is tested is the exact script the real provider would send on stdin.
 */
function fakeBox() {
  const home = mkdtempSync(path.join(tmpdir(), 'shephrd-box-'));
  mkdirSync(path.join(home, '.shephrd/inbox'), { recursive: true });
  writeFileSync(path.join(home, '.shephrd/outbox.jsonl'), '');
  const p = new FakeProvider();
  const scripts: string[] = [];
  p.handlers.push({
    match: 'outbox.jsonl',
    reply: (_box, script) => {
      const m = /tail -c \+(\d+)/.exec(script);
      const offset = m ? Number(m[1]) - 1 : 0;
      const buf = readFileSync(path.join(home, '.shephrd/outbox.jsonl'));
      return { code: 0, stdout: `${buf.length}\n${buf.length > offset ? buf.subarray(offset, offset + 512 * 1024).toString() : ''}`, stderr: '' };
    },
  });
  p.handlers.push({
    match: 'SHEPHRD_INBOX_OK',
    reply: (_box, script) => {
      scripts.push(script);
      for (const m of script.matchAll(/printf %s '([A-Za-z0-9+/=]*)' \| base64 -d > "\$d\/\.([\w-]+)\.tmp" && mv -f "\$d\/\.\2\.tmp" "\$d\/\2\.json"/g)) {
        const tmp = path.join(home, '.shephrd/inbox', `.${m[2]}.tmp`);
        writeFileSync(tmp, Buffer.from(m[1]!, 'base64'));
        renameSync(tmp, path.join(home, '.shephrd/inbox', `${m[2]}.json`));
      }
      return { code: 0, stdout: 'SHEPHRD_INBOX_OK\n', stderr: '' };
    },
  });
  return {
    home,
    p,
    scripts,
    writeLine: (o: unknown) => appendFileSync(path.join(home, '.shephrd/outbox.jsonl'), `${JSON.stringify(o)}\n`),
    reply: (id: string) => {
      try {
        return JSON.parse(readFileSync(path.join(home, '.shephrd/inbox', `${id}.json`), 'utf8'));
      } catch {
        return null;
      }
    },
  };
}

const boxOpts = { name: 'b', snapshot: null, template: 't', vcpus: 2, memMib: 4096, env: {}, secrets: [], meta: { shephrd: '1' }, autoSuspendMin: 10, deleteAfterHours: 24 };

/** A local server behind the real `localOnly` guard whose `/api/mcp/*` routes echo what reached them. */
function echoServer() {
  const seen: { method: string; url: string; pane: string | undefined; body: unknown }[] = [];
  const app = express();
  app.use('/api', localOnly, express.json({ limit: '1mb' }));
  app.use('/api/mcp', (req, res) => {
    const entry = { method: req.method, url: req.originalUrl, pane: req.headers['x-shephrd-pane'] as string | undefined, body: req.method === 'POST' ? req.body : undefined };
    seen.push(entry);
    if (req.originalUrl.startsWith('/api/mcp/recall?q=huge')) return void res.json({ results: 'x'.repeat(MAX_REPLY_BYTES + 10) });
    if (req.originalUrl.startsWith('/api/mcp/message')) return void res.status(403).json({ error: 'message_project is for the Workspace agent only' });
    res.json({ echo: entry });
  });
  return { app, seen };
}

/** The plugin's MCP server, as Claude Code runs it in a box. */
function plugin(home: string) {
  const child = spawn(process.execPath, [path.join(pluginDir, 'shephrd-mcp.mjs')], {
    env: { ...process.env, HOME: home, SHEPHRD_CLOUD: '1', HERDR_PANE_ID: '' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const lines = readline.createInterface({ input: child.stdout! });
  const waiting = new Map<number, (v: any) => void>();
  lines.on('line', (l) => {
    const msg = JSON.parse(l);
    waiting.get(msg.id)?.(msg);
  });
  let n = 0;
  const rpc = (method: string, params: unknown) =>
    new Promise<any>((resolve) => {
      const id = ++n;
      waiting.set(id, resolve);
      child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  return {
    call: async (name: string, args: Record<string, unknown>) => {
      const out = await rpc('tools/call', { name, arguments: args });
      return { text: out.result.content[0].text as string, isError: out.result.isError as boolean | undefined };
    },
    close: () => {
      child.stdin!.end();
      child.kill();
    },
  };
}

/** Every tool #187 moves onto the return channel, and the one route each must reach. */
const ROUND_TRIPS: [tool: string, args: Record<string, unknown>, method: string, url: string][] = [
  ['hierarchy', {}, 'GET', '/api/mcp/hierarchy'],
  ['read_agent', { paneId: 'wH:p12', lines: 50 }, 'GET', '/api/mcp/agents/wH%3Ap12?lines=50'],
  ['list_open_cards', {}, 'GET', '/api/mcp/cards'],
  ['prodwatch_query', { anomalyId: 'an-1', query: 'boom', sinceMinutes: 30, method: 'GET' }, 'POST', '/api/mcp/prodwatch/query'],
  ['recall', { query: 'cache decision', limit: 5 }, 'GET', '/api/mcp/recall?q=cache+decision&limit=5'],
  ['pr_list', { state: 'all', author: 'ann', mergeable: false, limit: 5 }, 'GET', '/api/mcp/prs?state=all&author=ann&mergeable=false&limit=5'],
  ['read_playbook', { scope: 'global' }, 'GET', '/api/mcp/playbook?scope=global'],
  ['list_artifacts', {}, 'GET', '/api/mcp/artifacts'],
  ['list_artifacts', { scope: 'workspace' }, 'GET', '/api/mcp/artifacts?scope=workspace'],
  ['read_artifact', { id: 'art-4f7b2cca90f4' }, 'GET', '/api/mcp/artifacts/art-4f7b2cca90f4'],
  ['canvas_read', { canvasId: 'cnv-0123456789ab' }, 'GET', '/api/mcp/canvases/cnv-0123456789ab'],
  ['canvas_read', { canvasId: 'cnv-0123456789ab', nodeIds: ['a', 'b'] }, 'GET', '/api/mcp/canvases/cnv-0123456789ab?nodeIds=a%2Cb'],
  ['figma_files', {}, 'GET', '/api/mcp/figma/files'],
  ['figma_files', { key: 'AbCdEfGhIjKlMnOpQrStUv' }, 'GET', '/api/mcp/figma/files/AbCdEfGhIjKlMnOpQrStUv'],
  ['canvas_export', { canvasId: 'cnv-0123456789ab', format: 'svg' }, 'GET', '/api/mcp/canvases/cnv-0123456789ab/export?format=svg'],
  ['read_artifact', { id: 'art-4f7b2cca90f4', file: 'notes.md' }, 'GET', '/api/mcp/artifacts/art-4f7b2cca90f4?file=notes.md'],
  ['todo_list', {}, 'POST', '/api/mcp/todos/list'],
  ['todo_add', { titles: ['a'] }, 'POST', '/api/mcp/todos/add'],
  ['todo_update', { id: 's1', status: 'done' }, 'POST', '/api/mcp/todos/update'],
  ['todo_decline', { id: 's1', reason: 'no' }, 'POST', '/api/mcp/todos/decline'],
  ['todo_split', { id: 's1', titles: ['x'] }, 'POST', '/api/mcp/todos/split'],
  ['list_reminders', {}, 'GET', '/api/mcp/reminders'],
  ['answer_question', { question: 'Same?', answer: 'Yes' }, 'POST', '/api/mcp/answer'],
  ['resolve_card', { card: 'feedback:fb-1', reason: 'Fixed' }, 'POST', '/api/mcp/cards/resolve'],
  ['ask_decision', { question: 'Merge #24?' }, 'POST', '/api/mcp/decision'],
  ['update_playbook', { op: 'append-rule', rule: 'r', reason: 'said so' }, 'POST', '/api/mcp/playbook'],
  ['add_routine', { title: 'PR #19 merged', prUrl: 'https://github.com/o/r/pull/19' }, 'POST', '/api/mcp/routines'],
  ['add_reminder', { title: 't', task: 'k', when: '3d' }, 'POST', '/api/mcp/reminders'],
  ['cancel_reminder', { id: 'rm-1a2b3c4d' }, 'POST', '/api/mcp/reminders/rm-1a2b3c4d/cancel'],
  ['snooze_reminder', { id: 'rm-1a2b3c4d', for: '1h' }, 'POST', '/api/mcp/reminders/rm-1a2b3c4d/snooze'],
  ['book_meeting', { kind: 'review', title: 'r', startsAt: '2026-11-26T10:00:00-08:00' }, 'POST', '/api/mcp/meetings'],
  ['ask_alignment_question', { alignmentId: 'al-1', text: 'Q?' }, 'POST', '/api/mcp/alignment/question'],
  ['finish_alignment', { alignmentId: 'al-1', outcome: 'saved' }, 'POST', '/api/mcp/alignment/finish'],
  ['start_idea_from_description', { description: 'a plant app' }, 'POST', '/api/mcp/ideas'],
  ['graduate_idea', { id: 'fern-friend' }, 'POST', '/api/mcp/ideas/fern-friend/graduate'],
  ['report_to_workspace', { status: 'started', summary: 'on it' }, 'POST', '/api/mcp/report'],
  ['report_plan', { title: 'Plan' }, 'POST', '/api/mcp/plan'],
  // #190: detached handlers (a box takes minutes), the same one route each.
  ['start_project', { prompt: 'Build it', label: 'It', route: '/api/evil' }, 'POST', '/api/mcp/projects'],
  ['spawn_worker', { title: 'Slice A', brief: 'Do A.', branch: 'feat/a', method: 'DELETE' }, 'POST', '/api/mcp/workers'],
  ['close_worker', { worker: 'wH:p36', discard: true }, 'POST', '/api/mcp/workers/close'],
  ['message_worker', { worker: 'wH:p36', text: 'rebase on main' }, 'POST', '/api/mcp/workers/message'],
  ['watch_agent', { paneId: 'wH:p36', until: ['idle'], timeoutMin: 30 }, 'POST', '/api/mcp/watches'],
];

describe('cloud return channel end to end (plugin → outbox → bridge → loopback route → inbox → plugin)', () => {
  let server: http.Server;
  let port = 0;
  const echo = echoServer();

  before(async () => {
    server = http.createServer(echo.app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  after(() => server.close());

  test('every plain-JSON tool round-trips to its one route as the mirror pane', async () => {
    const box = fakeBox();
    const id = (await box.p.create(boxOpts)).id;
    const bridge = new CloudBridge(box.p, { loopback: httpLoopback(() => port), reportState: async () => {} });
    bridge.track(id, 'w1:p7');
    const pump = setInterval(() => void bridge.tick(), 40);
    const mcp = plugin(box.home);
    try {
      for (const [tool, args, method, url] of ROUND_TRIPS) {
        const before = echo.seen.length;
        const out = await mcp.call(tool, args);
        assert.equal(out.isError, undefined, `${tool}: ${out.text}`);
        const result = JSON.parse(out.text);
        assert.deepEqual([result.echo.method, result.echo.url, result.echo.pane], [method, url, 'w1:p7'], tool);
        assert.equal(echo.seen.length, before + 1, `${tool} ran its route once`);
        if (method === 'POST') assert.equal(echo.seen.at(-1)!.body && typeof echo.seen.at(-1)!.body, 'object', `${tool} sent a JSON body`);
      }
      // A spawn's body is only the tool's own fields: whatever else the box wrote never reaches the route.
      assert.deepEqual(echo.seen.find((s) => s.url === '/api/mcp/workers')!.body, { title: 'Slice A', brief: 'Do A.', branch: 'feat/a' });
      assert.deepEqual(echo.seen.find((s) => s.url === '/api/mcp/projects')!.body, { prompt: 'Build it', label: 'It' });
      // The box's cwd means nothing to the core: a report carries none.
      assert.equal((echo.seen.find((s) => s.url === '/api/mcp/report')!.body as Record<string, unknown>).cwd, undefined);
      // A route error comes back as the tool's error, with the route's own message.
      const refused = await mcp.call('message_project', { orchestrator: 'x', text: 'hi' });
      assert.equal(refused.isError, true);
      assert.match(refused.text, /Workspace agent only/);
      // Tools that need more than one route are refused clearly, without reaching any route.
      const n = echo.seen.length;
      for (const tool of [] as string[]) {
        const out = await mcp.call(tool, { name: 'X', why: 'y', title: 't', prompt: 'p' });
        assert.equal(out.isError, true, tool);
        assert.match(out.text, /not yet available in a cloud Session/, tool);
      }
      assert.equal(echo.seen.length, n);
      // publish_artifact (#189): inline content goes straight to the artifacts route as the mirror pane.
      const pub = JSON.parse((await mcp.call('publish_artifact', { title: 'T', content: '<p>x</p>' })).text);
      assert.deepEqual([pub.echo.method, pub.echo.url, pub.echo.pane], ['POST', '/api/mcp/artifacts', 'w1:p7']);
      // The plugin deleted every reply it read.
      assert.deepEqual(readdirSync(path.join(box.home, '.shephrd/inbox')), []);
      // Replies travel base64'd inside the script (stdin), never as plain JSON.
      assert.ok(box.scripts.length > 0);
      assert.ok(box.scripts.every((s) => !s.includes('"echo"')));
    } finally {
      clearInterval(pump);
      mcp.close();
    }
  });

  test('a line naming a route, method or header, an unknown tool, a bad path param or another version gets an error reply and runs nothing', async () => {
    const box = fakeBox();
    const id = (await box.p.create(boxOpts)).id;
    const bridge = new CloudBridge(box.p, { loopback: httpLoopback(() => port), reportState: async () => {} });
    bridge.track(id, 'w1:p7');
    const base = { v: OUTBOX_PROTOCOL_VERSION, ts: Date.now(), kind: 'call' };
    box.writeLine({ ...base, id: 'r1', tool: 'hierarchy', args: {}, route: '/api/sessions/x/close' });
    box.writeLine({ ...base, id: 'r2', tool: 'hierarchy', args: {}, method: 'DELETE' });
    box.writeLine({ ...base, id: 'r3', tool: 'hierarchy', args: {}, headers: { 'X-Shephrd-Pane': 'w1:p1' } });
    box.writeLine({ ...base, id: 'r4', tool: 'close_session', args: {} });
    box.writeLine({ ...base, id: 'r5', tool: 'read_agent', args: { paneId: '../../sessions/x' } });
    box.writeLine({ ...base, id: 'r6', tool: 'cancel_reminder', args: { id: 'rm-1/../../x' } });
    box.writeLine({ ...base, id: 'r7', v: OUTBOX_PROTOCOL_VERSION + 1, tool: 'hierarchy', args: {} });
    box.writeLine({ ...base, id: 'r8', tool: 'graduate_idea', args: { id: '..' } });
    box.writeLine({ ...base, id: 'bad/id', tool: 'hierarchy', args: {} });
    const n = echo.seen.length;
    await bridge.tick();
    assert.equal(echo.seen.length, n, 'no route ran');
    const r = (i: string) => box.reply(i);
    for (const i of ['r1', 'r2', 'r3']) assert.deepEqual([r(i).ok, r(i).status], [false, 400], i);
    assert.match(r('r1').error, /"route"/);
    assert.match(r('r2').error, /"method"/);
    assert.match(r('r3').error, /"headers"/);
    assert.deepEqual([r('r4').ok, r('r4').status], [false, 404]);
    assert.match(r('r4').error, /Unknown tool/);
    assert.deepEqual([r('r5').status, r('r6').status, r('r8').status], [400, 400, 400]);
    assert.match(r('r7').error, /protocol version mismatch/);
    // An id that isn't a safe file name gets no reply file at all.
    assert.deepEqual(readdirSync(path.join(box.home, '.shephrd/inbox')).sort(), ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8'].map((i) => `${i}.json`));
  });

  test('oversize args are capped and oversize replies become a 413 error', async () => {
    const box = fakeBox();
    const id = (await box.p.create(boxOpts)).id;
    const bridge = new CloudBridge(box.p, { loopback: httpLoopback(() => port), reportState: async () => {} });
    bridge.track(id, 'w1:p7');
    const base = { v: OUTBOX_PROTOCOL_VERSION, ts: Date.now(), kind: 'call' };
    box.writeLine({ ...base, id: 'big-arg', tool: 'answer_question', args: { question: 'q', answer: 'a'.repeat(MAX_ARG_STRING + 5000) } });
    box.writeLine({ ...base, id: 'big-reply', tool: 'recall', args: { query: 'huge' } });
    // Longer than a line may be: dropped whole, no reply.
    box.writeLine({ ...base, id: 'too-long', tool: 'answer_question', args: { question: 'q', answer: 'a'.repeat(70 * 1024) } });
    await bridge.tick();
    const arg = box.reply('big-arg');
    assert.equal(arg.ok, true);
    assert.equal(arg.result.echo.body.answer.length, MAX_ARG_STRING);
    const big = box.reply('big-reply');
    assert.deepEqual([big.ok, big.status], [false, 413]);
    assert.ok(Buffer.byteLength(JSON.stringify(big)) < 1024);
    assert.equal(box.reply('too-long'), null);
  });

  test('the plugin returns {pending: true} when no reply comes in time', async () => {
    const box = fakeBox();
    const mod = await import(path.join(pluginDir, 'cloud-call.mjs'));
    const out = await mod.cloudCall('recall', { query: 'x' }, { home: box.home, timeoutMs: 300, pollMs: 50 });
    assert.equal(out.pending, true);
    assert.match(out.id, /^\d+-[a-z0-9]+$/);
    assert.match(out.note, /hasn't answered recall yet/);
    // The call is in the outbox, so a later read still runs it.
    const line = JSON.parse(readFileSync(path.join(box.home, '.shephrd/outbox.jsonl'), 'utf8').trim());
    assert.deepEqual([line.id, line.kind, line.tool, line.v], [out.id, 'call', 'recall', OUTBOX_PROTOCOL_VERSION]);
  });

  test("the plugin's protocol version mirrors the shared one", async () => {
    const mod = await import(path.join(pluginDir, 'cloud-call.mjs'));
    assert.equal(mod.OUTBOX_PROTOCOL_VERSION, OUTBOX_PROTOCOL_VERSION);
  });
});

/** A bridge over a fake box with a recording loopback and a controllable clock. */
function unit() {
  const box = fakeBox();
  let now = 1_000_000;
  const ran: { route: string; offsetAtRun: number }[] = [];
  const offsets = new Map<string, number>();
  let boxId = '';
  const bridge = new CloudBridge(box.p, {
    loopback: async ({ route }) => {
      ran.push({ route, offsetAtRun: offsets.get(boxId) ?? 0 });
      return { status: 200, body: { ok: true } };
    },
    reportState: async () => {},
    offsets: { load: (b) => offsets.get(b) ?? 0, save: (b, o) => void offsets.set(b, o) },
    now: () => now,
  });
  return {
    box,
    bridge,
    ran,
    offsets,
    advance: (ms: number) => (now += ms),
    async start() {
      boxId = (await box.p.create(boxOpts)).id;
      bridge.track(boxId, 'w1:p7');
      return boxId;
    },
    reads: () => box.p.calls.filter((c) => c.op === 'exec' && String(c.args[1]).includes('outbox.jsonl')).length,
  };
}

const call = (id: string, tool = 'hierarchy', args: Record<string, unknown> = {}) => ({ id, v: OUTBOX_PROTOCOL_VERSION, ts: 1, kind: 'call', tool, args });

describe('cloud bridge: calls', () => {
  test('polls every 1 s while a call is open or just made, and back to 3 s after', async () => {
    const u = unit();
    const id = await u.start();
    assert.equal(u.bridge.pollIntervalFor(id), 3000);
    await u.bridge.pulse();
    assert.equal(u.reads(), 1);
    u.advance(1000);
    await u.bridge.pulse();
    assert.equal(u.reads(), 1, 'no call: not read again after 1 s');
    u.advance(2000);
    u.box.writeLine(call('c1'));
    await u.bridge.pulse();
    assert.equal(u.reads(), 2);
    assert.ok(u.box.reply('c1'));
    assert.equal(u.bridge.pollIntervalFor(id), 1000);
    u.advance(1000);
    await u.bridge.pulse();
    assert.equal(u.reads(), 3, 'hot: read again after 1 s');
    u.advance(10_000);
    assert.equal(u.bridge.pollIntervalFor(id), 3000);
    await u.bridge.pulse();
    u.advance(1000);
    await u.bridge.pulse();
    assert.equal(u.reads(), 4, 'cold again: 1 s is not enough');
  });

  test('a reply whose write fails keeps the box on the fast poll and is retried without re-running the route', async () => {
    const u = unit();
    const id = await u.start();
    const h = u.box.p.handlers.find((x) => x.match === 'SHEPHRD_INBOX_OK')!;
    const real = h.reply;
    h.reply = () => ({ code: 1, stdout: '', stderr: 'box busy' });
    u.box.writeLine(call('c1'));
    await u.bridge.tick();
    assert.equal(u.box.reply('c1'), null);
    u.advance(60_000);
    assert.equal(u.bridge.pollIntervalFor(id), 1000, 'an unsent reply is an open call');
    h.reply = real;
    await u.bridge.tick();
    assert.ok(u.box.reply('c1'));
    assert.equal(u.ran.length, 1);
    assert.equal(u.bridge.pollIntervalFor(id), 3000);
  });

  test('at most once per id: the offset is saved before the route runs, a repeated id never re-runs, nor does a restart', async () => {
    const u = unit();
    const id = await u.start();
    u.box.writeLine(call('c1'));
    await u.bridge.tick();
    assert.equal(u.ran.length, 1);
    assert.ok(u.ran[0]!.offsetAtRun > 0, 'offset saved before running');
    u.box.writeLine(call('c1'));
    await u.bridge.tick();
    assert.equal(u.ran.length, 1);
    const again = new CloudBridge(u.box.p, {
      loopback: async ({ route }) => (u.ran.push({ route, offsetAtRun: -1 }), { status: 200, body: {} }),
      reportState: async () => {},
      offsets: { load: (b) => u.offsets.get(b) ?? 0, save: (b, o) => void u.offsets.set(b, o) },
    });
    again.track(id, 'w1:p7');
    await again.tick();
    assert.equal(u.ran.length, 1);
  });

  test('calls run before a backlog of hook lines in the same pass', async () => {
    const u = unit();
    await u.start();
    for (let i = 0; i < 50; i++) u.box.writeLine({ id: `h${i}`, ts: 1, kind: 'hook', body: { event: 'PostToolUse' } });
    u.box.writeLine(call('c1', 'recall', { query: 'q' }));
    await u.bridge.tick();
    assert.equal(u.ran[0]!.route, '/api/mcp/recall?q=q');
    assert.equal(u.ran.length, 51);
    // The reply went back before any hook ran: one write, right after the call.
    assert.equal(u.box.scripts.length, 1);
  });

  test('old plugins: report / plan lines run as their tool calls, with no reply written', async () => {
    const u = unit();
    await u.start();
    u.box.writeLine({ id: 'old-1', ts: 1, kind: 'report', body: { status: 'started', summary: 's' } });
    u.box.writeLine({ id: 'old-2', ts: 1, kind: 'plan', body: { title: 'P' } });
    await u.bridge.tick();
    assert.deepEqual(u.ran.map((r) => r.route), ['/api/mcp/report', '/api/mcp/plan']);
    assert.equal(u.box.scripts.length, 0);
  });

  test('a handler call runs beside the passes, keeps the box hot, and writes its own reply', async () => {
    let release: () => void = () => {};
    CLOUD_CALLS.zz_test_wait = {
      method: 'POST',
      route: () => '/unused',
      handler: async (_args, ctx) => {
        await new Promise<void>((r) => (release = r));
        const r = await ctx.loopback({ method: 'GET', route: '/api/mcp/hierarchy', paneId: ctx.paneId });
        return { ok: true, status: r.status, result: { waited: true } };
      },
    };
    try {
      const u = unit();
      const id = await u.start();
      u.box.writeLine(call('w1', 'zz_test_wait'));
      await u.bridge.tick();
      assert.equal(u.box.reply('w1'), null);
      u.advance(60_000);
      assert.equal(u.bridge.pollIntervalFor(id), 1000, 'a running handler is an open call');
      release();
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(u.box.reply('w1').result, { waited: true });
      assert.equal(u.bridge.pollIntervalFor(id), 3000);
    } finally {
      delete CLOUD_CALLS.zz_test_wait;
    }
  });
});

test('inboxWriteScript: atomic tmp-then-rename per reply, base64 payload, and no unsafe id', () => {
  const s = inboxWriteScript([{ id: 'a-1', json: '{"secretish":"x\'; rm -rf /"}' }]);
  assert.match(s, /> "\$d\/\.a-1\.tmp" && mv -f "\$d\/\.a-1\.tmp" "\$d\/a-1\.json"/);
  assert.ok(!s.includes('rm -rf /'));
  assert.throws(() => inboxWriteScript([{ id: '../x', json: '{}' }]));
  assert.throws(() => inboxWriteScript([{ id: "a'b", json: '{}' }]));
});
