import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import type { AttentionItem } from '@shephrd/shared';

/**
 * `request_secret`, end to end through the real pieces: the shephrd plugin's stdio MCP server (as a Session calls it)
 * → the localhost API behind `http/guard.ts` (with the router's render-side redaction) → a Needs-you card → the answer
 * route (from the Mac, and from a paired phone through the real LAN app) → the env file. Only herdr is stood in.
 *
 * The point: the pasted value lands in the file and nowhere else. Not in the tool result, not in any event the apps
 * would get, not in the push, not in anything logged.
 */
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-secrets-')));
process.env.SHEPHRD_DATA_DIR = path.join(tmp, 'data');
fs.mkdirSync(process.env.SHEPHRD_DATA_DIR, { recursive: true });
const { localOnly } = await import('../http/guard.ts');
const { redactJsonBodies, sseFrame } = await import('../http/redact-out.ts');
const { createLanApp } = await import('../lan/app.ts');
const { LanDevices } = await import('../lan/devices.ts');
const { Pairing } = await import('../lan/pairing.ts');
const { Notifier } = await import('../notify/notifier.ts');
const { redact } = await import('../redact.ts');
const { SecretRequests, secretCard, allowedRoots } = await import('./requests.ts');
const { secretRouter } = await import('./routes.ts');
const env = await import('./envfile.ts');

const repo = path.resolve(import.meta.dirname, '../../..');
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString();

// A Workspace checkout and a Session worktree, both real git repos.
const root = path.join(tmp, 'repo');
const worktree = path.join(tmp, 'wt');
for (const d of [root, worktree]) {
  fs.mkdirSync(d, { recursive: true });
  git(d, 'init', '-q');
  fs.writeFileSync(path.join(d, '.gitignore'), '.env\n.env.*\n');
  fs.writeFileSync(path.join(d, '.env'), '# keep me\nOTHER=1\n');
}

const session = { id: 'w1:t2', name: 'Payments', level: 'project', agents: [{ paneId: 'w1:p2', cwd: worktree }], spawned: [], session: { path: worktree } };
const wsAgentTab = { id: 'w1:t1', name: 'Workspace agent', level: 'workspace', agents: [{ paneId: 'w1:p1', cwd: root }], spawned: [] };
const workspaces = [{ id: 'w1', name: 'shop', root, orchestrators: [wsAgentTab, session] }];

const requests = new SecretRequests();
/** Every event the apps would get (SSE frames, as sent) and every notification (the push payload). */
const frames: string[] = [];
const pushes: unknown[] = [];
const notifier = new Notifier();
notifier.observe('w1', []); // the first list is taken silently; cards after it notify
const fleet = Object.assign(new EventEmitter(), {
  state: { workspaces },
  orchestratorOf: (pane: string) => workspaces.flatMap((w) => w.orchestrators).find((o) => o.agents.some((a) => a.paneId === pane)),
  workspaceOf: () => workspaces[0],
  // What the real fleet does on a change: Needs-you is rebuilt and sent, and new cards notify.
  refreshNow: () => {
    const items: AttentionItem[] = requests.forWorkspace('w1').map(secretCard);
    frames.push(sseFrame({ type: 'attention', workspaceId: 'w1', items } as never));
    for (const n of notifier.observe('w1', items)) {
      frames.push(sseFrame({ type: 'notify', notification: n } as never));
      pushes.push({ aps: { alert: { title: n.title, body: n.body } }, cardId: n.cardId });
    }
  },
});

/** Everything logged while the tests run. */
const logged: string[] = [];
for (const k of ['log', 'info', 'warn', 'error', 'debug'] as const) {
  const orig = console[k].bind(console);
  console[k] = (...a: unknown[]) => {
    logged.push(a.map(String).join(' '));
    orig(...a);
  };
}
const childErr: string[] = [];

type Reply = { status: number; body: any };
function post(port: number, p: string, body: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(
      { host: '127.0.0.1', port, path: p, method: 'POST', headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), ...headers } },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : null }));
      },
    );
    req.on('error', reject);
    req.end(data);
  });
}
const mac = { 'x-shephrd': '1' };

