import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, it } from 'node:test';

/**
 * "The user was asked AGAIN for NOMAC_API_KEY" (request sup-nomac-key-reask, 2026-12-18): (a) request_secret refuses it while
 * the server holds a key, (b) over the cap the only card is a cap decision, (c) a raise lasts the UTC day and re-grants every
 * waiting box, (d) a pasted `*_API_KEY` is kept on the server. The last describe replays the journal of that day.
 */
const { config } = await import('../config.ts');
const { APP_META, SESSION_META } = await import('./lifecycle.ts');
const { FakeProvider } = await import('./provider.ts');
const { grantNomacKey, markNomacWaiting, regrantWaitingBoxes, resetNomacGrants } = await import('./nomac-grant.ts');
const { raiseNomacCapDecision, onNomacCapEvent, wireNomacCapCard } = await import('./nomac-cap-card.ts');
const { readNomacCap, readNomacCapBase, readNomacCapToday, writeNomacCap, writeNomacCapToday } = await import('./nomac.ts');
const { nomacKeyHeld, nomacSecretRefusal } = await import('../secrets/nomac-guard.ts');
const { requestSecretCall } = await import('../secrets/cloud.ts');
const { saveServerSecret, savesAtServer, serverSavedNames, serverSecretsForBox } = await import('../secrets/server-store.ts');
const { envFilePath } = await import('../secrets/env.ts');
const { redact } = await import('../redact.ts');

const KEY = 'nm_fake-key-0000-not-real';
const T = Date.UTC(2026, 11, 18, 15, 0); // Dec 18, 10:00 ET, journal time
const T_NEXT = Date.UTC(2026, 11, 19, 1, 0);
const whoami = async () => ({ code: 0, stdout: 'Mac credit:  $6.00 (9h of Mac time)\n', stderr: '' });
const swift = () => ({ title: 'Fix the iPhone test red on main', text: 'Run swift test in mobile/ and fix testComposerKeys' });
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

/** A fake card raiser: the requests it was handed, and which are still pending. */
function wireCards(spend: { cap: () => number; spent: () => number }, now: () => number, provider?: () => InstanceType<typeof FakeProvider>) {
  const raised: Record<string, unknown>[] = [];
  const pending = new Set<string>();
  wireNomacCapCard({
    workspaceId: () => 'w1',
    raise: async (_w, body) => {
      raised.push(body);
      const requestId = `req_${raised.length}`;
      pending.add(requestId);
      return { requestId, card: `ask:${requestId}` };
    },
    pending: (id) => pending.has(id),
    ...(provider ? { provider } : {}),
    deps: { runner: whoami, spend: { capUsd: spend.cap, today: async () => spend.spent() }, key: KEY, now, task: swift },
  });
  return { raised, pending };
}
const pick = (requestId: string, label: string) => onNomacCapEvent(requestId, { chosen: 'k1', choices: [{ key: 'k1', label }] });

describe('(a) request_secret never asks for NOMAC_API_KEY while the server holds one', () => {
  it('refuses it, in the shared guard and in the box call before any loopback request', async () => {
    const was = nomacKeyHeld.fn;
    nomacKeyHeld.fn = () => true;
    try {
      assert.match(nomacSecretRefusal('NOMAC_API_KEY')!, /nomac-grant\.sh/);
      assert.match(nomacSecretRefusal('NOMAC_API_KEY')!, /--cap/);
      assert.equal(nomacSecretRefusal('OPENAI_API_KEY'), null);
      let loopbacks = 0;
      const ctx = { paneId: 'p', boxId: 'b', provider: new FakeProvider(), loopback: async () => (loopbacks++, { status: 200, body: {} }) };
      const out = await requestSecretCall().handler!({ name: 'NOMAC_API_KEY', why: 'w', howTo: '1. x' }, ctx as never);
      assert.equal(out.ok, false);
      assert.equal(out.status, 400);
      assert.match(String(out.error), /already holds a NoMac key/);
      assert.equal(loopbacks, 0);
    } finally {
      nomacKeyHeld.fn = was;
    }
  });
  it('lets it through when the server has no key (the user really has to give one)', () => {
    const was = nomacKeyHeld.fn;
    nomacKeyHeld.fn = () => false;
    try {
      assert.equal(nomacSecretRefusal('NOMAC_API_KEY'), null);
    } finally {
      nomacKeyHeld.fn = was;
    }
  });
});

