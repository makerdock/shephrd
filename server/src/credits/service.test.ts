import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import express from 'express';
import type { Server } from 'node:http';
import type { CreditsResponse } from '@shephrd/shared';
import { fakeContext, MemoryStore } from './fakes.ts';
import { creditsRouter } from './routes.ts';
import { PROVIDERS } from './registry.ts';
import { CreditsService } from './service.ts';
import { stateOf, worstOf } from './state.ts';
import { downsample, SqliteCreditStore } from './store.ts';
import { NotConnectedError, type CreditProvider } from './types.ts';

const reading = { used: 50, limit: 100, balance: null, unit: 'usd', resetsAt: null };
const ok: CreditProvider = { id: 'ok', label: 'OK', icon: 'a', fetch: async () => reading };
const boom: CreditProvider = { id: 'boom', label: 'Boom', icon: 'b', fetch: async () => { throw new Error('upstream said sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789'); } };
const quiet: CreditProvider = { id: 'quiet', label: 'Quiet', icon: 'c', fetch: async () => { throw new NotConnectedError('Add KEY'); } };

describe('state thresholds', () => {
  const s = (used: number) => stateOf({ used, limit: 100, balance: null, unit: 'usd', resetsAt: null });
  it('ok under 80, warn from 80, over above 100', () => {
    assert.equal(s(79.9), 'ok');
    assert.equal(s(80), 'warn');
    assert.equal(s(100), 'warn');
    assert.equal(s(100.01), 'over');
  });
  it('a balance with thresholds', () => {
    const b = (balance: number) => stateOf({ used: null, limit: null, balance, unit: 'usd', resetsAt: null, warnBelow: 3, overBelow: 1 });
    assert.deepEqual([b(5), b(2.99), b(0.5)], ['ok', 'warn', 'over']);
  });
  it('nothing known is unknown; worst wins and not_connected never counts', () => {
    assert.equal(stateOf({ used: null, limit: null, balance: null, unit: '', resetsAt: null }), 'unknown');
    assert.equal(worstOf(['ok', 'not_connected', 'warn', 'error']), 'warn');
    assert.equal(worstOf(['not_connected', 'unknown']), 'ok');
  });
});

describe('CreditsService', () => {
  it('one provider throwing never fails the rest; the error is redacted', async () => {
    const svc = new CreditsService(() => [ok, boom, quiet], fakeContext(), new MemoryStore());
    const r = await svc.snapshot('24h');
    assert.deepEqual(r.providers.map((p) => p.state), ['ok', 'error', 'not_connected']);
    assert.ok(!JSON.stringify(r).includes('abcdefghijklmnop'));
    assert.equal(r.providers[2]!.hint, 'Add KEY');
    assert.equal(r.worst, 'error');
  });
  it('a hung provider times out on its own', async () => {
    const slow: CreditProvider = { id: 'slow', label: 'Slow', icon: 'd', timeoutMs: 20, fetch: () => new Promise(() => {}) };
    const r = await new CreditsService(() => [slow, ok], fakeContext(), new MemoryStore()).snapshot('24h');
    assert.equal(r.providers[0]!.state, 'error');
    assert.equal(r.providers[1]!.state, 'ok');
  });
  it('caches within the TTL, shares in-flight reads, and records one history point', async () => {
    let calls = 0;
    const p: CreditProvider = { id: 'c', label: 'C', icon: 'e', fetch: async () => (calls++, reading) };
    const ctx = fakeContext();
    const store = new MemoryStore();
    const svc = new CreditsService(() => [p], ctx, store);
    await Promise.all([svc.snapshot('24h'), svc.snapshot('24h'), svc.snapshot('7d')]);
    await svc.snapshot('24h');
    assert.equal(calls, 1);
    ctx.clock.t += 61_000;
    const r = await svc.snapshot('24h');
    assert.equal(calls, 2);
    assert.equal(r.providers[0]!.history.length, 2);
  });
  it('refresh=1 skips the cache but at most once per 15 s', async () => {
    let calls = 0;
    const p: CreditProvider = { id: 'c', label: 'C', icon: 'e', fetch: async () => (calls++, reading) };
    const ctx = fakeContext();
    const svc = new CreditsService(() => [p], ctx, new MemoryStore());
    await svc.snapshot('24h');
    ctx.clock.t += 1000;
    await svc.snapshot('24h', true);
    await svc.snapshot('24h', true);
    assert.equal(calls, 2);
  });
  it('after a failure the last good reading is served, marked stale', async () => {
    let fail = false;
    const p: CreditProvider = { id: 'f', label: 'F', icon: 'f', fetch: async () => { if (fail) throw new Error('down'); return reading; } };
    const ctx = fakeContext();
    const svc = new CreditsService(() => [p], ctx, new MemoryStore());
    await svc.snapshot('24h');
    fail = true;
    ctx.clock.t += 61_000;
    const s = (await svc.snapshot('24h')).providers[0]!;
    assert.equal(s.used, 50);
    assert.equal(s.stale, true);
    assert.equal(s.error, 'down');
  });
  it('adding a provider is one entry: a new one shows up in the endpoint', async () => {
    const extra: CreditProvider = { id: 'extra', label: 'Extra', icon: 'g', fetch: async () => ({ ...reading, used: 90 }) };
    const list = [...PROVIDERS, extra];
    const app = express().use(creditsRouter(new CreditsService(() => list, fakeContext(), new MemoryStore())));
    const server: Server = await new Promise((res) => { const s = app.listen(0, () => res(s)); });
    try {
      const port = (server.address() as { port: number }).port;
      const res = await fetch(`http://127.0.0.1:${port}/credits?range=7d`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as CreditsResponse;
      assert.equal(body.range, '7d');
      assert.deepEqual(body.providers.map((p) => p.id), ['github-actions', 'llm', 'instabox', 'nomac', 'extra']);
      assert.equal(body.providers.at(-1)!.state, 'warn');
    } finally {
      server.close();
    }
  });
});

describe('history store', () => {
  it('buckets polls to one sample, prunes after 8 days, thins to a cap', () => {
    const st = new SqliteCreditStore();
    const t0 = Date.UTC(2031, 0, 1);
    st.record('hist', t0, 1, null);
    st.record('hist', t0 + 1000, 2, null);
    assert.equal(st.history('hist', t0 - 1, 100).length, 1);
    st.record('hist', t0 + 9 * 86_400_000, 3, null);
    assert.deepEqual(st.history('hist', 0, 100).map((p) => p.used), [3]);
    const rows = Array.from({ length: 1000 }, (_, i) => i);
    const d = downsample(rows, 200);
    assert.equal(d.length, 200);
    assert.equal(d.at(-1), 999);
  });
});
