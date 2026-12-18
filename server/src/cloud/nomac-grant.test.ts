import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { APP_META, SESSION_META } from './lifecycle.ts';
import { CLOUD_CALLS } from './calls.ts';
import { GRANT_COOLDOWN_MS, grantNomacKey, resetNomacGrants } from './nomac-grant.ts';
import { describeNomacReset, nextNomacReset, type NomacRunner, type NomacSpendDeps } from './nomac.ts';
import { FakeProvider } from './provider.ts';

const KEY = 'fake-key-0000-not-real';
const whoami = (credit: number): NomacRunner => async () => ({ code: 0, stdout: `Mac credit:  $${credit.toFixed(2)} (9h of Mac time)\n`, stderr: '' });
const spend = (cap: number | null, spent: number | null): NomacSpendDeps => ({ capUsd: () => cap, today: async () => spent });
const T_NIGHT = Date.UTC(2026, 11, 18, 23, 50); // Dec 18, 23:50 UTC
const T_RESET = Date.UTC(2026, 11, 19, 0, 5); // after the reset

/** A running keyless box for Session `s1`. */
async function box() {
  const p = new FakeProvider();
  p.handlers.push({ match: 'SHEPHRD_ENV_OK', reply: () => ({ code: 0, stdout: 'SHEPHRD_ENV_OK\n', stderr: '' }) });
  const b = await p.create({ name: 'shephrd-s1', snapshot: null, template: 't', vcpus: 1, memMib: 1, env: {}, secrets: [], meta: { [APP_META]: '1', [SESSION_META]: 's1' }, autoSuspendMin: 1, deleteAfterHours: 1 });
  return { p, id: b.id };
}
const swift = () => ({ title: 'Fix the iPhone test red on main', text: 'Run swift test in mobile/ and fix testComposerKeys' });
const serverOnly = () => ({ title: 'Add a cache to the session route', text: 'Memoize the lookup in server/src and add a test' });
const wrote = (p: FakeProvider) => p.calls.some((c) => c.op === 'exec' && String(c.args[1]).includes('NOMAC_API_KEY'));

