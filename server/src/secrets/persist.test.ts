import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

/**
 * `request_secret` has no time limit: a card stays until the user saves or cancels, the requester hears about a late
 * answer (never the value), and open requests survive a server restart (a new `SecretRequests` on the same file).
 */
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-secret-persist-')));
process.env.SHEPHRD_DATA_DIR = path.join(tmp, 'data');
fs.mkdirSync(process.env.SHEPHRD_DATA_DIR, { recursive: true });
const { SecretRequests, secretCard, STALE_MS, waitInline } = await import('./requests.ts');
const { secretNotifier } = await import('./notify.ts');
const { execFileSync } = await import('node:child_process');

const repo = path.join(tmp, 'repo');
fs.mkdirSync(repo);
execFileSync('git', ['init', '-q'], { cwd: repo });
fs.writeFileSync(path.join(repo, '.gitignore'), '.env\n');
const file = path.join(tmp, 'data', 'secret-requests.json');
const workspace = { id: 'w1', name: 'shop', root: repo, orchestrators: [] } as never;
const caller = { workspace, orchestrator: null, paneId: null, level: 'workspace' as const };
const sessionCaller = { workspace, orchestrator: { id: 'o1', name: 'Push', agents: [], session: null } as never, paneId: 'w1:push.lead', level: 'project' as const };
const env = path.join(repo, '.env');
const VALUE = 'sk-live-PERSIST-ME-NOT-123456';
const MIN = 60_000;

const clock = (start = 1_000_000) => {
  const c = { t: start, now: () => c.t };
  return c;
};
/** A set of requests whose answers for detached ones are collected. */
function make(c = clock(), f: string | null = file) {
  const told: { text: string; pane: string | null; workspaceId: string }[] = [];
  const r = new SecretRequests(c.now, f);
  r.notify = secretNotifier({
    report: (workspaceId, text) => told.push({ text, pane: null, workspaceId }),
    prompt: async (pane, text) => void told.push({ text, pane, workspaceId: 'w1' }),
    sleep: async () => {},
  });
  return { r, told, c };
}

// The service's own timers are unref'd (they never hold the server open); keep the test process alive.
const keepAlive = setInterval(() => {}, 1000);

