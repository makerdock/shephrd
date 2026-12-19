import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { after, before, describe, it } from 'node:test';
import express from 'express';

/**
 * `request_secret` from a cloud box (#188), end to end through the real pieces: the shephrd plugin's stdio MCP server
 * in cloud mode (as Claude Code runs it in a box) → its outbox → the bridge (`cloud/bridge.ts`) → the call handler
 * (`secrets/cloud.ts`) on loopback as the mirror pane → the real secret routes behind `http/guard.ts` → a Needs-you card
 * → the answer route → the box writer → the env-write script, **run for real by bash** against the fake box's home.
 * Only herdr and Instabox are stood in (`FakeProvider`).
 *
 * The point: the pasted value reaches the box's `~/.config/shephrd/env` and nowhere else. Not on this Mac's disk, not
 * in any exec argument but the stdin script (and there only base64'd), not in the outbox, the inbox, the reply, the
 * card, or anything logged.
 */
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-cloud-secret-')));
process.env.SHEPHRD_DATA_DIR = path.join(tmp, 'data');
fs.mkdirSync(process.env.SHEPHRD_DATA_DIR, { recursive: true });
const { localOnly } = await import('../http/guard.ts');
const { CloudBridge } = await import('../cloud/bridge.ts');
const { CLOUD_CALLS, NOT_YET, httpLoopback } = await import('../cloud/calls.ts');
const { BOX_ENV_PATH, envWriteScript, writeBoxEnv } = await import('../cloud/envwrite.ts');
const { FakeProvider } = await import('../cloud/provider.ts');
const { secretRequests, secretCard, SecretRequests } = await import('./requests.ts');
const { secretRouter } = await import('./routes.ts');

const pluginDir = path.resolve(import.meta.dirname, '../../../plugins/claude-code/mcp');
const SECRET = `plain-${randomBytes(12).toString('hex')}`;
const b64 = (s: string) => Buffer.from(s).toString('base64');

// The box: a real directory as its $HOME, with an env file the write must keep (and an old value it must replace).
const home = path.join(tmp, 'box-home');
fs.mkdirSync(path.join(home, '.shephrd/inbox'), { recursive: true });
fs.mkdirSync(path.join(home, '.config/shephrd'), { recursive: true });
fs.writeFileSync(path.join(home, '.shephrd/outbox.jsonl'), '');
fs.writeFileSync(path.join(home, '.config/shephrd/env'), '# keep me\nOTHER=1\nOPENAI_API_KEY=old\nexport OPENAI_API_KEY=older\n');

/** Every script the provider was handed (what the real one sends on stdin), with what bash printed. */
const execs: { box: string; script: string }[] = [];
const provider = new FakeProvider();
provider.boxes.set('box-1', { id: 'box-1', name: 'b', state: 'running', meta: { shephrd: '1' } });
const origExec = provider.exec.bind(provider);
provider.exec = async (box: string, script: string) => {
  execs.push({ box, script });
  return origExec(box, script);
};
provider.handlers.push({
  match: 'outbox.jsonl',
  reply: (_b, script) => {
    const m = /tail -c \+(\d+)/.exec(script);
    const offset = m ? Number(m[1]) - 1 : 0;
    const buf = fs.readFileSync(path.join(home, '.shephrd/outbox.jsonl'));
    return { code: 0, stdout: `${buf.length}\n${buf.length > offset ? buf.subarray(offset).toString() : ''}`, stderr: '' };
  },
});
provider.handlers.push({
  match: 'SHEPHRD_INBOX_OK',
  reply: (_b, script) => {
    for (const m of script.matchAll(/printf %s '([A-Za-z0-9+/=]*)' \| base64 -d > "\$d\/\.([\w-]+)\.tmp" && mv -f "\$d\/\.\2\.tmp" "\$d\/\2\.json"/g)) {
      // Whole or not there, as the script's own tmp + mv: the plugin reads the file the moment it appears.
      const file = path.join(home, '.shephrd/inbox', `${m[2]}.json`);
      fs.writeFileSync(`${file}.tmp`, Buffer.from(m[1]!, 'base64'));
      fs.renameSync(`${file}.tmp`, file);
    }
    return { code: 0, stdout: 'SHEPHRD_INBOX_OK\n', stderr: '' };
  },
});
/** The env write runs for real: bash, the script on stdin, the box's home as $HOME. */
const runInBox = (script: string, h = home) => {
  const r = spawnSync('bash', ['-s'], { input: script, env: { PATH: process.env.PATH, HOME: h }, encoding: 'utf8' });
  return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
};
provider.handlers.push({ match: 'SHEPHRD_ENV_OK', reply: (_b, script) => runInBox(script) });

