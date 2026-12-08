import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import express from 'express';

/**
 * Taught skills end to end: the versioned store, the four agent tools, the approval card (the real ledger and chat-ask,
 * SQLite in the temp SHEPHRD_DATA_DIR), the scope wall between Workspaces, the context block, and the client routes.
 */

assert.ok(process.env.SHEPHRD_DATA_DIR, 'run through `npm test` (SHEPHRD_DATA_DIR must be a temp dir)');

const store = await import('./store.ts');
const { skillGet, skillList, skillPublish, skillSave } = await import('./tools.ts');
const { skillsContextBlock } = await import('./context.ts');
const { settleSkillDecision } = await import('./settle.ts');
const { taughtSkillsRouter } = await import('./routes.ts');
const { orchestratorTools } = await import('../workspace-agent/orchestrator-tools.ts');
const { replyToDecision } = await import('../workspace-agent/chat-ask.ts');
const { getRequest } = await import('../workspace-agent/ledger.ts');
const { pendingChat } = await import('../workspace-agent/chat-cards.ts');

const ws = (id: string) => ({ id, name: id, root: null, orchestrators: [] as unknown[] });
const fleet = Object.assign(new EventEmitter(), { state: { workspaces: [ws('tsk-a'), ws('tsk-b'), ws('tsk-c')] }, publishStateSoon: () => {}, refreshNow: () => {} });
const F = fleet as never;
const S = (name: string, body = 'Do the thing.', description = 'When asked for the thing') => ({ name, description, body });

describe('store', () => {
  it('publishes the first version at once and keeps every later one as a draft; nothing is overwritten', () => {
    const v1 = store.saveVersion({ scope: 'tsk-a', ...S('notes'), createdBy: 't' });
    assert.equal(v1.first, true);
    assert.equal(v1.skill.status, 'published');
    assert.equal(v1.skill.approvedBy, 'auto');
    const v2 = store.saveVersion({ scope: 'tsk-a', ...S('notes', 'Better.'), createdBy: 't' });
    assert.equal(v2.first, false);
    assert.equal(v2.skill.version, 2);
    assert.equal(v2.skill.status, 'draft');
    assert.equal(v2.skill.id, v1.skill.id, 'one id across versions');
    assert.equal(store.oneVersion('tsk-a', 'notes', 1)!.body, 'Do the thing.');
    assert.equal(store.liveOf(store.versionsOf('tsk-a', 'notes'))!.version, 1);
    // A third replaces the waiting draft in the history, never loses it.
    store.saveVersion({ scope: 'tsk-a', ...S('notes', 'Best.'), createdBy: 't' });
    assert.deepEqual(store.versionsOf('tsk-a', 'notes').map((v) => [v.version, v.status]), [[3, 'draft'], [2, 'rejected'], [1, 'published']]);
  });

  it('validates name, description and body', () => {
    const bad = (o: Partial<ReturnType<typeof S>>) => assert.throws(() => store.saveVersion({ scope: 'tsk-a', ...S('ok-name'), ...o, createdBy: 't' }), store.SkillError);
    bad({ name: 'Has Space' });
    bad({ name: '../x' });
    bad({ description: '' });
    bad({ description: 'x'.repeat(161) });
    bad({ body: '  ' });
    bad({ body: 'x'.repeat(store.MAX_BODY + 1) });
  });
});