/** One `tools/call` through the plugin's MCP server process, as Claude Code makes it; resolves when the tool returns. */
function callPlugin(port: number, args: Record<string, unknown>, pane = 'w1:p2'): Promise<{ text: string; isError?: boolean }> {
  const child = spawn(process.execPath, [path.join(repo, 'plugins/claude-code/mcp/shephrd-mcp.mjs')], {
    cwd: worktree,
    env: { ...process.env, SHEPHRD_PORT: String(port), HERDR_PANE_ID: pane },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stderr!.on('data', (c) => childErr.push(String(c)));
  const lines = readline.createInterface({ input: child.stdout! });
  const replies = new Map<number, (v: any) => void>();
  lines.on('line', (l) => {
    const msg = JSON.parse(l);
    replies.get(msg.id)?.(msg);
  });
  const rpc = (id: number, method: string, params: unknown) =>
    new Promise<any>((resolve) => {
      replies.set(id, resolve);
      child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  return (async () => {
    await rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    const listed = await rpc(2, 'tools/list', {});
    assert.ok(listed.result.tools.some((t: { name: string }) => t.name === 'request_secret'), 'the plugin lists request_secret');
    const out = await rpc(3, 'tools/call', { name: 'request_secret', arguments: args });
    child.stdin!.end();
    child.kill();
    return { text: out.result.content[0].text, isError: out.result.isError };
  })();
}

async function cardShows(name: string): Promise<AttentionItem> {
  for (let i = 0; i < 100; i++) {
    const r = requests.forWorkspace('w1').find((x) => x.name === name);
    if (r) return secretCard(r);
    await new Promise((d) => setTimeout(d, 30));
  }
  throw new Error(`no card for ${name}`);
}

describe('request_secret end to end', () => {
  let local: http.Server;
  let lanServer: http.Server;
  let localPort = 0;
  let lanPort = 0;
  const pairing = new Pairing();

  before(async () => {
    const api = express.Router();
    api.use(express.json({ limit: '256kb' }));
    api.use(redactJsonBodies);
    api.use(secretRouter(fleet as never, requests));
    const app = express();
    app.use(localOnly);
    app.use('/api', api);
    local = http.createServer(app);
    await new Promise<void>((r) => local.listen(0, '127.0.0.1', r));
    localPort = (local.address() as AddressInfo).port;
    const lan = createLanApp({ api, devices: new LanDevices(new DatabaseSync(':memory:')), pairing, host: () => '127.0.0.1' });
    lanServer = http.createServer(lan.app);
    await new Promise<void>((r) => lanServer.listen(0, '127.0.0.1', r));
    lanPort = (lanServer.address() as AddressInfo).port;
  });
  after(() => {
    local.close();
    lanServer.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // Shaped like a real key, so the typed-token rules would also catch it; the literal registry must catch any shape.
  const VALUE = 'sk-proj-Zq8vT3xLm9Pw2Rk7Yb4Nc6Hd1Js5Gf0A';
  const PLAIN = 'correct horse battery staple 42';

  it('a Session asks, the card shows on the Mac, Save writes the file, and the agent hears only {saved: true}', async () => {
    const call = callPlugin(localPort, { name: 'OPENAI_API_KEY', why: 'To call the OpenAI API from the summariser.', howTo: '1. Open [keys](https://platform.openai.com/api-keys).' });
    const card = await cardShows('OPENAI_API_KEY');
    assert.equal(card.id, `vault:${card.secret!.id}`);
    // The card as the apps get it, after render-side redaction: its id and request id survive intact.
    assert.ok(frames.some((f) => f.includes(`"id":"${card.id}"`)), 'card id intact in the attention event');
    assert.equal(card.kind, 'blocked');
    assert.equal(card.secret!.who, 'Payments');
    assert.equal(card.secret!.target, path.join(worktree, '.env'), "default: the Session worktree's .env");
    assert.equal(card.secret!.replaces, false);
    assert.ok(pushes.length >= 1, 'a new card notifies (and pushes)');

    const saved = await post(localPort, `/api/secrets/${card.secret!.id}/answer`, { value: `  ${VALUE}\n` }, mac);
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body, { ok: true, saved: true, name: 'OPENAI_API_KEY', path: path.join(worktree, '.env') });

    const out = await call;
    assert.ok(!out.isError, out.text);
    assert.deepEqual(JSON.parse(out.text), { saved: true, name: 'OPENAI_API_KEY', path: path.join(worktree, '.env') });

    const file = path.join(worktree, '.env');
    assert.equal(fs.readFileSync(file, 'utf8'), `# keep me\nOTHER=1\nOPENAI_API_KEY=${VALUE}\n`, 'other lines kept, the key appended, trimmed');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(requests.forWorkspace('w1').length, 0, 'the card is gone');
    assert.equal((await post(localPort, `/api/secrets/${card.secret!.id}/answer`, { value: 'again-again' }, mac)).status, 409, 'answered once');

    // Anything that shows the value later (the agent cats the file) is redacted.
    assert.equal(redact(`OPENAI=${VALUE} done`).includes(VALUE), false);
  });

  it('from a paired phone over the LAN, with any shape of value; replacing a key keeps one line', async () => {
    const { code } = pairing.start();
    const paired = await post(lanPort, '/lan/pair', { code, deviceName: 'test phone' });
    const auth = { authorization: `Bearer ${paired.body.token}` };

    const call = callPlugin(localPort, { name: 'OPENAI_API_KEY', why: 'Rotated.', howTo: '1. Go.', target: '.env' });
    const card = await cardShows('OPENAI_API_KEY');
    assert.equal(card.secret!.replaces, true);
    const url = `/api/secrets/${card.secret!.id}/answer`;
    assert.equal((await post(lanPort, url, { value: PLAIN })).status, 401, 'an unpaired caller is refused');
    assert.equal((await post(lanPort, url, { value: PLAIN }, { authorization: 'Bearer nope' })).status, 401);
    assert.equal((await post(localPort, url, { value: PLAIN })).status, 403, 'the Mac route needs X-Shephrd (guard.ts)');
    assert.equal((await post(lanPort, url, { value: 'two\nlines' }, auth)).status, 400);
    const saved = await post(lanPort, url, { value: PLAIN }, auth);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.deepEqual(JSON.parse((await call).text), { saved: true, name: 'OPENAI_API_KEY', path: path.join(worktree, '.env') });
    assert.equal(fs.readFileSync(path.join(worktree, '.env'), 'utf8'), `# keep me\nOTHER=1\nOPENAI_API_KEY='${PLAIN}'\n`);
  });

  it('Cancel: the agent hears {cancelled: true} and the file is untouched', async () => {
    const before = fs.readFileSync(path.join(worktree, '.env'), 'utf8');
    const call = callPlugin(localPort, { name: 'STRIPE_SECRET_KEY', why: 'Test-mode checkout.', howTo: '1. Go.' });
    const card = await cardShows('STRIPE_SECRET_KEY');
    const r = await post(localPort, `/api/secrets/${card.secret!.id}/answer`, { cancel: true }, mac);
    assert.deepEqual(r.body, { ok: true, cancelled: true, name: 'STRIPE_SECRET_KEY' });
    assert.deepEqual(JSON.parse((await call).text), { cancelled: true, name: 'STRIPE_SECRET_KEY' });
    assert.equal(fs.readFileSync(path.join(worktree, '.env'), 'utf8'), before);
  });

  it('refuses targets outside the roots, traversal, symlinks, non-env files and files git would commit', async () => {
    const refused = async (args: Record<string, unknown>, re: RegExp) => {
      const out = await callPlugin(localPort, { name: 'API_KEY', why: 'x', howTo: '1. Go.', ...args });
      assert.ok(out.isError, `${JSON.stringify(args)} should be refused`);
      assert.match(out.text, re);
    };
    await refused({ target: '../../etc/.env' }, /outside|does not exist/);
    await refused({ target: path.join(os.homedir(), '.env') }, /outside/);
    await refused({ target: 'package.json' }, /env file/);
    await refused({ target: '.git/.env' }, /\.git/);
    fs.mkdirSync(path.join(tmp, 'elsewhere'));
    fs.symlinkSync(path.join(tmp, 'elsewhere'), path.join(worktree, 'link'));
    await refused({ target: 'link/.env' }, /outside/);
    fs.writeFileSync(path.join(tmp, 'elsewhere', 'real.env'), '');
    fs.symlinkSync(path.join(tmp, 'elsewhere', 'real.env'), path.join(worktree, 'sym.env'));
    await refused({ target: 'sym.env' }, /symlink/);
    await refused({ target: 'app.env' }, /not gitignored/);
    fs.writeFileSync(path.join(worktree, '.env.tracked'), '');
    git(worktree, 'add', '-f', '.env.tracked');
    await refused({ target: '.env.tracked' }, /tracked/);
    await refused({ name: 'lower_case' }, /env var name/);
    assert.equal(requests.forWorkspace('w1').length, 0, 'no card for a refused request');
  });

  it('refuses a request with no or an empty howTo, with an error that tells the agent to retry with steps', async () => {
    for (const howTo of [undefined, '', '   \n', 42]) {
      const out = await callPlugin(localPort, { name: 'API_KEY', why: 'x', howTo });
      assert.ok(out.isError, `howTo ${JSON.stringify(howTo)} should be refused`);
      assert.match(out.text, /howTo is required.*numbered steps.*Call request_secret again/s);
    }
    assert.equal(requests.forWorkspace('w1').length, 0, 'no card for a refused request');
  });

  it('the roots are the data dir, the checkout and the Session worktree', () => {
    assert.deepEqual(allowedRoots(workspaces as never).sort(), [fs.realpathSync(process.env.SHEPHRD_DATA_DIR!), root, worktree].sort());
  });

  it("the Workspace agent's default is Shephrd's data dir", async () => {
    const call = callPlugin(localPort, { name: 'RESEND_API_KEY', why: 'Email the standups.', howTo: '1. Go.' }, 'w1:p1');
    const card = await cardShows('RESEND_API_KEY');
    assert.equal(card.secret!.who, 'Workspace agent');
    assert.equal(card.secret!.target, path.join(fs.realpathSync(process.env.SHEPHRD_DATA_DIR!), '.env'));
    await post(localPort, `/api/secrets/${card.secret!.id}/answer`, { value: 're_live_abcdefgh12345678' }, mac);
    assert.equal(JSON.parse((await call).text).saved, true);
    assert.equal(fs.statSync(card.secret!.target).mode & 0o777, 0o600);
  });

  it('the values never reached an event, a push, a log or the plugin', () => {
    const everything = [...frames, JSON.stringify(pushes), ...logged, ...childErr].join('\n');
    for (const v of [VALUE, PLAIN, 're_live_abcdefgh12345678']) assert.equal(everything.includes(v), false, `leaked: ${v.slice(0, 6)}…`);
    assert.ok(frames.some((f) => f.includes('OPENAI_API_KEY')), 'the events did carry the cards (so the check above saw them)');
  });
});

describe('env files', () => {
  it('upsert keeps other lines, replaces the first match (export too) and drops duplicates', () => {
    assert.equal(env.upsertText('', 'A', 'x'), 'A=x\n');
    assert.equal(env.upsertText('# c\nA=1\nB=2\nexport A=3', 'A', 'new'), '# c\nA=new\nB=2\n');
    assert.equal(env.upsertText('AB=1\n', 'A', 'v'), 'AB=1\nA=v\n', 'a longer name is a different key');
  });

  it('quotes values that need it', () => {
    assert.equal(env.formatValue('sk-abc_123/+='), 'sk-abc_123/+=');
    assert.equal(env.formatValue('a b#c'), "'a b#c'");
    assert.equal(env.formatValue(`it's "$x"`), String.raw`"it's \"\$x\""`);
  });

  it('roots never include the home folder or /', () => {
    assert.deepEqual(env.realRoots([os.homedir(), '/', 'relative', null]), []);
  });
});
