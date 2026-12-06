import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { checkNomacCap, checkNomacCredit, DEFAULT_NOMAC_DAILY_USD, nomacFooter, nomacLowCard, nomacLowNow, nomacWithinCap, resetNomacBudget, type NomacRunner, type NomacSpendDeps } from './nomac.ts';

const whoami = (credit: number): NomacRunner => async () => ({ code: 0, stdout: `Mac credit:  $${credit.toFixed(2)} (9h of Mac time)\n`, stderr: '' });
const spendOf = (cap: number | null, spent: number | null): NomacSpendDeps => ({ capUsd: () => cap, today: async () => spent });

describe('nomacFooter', () => {
  for (const where of ['box', 'local'] as const) {
    it(`${where}: batches, shares one Mac, runs only relevant tests, short limits, stops`, () => {
      const t = nomacFooter(where);
      assert.match(t, /docs\/nomac\.md/);
      assert.match(t, /ONE NoMac run per Session, near the end/);
      assert.match(t, /`nomac status` first.*`nomac attach <id>`.*never start a second one/);
      assert.match(t, /nomac start --max-duration 900 --max-cost 0\.5/);
      assert.match(t, /swift test --filter <Suite>/);
      assert.match(t, /nomac-run\.sh/);
      assert.match(t, /skip the separate `swift build`/i);
      assert.match(t, /Always `nomac stop` when done/);
      assert.match(t, /Linux \(server, docs, shared TypeScript\) never touches NoMac|check on Linux.*never touches NoMac/);
    });
    it(`${where}: no longer recommends the old limits or a separate build`, () => {
      const t = nomacFooter(where);
      assert.ok(!t.includes('--max-duration 3600'));
      assert.ok(!t.includes('--max-cost 2'));
      assert.ok(!t.includes("&& swift build'"));
    });
  }
  it('a box is told its key is a placeholder; local is not', () => {
    assert.match(nomacFooter('box'), /NOMAC_API_KEY/);
    assert.ok(!nomacFooter('local').includes('NOMAC_API_KEY'));
  });
});

describe('NoMac daily cap and credit', () => {
  beforeEach(() => resetNomacBudget());

  it('defaults to $2 a day', () => assert.equal(DEFAULT_NOMAC_DAILY_USD, 2));

  it('checkNomacCap refuses at the cap and warns from 80%', () => {
    assert.equal(checkNomacCap(2, 2).ok, false);
    assert.deepEqual(checkNomacCap(2, 1.7), { ok: true, warning: 'NoMac spend today is about $1.70 of the $2.00 daily cap.' });
    assert.deepEqual(checkNomacCap(2, 1), { ok: true, warning: null });
    assert.deepEqual(checkNomacCap(2, null), { ok: true, warning: null });
  });

  it('boxes stop getting NoMac under $1 of credit, and not before', async () => {
    assert.equal(checkNomacCredit(0.99).ok, false);
    assert.equal(checkNomacCredit(1).ok, true);
    assert.equal(checkNomacCredit(null).ok, true);
    const low = await nomacWithinCap(whoami(0.5), spendOf(2, 0));
    assert.equal(low.ok, false);
    assert.match((low as { reason: string }).reason, /\$0\.50 of credit/);
    assert.equal((await nomacWithinCap(whoami(2.5), spendOf(2, 0))).ok, true);
    assert.equal((await nomacWithinCap(whoami(8), spendOf(2, 2))).ok, false);
  });
});

describe('the low-budget card', () => {
  beforeEach(() => resetNomacBudget());

  it('none while the credit is $3 or more and the day is under 80% of the cap', () => {
    assert.equal(nomacLowCard(8, 0.5, 2), null);
    assert.equal(nomacLowCard(3, 1.59, 2), null);
    assert.equal(nomacLowCard(null, null, 2), null);
  });

  it('low credit raises it', () => {
    const c = nomacLowCard(2.4, 0, 2)!;
    assert.match(c.title, /credit is running low/);
    assert.match(c.summary, /Credit left: \$2\.40/);
    assert.match(c.summary, /boxes stop getting NoMac/);
    assert.match(nomacLowCard(0.4, 0, 2)!.summary, /Boxes no longer get NoMac/);
  });

  it('80% of the daily cap raises it, and the cap reached says so', () => {
    const c = nomacLowCard(8, 1.6, 2)!;
    assert.match(c.title, /near its daily cap/);
    assert.match(c.summary, /\$1\.60 of the \$2\.00 daily cap/);
    assert.match(nomacLowCard(8, 2, 2)!.summary, /reached/);
  });

  it('both reasons share one card whose summary starts the same, so a dismissal holds', () => {
    const both = nomacLowCard(2, 1.8, 2)!;
    assert.match(both.summary, /Credit left[^]*daily cap/);
    assert.equal(both.summary.split('\n')[0], nomacLowCard(2.9, 0, 2)!.summary.split('\n')[0]);
  });

  it('nomacLowNow reads whoami once per 2 minutes (deduped), never when signed out', async () => {
    let calls = 0;
    const runner: NomacRunner = async (a) => (calls++, whoami(2)(a));
    const first = await nomacLowNow(runner, spendOf(2, 0), true, 1_000);
    assert.ok(first);
    assert.equal(first.at, 1_000);
    assert.deepEqual(await nomacLowNow(runner, spendOf(2, 0), true, 60_000), first);
    assert.equal(calls, 1);
    // The card's age is when the condition began, not the last refresh.
    assert.equal((await nomacLowNow(runner, spendOf(2, 0), true, 1_000 + 121_000))!.at, 1_000);
    assert.equal(calls, 2);
    resetNomacBudget();
    assert.equal(await nomacLowNow(runner, spendOf(2, 0), false, 1), null);
    assert.equal(calls, 2);
  });

  it('an unreadable credit is no card', async () => {
    const broken: NomacRunner = async () => ({ code: 1, stdout: '', stderr: 'x' });
    assert.equal(await nomacLowNow(broken, spendOf(2, null), true, 1), null);
  });
});
