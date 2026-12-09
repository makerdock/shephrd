import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import type { TerminalEvent } from '@shephrd/shared';
import { localOnly } from '../http/guard.ts';
import { isAllowed } from '../lan/app.ts';
import { terminalRouter } from './routes.ts';
import { clean } from './shell.ts';

let server: http.Server;
let port: number;
let router: ReturnType<typeof terminalRouter>;

function call(method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({ port, method, path: url, headers: { 'X-Shephrd': '1', ...(data ? { 'content-type': 'application/json' } : {}), ...headers } }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode!, json: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

/** Open the stream; `until` resolves once the predicate holds over all events so far. */
function stream(id: string, since = 0) {
  const events: TerminalEvent[] = [];
  const waiters: (() => void)[] = [];
  const req = http.get({ port, path: `/api/terminals/${id}/stream?since=${since}` }, (res) => {
    let buf = '';
    res.on('data', (c) => {
      buf += c;
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (frame.startsWith('data: ')) events.push(JSON.parse(frame.slice(6)));
      }
      waiters.forEach((w) => w());
    });
  });
  req.on('error', () => {});
  const text = () => events.filter((e) => e.type === 'output').map((e) => (e as any).text).join('');
  const until = (pred: () => boolean, ms = 8000) =>
    new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timed out; output so far: ${JSON.stringify(text().slice(-300))}`)), ms);
      const check = () => {
        if (pred()) (clearTimeout(t), resolve());
      };
      waiters.push(check);
      check();
    });
  const idle = () => {
    const states = events.filter((e) => e.type === 'state');
    const last = states[states.length - 1] as any;
    return states.length > 0 && last.running === false;
  };
  return { events, text, until, idle, close: () => req.destroy() };
}

before(async () => {
  const app = express();
  app.use(express.json());
  router = terminalRouter({ state: { workspaces: [{ id: 'w1', root: fs.realpathSync(os.tmpdir()) }, { id: 'w2', root: null }] } });
  app.use('/api', localOnly, router);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  port = (server.address() as AddressInfo).port;
});
after(() => {
  router.closeAll();
  server.close();
});

describe('terminal', () => {
  it('keeps cwd between commands, streams output and reports exit and cwd', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'term-')));
    fs.mkdirSync(path.join(dir, 'sub'));
    const made = await call('POST', '/api/terminals', { cwd: dir });
    assert.equal(made.status, 201);
    assert.equal(made.json.cwd, dir);
    const s = stream(made.json.id);
    await s.until(() => s.events.length > 0);
    assert.equal((await call('POST', `/api/terminals/${made.json.id}/run`, { command: 'pwd; echo err >&2; export FOO=bar' })).status, 202);
    await s.until(() => s.idle());
    assert.ok(s.text().includes(dir + '\n'));
    assert.ok(s.text().includes('err\n'));
    await call('POST', `/api/terminals/${made.json.id}/run`, { command: 'cd sub && echo "$FOO"; (exit 3)' });
    await s.until(() => s.events.filter((e) => e.type === 'state').length >= 4);
    const last = s.events.filter((e) => e.type === 'state').pop() as any;
    assert.equal(last.cwd, path.join(dir, 'sub'));
    assert.equal(last.exit, 3);
    assert.ok(s.text().includes('bar\n'));
    assert.ok(!s.text().includes('SHEPHRD'), 'the end-of-command marker never reaches the client');
    s.close();
  });

  it('refuses a second command while one runs, and Ctrl-C stops it', async () => {
    const { json } = await call('POST', '/api/terminals', {});
    const s = stream(json.id);
    await call('POST', `/api/terminals/${json.id}/run`, { command: 'sleep 100' });
    await s.until(() => s.events.some((e) => e.type === 'state' && (e as any).running));
    const busy = await call('POST', `/api/terminals/${json.id}/run`, { command: 'pwd' });
    assert.equal(busy.status, 409);
    await call('POST', `/api/terminals/${json.id}/interrupt`);
    await s.until(() => s.idle());
    const state = s.events.filter((e) => e.type === 'state').pop() as any;
    assert.equal(state.exit, 130);
    // The same shell takes the next command.
    await call('POST', `/api/terminals/${json.id}/run`, { command: 'echo alive' });
    await s.until(() => s.text().includes('alive\n'));
    s.close();
  });

  it('replaces a shell that ignores SIGINT, keeping its folder', async () => {
    const { json } = await call('POST', '/api/terminals', { cwd: os.tmpdir() });
    const s = stream(json.id);
    await call('POST', `/api/terminals/${json.id}/run`, { command: 'while :; do :; done' });
    await s.until(() => s.events.some((e) => e.type === 'state' && (e as any).running));
    await call('POST', `/api/terminals/${json.id}/interrupt`);
    await s.until(() => s.text().includes('shell was restarted'), 10_000);
    await call('POST', `/api/terminals/${json.id}/run`, { command: 'pwd' });
    await s.until(() => s.text().endsWith(fs.realpathSync(os.tmpdir()) + '\n') || s.text().includes(os.tmpdir()));
    s.close();
  });

  it('survives binary junk, long lines and a flood, in few frames', async () => {
    const { json } = await call('POST', '/api/terminals', {});
    const s = stream(json.id);
    await call('POST', `/api/terminals/${json.id}/run`, { command: "head -c 20000 /dev/urandom; printf '\\033[31mred\\033[0m\\n'; head -c 300000 /dev/zero | tr '\\0' x; echo; seq 1 200000" });
    await s.until(() => s.idle(), 20_000);
    assert.ok(s.text().includes('red\n'));
    assert.ok(!s.text().includes('\u001b'));
    assert.ok(s.text().includes('\n200000\n'));
    assert.ok(s.events.filter((e) => e.type === 'output').length < 100);
    s.close();
  });

  it('a reconnect replays what it missed and a fresh shell starts cleanly', async () => {
    const { json } = await call('POST', '/api/terminals', {});
    const a = stream(json.id);
    await call('POST', `/api/terminals/${json.id}/run`, { command: 'echo one' });
    await a.until(() => a.idle() && a.text().includes('one'));
    a.close();
    const hello = (await call('GET', '/api/terminals')).json.find((t: any) => t.id === json.id);
    assert.ok(hello.seq >= 1);
    const b = stream(json.id, 0);
    await b.until(() => b.text().includes('one\n'));
    const c = stream(json.id, hello.seq);
    await c.until(() => c.events.length > 0);
    assert.equal(c.text(), '');
    b.close();
    c.close();
    assert.equal((await call('DELETE', `/api/terminals/${json.id}`)).status, 200);
    assert.equal((await call('POST', `/api/terminals/${json.id}/run`, { command: 'pwd' })).status, 404);
  });

  it('an `exit` ends the terminal with a reason', async () => {
    const { json } = await call('POST', '/api/terminals', {});
    const s = stream(json.id);
    await call('POST', `/api/terminals/${json.id}/run`, { command: 'exit 2' });
    await s.until(() => s.events.some((e) => e.type === 'closed'));
    assert.equal((await call('POST', `/api/terminals/${json.id}/run`, { command: 'pwd' })).status, 404);
  });

  it('a terminal can be a Workspace tab: it starts in the root and is listed by Workspace', async () => {
    const a = await call('POST', '/api/terminals', { workspaceId: 'w1' });
    assert.equal(a.status, 201);
    assert.equal(a.json.cwd, fs.realpathSync(os.tmpdir()));
    assert.equal(a.json.workspaceId, 'w1');
    const b = await call('POST', '/api/terminals', { workspaceId: 'w2' });
    assert.equal(b.json.cwd, os.homedir(), 'no root: the home folder');
    assert.deepEqual((await call('GET', '/api/terminals?workspaceId=w1')).json.map((t: any) => t.id), [a.json.id]);
    assert.equal((await call('POST', '/api/terminals', { workspaceId: 'nope' })).status, 404);
    await call('DELETE', `/api/terminals/${a.json.id}`);
    await call('DELETE', `/api/terminals/${b.json.id}`);
  });

  it('validates input', async () => {
    assert.equal((await call('POST', '/api/terminals', { cwd: '/definitely/not/here' })).status, 400);
    const { json } = await call('POST', '/api/terminals', {});
    assert.equal((await call('POST', `/api/terminals/${json.id}/run`, { command: '   ' })).status, 400);
    assert.equal((await call('POST', `/api/terminals/${json.id}/run`, { command: 'x'.repeat(40_000) })).status, 413);
    assert.equal((await call('POST', `/api/terminals/${json.id}/run`, { command: 5 })).status, 400);
    assert.equal((await call('POST', '/api/terminals/nope/interrupt')).status, 404);
  });
});

describe('terminal access', () => {
  it('refuses a request without X-Shephrd, from another origin or another host, with a clear error', async () => {
    const noHeader = await new Promise<{ status: number; json: any }>((resolve) => {
      const req = http.request({ port, method: 'POST', path: '/api/terminals', headers: { 'content-type': 'application/json' } }, (res) => {
        let t = '';
        res.on('data', (c) => (t += c));
        res.on('end', () => resolve({ status: res.statusCode!, json: JSON.parse(t) }));
      });
      req.end('{}');
    });
    assert.equal(noHeader.status, 403);
    assert.match(noHeader.json.error, /X-Shephrd/);
    assert.equal((await call('POST', '/api/terminals', {}, { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await call('POST', '/api/terminals', {}, { Host: 'evil.example' })).status, 403);
  });

  it('is not on the phone allowlist', () => {
    for (const [m, p] of [['GET', '/api/terminals'], ['POST', '/api/terminals'], ['GET', '/api/terminals/abc/stream'], ['POST', '/api/terminals/abc/run'], ['DELETE', '/api/terminals/abc']]) assert.equal(isAllowed(m!, p!), false, `${m} ${p}`);
  });

  it('clean strips escapes and control bytes', () => {
    assert.equal(clean('\u001b[1;31mhi\u001b[0m\u001b]0;title\u0007 a\r\nb\rc\u0000'), 'hi a\nb\nc�');
  });
});