describe('(b) over the cap there is one path: grant, then a cap decision', () => {
  beforeEach(clean);
  it('the refusal says so and flags a cap decision; one card for many boxes; none when the cap is not reached', async () => {
    let spent = 2.06;
    const c = wireCards({ cap: () => 2, spent: () => spent }, () => T);
    const { p, ids } = await boxes(3);
    const g = await grantNomacKey(p, ids[0]!, { runner: whoami, spend: { capUsd: () => 2, today: async () => spent }, key: KEY, now: () => T, task: swift });
    assert.equal(g.granted, false);
    assert.equal((g as { capDecision?: boolean }).capDecision, true);
    assert.match((g as { reason: string }).reason, /Never ask the user for NOMAC_API_KEY/);
    for (let i = 0; i < 3; i++) await raiseNomacCapDecision();
    assert.equal(c.raised.length, 1);
    const card = c.raised[0] as { question: string; choices: { label: string }[] };
    assert.equal(card.question, 'NoMac is at $2.06 of $2 today; raise to $4 for today?');
    assert.deepEqual(card.choices.map((x) => x.label), ['Raise to $4 for today', 'Not today']);
    assert.ok(!JSON.stringify(card).toLowerCase().includes('paste'));
    spent = 0.5;
    const r = await raiseNomacCapDecision();
    assert.equal(r.ok, false);
  });
  it('a low-credit refusal is not a cap decision', async () => {
    const low = async () => ({ code: 0, stdout: 'Mac credit:  $0.50 (1h of Mac time)\n', stderr: '' });
    const { p, ids } = await boxes(1);
    const g = await grantNomacKey(p, ids[0]!, { runner: low, spend: { capUsd: () => 2, today: async () => 0 }, key: KEY, now: () => T, task: swift });
    assert.equal(g.granted, false);
    assert.equal((g as { capDecision?: boolean }).capDecision, undefined);
  });
});

describe('(b) races and "Not today"', () => {
  beforeEach(clean);
  it('two boxes asking at once make exactly one card', async () => {
    const raised: unknown[] = [];
    wireNomacCapCard({
      workspaceId: () => 'w1',
      raise: async (_w, body) => (await new Promise((r) => setTimeout(r, 10)), raised.push(body), { requestId: `req_${raised.length}`, card: `ask:req_${raised.length}` }),
      pending: () => true,
      deps: { runner: whoami, spend: { capUsd: () => 2, today: async () => 2.06 }, key: KEY, now: () => T, task: swift },
    });
    const [a, b] = await Promise.all([raiseNomacCapDecision(), raiseNomacCapDecision()]);
    assert.equal(raised.length, 1);
    assert.deepEqual(a, b);
  });
  it('"Not today" holds for the UTC day: no second card, and a new day asks again', async () => {
    const c = wireCards({ cap: () => 2, spent: () => 2.06 }, () => T);
    await raiseNomacCapDecision();
    await pick('req_1', 'Not today');
    c.pending.delete('req_1');
    const again = await raiseNomacCapDecision();
    assert.equal(again.ok, false);
    assert.match((again as { reason: string }).reason, /user said not today/);
    assert.equal(c.raised.length, 1);
    const next = wireCards({ cap: () => 2, spent: () => 2.06 }, () => T_NEXT);
    const r = await raiseNomacCapDecision();
    assert.equal(r.ok && r.raised, true);
    assert.equal(next.raised.length, 1);
  });
});

describe('(c) a raise lasts the UTC day and re-grants the waiting boxes', () => {
  beforeEach(clean);
  it('the override reads today only and leaves the permanent cap alone', () => {
    writeNomacCap(3);
    writeNomacCapToday(5, T);
    assert.equal(readNomacCap({}, T), 5);
    assert.equal(readNomacCapToday(T_NEXT), null);
    assert.equal(readNomacCap({}, T_NEXT), 3);
    assert.equal(readNomacCapBase({}), 3);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(config.dataDir, 'nomac.json'), 'utf8')), { dailyUsd: 3 });
    assert.throws(() => writeNomacCapToday(0, T));
  });
  it('"Not today" changes nothing; "Raise" writes the override and grants every waiting box', async () => {
    const { p, ids } = await boxes(3);
    for (const id of ids) markNomacWaiting(id);
    const c = wireCards({ cap: () => readNomacCap({}, T), spent: () => 2.06 }, () => T, () => p);
    await raiseNomacCapDecision();
    await pick('req_1', 'Not today');
    assert.equal(readNomacCapToday(T), null);
    assert.equal(ids.some((id) => wroteKey(p, id)), false);
    c.pending.delete('req_1');
    assert.equal((await raiseNomacCapDecision()).ok, false); // declined: holds for the day
    fs.rmSync(path.join(config.dataDir, 'nomac-cap-card.json')); // as if it were a new day
    await raiseNomacCapDecision();
    await pick('req_2', 'Raise to $4 for today');
    await pick('req_2', 'Raise to $4 for today'); // a second event does nothing more
    assert.equal(readNomacCapToday(T), 4);
    assert.equal(ids.every((id) => wroteKey(p, id)), true);
    assert.ok(!JSON.stringify(p.calls).includes(`"${KEY}"`), 'the key travels base64 on stdin only');
  });
  it('a box that is not Swift/Xcode work stays refused', async () => {
    const { p, ids } = await boxes(1);
    markNomacWaiting(ids[0]!);
    const out = await regrantWaitingBoxes(p, { runner: whoami, spend: { capUsd: () => 4, today: async () => 2.06 }, key: KEY, now: () => T, task: () => ({ title: 'Add a cache', text: 'Memoize the lookup in server/src' }) });
    assert.deepEqual(out, { granted: [], refused: ids });
  });
});

