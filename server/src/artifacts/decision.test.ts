import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import type { OutcomeDecisionKind, RequestRecord } from '@shephrd/shared';

/** A plan page's own decision route: the plan comes from the artifact id, the body is checked, and the decision is `Attention.decide`'s. */
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-decision-')));
process.env.SHEPHRD_DATA_DIR = path.join(tmp, 'data');
process.env.SHEPHRD_ARTIFACT_TMP_ROOTS = '';
const store = await import('./store.ts');
const dec = await import('./decision.ts');
const ledger = await import('../workspace-agent/ledger.ts');
const registry = await import('../workspace-agent/plan-registry.ts');
const outcomes = await import('../workspace-agent/outcomes.ts');

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const pub = { workspaceId: 'w1', orchestratorId: 'w1:t2', ownerName: 'Plan', isWorkspaceAgent: false, roots: [tmp] };
const page = (title: string) => store.publishArtifact(store.readPublish({ title, content: `# ${title}`, kind: 'plan' }), pub).artifact;

/** What the host adds from the state it read: the opened version, the plan and its delivery. */
const at = { version: 1, planId: 'plan_x', deliveredAt: 5 };

describe('readDecision / decisionNote', () => {
  it('takes the two choices and the bridge limits', () => {
    assert.equal(dec.readDecision({ choice: 'approve', ...at }).choice, 'approve');
    assert.throws(() => dec.readDecision({ choice: 'done', ...at }), /choice/);
    assert.throws(() => dec.readDecision({ choice: 'approve', ...at, requestId: 'x' }), /unknown field requestId/);
    assert.throws(() => dec.readDecision({ choice: 'approve', ...at, note: 'x'.repeat(4001) }), /note is over/);
    assert.throws(() => dec.readDecision({ choice: 'approve', ...at, answers: Array(41).fill({ id: 'q', question: 'q', answer: 'a' }) }), /at most 40/);
    assert.throws(() => dec.readDecision({ choice: 'approve', ...at, answers: [{ id: 'q', question: 'q', answer: 'a', x: 1 }] }), /unknown field x/);
    assert.throws(() => dec.readDecision({ choice: 'request-changes', ...at }), /what to change/);
    assert.throws(() => dec.readDecision({ ...at, version: undefined, choice: 'approve' }), /version is required/);
    assert.throws(() => dec.readDecision({ ...at, planId: undefined, choice: 'approve' }), /planId is required/);
    assert.throws(() => dec.readDecision({ ...at, deliveredAt: '5', choice: 'approve' }), /deliveredAt is required/);
    assert.throws(() => dec.readDecision('approve'), /object/);
  });
  it('folds the answers into the note and redacts secrets', () => {
    const d = dec.readDecision({ choice: 'approve', ...at, note: 'ok', answers: [{ id: 'Q1', question: 'Scope?', answer: 'Both' }, { id: 'Q2', question: 'Key?', answer: '' }] });
    const note = dec.decisionNote(d)!;
    assert.match(note, /^ok\n\nAnswers from the artifact:\nQ1\. Scope\? → Both\nQ2\. Key\? → open$/);
    assert.equal(dec.decisionNote(dec.readDecision({ choice: 'approve', ...at })), null);
    assert.doesNotMatch(dec.decisionNote(dec.readDecision({ choice: 'approve', ...at, note: 'GITHUB_TOKEN=abc123def456' }))!, /abc123def456/);
  });
});