describe('secret requests have no time limit', () => {
  after(() => clearInterval(keepAlive));

  it('a card is still open, and answerable, hours after it was asked', async () => {
    const { r, c } = make(clock(), null);
    const req = await r.open(caller, { name: 'APNS_KEY_ID', why: 'push', howTo: '1. Go.', target: env }, [repo, tmp]);
    assert.equal(await r.wait(req.id, 5), 'pending');
    assert.deepEqual(r.detach(req.id), 'pending');
    c.t += 15 * MIN + 1;
    r.sweep();
    c.t += 5 * 60 * MIN;
    r.sweep();
    assert.equal(r.forWorkspace('w1').length, 1, 'still on Needs you');
    assert.deepEqual(await r.answer(req.id, { value: VALUE }), { saved: true, name: 'APNS_KEY_ID', path: env });
    assert.equal(r.forWorkspace('w1').length, 0);
  });

  it('a late save tells the Workspace agent with {saved, name, path} and never the value', async () => {
    const { r, told } = make();
    const req = await r.open(caller, { name: 'STRIPE_KEY', why: 'billing', howTo: '1. Go.', target: env }, [repo, tmp]);
    assert.equal((await waitInline(r, req.id, 10)).pending, true, 'the tool call returns at once with {pending, id}');
    assert.equal(told.length, 0);
    await r.answer(req.id, { value: VALUE });
    assert.equal(told.length, 1);
    assert.equal(told[0]!.pane, null, 'a [report] to the Workspace agent, not a pane');
    assert.equal(told[0]!.workspaceId, 'w1');
    assert.match(told[0]!.text, /"saved":true/);
    assert.match(told[0]!.text, /STRIPE_KEY/);
    assert.ok(told[0]!.text.includes(env));
    assert.ok(!JSON.stringify(told).includes(VALUE));
    assert.ok(!fs.readFileSync(file, 'utf8').includes(VALUE));
  });

  it('a late cancel tells a Session by a message into its pane', async () => {
    const { r, told } = make();
    const req = await r.open(sessionCaller, { name: 'OPENAI_API_KEY', why: 'x', howTo: '1. Go.', target: env }, [repo, tmp]);
    assert.equal((await waitInline(r, req.id, 10)).pending, true);
    await r.answer(req.id, { cancel: true });
    assert.equal(told.length, 1);
    assert.equal(told[0]!.pane, 'w1:push.lead');
    assert.match(told[0]!.text, /^\[shephrd\] .*"cancelled":true.*OPENAI_API_KEY/);
  });

  it('a quick answer comes back inline and tells nobody', async () => {
    const { r, told } = make();
    const req = await r.open(caller, { name: 'QUICK_KEY', why: 'x', howTo: '1. Go.', target: env }, [repo, tmp]);
    const inline = waitInline(r, req.id, 5000);
    await r.answer(req.id, { value: VALUE });
    assert.deepEqual(await inline, { saved: true, name: 'QUICK_KEY', path: env });
    assert.equal(told.length, 0);
  });

  it('a caller that went away (stale) is detached, not dropped: its card stays and the answer is told', async () => {
    const { r, told, c } = make();
    const req = await r.open(sessionCaller, { name: 'GONE_KEY', why: 'x', howTo: '1. Go.', target: env }, [repo, tmp]);
    c.t += STALE_MS + 1;
    r.sweep();
    assert.equal(r.forWorkspace('w1').length, 1);
    await r.answer(req.id, { cancel: true });
    assert.equal(told.length, 1);
  });

  it('a pane that refuses the message is retried, then the Workspace agent is told', async () => {
    const c = clock();
    const r = new SecretRequests(c.now, null);
    const told: string[] = [];
    let tries = 0;
    r.notify = secretNotifier({
      report: (_w, text) => void told.push(text),
      prompt: async () => {
        tries++;
        throw new Error('agent_blocked');
      },
      sleep: async () => {},
    });
    const req = await r.open(sessionCaller, { name: 'BUSY_KEY', why: 'x', howTo: '1. Go.', target: env }, [repo, tmp]);
    r.detach(req.id);
    await r.answer(req.id, { cancel: true });
    await new Promise((res) => setImmediate(res));
    assert.equal(tries, 5);
    assert.match(told[0]!, /could not be told/);
  });

  it('a pending request survives a restart: card restored, answer saves and notifies the requester', async () => {
    const a = make();
    const req = await a.r.open(sessionCaller, { name: 'RESTART_KEY', why: 'billing', howTo: '1. Go.', target: env }, [repo, tmp]);
    a.r.detach(req.id);
    assert.ok(!fs.readFileSync(file, 'utf8').includes(VALUE));

    const b = make(clock(a.c.t + 3 * 60 * MIN)); // "restart", hours later
    const cards = b.r.forWorkspace('w1').map(secretCard);
    assert.equal(cards.length, 1);
    assert.equal(cards[0]!.id, `vault:${req.id}`);
    assert.equal(cards[0]!.secret?.name, 'RESTART_KEY');
    assert.ok(!('expiresAt' in cards[0]!.secret!));

    await b.r.answer(req.id, { value: VALUE });
    assert.match(fs.readFileSync(env, 'utf8'), /RESTART_KEY=/);
    assert.equal(b.told.length, 1);
    assert.equal(b.told[0]!.pane, 'w1:push.lead');
    assert.match(b.told[0]!.text, /"saved":true/);
    assert.ok(!fs.readFileSync(file, 'utf8').includes(VALUE));
    assert.equal(make().r.forWorkspace('w1').length, 0);
  });

  it('a cloud box request is persisted too, and answers through the box writer found by id', async () => {
    const cloudCaller = { ...sessionCaller, orchestrator: { id: 'o2', name: 'Box', agents: [], session: { cloud: { box: 'box-1' } } } as never, paneId: 'w1:box.lead' };
    const a = make();
    const req = await a.r.open(cloudCaller, { name: 'BOX_KEY', why: 'x', howTo: '1. Go.' }, [repo, tmp]);
    a.r.detach(req.id);
    const b = make();
    const written: string[] = [];
    b.r.boxWriterFor = (id) => async (name) => void written.push(`${id}:${name}`);
    assert.equal(b.r.forWorkspace('w1').length, 1);
    await b.r.answer(req.id, { value: VALUE });
    assert.deepEqual(written, ['box-1:BOX_KEY']);
    assert.equal(b.told[0]!.pane, 'w1:box.lead');
  });
});
