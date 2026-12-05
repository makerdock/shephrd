import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import express from 'express';
import type { AttentionItem, ServerEvent, SupervisorMode } from '@shephrd/shared';
import { SUPERVISOR_ID } from '@shephrd/shared';

/**
 * T9 (#266): the Supervisor's Needs-you cards through the real ledger and `Attention` feed (SQLite in a temp
 * SHEPHRD_DATA_DIR): `ask_decision` → a card under the pseudo-workspace `supervisor` → the user's pick, typed into its chat
 * (`POST /supervisor/messages`) → the card resolves and the pick reaches the Supervisor as that message.
 */

// Its own data dir: the Supervisor's open cards are one global feed, and another test file's `Attention` reading the shared
// dir would list them (and publish an `attention` event for them) mid-test.
assert.ok(process.env.SHEPHRD_DATA_DIR, 'run through `npm test` (SHEPHRD_DATA_DIR must be a temp dir)');
process.env.SHEPHRD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sup-cards-'));

const realInterval = globalThis.setInterval;
globalThis.setInterval = ((fn: () => void, ms: number) => realInterval(fn, ms).unref()) as typeof setInterval;

const { Attention } = await import('../workspace-agent/attention.ts');
const { getRequest } = await import('../workspace-agent/ledger.ts');
const { supervisorTools } = await import('./tools.ts');
const { supervisorRouter } = await import('./routes.ts');

const reply = (r: unknown) => (r as { content: { text: string }[] }).content[0]!.text;

function harness(mode: SupervisorMode = 'on') {
  const fleet = Object.assign(new EventEmitter(), {
    state: { workspaces: [] as unknown[] },
    orchestrators: () => [],
    content: async () => null,
    channel: () => null,
    lastMessage: async () => null,
    publishStateSoon: () => {},
    refreshNow: () => {},
  });
  const agents = { state: () => ({ approval: null, lastActivityAt: 0 }), get: () => ({ report: () => {} }) };
  const events: ServerEvent[] = [];
  const attention = new Attention(fleet as never, agents as never, {} as never, (ev) => events.push(ev));
  const tools = supervisorTools({ fleet: fleet as never, mode: () => mode });
  const call = async (name: string, args: Record<string, unknown>) => reply(await tools.find((t) => t.name === name)!.run(args));
  const settle = () => new Promise((r) => setTimeout(r, 1300));
  return { fleet, attention, events, call, settle };
}

test('ask_decision: a Supervisor card, listed under the pseudo-workspace and nowhere else', async () => {
  const h = harness();
  const out = JSON.parse(await h.call('ask_decision', { question: 'Clone makerdock/foo?', context: 'It has no Workspace yet.', choices: [{ label: 'Clone it', reply: 'Clone makerdock/foo' }, { label: 'Not now' }] }));
  assert.equal(out.card, `ask:${out.requestId}`);
  const r = getRequest(out.requestId)!;
  assert.equal(r.workspaceId, SUPERVISOR_ID);
  assert.equal(r.status, 'review');
  assert.equal(r.chat?.anchor.paneId, 'agent:supervisor');

  await h.settle();
  const card = h.attention.list(SUPERVISOR_ID).find((i: AttentionItem) => i.id === out.card)!;
  assert.equal(card.workspaceId, SUPERVISOR_ID);
  assert.equal(card.kind, 'approval');
  assert.deepEqual(card.options.map((o) => o.label), ['Clone it', 'Not now']);
  assert.ok(h.events.some((e) => e.type === 'attention' && e.workspaceId === SUPERVISOR_ID && e.items.some((i) => i.id === out.card)), 'the SSE attention event carries it');
  assert.deepEqual(h.attention.list('other'), []);

  // Asked again: the same card, updated in place.
  const again = JSON.parse(await h.call('ask_decision', { question: 'clone makerdock/foo?', choices: ['Clone it', 'Not now'] }));
  assert.equal(again.requestId, out.requestId);
  assert.equal(again.updated, true);
});

test('answer_question: an answer card under Supervisor', async () => {
  const h = harness();
  const out = JSON.parse(await h.call('answer_question', { question: 'Which Workspaces are blocked?', answer: 'None: all three are working.' }));
  await h.settle();
  const card = h.attention.list(SUPERVISOR_ID).find((i: AttentionItem) => i.id === out.card)!;
  assert.equal(card.kind, 'answer');
  assert.equal(card.title, 'Which Workspaces are blocked?');
});

test('off: no card is added', async () => {
  const h = harness('off');
  assert.match(await h.call('ask_decision', { question: 'Anything?' }), /switched off/);
});

test('the pick, typed into the Supervisor chat, resolves the card and is delivered to the Supervisor', async () => {
  const h = harness();
  const out = JSON.parse(await h.call('ask_decision', { question: 'Open ~/code/bar?', choices: ['Open', 'Skip'] }));
  await h.settle();
  assert.equal(h.attention.list(SUPERVISOR_ID).filter((i: AttentionItem) => i.id === out.card).length, 1);

  const sent: string[] = [];
  const stub = { state: { sessionId: null, queued: 0 }, root: '/tmp/none', send: (t: string) => void sent.push(t), counters: () => ({}) };
  const app = express().use(express.json()).use(supervisorRouter(h.fleet as never, { agent: stub as never, pollMs: 3_600_000 }));
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise((r) => server.once('listening', r));
    const port = (server.address() as AddressInfo).port;
    const text = `Re: Open ~/code/bar? (approval ${out.card}) — Open`;
    const res = await fetch(`http://127.0.0.1:${port}/supervisor/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) });
    assert.equal(res.status, 200);
    assert.deepEqual(sent, [text], 'delivered to the Supervisor, as typed');
  } finally {
    server.close();
  }
  assert.equal(getRequest(out.requestId)!.chat?.chosen, 'c1');
  assert.equal(getRequest(out.requestId)!.status, 'done');
  await h.settle();
  assert.equal(h.attention.list(SUPERVISOR_ID).filter((i: AttentionItem) => i.id === out.card).length, 0, 'the card is gone');
});