describe('routes', () => {
  const calls: { id: string; kind: OutcomeDecisionKind; note: string | null }[] = [];
  let server: http.Server;
  let base = '';
  let planArt = '';
  let plain = '';
  let requestId = '';
  let planId = '';
  let deliveredAt = 1000;
  before(async () => {
    const req = ledger.newRequest('w1', 'build it', null);
    requestId = req.id;
    req.delivery = { outcome: 'plan', deliveredAt: 1000 } as RequestRecord['delivery'];
    ledger.saveRequest(req);
    planArt = page('The plan').id;
    plain = page('Just a report').id;
    planId = registry.registerPlan(req, { title: 'The plan', artifactId: planArt }).id;
    const app = express();
    app.use(express.json());
    app.use(
      dec.artifactDecisionRouter({
        hasWorkspace: (id) => id === 'w1',
        decide: async (id, kind, note) => {
          calls.push({ id, kind, note });
          const rec = ledger.getRequest(requestId)!;
          outcomes.applyDecision(rec, kind, note);
          ledger.saveRequest(rec);
          if (kind === 'approve') registry.setPlanStatus(requestId, 'approved');
        },
      }),
    );
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => void server.close());
  /** Posts as the host does: the plan and delivery it read, unless `body` says otherwise. */
  const post = (id: string, body: object) => fetch(`${base}/artifacts/${id}/decision`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ planId, deliveredAt, ...body }) });

  it('reads the plan from the artifact id', async () => {
    const s = await (await fetch(`${base}/artifacts/${planArt}/decision`)).json();
    assert.deepEqual({ requestId: s.requestId, status: s.status, decidable: s.decidable, planId: s.planId, deliveredAt: s.deliveredAt }, { requestId, status: 'draft', decidable: true, planId, deliveredAt });
  });
  it('404s for an artifact that is no plan, and an unknown one', async () => {
    assert.equal((await fetch(`${base}/artifacts/${plain}/decision`)).status, 404);
    assert.equal((await post('art-nope00000000', { choice: 'approve', version: 1 })).status, 404);
  });
  it('refuses a bad body (400) without deciding', async () => {
    assert.equal((await post(planArt, { choice: 'merge', version: 1 })).status, 400);
    assert.equal((await post(planArt, { choice: 'approve', version: 1, requestId: 'req_other' })).status, 400);
    assert.equal((await post(planArt, { choice: 'approve', version: 1, planId: undefined })).status, 400);
    assert.equal((await post(planArt, { choice: 'approve', version: 1, deliveredAt: null })).status, 400);
    assert.equal(calls.length, 0);
  });
  it('refuses a note that would be cut short when stored (400), and says why', async () => {
    const answers = Array.from({ length: 10 }, (_, i) => ({ id: `Q${i}`, question: 'q'.repeat(60), answer: 'a'.repeat(20) }));
    const res = await post(planArt, { choice: 'approve', version: 1, note: 'x'.repeat(3500), answers });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /the limit is 4000/);
    assert.equal(calls.length, 0);
  });
  it('refuses (409) a plan or delivery other than the one the host showed', async () => {
    const before = calls.length;
    const other = await post(planArt, { choice: 'approve', version: 1, planId: 'plan_other' });
    assert.equal(other.status, 409);
    assert.match((await other.json()).error, /delivered again/);
    // The same plan, delivered again while the sheet was up (the page was not republished, so the version still matches).
    const shown = deliveredAt;
    const rec = ledger.getRequest(requestId)!;
    deliveredAt = 2000;
    rec.delivery = { ...rec.delivery!, deliveredAt };
    ledger.saveRequest(rec);
    assert.equal((await post(planArt, { choice: 'approve', version: 1, deliveredAt: shown })).status, 409);
    assert.equal(calls.length, before);
  });
  it('refuses (409) when another request delivers its own plan with this artifact', async () => {
    const shared = page('Shared page').id;
    const mk = (title: string, at: number) => {
      const req = ledger.newRequest('w1', title, null);
      req.delivery = { outcome: 'plan', deliveredAt: at } as RequestRecord['delivery'];
      ledger.saveRequest(req);
      return registry.registerPlan(req, { title, artifactId: shared });
    };
    const state = async () => (await fetch(`${base}/artifacts/${shared}/decision`)).json();
    const a = mk('Plan A', 3000);
    const shown = await state();
    assert.equal(shown.planId, a.id);
    // `planForArtifact` takes the newest by `updatedAt` (ms): be sure B is.
    await new Promise((r) => setTimeout(r, 5));
    const b = mk('Plan B', 4000);
    assert.equal((await state()).planId, b.id);
    const before = calls.length;
    assert.equal((await post(shared, { choice: 'approve', version: 1, planId: shown.planId, deliveredAt: shown.deliveredAt })).status, 409);
    assert.equal(calls.length, before);
  });
  it('request-changes goes to the same decide as the chat card, the plan stays a draft', async () => {
    const res = await post(planArt, { choice: 'request-changes', version: 1, note: 'split T3', answers: [{ id: 'Q1', question: 'Scope?', answer: 'Mac only' }] });
    assert.deepEqual(await res.json(), { ok: true, status: 'draft' });
    assert.deepEqual(calls.at(-1), { id: `outcome:${requestId}`, kind: 'request-changes', note: 'split T3\n\nAnswers from the artifact:\nQ1. Scope? → Mac only' });
  });
  it('is not open again until the revised plan is delivered, then only for the current version', async () => {
    const state = async () => (await fetch(`${base}/artifacts/${planArt}/decision`)).json();
    assert.equal((await state()).decidable, false);
    assert.equal((await post(planArt, { choice: 'approve', version: 1 })).status, 409);
    const v2 = store.publishArtifact(store.readPublish({ id: planArt, title: 'The plan', content: '# v2', kind: 'plan' }), pub).artifact;
    assert.equal(v2.version, 2);
    const rec = ledger.getRequest(requestId)!;
    rec.decision = null;
    ledger.saveRequest(rec);
    assert.equal((await state()).decidable, true);
    const stale = await post(planArt, { choice: 'approve', version: 1 });
    assert.equal(stale.status, 409);
    assert.match((await stale.json()).error, /at v2 now/);
    assert.equal(calls.length, 1);
  });
  it('approves once; a second decision is 409', async () => {
    assert.deepEqual(await (await post(planArt, { choice: 'approve', version: 2 })).json(), { ok: true, status: 'approved' });
    assert.equal(calls.at(-1)?.kind, 'approve');
    const again = await post(planArt, { choice: 'approve', version: 2 });
    assert.equal(again.status, 409);
    assert.equal(calls.length, 2);
  });
});
