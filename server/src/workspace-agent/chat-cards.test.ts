import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { AttentionItem, ChatMessage, RequestRecord, ServerEvent } from '@shephrd/shared';

/**
 * Chat cards: the pure rules (chat-cards.ts), then the whole flow through the real ledger and `Attention` feed (SQLite
 * in a temp SHEPHRD_DATA_DIR): `answer_question` → an answer card → Got it, two answers in a burst staying two cards, and
 * `ask_decision` → a decision card → a quick reply in chat resolves it.
 */

const realInterval = globalThis.setInterval;
globalThis.setInterval = ((fn: () => void, ms: number) => realInterval(fn, ms).unref()) as typeof setInterval;

const cards = await import('./chat-cards.ts');
const { Attention } = await import('./attention.ts');
const { getRequest, listPaneDecisions } = await import('./ledger.ts');
const { decorate } = await import('./chat-decisions.ts');
const { recordAnswer, recordDecision, replyToDecision } = await import('./chat-ask.ts');
const { OutcomeError } = await import('./outcomes.ts');

const rec = (id: string, chat: RequestRecord['chat'], extra: Partial<RequestRecord> = {}): RequestRecord => ({
  id,
  workspaceId: 'w',
  text: chat?.question ?? '',
  prompt: null,
  status: chat?.kind === 'decision' ? 'review' : 'done',
  sessions: [],
  prs: [],
  createdAt: chat?.anchor.at ?? 0,
  updatedAt: 0,
  ...(chat?.kind === 'answer' ? { outcome: 'answer' as const, delivery: { outcome: 'answer' as const, summary: `A for ${id}. More.`, orchestratorId: null, deliveredAt: chat.anchor.at } } : {}),
  chat,
  ...extra,
});
const answer = (id: string, at: number, paneId = 'agent:w') => rec(id, { kind: 'answer', question: `Q ${id}?`, refs: [], anchor: { paneId, at } });
const decision = (id: string, at: number, choices: { key: string; label: string; reply?: string }[], paneId = 'agent:w') =>
  rec(id, { kind: 'decision', question: `Decide ${id}?`, refs: [], anchor: { paneId, at }, choices, chosen: null });

test('readAnswer / readDecision check their bodies', () => {
  assert.throws(() => cards.readAnswer({ answer: 'x' }), OutcomeError);
  assert.throws(() => cards.readAnswer({ question: 'x' }), OutcomeError);
  const a = cards.readAnswer({ question: ' Same? ', answer: 'Yes.', refs: [{ kind: 'pr', label: '#1', url: 'https://github.com/a/b/pull/1' }, { kind: 'pr', label: 'bad' }, { kind: 'nope' }] });
  assert.equal(a.question, 'Same?');
  assert.equal(a.refs.length, 1, 'a PR ref with no url and an unknown kind are dropped');

  const d = cards.readDecision({ question: 'Merge #24?', choices: [{ label: 'Merge', reply: 'Merge #24' }, 'Not now', { label: 'merge' }] });
  assert.deepEqual(d.choices.map((c) => [c.key, c.label, c.reply]), [['c1', 'Merge', 'Merge #24'], ['c2', 'Not now', null]], 'keys in order, duplicate labels dropped');
  assert.throws(() => cards.readDecision({ question: 'x', choices: ['a', 'b', 'c', 'd', 'e'] }), /At most 4/);
  assert.throws(() => cards.readDecision({ question: 'x', choices: [{ label: '' }] }), /label/);

  const r = cards.readDecision({ question: 'Which store?', choices: [{ label: 'Redis' }, { label: 'SQLite', recommended: true, description: 'Already a dependency' }, { label: 'Postgres', recommended: true }] });
  assert.deepEqual(
    r.choices.map((c) => [c.key, c.label, c.recommended ?? false]),
    [['c1', 'SQLite', true], ['c2', 'Redis', false], ['c3', 'Postgres', false]],
    'the recommended choice goes first; only the first one marked counts',
  );
});

