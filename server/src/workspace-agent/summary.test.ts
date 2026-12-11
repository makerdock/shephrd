import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import type { AttentionItem, AttentionSummary } from '@shephrd/shared';
import { createLanApp } from '../lan/app.ts';
import { LanDevices } from '../lan/devices.ts';
import { Pairing } from '../lan/pairing.ts';
import { buildAttentionSummary, serveSummary, summaryEtag, summaryTitle, verbOf, type SummarySources } from './summary.ts';

// Pure over stand-in lists: the same lists the app's badge adds up. Runs under `npm test`.

const card = (id: string, workspaceId: string, at: number, over: Partial<AttentionItem> = {}): AttentionItem => ({
  id, workspaceId, kind: 'blocked', title: `Card ${id}`, summary: 'SECRET BODY should never leave', at,
  orchestratorId: null, paneId: null, requestId: null, pr: null, options: [], actions: ['answer'], ...over,
});

const lists: Record<string, AttentionItem[]> = {
  w1: [card('a', 'w1', 100), card('b', 'w1', 300, { kind: 'pr', actions: ['merge', 'dismiss'] })],
  w2: [card('c', 'w2', 200, { kind: 'answer', actions: ['acknowledge', 'dismiss'] })],
  w3: [],
  supervisor: [card('d', 'supervisor', 50, { kind: 'approval' })],
};
const ideas = [card('idea:x:y', 'ideas', 400, { kind: 'approval', title: 'Build stopped · Idea' })];
const sources: SummarySources = {
  workspaces: () => [{ id: 'w1', name: 'Alpha' }, { id: 'w2', name: 'Beta' }, { id: 'w3', name: 'Quiet' }],
  list: (scope) => lists[scope] ?? [],
  ideas: () => ideas,
};

describe('attention summary', () => {
  it('total equals the summed per-Workspace attention + ideas + supervisor counts (the badge)', () => {
    const s = buildAttentionSummary(sources, 1);
    const badge = ['w1', 'w2', 'w3'].reduce((n, id) => n + sources.list(id).length, 0) + sources.ideas().length + sources.list('supervisor').length;
    assert.equal(s.total, badge);
    assert.equal(s.total, 5);
    assert.equal(s.workspaces.reduce((n, w) => n + w.count, 0), s.total);
    assert.deepEqual(s.workspaces.map((w) => [w.id, w.count, w.newestAt]), [['ideas', 1, 400], ['w1', 2, 300], ['w2', 1, 200], ['supervisor', 1, 50]]);
  });

  it('items are newest first, name their Workspace, carry a verb, and never a summary body', () => {
    const s = buildAttentionSummary(sources, 1);
    assert.deepEqual(s.items.map((i) => i.id), ['idea:x:y', 'b', 'c', 'a', 'd']);
    assert.deepEqual(s.items.map((i) => i.verb), ['answer', 'merge', 'read', 'answer', 'answer']);
    assert.equal(s.items[0]!.workspaceName, 'Ideas');
    assert.deepEqual(s.items[2]!.quick, { decision: 'acknowledge' });
    assert.equal(s.items[0]!.quick, undefined);
    assert.ok(!JSON.stringify(s).includes('SECRET BODY'));
  });

  it('keeps at most 12 items but counts all of them', () => {
    const many = Array.from({ length: 20 }, (_, n) => card(`m${n}`, 'w1', n));
    const s = buildAttentionSummary({ ...sources, list: (id) => (id === 'w1' ? many : []), ideas: () => [] }, 1);
    assert.equal(s.total, 20);
    assert.equal(s.items.length, 12);
    assert.equal(s.items[0]!.id, 'm19');
  });

  it('titles are redacted and cut to 80 code points without splitting a pair', () => {
    const t = summaryTitle(`key sk-ant-api03-${'a'.repeat(40)} ${'😀'.repeat(100)}`);
    assert.ok(t.includes('[redacted]') && !t.includes('aaaaaaaa'));
    assert.ok([...t].length <= 80);
    assert.ok(!/[\ud800-\udbff]$/.test(t), 'no lone surrogate');
    assert.equal(summaryTitle('  two\n lines '), 'two lines');
    assert.equal(summaryTitle('x'.repeat(80)).length, 80);
    assert.equal([...summaryTitle('y'.repeat(81))].length, 80);
  });

  it('verbs: PRs merge or review, plans and ops review, questions answer, the rest read', () => {
    assert.equal(verbOf(card('1', 'w', 1, { kind: 'pr', actions: ['dismiss'] })), 'review');
    assert.equal(verbOf(card('2', 'w', 1, { kind: 'plan' })), 'review');
    assert.equal(verbOf(card('3', 'w', 1, { kind: 'done' })), 'read');
  });

  it('the ETag ignores generatedAt but changes with the list', () => {
    assert.equal(summaryEtag(buildAttentionSummary(sources, 1)), summaryEtag(buildAttentionSummary(sources, 99999)));
    const more = buildAttentionSummary({ ...sources, ideas: () => [] }, 1);
    assert.notEqual(summaryEtag(more), summaryEtag(buildAttentionSummary(sources, 1)));
  });
});

