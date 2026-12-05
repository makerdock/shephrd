import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FakeProvider } from '../cloud/provider.ts';
import { checkNomacCap, nomacMachine, stopNomac, type NomacRunner } from '../cloud/nomac.ts';
import { SpendWatch, boxSpentTodayUsd, shephrdBoxesTodayUsd } from '../cloud/spend.ts';
import { controlBox, type BoxControlDeps } from './control.ts';

const facts = (o: { uncommitted?: number; unpushed?: number; readable?: boolean }) => JSON.stringify({ readable: o.readable ?? true, uncommitted: o.uncommitted ?? 0, unpushed: o.unpushed ?? 0, upstream: 1, branch: 'b' });

function setup(reply = facts({})) {
  const provider = new FakeProvider();
  provider.boxes.set('b1', { id: 'b1', name: 'shephrd-r1', state: 'running', meta: { shephrd: '1' } });
  provider.boxes.set('b2', { id: 'b2', name: 'shephrd-r2', state: 'paused', meta: { shephrd: '1' } });
  provider.boxes.set('other', { id: 'other', name: 'not-ours', state: 'running', meta: {} });
  provider.handlers.push({ match: 'git status', reply: () => ({ code: 0, stdout: reply, stderr: '' }) });
  const removed: string[] = [];
  const deps: BoxControlDeps = { provider, repoOf: async () => 'o/r', removed: (id) => removed.push(id) };
  return { provider, deps, removed };
}
const ops = (p: FakeProvider) => p.calls.map((c) => c.op).filter((o) => o !== 'list');

describe('box control', () => {
  it('stops and deletes a clean box; delete untracks it', async () => {
    const { deps, provider, removed } = setup();
    assert.deepEqual((await controlBox(deps, 'b1', 'stop', false)).status, 200);
    assert.equal(provider.boxes.get('b1')!.state, 'stopped');
    assert.deepEqual((await controlBox(deps, 'b1', 'delete', false)).status, 200);
    assert.ok(!provider.boxes.has('b1'));
    assert.deepEqual(removed, ['b1']);
  });

  it('refuses stop and delete with unpushed work, naming it; force goes through', async () => {
    const { deps, provider } = setup(facts({ uncommitted: 2, unpushed: 1 }));
    for (const action of ['stop', 'delete'] as const) {
      const r = await controlBox(deps, 'b1', action, false);
      assert.equal(r.status, 409);
      assert.equal((r.body as { reason: string }).reason, 'unpushed');
      assert.deepEqual((r.body as { lost: string[] }).lost, ['2 uncommitted files', '1 unpushed commit']);
    }
    assert.ok(!ops(provider).includes('stop') && !ops(provider).includes('remove'), 'nothing was touched');
    assert.equal((await controlBox(deps, 'b1', 'stop', true)).status, 200);
    assert.equal((await controlBox(deps, 'b1', 'delete', true)).status, 200);
    assert.deepEqual(ops(provider).filter((o) => o === 'stop' || o === 'remove'), ['stop', 'remove']);
  });

  it("an unreadable box, or one whose repo isn't known, is refused too (unless forced)", async () => {
    const { deps, provider } = setup(facts({ readable: false }));
    assert.equal((await controlBox(deps, 'b1', 'delete', false)).status, 409);
    const noRepo = { ...deps, repoOf: async () => null };
    const r = await controlBox(noRepo, 'b1', 'delete', false);
    assert.equal(r.status, 409);
    assert.equal((r.body as { reason: string }).reason, 'unreadable');
    assert.equal((await controlBox(noRepo, 'b1', 'delete', true)).status, 200);
    assert.ok(!provider.boxes.has('b1'));
  });

  it('a paused box is not woken to stop it; resume needs no check', async () => {
    const { deps, provider } = setup(facts({ unpushed: 3 }));
    assert.equal((await controlBox(deps, 'b2', 'stop', false)).status, 200);
    assert.ok(!ops(provider).includes('exec'));
    assert.equal((await controlBox(deps, 'b2', 'resume', false)).status, 200);
    assert.equal(provider.boxes.get('b2')!.state, 'running');
  });

  it("a box that isn't Shephrd's, or doesn't exist, is 404 and never reaches the provider", async () => {
    const { deps, provider } = setup();
    for (const id of ['other', 'nope']) for (const a of ['stop', 'resume', 'delete'] as const) {
      const r = await controlBox(deps, id, a, true);
      assert.equal(r.status, 404);
      assert.equal((r.body as { reason: string }).reason, 'not-shephrd');
    }
    assert.deepEqual(ops(provider), []);
    assert.ok(provider.boxes.has('other'));
  });

  it('a provider failure is a 502 with the redacted first line', async () => {
    const { deps, provider } = setup();
    provider.stop = async () => {
      throw new Error('boom\nsecond line');
    };
    const r = await controlBox(deps, 'b1', 'stop', true);
    assert.equal(r.status, 502);
    assert.ok((r.body as { error: string }).error.endsWith('boom'));
  });
});