test('collectRefs finds PRs, artifacts and Sessions, deduped and capped', () => {
  const refs = cards.collectRefs(
    'Yes: #18 and https://github.com/acme/app/pull/20 both touch the chat. See art-abc1234 and the Share links Session. #18 again.',
    [{ kind: 'link', label: 'docs', url: 'https://x.dev' }],
    'acme/app',
    [{ id: 'w:t1', name: 'Share links' }, { id: 'w:t2', name: 'ui' }],
  );
  assert.deepEqual(
    refs.map((r) => `${r.kind}:${r.label}`),
    ['link:docs', 'pr:#20', 'pr:#18', 'artifact:art-abc1234', 'session:Share links'],
  );
  assert.equal(refs.find((r) => r.label === '#18')?.url, 'https://github.com/acme/app/pull/18');
  assert.deepEqual(cards.collectRefs('#5', [], null, []), [], 'no repo, no bare PR numbers');
});

test('answerItem: each answer is its own card with its own Got it', () => {
  const one = cards.answerItem(answer('d', 20 * 60_000), 'w');
  assert.equal(one.id, 'outcome:d');
  assert.equal(one.requestId, 'd');
  assert.equal(one.title, 'Q d?');
  assert.equal(one.summary, 'A for d. More.');
  assert.deepEqual(one.actions, ['acknowledge', 'dismiss']);
  assert.equal(one.group, undefined, 'never folded with another answer');
});

test('matchReply: a tagged reply, an exact typed choice, and nothing for anything else', () => {
  const pending = [decision('req_1', 1, [{ key: 'c1', label: 'Merge', reply: 'Merge #24' }, { key: 'c2', label: 'Not now' }]), decision('req_2', 2, [{ key: 'c1', label: 'Close' }, { key: 'c2', label: 'Keep' }])];
  assert.deepEqual(cards.matchReply('Re: Decide req_1? (approval ask:req_1) — Merge #24', pending), { requestId: 'req_1', chosen: 'c1' });
  assert.deepEqual(cards.matchReply('Re: Decide req_1? (approval ask:req_1) — only after CI', pending), { requestId: 'req_1', chosen: 'reply' });
  assert.deepEqual(cards.matchReply('not now.', pending), { requestId: 'req_1', chosen: 'c2' });
  assert.deepEqual(cards.matchReply('Keep', pending), { requestId: 'req_2', chosen: 'c2' });
  assert.equal(cards.matchReply('what about the other PR?', pending), null);
  assert.equal(cards.matchReply('Re: x (approval ask:req_9) — Merge', pending), null, 'an unknown card answers nothing');
});

test('matchReply with a chat: a typed choice answers only a decision asked in that chat; a tagged one answers anywhere', () => {
  const pending = [decision('req_s', 5, [{ key: 'c1', label: 'Merge' }, { key: 'c2', label: 'Wait' }], 'w:p7')];
  assert.equal(cards.matchReply('merge', pending, 'agent:w'), null, '"merge" to the Workspace agent is not the Session\'s answer');
  assert.deepEqual(cards.matchReply('merge', pending, 'w:p7'), { requestId: 'req_s', chosen: 'c1' });
  assert.deepEqual(cards.matchReply('Re: Decide req_s? (approval ask:req_s) — Wait', pending, 'agent:w'), { requestId: 'req_s', chosen: 'c2' });
});

test('withDecisions attaches a decision to the message that asked it, and shows the pick once made', () => {
  const msgs: ChatMessage[] = [
    { id: 'u1', role: 'user', text: 'ship it?', ts: 1000 },
    { id: 'a1', role: 'assistant', text: 'Two ways to go.', ts: 2000, tools: [{ name: 'mcp__plugin_shephrd_shephrd__report_to_workspace', hint: '' }] },
  ];
  const open = decision('req_1', 2100, [{ key: 'c1', label: 'Merge' }, { key: 'c2', label: 'Wait' }], 'w:p7');
  const found: string[] = [];
  const out = cards.withDecisions(msgs, [open], (_r, id) => found.push(id));
  assert.equal(out[0], msgs[0], 'other messages are passed through as they are');
  assert.deepEqual(out[1]!.decision, { requestId: 'req_1', card: 'ask:req_1', question: 'Decide req_1?', choices: open.chat!.choices, chosen: null, open: true });
  assert.deepEqual(found, ['a1'], 'the anchor it looked up is reported so it can be saved');
  assert.equal(msgs[1]!.decision, undefined, 'the transcript is not mutated');

  const picked = cards.resolveDecision(structuredClone({ ...open, chat: { ...open.chat!, anchor: { ...open.chat!.anchor, messageId: 'a1' } } }), 'c2');
  const after = cards.withDecisions(msgs, [picked])[1]!.decision!;
  assert.equal(after.chosen, 'c2');
  assert.equal(after.open, false);

  const noChoices = decision('req_2', 2100, [], 'w:p7');
  assert.equal(cards.withDecisions(msgs, [noChoices]), msgs, 'an open-ended decision adds no buttons');
});

