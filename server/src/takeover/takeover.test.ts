import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import type { TakeoverEvent } from '@shephrd/shared';
import { localOnly } from '../http/guard.ts';
import { isAllowed } from '../lan/app.ts';
import { paneActions, hexBytes } from './keys.ts';
import { Lease, LeaseError, GRACE_MS, IDLE_MS } from './lease.ts';
import { sanitizeLine, toScreen } from './screen.ts';
import { takeoverRouter } from './routes.ts';
import type { TerminalSource } from './sources.ts';

describe('sanitizeLine', () => {
  it('keeps text and SGR, drops every other escape and control byte', () => {
    const raw = '\u001b[1;31mred\u001b[0m \u001b]0;title\u0007\u001b]8;;http://x\u001b\\link\u001b]8;;\u001b\\ \u001b[2J\u001b[10;10Hgone\u001b(B\u001b7\u0007\u0008x';
    assert.equal(sanitizeLine(raw), '\u001b[1;31mred\u001b[0m link gonex');
  });
  it('drops a DCS string and an unterminated escape at the end', () => {
    assert.equal(sanitizeLine('a\u001bPq#0;2;0\u001b\\b\u001b[3'), 'ab');
    assert.equal(sanitizeLine('ok\u001b'), 'ok');
  });
  it('cuts to the width, resets a cut colour, counts wide characters as two', () => {
    assert.equal(sanitizeLine('\u001b[32mabcdef', 3), '\u001b[32mabc\u001b[0m');
    assert.equal(sanitizeLine('日本語', 4), '日本');
  });
  it('toScreen pads to the pane height and caps the grid', () => {
    const s = toScreen('a\nb', { cols: 10, rows: 4 }, { x: 99, y: 99, visible: true });
    assert.deepEqual([s.cols, s.rows, s.lines.length, s.cursor], [10, 4, 4, { x: 10, y: 3, visible: true }]);
    const big = toScreen(Array(500).fill('x'.repeat(900)).join('\n'));
    assert.deepEqual([big.rows, big.cols], [200, 400]);
  });
});

describe('paneActions', () => {
  const run = (s: string | number[]) => paneActions(Buffer.from(typeof s === 'string' ? s : s));
  it('maps arrows, Enter, Esc, Tab, ctrl and alt keys; text stays text, in order', () => {
    assert.deepEqual(run('hi\r'), [{ text: 'hi' }, { keys: ['enter'] }]);
    assert.deepEqual(run('\u001b[A\u001b[B\u001b[C\u001b[D\u001b[Z\t'), [{ keys: ['up', 'down', 'right', 'left', 'shift+tab', 'tab'] }]);
    assert.deepEqual(run('\u0003'), [{ keys: ['ctrl+c'] }]);
    assert.deepEqual(run('\u001b'), [{ keys: ['esc'] }]);
    assert.deepEqual(run('\u001bx'), [{ keys: ['alt+x'] }]);
    assert.deepEqual(run([0x7f]), [{ keys: ['ctrl+h'] }]);
  });
  it('a bracketed paste is one text, newlines are not Enter', () => {
    assert.deepEqual(run('\u001b[200~a\nb\r\u001b[201~\r'), [{ text: '\u001b[200~a\nb\r\u001b[201~' }, { keys: ['enter'] }]);
  });
  it('an unnamed sequence goes through as typed, nothing dropped', () => {
    assert.deepEqual(run('\u001b[1;5H'), [{ text: '\u001b[1;5H' }]);
  });
  it('hexBytes is byte-exact for any byte', () => {
    assert.deepEqual(hexBytes(Buffer.from([0, 0x1b, 0xff, 0x7f])), ['00', '1b', 'ff', '7f']);
  });
});

