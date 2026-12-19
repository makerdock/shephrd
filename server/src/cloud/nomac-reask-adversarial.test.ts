import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, it, mock } from 'node:test';

const { config } = await import('../config.ts');
const { APP_META, SESSION_META } = await import('./lifecycle.ts');
const { FakeProvider } = await import('./provider.ts');
const { markNomacWaiting, resetNomacGrants } = await import('./nomac-grant.ts');
const { raiseNomacCapDecision, onNomacCapEvent, wireNomacCapCard } = await import('./nomac-cap-card.ts');
const { readNomacCap, writeNomacCapToday } = await import('./nomac.ts');
const { savesAtServer, serverSavedNames } = await import('../secrets/server-store.ts');
const { nomacKeyHeld } = await import('../secrets/nomac-guard.ts');
const { requestSecretCall } = await import('../secrets/cloud.ts');

const KEY = 'nm_fake-key-0000-not-real';
const T = Date.UTC(2026, 11, 18, 15, 0);
const whoami = async () => ({ code: 0, stdout: 'Mac credit:  $6.00 (9h of Mac time)\n', stderr: '' });
const swift = () => ({ title: 'Fix iPhone', text: 'Run swift test in mobile/' });
const clean = () => {
  for (const f of ['nomac.json', 'nomac-today.json', 'nomac-cap-card.json', 'box-secrets.json', 'cloud/nomac-waiting.json']) fs.rmSync(path.join(config.dataDir, f), { force: true });
  resetNomacGrants();
};
async function boxes(n: number) {
  const p = new FakeProvider();
  p.handlers.push({ match: 'SHEPHRD_ENV_OK', reply: () => ({ code: 0, stdout: 'SHEPHRD_ENV_OK\n', stderr: '' }) });
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push((await p.create({ name: `shephrd-s${i}`, snapshot: null, template: 't', vcpus: 1, memMib: 1, env: {}, secrets: [], meta: { [APP_META]: '1', [SESSION_META]: `s${i}` }, autoSuspendMin: 1, deleteAfterHours: 1 })).id);
  return { p, ids };
}
const wroteKey = (p: InstanceType<typeof FakeProvider>, id: string) => p.calls.some((c) => c.op === 'exec' && c.args[0] === id && String(c.args[1]).includes('NOMAC_API_KEY'));
function wire(p?: InstanceType<typeof FakeProvider>, delayMs = 0) {
  const raised: Record<string, unknown>[] = [];
  const pending = new Set<string>();
  wireNomacCapCard({
    workspaceId: () => 'w1',
    raise: async (_w, body) => {
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      raised.push(body);
      const requestId = `req_${raised.length}`;
      pending.add(requestId);
      return { requestId, card: `ask:${requestId}` };
    },
    pending: (id) => pending.has(id),
    ...(p ? { provider: () => p } : {}),
    deps: { runner: whoami, spend: { capUsd: () => readNomacCap({}, T), today: async () => 2.06 }, key: KEY, now: () => T, task: swift },
  });
  return { raised, pending };
}
const pick = (id: string, label: string) => onNomacCapEvent(id, { chosen: 'k1', choices: [{ key: 'k1', label }] });

describe('#610 adversarial', () => {
  beforeEach(clean);
  it('two keyless boxes asking AT THE SAME TIME make one card', async () => {
    const c = wire(undefined, 10);
    await Promise.all([raiseNomacCapDecision(), raiseNomacCapDecision()]);
    assert.equal(c.raised.length, 1);
  });
  it('"Not today" does not re-ask the same day', async () => {
    const c = wire();
    await raiseNomacCapDecision();
    await pick('req_1', 'Not today: keep the NoMac cap'); // card answered, no longer pending
    c.pending.delete('req_1');
    await raiseNomacCapDecision(); // another keyless box asks, still Dec 18 UTC
    assert.equal(c.raised.length, 1);
  });
  it('the override is gone at 00:00:00 UTC, and still there at 23:59:59.999', () => {
    writeNomacCapToday(4, T);
    assert.equal(readNomacCap({}, Date.UTC(2026, 11, 18, 23, 59, 59, 999)), 4);
    assert.equal(readNomacCap({}, Date.UTC(2026, 11, 19, 0, 0, 0, 0)), 2);
  });
  it('the live cap check (real clock) drops the override after midnight UTC', async () => {
    const { liveNomacSpend } = await import('./nomac.ts');
    mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 18, 23, 59, 0) });
    try {
      writeNomacCapToday(4);
      assert.equal(liveNomacSpend.capUsd(), 4);
      mock.timers.setTime(Date.UTC(2026, 11, 19, 0, 0, 1));
      assert.equal(liveNomacSpend.capUsd(), 2);
    } finally {
      mock.timers.reset();
    }
  });
  it('re-grant touches only boxes marked waiting on NoMac', async () => {
    const { p, ids } = await boxes(3);
    markNomacWaiting(ids[0]!);
    const c = wire(p);
    await raiseNomacCapDecision();
    await pick('req_1', 'Raise to $4 for today');
    assert.equal(wroteKey(p, ids[0]!), true);
    assert.equal(wroteKey(p, ids[1]!), false);
    assert.equal(wroteKey(p, ids[2]!), false);
    void c;
  });
  it('FOO_PASSWORD / DATABASE_URL stay box-only; names are not added to the server list', () => {
    for (const n of ['FOO_PASSWORD', 'FOO_SECRET', 'API_KEY_X', 'MY_TOKEN_FILE']) assert.equal(savesAtServer(n), false, n);
    assert.deepEqual(serverSavedNames(), []);
  });
  it('a server WITHOUT a NoMac key still lets a Session ask for NOMAC_API_KEY (reaches the loopback)', async () => {
    const was = nomacKeyHeld.fn;
    nomacKeyHeld.fn = () => false;
    try {
      let loopbacks = 0;
      const ctx = { paneId: 'p', boxId: 'b', provider: new FakeProvider(), loopback: async () => (loopbacks++, { status: 200, body: { cancelled: true, name: 'NOMAC_API_KEY' } }) };
      await requestSecretCall().handler!({ name: 'NOMAC_API_KEY', why: 'w', howTo: '1. x' }, ctx as never);
      assert.ok(loopbacks >= 1);
    } finally {
      nomacKeyHeld.fn = was;
    }
  });
});