test('anchorMessage picks the message with the card tool call closest in time', () => {
  const msgs: ChatMessage[] = [
    { id: 'u1', role: 'user', text: 'same?', ts: 1000 },
    { id: 'a1', role: 'assistant', text: '', ts: 2000, tools: [{ name: 'mcp__shephrd__answer_question', hint: '' }] },
    { id: 'a2', role: 'assistant', text: '', ts: 9000, tools: [{ name: 'mcp__shephrd__ask_decision', hint: '' }] },
    { id: 'a3', role: 'assistant', text: 'Yes', ts: 2100 },
  ];
  assert.equal(cards.anchorMessage(msgs, 2500), 'a1');
  assert.equal(cards.anchorMessage(msgs, 8000), 'a2');
  assert.equal(cards.anchorMessage(msgs, 10 * 60_000), null);
});

// ---- The flow --------------------------------------------------------------------------------

function harness() {
  const ws = { id: 'wC', name: 'Chat', root: null, orchestrators: [{ id: 'wC:t1', name: 'Share links', level: 'project', leadPaneId: 'wC:p1', agents: [], spawned: [] }] as unknown[] };
  const fleet = Object.assign(new EventEmitter(), {
    state: { workspaces: [ws] },
    orchestrators: () => [],
    content: async () => null,
    channel: () => null,
    lastMessage: async () => null,
    publishStateSoon: () => {},
    refreshNow: () => {},
  });
  const reports: string[] = [];
  const agents = { state: () => ({ approval: null, lastActivityAt: 0 }), get: () => ({ report: (t: string) => reports.push(t) }) };
  const events: ServerEvent[] = [];
  const attention = new Attention(fleet as never, agents as never, {} as never, (ev) => events.push(ev));
  attention.chatMessages = async () => [{ id: 'msg-1', role: 'assistant', text: '', ts: Date.now(), tools: [{ name: 'mcp__shephrd__answer_question', hint: '' }] }];
  const settle = () => new Promise((r) => setTimeout(r, 1300));
  return { fleet, attention, reports, events, settle };
}

test('answer_question: a delivered answer request with no Session, each answer its own card, Got it archives just that one', async () => {
  const h = harness();
  const one = await recordAnswer(h.fleet as never, 'wC', { question: '#18 and #20 are the same?', answer: 'No. #18 pages the chat; #20 fixes the Share links Session.' }, 'agent:wC');
  const r = getRequest(one.requestId)!;
  assert.equal(r.outcome, 'answer');
  assert.equal(r.status, 'done');
  assert.deepEqual(r.sessions, []);
  assert.equal(r.delivery?.summary, 'No. #18 pages the chat; #20 fixes the Share links Session.');
  assert.deepEqual(r.chat?.refs.map((x) => x.label), ['Share links'], 'no repo here, so only the Session is a chip');
  assert.equal(one.card, `outcome:${r.id}`);

  await h.settle();
  let list = h.attention.list('wC');
  assert.equal(list.length, 1);
  assert.equal(list[0]!.kind, 'answer');
  assert.equal(list[0]!.title, '#18 and #20 are the same?');
  assert.equal(getRequest(r.id)!.chat?.anchor.messageId, 'msg-1', 'the link back to the message is filled in');

  // Two unrelated answers a minute apart (the bug: they folded into one "2 answers" card with one Got it).
  const two = await recordAnswer(h.fleet as never, 'wC', { question: 'How do we get the text from the sessions?', answer: 'From each transcript, polled every 1.5s.' }, 'agent:wC');
  await h.settle();
  list = h.attention.list('wC');
  assert.deepEqual(list.map((i) => i.id).sort(), [`outcome:${r.id}`, `outcome:${two.requestId}`].sort(), 'two answers are two cards, even in a burst');
  assert.ok(list.every((i) => i.kind === 'answer' && !i.group), 'neither card is a folded group');

  // Got it on one leaves the other up.
  await h.attention.decide(`outcome:${two.requestId}`, 'acknowledge', null);
  assert.equal(getRequest(two.requestId)!.decision?.kind, 'acknowledge');
  assert.equal(getRequest(r.id)!.decision, null, 'the other answer is untouched');
  await h.settle();
  assert.deepEqual(h.attention.list('wC').map((i) => i.id), [`outcome:${r.id}`]);

  await h.attention.decide(`outcome:${r.id}`, 'acknowledge', null);
  await h.settle();
  assert.equal(h.attention.list('wC').length, 0);
  assert.deepEqual(h.reports, [], 'the Workspace agent is not told the user read its own answer');
});