describe('Lease', () => {
  it('one writer; a second is refused unless forced; the old secret stops working', () => {
    const l = new Lease();
    const a = l.claim('A', false, 0);
    assert.throws(() => l.claim('B', false, 1), (e: LeaseError) => e.status === 409 && e.holder?.holder === 'A');
    l.check(a.lease, 2);
    const b = l.claim('B', true, 3);
    assert.equal(b.reason, 'forced');
    assert.throws(() => l.check(a.lease, 4), (e: LeaseError) => e.status === 403);
    l.check(b.lease, 5);
  });
  it('releases only with its own secret; refuses input with nobody holding', () => {
    const l = new Lease();
    const a = l.claim('A', false, 0);
    assert.equal(l.release('nope'), false);
    assert.equal(l.release(a.lease), true);
    assert.throws(() => l.check(a.lease, 1), (e: LeaseError) => e.status === 409);
  });
  it('lapses after the grace without a stream, and when idle', () => {
    const l = new Lease();
    l.claim('A', false, 0);
    assert.equal(l.tick(false, 1000), false);
    assert.equal(l.tick(true, 2000), false);
    assert.equal(l.tick(false, 3000), false);
    assert.equal(l.tick(false, 3000 + GRACE_MS), true);
    const m = new Lease();
    m.claim('A', false, 0);
    assert.equal(m.tick(true, IDLE_MS), true);
  });
});

class FakeSource implements TerminalSource {
  runner = 'local' as const;
  pollMs = 20;
  typed: Buffer[] = [];
  text = 'hello';
  async read() {
    return toScreen(this.text, { cols: 20, rows: 3 }, { x: 0, y: 0, visible: true });
  }
  async write(b: Buffer) {
    this.typed.push(b);
    this.text += b.toString();
  }
}

describe('takeover routes', () => {
  let server: http.Server;
  let port: number;
  let src: FakeSource;
  let acted: string[];
  const router = (() => {
    src = new FakeSource();
    acted = [];
    return takeoverRouter({ source: async (id) => (id === 'missing' ? Promise.reject(Object.assign(new Error('no pane'), { code: 'pane_not_found', name: 'HerdrError' })) : src), acted: (p) => acted.push(p) });
  })();
  before(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api', localOnly, router);
    server = app.listen(0);
    port = (server.address() as AddressInfo).port;
  });
  after(() => {
    router.closeAll();
    server.close();
  });
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; json: any }>((resolve, reject) => {
      const data = body === undefined ? undefined : JSON.stringify(body);
      const req = http.request({ port, method, agent: false, path: `/api${path}`, headers: { 'X-Shephrd': '1', ...(data ? { 'content-type': 'application/json' } : {}), ...headers } }, (res) => {
        let t = '';
        res.on('data', (c) => (t += c));
        res.on('end', () => resolve({ status: res.statusCode!, json: t ? JSON.parse(t) : null }));
      });
      req.on('error', reject);
      req.end(data);
    });
  const open = (client: string) => {
    const events: TakeoverEvent[] = [];
    const waiters: (() => void)[] = [];
    const req = http.get({ port, path: `/api/agents/p1/takeover/stream?client=${client}` }, (res) => {
      let buf = '';
      res.on('data', (c) => {
        buf += c;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const f = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (f.startsWith('data: ')) events.push(JSON.parse(f.slice(6)));
        }
        waiters.forEach((w) => w());
      });
    });
    req.on('error', () => {});
    const until = (pred: () => boolean) =>
      new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`timed out: ${JSON.stringify(events.slice(-3))}`)), 4000);
        const check = () => pred() && (clearTimeout(t), resolve());
        waiters.push(check);
        check();
      });
    return { events, until, close: () => req.destroy() };
  };
  const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64');

  it('streams hello, then the screen, then each change; types bytes verbatim under a lease', async () => {
    const v = open('A');
    await v.until(() => v.events.some((e) => e.type === 'screen'));
    assert.equal(v.events[0]!.type, 'hello');
    const claim = await call('POST', '/agents/p1/takeover', { clientId: 'A' });
    assert.equal(claim.status, 201);
    await v.until(() => v.events.some((e) => e.type === 'writer' && e.reason === 'taken'));
    const bytes = Buffer.from([0x1b, 0x5b, 0x41, 0x00, 0xff, 0x0d]);
    const typed = await call('POST', '/agents/p1/takeover/input', { lease: claim.json.lease, data: b64(bytes) });
    assert.equal(typed.status, 200);
    assert.deepEqual(src.typed[0], bytes);
    assert.deepEqual(acted, ['p1']);
    await call('POST', '/agents/p1/takeover/input', { lease: claim.json.lease, data: b64('abc') });
    await v.until(() => v.events.some((e) => e.type === 'screen' && e.lines.join('').includes('abc')));
    v.close();
  });

  it('refuses input without the lease, a second writer, bad data; force moves it; release frees it', async () => {
    const v = open('A');
    await v.until(() => v.events.some((e) => e.type === 'hello'));
    const a = await call('POST', '/agents/p1/takeover', { clientId: 'A' });
    assert.equal((await call('POST', '/agents/p1/takeover/input', { lease: 'wrong', data: b64('x') })).status, 403);
    assert.equal((await call('POST', '/agents/p1/takeover', { clientId: 'B' })).status, 409);
    assert.equal((await call('POST', '/agents/p1/takeover/input', { lease: a.json.lease, data: 'not base64!' })).status, 400);
    assert.equal((await call('POST', '/agents/p1/takeover/input', { lease: a.json.lease, data: '' })).status, 400);
    const b = await call('POST', '/agents/p1/takeover', { clientId: 'B', force: true });
    assert.equal(b.status, 201);
    assert.equal((await call('POST', '/agents/p1/takeover/input', { lease: a.json.lease, data: b64('x') })).status, 403);
    await v.until(() => v.events.some((e) => e.type === 'writer' && e.reason === 'forced'));
    assert.equal((await call('POST', '/agents/p1/takeover/release', { lease: b.json.lease })).json.ok, true);
    assert.equal((await call('POST', '/agents/p1/takeover/input', { lease: b.json.lease, data: b64('x') })).status, 409);
    v.close();
  });

  it('is for the app only: a request that names an agent pane is refused, on every route', async () => {
    const h = { 'X-Shephrd-Pane': 'w1:p2' };
    assert.equal((await call('POST', '/agents/p1/takeover', { clientId: 'A' }, h)).status, 403);
    assert.equal((await call('POST', '/agents/p1/takeover/input', { lease: 'x', data: b64('x') }, h)).status, 403);
    assert.equal((await call('POST', '/agents/p1/takeover/release', { lease: 'x' }, h)).status, 403);
    assert.equal((await call('GET', '/agents/p1/takeover/stream', undefined, h)).status, 403);
  });

  it('is behind the localhost guard and not on the phone allowlist', async () => {
    assert.equal((await call('POST', '/agents/p1/takeover', { clientId: 'A' }, { Host: 'evil.example' })).status, 403);
    assert.equal((await call('POST', '/agents/p1/takeover', { clientId: 'A' }, { 'X-Shephrd': '' })).status, 403);
    for (const [m, p] of [['GET', '/api/agents/p1/takeover/stream'], ['POST', '/api/agents/p1/takeover'], ['POST', '/api/agents/p1/takeover/input'], ['POST', '/api/agents/p1/takeover/release']] as const) {
      assert.equal(isAllowed(m, p), false, `${m} ${p}`);
    }
  });
});

