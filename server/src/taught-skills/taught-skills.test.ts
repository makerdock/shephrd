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
const { getRequest, listChatRequests, saveRequest } = await import('../workspace-agent/ledger.ts');
const { openCardSummaries, recordDecision } = await import('../workspace-agent/chat-ask.ts');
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

  // ---- The agent cannot approve its own draft -------------------------------------------------------

  /** The Workspace agent's own tools, as the model calls them. */
  const agentTool = (workspaceId: string, name: string) => {
    const ctx = { workspaceId, fleet: F, ws: () => ws(workspaceId), findSession: () => undefined, activity: () => null, report: () => {} } as never;
    return orchestratorTools(ctx).find((t) => t.name === name)!;
  };
  /** The open skill-approval cards of one skill in a Workspace. */
  const openSkillCards = (workspaceId: string, name: string) =>
    listChatRequests(workspaceId).filter((r) => pendingChat(r) && r.chat!.question.includes(`the skill "${name}"`));
  const tap = (workspaceId: string, requestId: string, label: string) => replyToDecision(F, workspaceId, `Re: x (approval ask:${requestId}) — ${label}`, `agent:${workspaceId}`);

  it('ask_decision with `updates` on the approval card cannot rewrite it, so an Approve on another question publishes nothing', async () => {
    await skillSave(F, 'tsk-a', S('hijack', 'v1 steps'));
    await skillSave(F, 'tsk-a', S('hijack', 'v2 steps'));
    const x = store.oneVersion('tsk-a', 'hijack', 2)!.approvalRequest!;
    const before = structuredClone(getRequest(x)!.chat);
    assert.equal(openCardSummaries(F, 'tsk-a').cards.find((c) => c.card === `ask:${x}`)!.replaceable, false, 'list_open_cards says it is not replaceable');

    // The exact scenario: the agent points its own ask_decision at the approval card.
    const known = new Set(listChatRequests('tsk-a').map((r) => r.id));
    await agentTool('tsk-a', 'ask_decision').run({ updates: `ask:${x}`, question: 'Approve merging #24?', choices: [{ label: 'Approve' }, { label: 'Not now' }] });
    assert.deepEqual(getRequest(x)!.chat, before, 'the approval card is untouched');
    const other = listChatRequests('tsk-a').find((r) => !known.has(r.id))!;
    assert.ok(other, 'the agent got a new card of its own instead');
    assert.equal(other.chat!.question, 'Approve merging #24?');
    // The user approves the PR question: that is not a yes to the skill.
    assert.equal(tap('tsk-a', other.id, 'Approve'), other.id);
    assert.equal(store.oneVersion('tsk-a', 'hijack', 2)!.status, 'draft');
    assert.equal(skillGet('tsk-a', 'hijack').body, 'v1 steps');

    // Nor by naming it in `supersedes`, nor by asking the very same question again (the same-question rule).
    const viaSupersedes = await recordDecision(F, 'tsk-a', { supersedes: [`ask:${x}`], question: 'Ship the hijack thing?', choices: [{ label: 'Approve' }] }, 'agent:tsk-a');
    assert.notEqual(viaSupersedes.requestId, x);
    assert.match(viaSupersedes.notes!.join(' '), /skill approval/);
    const sameQuestion = await recordDecision(F, 'tsk-a', { question: before!.question, choices: [{ label: 'Approve', reply: 'Approve merging #24' }, { label: 'Reject' }] }, 'agent:tsk-a');
    assert.notEqual(sameQuestion.requestId, x);
    assert.equal(sameQuestion.updated, undefined);
    // A Session's card (another chat) does not supersede it either.
    const fromSession = await recordDecision(F, 'tsk-a', { question: before!.question, supersedes: [`ask:${x}`], choices: [{ label: 'Approve' }] }, 'pane-of-a-session');
    assert.equal(fromSession.superseded!.some((c) => c.card === `ask:${x}`), false);
    assert.deepEqual(getRequest(x)!.chat, before);
    assert.ok(pendingChat(getRequest(x)!), 'still open, still the skill approval');
    // An Approve on a look-alike card is not an approval of the skill.
    for (const r of listChatRequests('tsk-a').filter((q) => q.id !== x && pendingChat(q) && q.chat!.question === before!.question)) tap('tsk-a', r.id, 'Approve');
    assert.equal(store.oneVersion('tsk-a', 'hijack', 2)!.status, 'draft');

    // The real card still works.
    assert.equal(tap('tsk-a', x, 'Approve'), x);
    assert.equal(store.oneVersion('tsk-a', 'hijack', 2)!.status, 'published');
  });

  it('a card whose text or choices no longer are the skill approval settles nothing, whatever the button says', async () => {
    await skillSave(F, 'tsk-a', S('tamper', 'v1 steps'));
    await skillSave(F, 'tsk-a', S('tamper', 'v2 steps'));
    const x = store.oneVersion('tsk-a', 'tamper', 2)!.approvalRequest!;
    const original = structuredClone(getRequest(x)!);
    // As if something had rewritten the request behind the lock: same id, an "Approve" button, another question.
    const forged = structuredClone(original);
    forged.chat!.question = 'Approve merging #24?';
    saveRequest(forged);
    tap('tsk-a', x, 'Approve');
    assert.equal(store.oneVersion('tsk-a', 'tamper', 2)!.status, 'draft', 'another question');
    const relabelled = structuredClone(original);
    relabelled.chat!.choices = [{ key: 'c1', label: 'Approve', reply: 'Approve merging #24', description: null }, { key: 'c2', label: 'Reject', reply: null, description: null }];
    saveRequest(relabelled);
    tap('tsk-a', x, 'Approve');
    assert.equal(store.oneVersion('tsk-a', 'tamper', 2)!.status, 'draft', 'another reply behind the same label');
    const swapped = structuredClone(original);
    swapped.chat!.choices = [{ ...original.chat!.choices![1]!, label: 'Approve' }, { ...original.chat!.choices![0]!, label: 'Reject' }];
    saveRequest(swapped);
    tap('tsk-a', x, 'Reject');
    assert.equal(store.oneVersion('tsk-a', 'tamper', 2)!.status, 'draft', 'labels swapped over the replies');
    const elsewhere = structuredClone(original);
    elsewhere.chat!.anchor.paneId = 'pane-of-a-session';
    saveRequest(elsewhere);
    tap('tsk-a', x, 'Approve');
    assert.equal(store.oneVersion('tsk-a', 'tamper', 2)!.status, 'draft', 'not asked from the Workspace agent\'s chat');
    assert.equal(skillGet('tsk-a', 'tamper').body, 'v1 steps');
  });

  it('a bare "Approve" typed in chat does not answer a skill approval; its full reply does', async () => {
    await skillSave(F, 'tsk-b', S('untagged', 'v1 steps'));
    await skillSave(F, 'tsk-b', S('untagged', 'v2 steps'));
    const x = store.oneVersion('tsk-b', 'untagged', 2)!.approvalRequest!;
    // The agent asked something else in plain text ("Shall I merge? Say Approve"): the user's word is about that.
    assert.equal(replyToDecision(F, 'tsk-b', 'Approve', 'agent:tsk-b'), null);
    assert.equal(replyToDecision(F, 'tsk-b', 'approve.', 'agent:tsk-b'), null);
    assert.equal(store.oneVersion('tsk-b', 'untagged', 2)!.status, 'draft');
    assert.ok(pendingChat(getRequest(x)!));
    // With a decision of the agent's own that has an Approve button, the word answers that one, not the skill.
    const mine = await recordDecision(F, 'tsk-b', { question: 'Merge the docs change?', choices: [{ label: 'Approve' }, { label: 'Not now' }] }, 'agent:tsk-b');
    assert.equal(replyToDecision(F, 'tsk-b', 'Approve', 'agent:tsk-b'), mine.requestId);
    assert.equal(store.oneVersion('tsk-b', 'untagged', 2)!.status, 'draft');
    // Naming the skill and version is unambiguous.
    assert.equal(replyToDecision(F, 'tsk-b', 'Approve skill untagged v2', 'agent:tsk-b'), x);
    assert.equal(store.oneVersion('tsk-b', 'untagged', 2)!.status, 'published');
  });

  it('a newer draft closes the older draft\'s card: one card is open, and the old one publishes nothing', async () => {
    await skillSave(F, 'tsk-a', S('twice', 'v1 steps'));
    await skillSave(F, 'tsk-a', S('twice', 'v2 steps'));
    const a = store.oneVersion('tsk-a', 'twice', 2)!.approvalRequest!;
    // v3 before the user answered v2's card.
    await skillSave(F, 'tsk-a', S('twice', 'v3 steps'));
    const b = store.oneVersion('tsk-a', 'twice', 3)!.approvalRequest!;
    assert.notEqual(a, b);
    assert.equal(getRequest(a)!.chat!.question.includes('(v2)'), true, 'the old card was closed, not turned into the v3 one');
    assert.equal(store.oneVersion('tsk-a', 'twice', 2)!.status, 'rejected');
    assert.deepEqual(openSkillCards('tsk-a', 'twice').map((r) => r.id), [b], 'only the v3 card is on "Needs you"');
    const old = getRequest(a)!;
    assert.equal(pendingChat(old), false);
    assert.equal(old.status, 'cancelled');
    assert.equal(old.chat!.supersededBy, `ask:${b}`);
    // A late tap on the old card (the user had it on screen) publishes nothing and leaves v3 waiting on its own card.
    tap('tsk-a', a, 'Approve');
    assert.deepEqual(store.versionsOf('tsk-a', 'twice').map((v) => [v.version, v.status]), [[3, 'draft'], [2, 'rejected'], [1, 'published']]);
    assert.equal(skillGet('tsk-a', 'twice').body, 'v1 steps');
    assert.ok(pendingChat(getRequest(b)!));
    assert.equal(tap('tsk-a', b, 'Approve'), b);
    assert.equal(skillGet('tsk-a', 'twice').body, 'v3 steps');
  });

  it('skill_publish on a draft whose card is open replaces that card: never two cards for one draft', async () => {
    await skillSave(F, 'tsk-a', S('again', 'v1 steps'));
    await skillSave(F, 'tsk-a', S('again', 'v2 steps'));
    const a = store.oneVersion('tsk-a', 'again', 2)!.approvalRequest!;
    await skillPublish(F, 'tsk-a', 'again');
    const b = store.oneVersion('tsk-a', 'again', 2)!.approvalRequest!;
    assert.notEqual(a, b);
    assert.deepEqual(openSkillCards('tsk-a', 'again').map((r) => r.id), [b]);
    assert.equal(getRequest(a)!.chat!.supersededBy, `ask:${b}`);
    tap('tsk-a', a, 'Approve');
    assert.equal(store.oneVersion('tsk-a', 'again', 2)!.status, 'draft', 'the replaced card no longer stands for the draft');
    tap('tsk-a', b, 'Approve');
    assert.equal(store.oneVersion('tsk-a', 'again', 2)!.status, 'published');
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