describe('(d) a pasted key is kept on the server', () => {
  beforeEach(clean);
  it('names ending _API_KEY / _TOKEN are saved, the ones with their own path are not', () => {
    for (const n of ['OPENAI_API_KEY', 'VERCEL_TOKEN']) assert.equal(savesAtServer(n), true);
    for (const n of ['GH_TOKEN', 'GITHUB_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'DATABASE_URL']) assert.equal(savesAtServer(n), false);
  });
  it('saves to the server env file (0600), delivers only listed names to a box, and never logs the value', () => {
    const value = 'sk-test-0123456789abcdefghij';
    fs.writeFileSync(envFilePath(), 'SERVER_ONLY_API_KEY=keep-out\n', { mode: 0o600 });
    const logs: string[] = [];
    const log = console.log;
    const err = console.error;
    console.log = (...a: unknown[]) => void logs.push(a.join(' '));
    console.error = (...a: unknown[]) => void logs.push(a.join(' '));
    try {
      saveServerSecret('OPENAI_API_KEY', value);
      saveServerSecret('NOMAC_API_KEY', 'nm_other');
    } finally {
      console.log = log;
      console.error = err;
    }
    assert.ok(logs.some((l) => l.includes('OPENAI_API_KEY')));
    assert.ok(!logs.join('\n').includes(value));
    assert.equal(redact(`oops ${value}`).includes(value), false);
    assert.equal(fs.statSync(envFilePath()).mode & 0o777, 0o600);
    assert.deepEqual(serverSavedNames(), ['OPENAI_API_KEY', 'NOMAC_API_KEY']);
    assert.deepEqual(serverSecretsForBox(), { OPENAI_API_KEY: value });
  });
});

describe('the Dec 18 journal: ten boxes without a key, one card, one yes', () => {
  beforeEach(clean);
  it('replays 10:03–18:27', async () => {
    const { p, ids } = await boxes(10);
    // 10:03–14:56: every new box logs `no key (… spend is about $2.06, at the $2.00 daily cap …)` and waits.
    for (const id of ids) markNomacWaiting(id);
    const capNow = () => readNomacCap({}, T);
    const c = wireCards({ cap: capNow, spent: () => 2.06 }, () => T, () => p);
    assert.equal(capNow(), 2);
    // Each box asks for its key, is refused over the cap, and is pointed at the cap decision (never request_secret).
    for (const id of ids) {
      const g = await grantNomacKey(p, id, { runner: whoami, spend: { capUsd: capNow, today: async () => 2.06 }, key: KEY, now: () => T, task: swift });
      assert.equal(g.granted, false);
      assert.match((g as { reason: string }).reason, /at the \$2\.00 daily cap/);
      assert.equal((g as { capDecision?: boolean }).capDecision, true);
      await raiseNomacCapDecision();
    }
    assert.equal(c.raised.length, 1, 'ten boxes, one card');
    // 18:27: the user picks "Raise to $4 for today": the cap changes at once and all ten get the key, with no new ask.
    await pick('req_1', 'Raise to $4 for today');
    assert.equal(capNow(), 4);
    assert.equal(ids.filter((id) => wroteKey(p, id)).length, 10);
    // Tomorrow (UTC) the cap is back to $2 with no one touching it.
    assert.equal(readNomacCap({}, T_NEXT), 2);
    assert.equal(fs.existsSync(path.join(config.dataDir, 'nomac.json')), false);
  });
});