describe('nomac_key: a keyless box asks again', () => {
  beforeEach(() => resetNomacGrants());

  it('over the cap: refused with the reset time, nothing written but the status', async () => {
    const { p, id } = await box();
    const g = await grantNomacKey(p, id, { runner: whoami(8), spend: spend(2, 2.5), key: KEY, now: () => T_NIGHT, task: swift });
    assert.equal(g.granted, false);
    assert.match((g as { reason: string }).reason, /daily cap/);
    assert.match((g as { reason: string }).reason, /resets at 00:00 UTC \(2026-12-19T00:00:00\.000Z, in 0h 10m\)/);
    assert.equal((g as { resetsAt: string }).resetsAt, '2026-12-19T00:00:00.000Z');
    assert.equal(wrote(p), false);
    assert.ok(!JSON.stringify(g).includes(KEY));
    // The stale status text is replaced with the refusal and its reset time.
    const status = p.calls.filter((c) => c.op === 'exec').map((c) => String(c.args[1])).find((s) => s.includes('nomac-status'));
    assert.ok(status && status.includes(Buffer.from(`missing: ${(g as { reason: string }).reason}`.replace(/\s+/g, ' ').slice(0, 400)).toString('base64')));
  });

  it('over the cap → reset → granted: the key goes into the env file and the status is ok, never into the reply', async () => {
    const { p, id } = await box();
    let spent = 2.5;
    const sp: NomacSpendDeps = { capUsd: () => 2, today: async () => spent };
    const first = await grantNomacKey(p, id, { runner: whoami(8), spend: sp, key: KEY, now: () => T_NIGHT, task: swift });
    assert.equal(first.granted, false);
    spent = 0; // 00:00 UTC: the day's spend starts again
    const g = await grantNomacKey(p, id, { runner: whoami(8), spend: sp, key: KEY, now: () => T_RESET, task: swift });
    assert.deepEqual(g, { granted: true, path: '~/.config/shephrd/env' });
    assert.equal(wrote(p), true);
    assert.ok(p.calls.some((c) => c.op === 'exec' && String(c.args[1]).includes(Buffer.from('ok').toString('base64')) && String(c.args[1]).includes('nomac-status')));
    assert.ok(!JSON.stringify(g).includes(KEY));
  });

  it('a second ask inside the cooldown gets the same answer without a new check', async () => {
    const { p, id } = await box();
    let now = T_NIGHT;
    const a = await grantNomacKey(p, id, { runner: whoami(8), spend: spend(2, 2.5), key: KEY, now: () => now, task: swift });
    const calls = p.calls.length;
    now += GRANT_COOLDOWN_MS - 1;
    assert.deepEqual(await grantNomacKey(p, id, { runner: whoami(8), spend: spend(2, 0), key: KEY, now: () => now, task: swift }), a);
    assert.equal(p.calls.length, calls);
    now += 2;
    assert.equal((await grantNomacKey(p, id, { runner: whoami(8), spend: spend(2, 0), key: KEY, now: () => now, task: swift })).granted, true);
  });

  it('pure server work is refused even when the cap allows', async () => {
    const { p, id } = await box();
    const g = await grantNomacKey(p, id, { runner: whoami(8), spend: spend(2, 0), key: KEY, now: () => T_RESET, task: serverOnly });
    assert.equal(g.granted, false);
    assert.match((g as { reason: string }).reason, /not Swift\/Xcode work/);
    assert.equal(wrote(p), false);
  });

  it('a box with no recorded task text, or no key on the server, is refused', async () => {
    const { p, id } = await box();
    const none = await grantNomacKey(p, id, { runner: whoami(8), spend: spend(2, 0), key: KEY, now: () => T_RESET, task: () => undefined });
    assert.match((none as { reason: string }).reason, /no recorded task text/);
    resetNomacGrants();
    const nokey = await grantNomacKey(p, id, { runner: whoami(8), spend: spend(2, 0), key: null, now: () => T_RESET, task: swift });
    assert.match((nokey as { reason: string }).reason, /no NoMac key/);
    assert.equal(wrote(p), false);
  });

  it('low credit is refused, and an unknown box is refused', async () => {
    const { p, id } = await box();
    assert.equal((await grantNomacKey(p, id, { runner: whoami(0.5), spend: spend(2, 0), key: KEY, now: () => T_RESET, task: swift })).granted, false);
    assert.equal((await grantNomacKey(p, 'box-nope', { runner: whoami(8), spend: spend(2, 0), key: KEY, now: () => T_RESET, task: swift })).granted, false);
  });

  it('a failed write is refused with a redacted reason', async () => {
    const { p, id } = await box();
    p.handlers.length = 0;
    p.handlers.push({ match: 'SHEPHRD_ENV_OK', reply: () => ({ code: 1, stdout: '', stderr: `boom ${KEY}` }) });
    const g = await grantNomacKey(p, id, { runner: whoami(8), spend: spend(2, 0), key: KEY, now: () => T_RESET, task: swift });
    assert.equal(g.granted, false);
    assert.ok(!JSON.stringify(g).includes(KEY));
  });
});

describe('the cap reset time', () => {
  it('is the next 00:00 UTC, across month and year ends', () => {
    assert.equal(nextNomacReset(Date.UTC(2026, 11, 18, 23, 59)).toISOString(), '2026-12-19T00:00:00.000Z');
    assert.equal(nextNomacReset(Date.UTC(2026, 11, 19, 0, 0)).toISOString(), '2026-12-20T00:00:00.000Z');
    assert.equal(nextNomacReset(Date.UTC(2026, 11, 31, 12)).toISOString(), '2027-01-01T00:00:00.000Z');
    assert.match(describeNomacReset(Date.UTC(2026, 11, 18, 19, 0)), /in 5h 0m/);
  });
});

describe('the call allowlist', () => {
  it('nomac_key is a cloud call with its own handler', () => assert.ok(typeof CLOUD_CALLS.nomac_key?.handler === 'function'));
});