// ---- over the LAN, through the real allowlist and device check ---------------------------------------------

describe('GET /api/attention/summary over the LAN', () => {
  const db = new DatabaseSync(':memory:');
  const devices = new LanDevices(db, { now: () => 1_000, ttlMs: 60 * 60_000 });
  const pairing = new Pairing({ now: () => 1_000 });
  const api = express.Router();
  api.get('/attention/summary', (req, res) => serveSummary(req, res, sources));
  const lan = createLanApp({ api, manage: express.Router(), devices, pairing, host: () => '127.0.0.1', now: () => 1_000 });
  let server: http.Server;
  let port: number;

  before(async () => {
    server = await new Promise<http.Server>((resolve) => {
      const s = http.createServer(lan.app);
      s.listen(0, '127.0.0.1', () => resolve(s));
    });
    port = (server.address() as AddressInfo).port;
  });
  after(() => {
    server.closeAllConnections();
    server.close();
  });

  const get = (token: string | null, extra: Record<string, string> = {}) =>
    new Promise<{ status: number; body: any; etag?: string }>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, path: '/api/attention/summary', headers: { host: `127.0.0.1:${port}`, ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra } },
        (res) => {
          let text = '';
          res.on('data', (c) => (text += c));
          res.on('end', () => resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : null, etag: res.headers.etag }));
        },
      );
      req.on('error', reject);
      req.end();
    });

  it('a phone-scope token reaches it, and the count equals the badge', async () => {
    const { device, token } = devices.issue('iPhone', 'phone');
    assert.equal(device.scope, 'phone');
    const r = await get(token);
    assert.equal(r.status, 200);
    const s = r.body as AttentionSummary;
    assert.equal(s.total, 5);
    assert.equal(s.total, ['w1', 'w2', 'w3', 'supervisor'].reduce((n, id) => n + sources.list(id).length, sources.ideas().length));
    assert.ok(r.etag);
  });

  it('answers 304 to an unchanged ETag, 200 again once the list changes', async () => {
    const { token } = devices.issue('iPhone 2', 'phone');
    const first = await get(token);
    const again = await get(token, { 'if-none-match': first.etag! });
    assert.equal(again.status, 304);
    assert.equal(again.body, null);
    lists.w3 = [card('late', 'w3', 500)];
    try {
      const changed = await get(token, { 'if-none-match': first.etag! });
      assert.equal(changed.status, 200);
      assert.equal(changed.body.total, 6);
    } finally {
      lists.w3 = [];
    }
  });

  it('a revoked device gets 401, and so does no token', async () => {
    const { device, token } = devices.issue('Lost phone', 'phone');
    assert.equal((await get(token)).status, 200);
    devices.revoke(device.id);
    assert.equal((await get(token)).status, 401);
    assert.equal((await get(null)).status, 401);
  });
});