test('ask_decision: an approval card with quick replies; a tagged reply resolves it; asking again updates it', async () => {
  const h = harness();
  const out = await recordDecision(h.fleet as never, 'wC', { question: 'Merge #24?', context: 'Checks pass.', choices: [{ label: 'Merge', reply: 'Merge #24' }, { label: 'Not now' }] }, 'agent:wC');
  assert.equal(out.card, `ask:${out.requestId}`);
  const again = await recordDecision(h.fleet as never, 'wC', { question: 'merge #24?', context: 'Checks pass, 1 approval.', choices: ['Merge', 'Not now'] }, 'agent:wC');
  assert.equal(again.requestId, out.requestId);
  assert.equal(again.updated, true);

  await h.settle();
  const card = h.attention.list('wC').find((i: AttentionItem) => i.id === out.card)!;
  assert.equal(card.kind, 'approval');
  assert.equal(card.summary, 'Checks pass, 1 approval.');
  assert.deepEqual(card.options.map((o) => o.label), ['Merge', 'Not now']);
  assert.deepEqual(card.actions, ['answer', 'dismiss']);
  assert.equal(getRequest(out.requestId)!.status, 'review');

  assert.equal(replyToDecision(h.fleet as never, 'wC', 'something unrelated', 'agent:wC'), null);
  assert.equal(replyToDecision(h.fleet as never, 'wC', `Re: Merge #24? (approval ${out.card}) — Merge`, 'agent:wC'), out.requestId);
  const done = getRequest(out.requestId)!;
  assert.equal(done.chat?.chosen, 'c1');
  assert.equal(done.status, 'done');
  await h.settle();
  assert.equal(h.attention.list('wC').filter((i: AttentionItem) => i.id === out.card).length, 0);
});

test('a Session\'s decision: buttons under its message in its own chat, a pick there resolves card and buttons', async () => {
  const h = harness();
  const out = await recordDecision(h.fleet as never, 'wC', { question: 'Which cache?', choices: [{ label: 'LRU' }, { label: 'SQLite', recommended: true, description: 'Survives restarts' }] }, 'wC:p1');
  assert.deepEqual(listPaneDecisions('wC:p1').map((r) => r.id), [out.requestId]);
  assert.deepEqual(listPaneDecisions('agent:wC').filter((r) => r.id === out.requestId), [], 'only the chat it was asked in');

  const msgs: ChatMessage[] = [{ id: 'm1', role: 'assistant', text: 'Two options.', ts: Date.now(), tools: [{ name: 'mcp__shephrd__report_to_workspace', hint: '' }] }];
  const d = decorate('wC:p1', msgs)[0]!.decision!;
  assert.deepEqual(d.choices.map((c) => c.label), ['SQLite', 'LRU']);
  assert.equal(getRequest(out.requestId)!.chat?.anchor.messageId, 'm1', 'the anchor is saved');

  assert.equal(replyToDecision(h.fleet as never, 'wC', 'sqlite', 'agent:wC'), null, 'typed to the Workspace agent: not this one');
  assert.equal(replyToDecision(h.fleet as never, 'wC', 'sqlite', 'wC:p1'), out.requestId);
  const after = decorate('wC:p1', msgs)[0]!.decision!;
  assert.deepEqual([after.chosen, after.open], ['c1', false]);
  await h.settle();
  assert.equal(h.attention.list('wC').filter((i: AttentionItem) => i.id === out.card).length, 0, 'its card is gone too');
});

test('a card written in a herdr Workspace agent tab belongs to that tab', async () => {
  const h = harness();
  const out = await recordDecision(h.fleet as never, 'wC', { question: 'Close the duplicate?', choices: ['Close', 'Keep'] }, 'wC:p1');
  await h.settle();
  const card = h.attention.list('wC').find((i: AttentionItem) => i.id === out.card)!;
  assert.equal(card.orchestratorId, 'wC:t1');
  assert.equal(card.paneId, 'wC:p1');
  replyToDecision(h.fleet as never, 'wC', 'keep', 'wC:p1');
});