// The Session: a cloud Project whose one pane is the box's mirror.
const session = { id: 'w1:t9', name: 'Cloud payments', level: 'project', agents: [{ paneId: 'w1:p9', cwd: null }], spawned: [], session: { path: null, cloud: { box: 'box-1', provider: 'instabox' } } };
const workspaces = [{ id: 'w1', name: 'shop', root: path.join(tmp, 'repo'), orchestrators: [session] }];
const cards: string[] = [];
const fleet = Object.assign(new EventEmitter(), {
  state: { workspaces },
  orchestratorOf: (pane: string) => workspaces.flatMap((w) => w.orchestrators).find((o) => o.agents.some((a) => a.paneId === pane)),
  workspaceOf: () => workspaces[0],
  refreshNow: () => cards.push(JSON.stringify(secretRequests.forWorkspace('w1').map(secretCard))),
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

function post(port: number, p: string, body: unknown): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path: p, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'X-Shephrd': '1' } }, (res) => {
      let t = '';
      res.on('data', (c) => (t += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(t || '{}') }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

/** The plugin's MCP server, as Claude Code runs it in a box. */
function plugin() {
  const child = spawn(process.execPath, [path.join(pluginDir, 'shephrd-mcp.mjs')], { env: { ...process.env, HOME: home, SHEPHRD_CLOUD: '1', HERDR_PANE_ID: '' }, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr!.on('data', (c) => childErr.push(String(c)));
  const lines = readline.createInterface({ input: child.stdout! });
  const waiting = new Map<number, (v: any) => void>();
  lines.on('line', (l) => {
    const msg = JSON.parse(l);
    waiting.get(msg.id)?.(msg);
  });
  let n = 0;
  return {
    call: (name: string, args: Record<string, unknown>) =>
      new Promise<{ text: string; isError?: boolean }>((resolve) => {
        const id = ++n;
        waiting.set(id, (out) => resolve({ text: out.result.content[0].text, isError: out.result.isError }));
        child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`);
      }),
    close: () => {
      child.stdin!.end();
      child.kill();
    },
  };
}

async function until<T>(f: () => T | null | undefined, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = f();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 25));
  }
}

let server: http.Server;
let port = 0;
let bridge: InstanceType<typeof CloudBridge>;
let pump: NodeJS.Timeout;
let mcp: ReturnType<typeof plugin>;

before(async () => {
  const app = express();
  app.use('/api', localOnly, express.json({ limit: '1mb' }));
  app.use('/api', secretRouter(fleet as never, secretRequests));
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  port = (server.address() as AddressInfo).port;
  bridge = new CloudBridge(provider, { loopback: httpLoopback(() => port), reportState: async () => {} });
  bridge.track('box-1', 'w1:p9', 'working');
  pump = setInterval(() => void bridge.tick(), 50);
  mcp = plugin();
});

after(() => {
  clearInterval(pump);
  mcp?.close();
  server?.close();
});

describe('request_secret from a cloud box', () => {
  it('is on the allowlist as a handler, no longer "not yet"', () => {
    assert.equal(NOT_YET.has('request_secret'), false);
    assert.equal(typeof CLOUD_CALLS.request_secret?.handler, 'function');
  });

  it('request → card → save: the value lands only in the box env file, and leaks nowhere', async () => {
    const call = mcp.call('request_secret', { name: 'OPENAI_API_KEY', why: 'Embeddings for search.', howTo: '1. Open [OpenAI](https://platform.openai.com/api-keys).' });
    const req = await until(() => secretRequests.forWorkspace('w1')[0]);
    assert.equal(req.target, BOX_ENV_PATH);
    assert.equal(req.paneId, 'w1:p9');
    assert.match(secretCard(req).summary, /Saved to ~\/\.config\/shephrd\/env in its cloud box\./);
    // The bridge keeps the box on the fast poll while the handler waits on the user.
    assert.equal(bridge.hot('box-1'), true);

    const saved = await post(port, `/api/secrets/${req.id}/answer`, { value: `${SECRET}\n` });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body, { ok: true, saved: true, name: 'OPENAI_API_KEY', path: BOX_ENV_PATH, serverSaved: true, note: 'Saved for all cloud boxes; remove it in Settings → Keys.' });
    // (d) Also kept on this server for every later box: its env file, listed by name; the value is in neither log nor reply.
    assert.match(fs.readFileSync(path.join(process.env.SHEPHRD_DATA_DIR!, '.env'), 'utf8'), /^OPENAI_API_KEY=/m);

    const out = await call;
    assert.equal(out.isError, undefined, out.text);
    assert.deepEqual(JSON.parse(out.text), { saved: true, name: 'OPENAI_API_KEY', path: BOX_ENV_PATH, serverSaved: true, note: 'Saved for all cloud boxes; remove it in Settings → Keys.' });
    console.log(`saved result: ${out.text}`);

    // The box's file: the old lines for the key replaced, every other line kept, 0600 in a 0700 folder.
    const envFile = path.join(home, '.config/shephrd/env');
    assert.equal(fs.readFileSync(envFile, 'utf8'), `# keep me\nOTHER=1\nOPENAI_API_KEY=${SECRET}\n`);
    assert.equal(fs.statSync(envFile).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(envFile)).mode & 0o777, 0o700);
    assert.deepEqual(fs.readdirSync(path.dirname(envFile)).sort(), ['env']); // no temp file left behind

    // Exec: exactly one script carried the key, and only base64'd. The value is never an exec argument of its own
    // (argv is `exec <box> --stdin -- bash -s`; the script is stdin).
    const withKey = execs.filter((e) => e.script.includes('SHEPHRD_ENV_OK'));
    assert.equal(withKey.length, 1);
    assert.equal(withKey[0]!.box, 'box-1');
    assert.ok(withKey[0]!.script.includes(b64(`OPENAI_API_KEY=${SECRET}`)));
    assert.ok(!/set -x/.test(withKey[0]!.script.replace('set +x', '')));
    assert.ok(/umask 077/.test(withKey[0]!.script));
    for (const c of provider.calls) for (const a of c.args) assert.ok(!JSON.stringify(a).includes(SECRET), `${c.op} argument holds the value`);
    console.log('no-leak: exec argv/scripts hold no plain value; one stdin script carries it base64-only');

    // Nowhere else: not on this Mac (no core env file), not in the outbox, the inbox replies, the cards, any log.
    // Except the server's own env file: a pasted *_API_KEY is deliberately kept there for later boxes (secrets/server-store.ts).
    const grepTree = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? grepTree(path.join(dir, d.name)) : fs.readFileSync(path.join(dir, d.name), 'utf8').includes(SECRET) ? [path.join(dir, d.name)] : []));
    assert.deepEqual(grepTree(process.env.SHEPHRD_DATA_DIR!), [path.join(process.env.SHEPHRD_DATA_DIR!, '.env')]);
    assert.deepEqual(grepTree(path.join(home, '.shephrd')), []);
    const replies = execs.filter((e) => e.script.includes('SHEPHRD_INBOX_OK')).flatMap((e) => [...e.script.matchAll(/printf %s '([A-Za-z0-9+/=]*)'/g)].map((m) => Buffer.from(m[1]!, 'base64').toString()));
    assert.ok(replies.length > 0);
    for (const r of replies) assert.ok(!r.includes(SECRET), 'an inbox reply holds the value');
    assert.ok(!cards.join('').includes(SECRET), 'a card holds the value');
    assert.ok(!logged.join('\n').includes(SECRET), 'console output holds the value');
    assert.ok(!childErr.join('').includes(SECRET), 'the plugin printed the value');
    console.log('no-leak: outbox, inbox replies, cards, console and data dir hold no value');
  });

  it('cancel returns {cancelled: true} and writes nothing', async () => {
    const before = fs.readFileSync(path.join(home, '.config/shephrd/env'), 'utf8');
    const n = execs.filter((e) => e.script.includes('SHEPHRD_ENV_OK')).length;
    const call = mcp.call('request_secret', { name: 'STRIPE_KEY', why: 'Checkout.', howTo: '1. Go.' });
    const req = await until(() => secretRequests.forWorkspace('w1')[0]);
    const res = await post(port, `/api/secrets/${req.id}/answer`, { cancel: true });
    assert.equal(res.status, 200);
    const out = await call;
    assert.deepEqual(JSON.parse(out.text), { cancelled: true, name: 'STRIPE_KEY' });
    console.log(`cancelled result: ${out.text}`);
    assert.equal(fs.readFileSync(path.join(home, '.config/shephrd/env'), 'utf8'), before);
    assert.equal(execs.filter((e) => e.script.includes('SHEPHRD_ENV_OK')).length, n);
  });

  it('refuses a bad name and any target but the box file, before a card shows', async () => {
    const bad = await mcp.call('request_secret', { name: 'lower', why: 'x', howTo: '1. Go.' });
    assert.equal(bad.isError, true);
    assert.match(bad.text, /env var name/);
    const target = await mcp.call('request_secret', { name: 'A_KEY', why: 'x', howTo: '1. Go.', target: '/etc/passwd.env' });
    assert.equal(target.isError, true);
    assert.match(target.text, /always goes into ~\/\.config\/shephrd\/env/);
    assert.equal(secretRequests.forWorkspace('w1').length, 0);
  });
});

describe('envwrite', () => {
  it('writes awkward values so that sourcing the file gives them back exactly', () => {
    const h = fs.mkdtempSync(path.join(tmp, 'h-'));
    for (const v of [`it's "quoted" $HOME \`x\``, 'a b c', 'p@ss:w0rd/+=']) {
      const r = runInBox(envWriteScript('MY_KEY', v), h);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.stdout.trim(), 'SHEPHRD_ENV_OK'); // and nothing else, never the value
      const read = spawnSync('bash', ['-c', 'set -a; . "$HOME/.config/shephrd/env"; printf %s "$MY_KEY"'], { env: { PATH: process.env.PATH, HOME: h }, encoding: 'utf8' });
      assert.equal(read.stdout, v);
    }
    assert.equal(fs.readFileSync(path.join(h, '.config/shephrd/env'), 'utf8').match(/MY_KEY=/g)?.length, 1);
  });

  it('refuses a symlinked env file, and never echoes the value in the error', async () => {
    const h = fs.mkdtempSync(path.join(tmp, 'h-'));
    fs.mkdirSync(path.join(h, '.config/shephrd'), { recursive: true });
    fs.symlinkSync('/tmp/elsewhere', path.join(h, '.config/shephrd/env'));
    const p = new FakeProvider();
    p.boxes.set('b', { id: 'b', name: 'b', state: 'running', meta: {} });
    p.handlers.push({ match: 'SHEPHRD_ENV_OK', reply: (_b, s) => runInBox(s, h) });
    await assert.rejects(writeBoxEnv(p, 'b', 'MY_KEY', SECRET), (e: Error) => /not a regular file/.test(e.message) && !e.message.includes(SECRET));
    // A box that echoes the value back in its stderr still can't get it into the message.
    const q = new FakeProvider();
    q.boxes.set('b', { id: 'b', name: 'b', state: 'running', meta: {} });
    q.handlers.push({ match: 'SHEPHRD_ENV_OK', reply: () => ({ code: 1, stdout: '', stderr: `boom ${SECRET}` }) });
    await assert.rejects(writeBoxEnv(q, 'b', 'MY_KEY', SECRET), (e: Error) => !e.message.includes(SECRET));
    assert.throws(() => envWriteScript('bad name; rm -rf /', 'v'), /env var name/);
  });

  it('a failed box write answers 502 without the value, and the request stays open to retry', async () => {
    const reqs = new SecretRequests();
    const c = { workspace: workspaces[0] as never, orchestrator: session as never, paneId: 'w1:p9', level: 'project' as const };
    const r = await reqs.open(c, { name: 'MY_KEY', why: 'x', howTo: '1. Go.' }, []);
    // No writer attached yet: nothing is written anywhere.
    await assert.rejects(reqs.answer(r.id, { value: SECRET }), (e: Error & { status?: number }) => e.status === 409);
    assert.equal(reqs.attachBoxWriter(r.id, 'box-other', async () => {}), false);
    assert.ok(
      reqs.attachBoxWriter(r.id, 'box-1', async () => {
        throw new Error(`exec said ${SECRET}`);
      }),
    );
    await assert.rejects(reqs.answer(r.id, { value: SECRET }), (e: Error & { status?: number }) => e.status === 502 && !e.message.includes(SECRET));
    assert.ok(reqs.get(r.id), 'still open');
    console.log('no-leak: write errors (exec stderr, thrown) carry no value');
  });
});
