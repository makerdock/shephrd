import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fakeContext } from './fakes.ts';
import { github, parseActions } from './providers/github.ts';
import { instabox } from './providers/instabox.ts';
import { llm, parseAnthropicCost, parseBudget, parseOpenAiCost } from './providers/llm.ts';
import { nomac } from './providers/nomac.ts';
import { NotConnectedError } from './types.ts';

const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200 });

describe('github provider', () => {
  const actions = { total_minutes_used: 1800, total_paid_minutes_used: 0, included_minutes: 2000 };
  it('parses minutes used of included', () => {
    assert.deepEqual(parseActions(actions), { used: 1800, limit: 2000, balance: 200, unit: 'minutes', resetsAt: null });
    assert.equal(parseActions({}), null);
  });
  it('reads the user, then billing; 403 is not connected', async () => {
    const calls: string[] = [];
    const ctx = fakeContext({ gh: async (a) => (calls.push(a.join(' ')), a[1] === 'user' ? { code: 0, stdout: '{"login":"octo"}', stderr: '' } : { code: 0, stdout: JSON.stringify(actions), stderr: '' }) });
    const r = await github.fetch(ctx);
    assert.deepEqual(calls, ['api user', 'api /users/octo/settings/billing/actions']);
    assert.ok('used' in r && r.used === 1800 && r.resetsAt! > ctx.now());
    const denied = fakeContext({ gh: async (a) => (a[1] === 'user' ? { code: 0, stdout: '{"login":"octo"}', stderr: '' } : { code: 1, stdout: '', stderr: 'HTTP 403' }) });
    await assert.rejects(github.fetch(denied), NotConnectedError);
  });
});

describe('llm provider', () => {
  const anth = { data: [{ results: [{ amount: '1250.5' }, { amount: '249.5' }] }, { results: [{ amount: '500' }] }] };
  const oai = { data: [{ results: [{ amount: { value: 3.25, currency: 'usd' } }] }, { results: [{ amount: { value: 1.75 } }] }] };
  it('parses both cost shapes and the budget', () => {
    assert.equal(parseAnthropicCost(anth), 20);
    assert.equal(parseOpenAiCost(oai), 5);
    assert.throws(() => parseAnthropicCost({}));
    assert.deepEqual([parseBudget('50'), parseBudget('x'), parseBudget('-1'), parseBudget(null)], [50, null, null, null]);
  });
  it('no key is not connected', async () => {
    await assert.rejects(llm.fetch(fakeContext()), NotConnectedError);
  });
  it('sums the providers that have a key, with the budget as the limit; keys go in headers only', async () => {
    const urls: string[] = [];
    const secrets: Record<string, string> = { ANTHROPIC_ADMIN_KEY: 'sk-ant-admin-x', OPENAI_ADMIN_KEY: 'sk-oai-x', SHEPHRD_LLM_BUDGET_USD: '40' };
    const ctx = fakeContext({
      secret: (n) => secrets[n] ?? null,
      fetch: (async (u: string) => (urls.push(u), json(u.includes('anthropic') ? anth : oai))) as typeof fetch,
    });
    const r = await llm.fetch(ctx);
    assert.deepEqual(r, { used: 25, limit: 40, balance: 15, unit: 'usd', resetsAt: Date.UTC(2027, 1, 1) });
    assert.ok(urls.every((u) => !u.includes('sk-')));
  });
  it('an upstream failure is an error naming the status only', async () => {
    const ctx = fakeContext({ secret: (n) => (n === 'OPENAI_ADMIN_KEY' ? 'k' : null) });
    await assert.rejects(llm.fetch(ctx), /api\.openai\.com answered 500/);
  });
});

describe('instabox provider', () => {
  it('reads the period cost without leased Macs', async () => {
    const r = await instabox.fetch(fakeContext({ instabox: async () => ({ cost: { costUSD: 14, macosUSD: 12 } }) }));
    assert.ok('used' in r && r.used === 2);
  });
  it('no cost is an error; a signed-out CLI passes NotConnected through', async () => {
    await assert.rejects(instabox.fetch(fakeContext({ instabox: async () => ({}) })), /no cost/);
    await assert.rejects(instabox.fetch(fakeContext({ instabox: async () => { throw new NotConnectedError('x'); } })), NotConnectedError);
  });
});

describe('nomac provider', () => {
  const run = (code: number, stdout: string) => fakeContext({ nomac: async () => ({ code, stdout, stderr: '' }) });
  it('reads the credit and sets the warn / over balances; the key id line is ignored', async () => {
    const r = await nomac.fetch(run(0, 'key: nmk_secretid\nMac credit:  $2.40 (3h of Mac time)\n'));
    assert.deepEqual(r, { used: null, limit: null, balance: 2.4, unit: 'usd', resetsAt: null, warnBelow: 3, overBelow: 1 });
    assert.ok(!JSON.stringify(r).includes('nmk_'));
  });
  it('signed out or missing CLI is not connected', async () => {
    await assert.rejects(nomac.fetch(run(1, '')), NotConnectedError);
    const missing = fakeContext({ nomac: async () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); } });
    await assert.rejects(nomac.fetch(missing), NotConnectedError);
  });
});