describe('spend estimates and the 80% card', () => {
  const DAY = 86_400_000;
  const T0 = 20_000 * DAY; // 00:00 UTC

  it('a running box costs its hours today × the rate; a paused one nothing; unknown age: no estimate', () => {
    const now = T0 + 5 * 3_600_000;
    assert.equal(boxSpentTodayUsd({ state: 'running', createdAt: T0 + 3_600_000 }, now, 0.1), 0.4);
    assert.equal(boxSpentTodayUsd({ state: 'running', createdAt: T0 - 3 * DAY }, now, 0.1), 0.5, 'only today counts');
    assert.equal(boxSpentTodayUsd({ state: 'paused', createdAt: T0 }, now, 0.1), 0);
    assert.equal(boxSpentTodayUsd({ state: 'running' }, now, 0.1), null);
    assert.equal(shephrdBoxesTodayUsd([{ state: 'running', createdAt: T0 }, { state: 'paused' }], now, 0.1), 0.5);
    assert.equal(shephrdBoxesTodayUsd([{ state: 'running', createdAt: T0 }, { state: 'running' }], now, 0.1), null, 'no partial total');
  });

  it('raises at 80% of the cap, once per UTC day, and not from yesterday’s reading', () => {
    const w = new SpendWatch();
    w.note(3.9, 5, T0 + 1000);
    assert.equal(w.card(T0 + 2000), null, 'under 80%');
    w.note(4, 5, T0 + 3000);
    const c = w.card(T0 + 4000)!;
    assert.equal(c.id, 'system:cloud-spend');
    assert.match(c.title, /80%/);
    assert.equal(w.card(T0 + 5000)!.fingerprint, c.fingerprint, 'same day, same fingerprint: a dismissal sticks');
    w.note(5.2, 5, T0 + 6000);
    assert.match(w.card(T0 + 7000)!.title, /at the daily cap/);
    assert.equal(w.card(T0 + DAY + 10), null, 'the next UTC day starts clean');
    w.note(4.5, 5, T0 + DAY + 20);
    assert.notEqual(w.card(T0 + DAY + 30)!.fingerprint, c.fingerprint, 'a new day shows it again');
  });

  it('unknown spend or no cap raises nothing', () => {
    const w = new SpendWatch();
    w.note(null, 5, T0);
    w.note(4, 0, T0);
    assert.equal(w.card(T0), null);
  });
});

describe('NoMac cap, credit and stop', () => {
  const whoami = 'Mac credit:  $6.00 (x)\nauth: api_key (key_SECRETID)\n';
  const fake = (state: string, log: string[] = []): NomacRunner => async (args) => {
    log.push(args.join(' '));
    if (args[0] === 'whoami') return { code: 0, stdout: whoami, stderr: '' };
    if (args[0] === 'status') return { code: 0, stdout: state, stderr: '' };
    return { code: 0, stdout: 'stopped', stderr: '' };
  };

  it('cap math: refuses at the cap, warns from 80%, never blocks on an unknown reading', () => {
    assert.deepEqual(checkNomacCap(3, 1), { ok: true, warning: null });
    assert.match((checkNomacCap(3, 2.5) as { warning: string }).warning, /NoMac spend today/);
    assert.equal(checkNomacCap(3, 3).ok, false);
    assert.equal(checkNomacCap(3, null).ok, true);
  });

  it('the row shows credit, cap and today’s use, offers Stop for our Mac only', async () => {
    const spend = { capUsd: () => 3, today: async () => 1.5 };
    const mine = await nomacMachine(fake('{"session":{"id":"s"},"running_elsewhere":null}'), spend);
    assert.deepEqual(mine!.actions, ['stop']);
    assert.deepEqual(mine!.nomac, { running: true, creditUsd: 6, capUsd: 3, spentTodayUsd: 1.5 });
    assert.match(mine!.detail, /\$6\.00 credit left · ~\$1\.50 of \$3\.00\/day used \(estimated\)/);
    assert.ok(!JSON.stringify(mine).includes('SECRETID'));
    const elsewhere = await nomacMachine(fake('{"session":null,"running_elsewhere":"ses_1"}'), spend);
    assert.deepEqual(elsewhere!.actions, []);
    assert.equal(elsewhere!.nomac!.elsewhere, true);
    const idle = await nomacMachine(fake('{"session":null,"running_elsewhere":null}'), spend);
    assert.deepEqual(idle!.actions, []);
  });

  it('stop runs `nomac stop` only for a Mac this server started', async () => {
    const log: string[] = [];
    assert.deepEqual(await stopNomac(fake('{"session":{"id":"s"},"running_elsewhere":null}', log)), { stopped: true, wasRunning: true });
    assert.deepEqual(log, ['status --json', 'stop']);
    const l2: string[] = [];
    const other = await stopNomac(fake('{"session":null,"running_elsewhere":"ses_1"}', l2));
    assert.equal(other.stopped, false);
    assert.deepEqual(l2, ['status --json'], 'a Mac another folder started is not ours to stop');
    const l3: string[] = [];
    assert.deepEqual(await stopNomac(fake('{"session":null,"running_elsewhere":null}', l3)), { stopped: true, wasRunning: false });
    assert.deepEqual(l3, ['status --json']);
    const gone = await stopNomac(async () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); });
    assert.equal(gone.stopped, false);
  });
});