describe('TmuxSource', () => {
  it('reads the pane with its size and cursor, and types hex bytes only', async () => {
    const { FakeProvider } = await import('../cloud/provider.ts');
    const { TmuxSource } = await import('./sources.ts');
    const p = new FakeProvider();
    const box = await p.create({ name: 'b', meta: {} } as any);
    p.handlers.push({ match: 'capture-pane', reply: () => ({ code: 0, stdout: '80 24 3 1 1\n\u001b[1mhello\u001b[0m\nworld\n', stderr: '' }) });
    const src = new TmuxSource(p, box.id);
    const s = await src.read();
    assert.deepEqual([s.cols, s.rows, s.cursor], [80, 24, { x: 3, y: 1, visible: true }]);
    assert.equal(s.lines[0], '\u001b[1mhello\u001b[0m');
    await src.write(Buffer.from([0x1b, 0x5b, 0x41, 0x27, 0x3b, 0x00]));
    const sent = (p.calls.filter((c) => c.op === 'exec').at(-1)!.args[1] as string);
    assert.equal(sent, 'tmux send-keys -t agent -H 1b 5b 41 27 3b 00');
  });

  it('does not wake a paused box and says why', async () => {
    const { FakeProvider } = await import('../cloud/provider.ts');
    const { TmuxSource } = await import('./sources.ts');
    const p = new FakeProvider();
    const box = await p.create({ name: 'b', meta: {} } as any);
    await p.stop(box.id);
    await assert.rejects(new TmuxSource(p, box.id).read(), /box is stopped/);
    assert.equal(p.calls.some((c) => c.op === 'exec'), false);
  });
});