describe('tools and the approval card', () => {
  it('a later version raises a Needs-you card, and the pick (not the model) publishes or rejects it', async () => {
    const first = await skillSave(F, 'tsk-a', S('release', 'v1 steps'));
    assert.equal(first.status, 'published');
    const second = await skillSave(F, 'tsk-a', S('release', 'v2 steps'));
    assert.equal(second.status, 'draft');
    const draft = store.oneVersion('tsk-a', 'release', 2)!;
    assert.ok(draft.approvalRequest, 'the card is linked to the draft');
    const card = getRequest(draft.approvalRequest!)!;
    assert.ok(pendingChat(card));
    assert.deepEqual(card.chat!.choices!.map((c) => c.label), ['Approve', 'Reject']);
    // Until approved, the old body is the one in force and the draft stays out of the context.
    assert.equal(skillGet('tsk-a', 'release').body, 'v1 steps');
    assert.match(skillsContextBlock('tsk-a'), /release/);
    assert.doesNotMatch(skillsContextBlock('tsk-a'), /v2 steps/);
    // The user taps Approve: it is typed into the chat tagged with the card.
    assert.equal(replyToDecision(F, 'tsk-a', `Re: x (approval ask:${draft.approvalRequest}) — Approve`, 'agent:tsk-a'), draft.approvalRequest);
    assert.equal(store.oneVersion('tsk-a', 'release', 2)!.status, 'published');
    assert.equal(store.oneVersion('tsk-a', 'release', 2)!.approvedBy, 'user');
    assert.equal(skillGet('tsk-a', 'release').body, 'v2 steps');
    assert.equal(pendingChat(getRequest(draft.approvalRequest!)!), false, 'the card is closed');

    await skillSave(F, 'tsk-a', S('release', 'v3 steps'));
    const d3 = store.oneVersion('tsk-a', 'release', 3)!;
    replyToDecision(F, 'tsk-a', `Re: x (approval ask:${d3.approvalRequest}) — Reject`, 'agent:tsk-a');
    assert.equal(store.oneVersion('tsk-a', 'release', 3)!.status, 'rejected');
    assert.equal(skillGet('tsk-a', 'release').body, 'v2 steps', 'a rejection leaves the live version alone');
  });

  it('free text on the card or a settled one changes nothing', async () => {
    await skillSave(F, 'tsk-a', S('free'));
    await skillSave(F, 'tsk-a', S('free', 'two'));
    const d = store.oneVersion('tsk-a', 'free', 2)!;
    replyToDecision(F, 'tsk-a', `(approval ask:${d.approvalRequest}) — maybe later`, 'agent:tsk-a');
    assert.equal(store.oneVersion('tsk-a', 'free', 2)!.status, 'draft');
    assert.equal(settleSkillDecision('req_unknown'), null);
  });

  it('skill_publish re-raises the card for a draft and cannot publish it itself', async () => {
    await skillSave(F, 'tsk-a', S('pub'));
    await skillSave(F, 'tsk-a', S('pub', 'two'));
    const out = await skillPublish(F, 'tsk-a', 'pub');
    assert.ok((out as { approval?: string }).approval);
    assert.equal(store.oneVersion('tsk-a', 'pub', 2)!.status, 'draft');
    await assert.rejects(skillPublish(F, 'tsk-a', 'pub', 1).then((r) => assert.equal(r.note, 'Already live.')).then(() => skillPublish(F, 'tsk-a', 'nope')), /No skill/);
  });

  it('skill_get reads a draft only by version; skill_list shows live and draft', async () => {
    await skillSave(F, 'tsk-a', S('getme', 'one'));
    await skillSave(F, 'tsk-a', S('getme', 'two'));
    assert.equal(skillGet('tsk-a', 'getme').pendingDraft, 2);
    assert.equal(skillGet('tsk-a', 'getme', 2).body, 'two');
    assert.throws(() => skillGet('tsk-a', 'getme', 9), /no version 9/);
    const row = skillList('tsk-a').find((s) => s.name === 'getme')!;
    assert.deepEqual([row.live, row.draft, row.versions], [1, 2, 2]);
  });

  it('the tool defs bind the scope to the context: the model has no scope argument', async () => {
    const calls: unknown[] = [];
    const ctx = { workspaceId: 'tsk-b', fleet: F, ws: () => ws('tsk-b'), findSession: () => undefined, activity: () => null, report: (m: string) => calls.push(m) } as never;
    const defs = orchestratorTools(ctx);
    for (const n of ['skill_save', 'skill_list', 'skill_get', 'skill_publish']) {
      const d = defs.find((t) => t.name === n)!;
      assert.ok(d, n);
      assert.equal('scope' in (d.schema as object), false, `${n} takes no scope`);
    }
    const save = defs.find((t) => t.name === 'skill_save')!;
    // A model that smuggles a scope or workspaceId in its arguments still writes to the context's Workspace.
    await save.run({ ...S('smuggle'), scope: 'tsk-a', workspaceId: 'tsk-a' });
    assert.ok(store.versionsOf('tsk-b', 'smuggle').length);
    assert.equal(store.versionsOf('tsk-a', 'smuggle').length, 0);
  });
});

describe('scoping', () => {
  it('a Workspace skill is neither readable nor writable from another Workspace', async () => {
    await skillSave(F, 'tsk-a', S('secret-a', 'only A'));
    assert.throws(() => skillGet('tsk-b', 'secret-a'), /No skill/);
    assert.equal(skillList('tsk-b').some((s) => s.name === 'secret-a'), false);
    assert.doesNotMatch(skillsContextBlock('tsk-b'), /secret-a/);
    // wB saving the same name makes its own skill; wA's is untouched.
    const b = await skillSave(F, 'tsk-b', S('secret-a', 'B version'));
    assert.equal(b.status, 'published', 'its own first version');
    assert.equal(skillGet('tsk-a', 'secret-a').body, 'only A');
    assert.equal(skillGet('tsk-b', 'secret-a').body, 'B version');
    // Nor can B publish A's draft, or A's version be decided through B's routes.
    await skillSave(F, 'tsk-a', S('secret-a', 'A two'));
    await assert.rejects(skillPublish(F, 'tsk-b', 'secret-a', 2), /no draft|no version|No skill/);
    assert.equal(store.oneVersion('tsk-a', 'secret-a', 2)!.status, 'draft');
  });

  it('owner skills are read by every Workspace; a Workspace skill of the same name wins', async () => {
    store.saveVersion({ scope: store.OWNER, ...S('house-style', 'owner style', 'Owner house style'), createdBy: 'owner' });
    assert.equal(skillGet('tsk-a', 'house-style').body, 'owner style');
    assert.equal(skillGet('tsk-b', 'house-style').body, 'owner style');
    assert.match(skillsContextBlock('tsk-b'), /house-style — Owner house style/);
    await skillSave(F, 'tsk-b', S('house-style', 'B style', 'B house style'));
    assert.equal(skillGet('tsk-b', 'house-style').body, 'B style');
    assert.equal(skillGet('tsk-a', 'house-style').body, 'owner style');
    // The agent cannot touch the owner's: saving writes the Workspace's own copy.
    assert.equal(store.liveOf(store.versionsOf(store.OWNER, 'house-style'))!.body, 'owner style');
  });
});

describe('context', () => {
  it('lists name and one line only, drafts never, and stays small', async () => {
    await skillSave(F, 'tsk-c', S('alpha', 'BODY-ALPHA', 'Alpha desc'));
    await skillSave(F, 'tsk-c', S('alpha', 'DRAFT-BODY', 'Alpha desc 2'));
    await skillSave(F, 'tsk-c', S('draft-only-later', 'x'));
    const block = skillsContextBlock('tsk-c');
    assert.match(block, /- alpha — Alpha desc$/m);
    assert.doesNotMatch(block, /BODY-ALPHA|DRAFT-BODY|Alpha desc 2/);
    for (let i = 0; i < 40; i++) store.saveVersion({ scope: 'tsk-d', ...S(`s${i}`, 'b', 'd'.repeat(160)), createdBy: 't' });
    const big = skillsContextBlock('tsk-d');
    assert.ok(big.split('\n').length <= 27);
    assert.match(big, /… 16 more: skill_list/, 'the owner\'s house-style counts too');
    assert.doesNotMatch(skillsContextBlock('tsk-none'), /alpha|s0/, 'another Workspace sees only the owner\'s');
  });
});

describe('routes', () => {
  let server: http.Server;
  let port: number;
  before(async () => {
    const app = express();
    app.use(taughtSkillsRouter(F));
    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    port = (server.address() as AddressInfo).port;
  });
  after(() => server.close());
  const call = (method: string, p: string): Promise<{ status: number; body: any }> =>
    new Promise((resolve, reject) => {
      const req = http.request({ port, method, path: p }, (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b ? JSON.parse(b) : null }));
      });
      req.on('error', reject);
      req.end();
    });

  it('lists with versions, shows the detail, and approves a draft closing its card', async () => {
    await skillSave(F, 'tsk-a', S('routed', 'one'));
    await skillSave(F, 'tsk-a', S('routed', 'two'));
    const list = await call('GET', '/workspaces/tsk-a/taught-skills');
    const row = list.body.find((s: any) => s.name === 'routed');
    assert.deepEqual([row.scope, row.live, row.draft, row.versions], ['workspace', 1, 2, 2]);
    const detail = await call('GET', '/workspaces/tsk-a/taught-skills/routed');
    assert.deepEqual(detail.body.versions.map((v: any) => [v.version, v.status]), [[2, 'draft'], [1, 'published']]);
    const request = detail.body.versions[0].approvalRequest;
    const ok = await call('POST', '/workspaces/tsk-a/taught-skills/routed/versions/2/approve');
    assert.equal(ok.status, 200);
    assert.equal(ok.body.status, 'published');
    assert.equal(pendingChat(getRequest(request)!), false);
    assert.equal((await call('POST', '/workspaces/tsk-a/taught-skills/routed/versions/2/approve')).status, 409, 'not a draft any more');
  });

  it('rejects over the route, and walls off other Workspaces', async () => {
    await skillSave(F, 'tsk-a', S('walled', 'one'));
    await skillSave(F, 'tsk-a', S('walled', 'two'));
    assert.equal((await call('GET', '/workspaces/tsk-b/taught-skills/walled')).status, 404);
    assert.equal((await call('POST', '/workspaces/tsk-b/taught-skills/walled/versions/2/approve')).status, 404);
    assert.equal((await call('GET', '/workspaces/nope/taught-skills')).status, 404);
    assert.equal(store.oneVersion('tsk-a', 'walled', 2)!.status, 'draft');
    assert.equal((await call('POST', '/workspaces/tsk-a/taught-skills/walled/versions/2/reject')).body.status, 'rejected');
    assert.equal((await call('POST', '/workspaces/tsk-a/taught-skills/walled/versions/7/reject')).status, 404);
    // The owner's skills are readable here, never decided here.
    assert.equal((await call('GET', '/workspaces/tsk-a/taught-skills/house-style')).body.scope, 'owner');
    assert.equal((await call('POST', '/workspaces/tsk-a/taught-skills/house-style/versions/1/approve')).status, 404);
  });
});
