import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, describe, it, mock } from 'node:test';
import express from 'express';
import type { AttentionItem, SupervisorMode } from '@shephrd/shared';

/**
 * T6: a typed reply on a Needs-you card goes to the Supervisor chat with the card's context; a button pick and Dismiss resolve
 * the card as before and the Supervisor is told after; Off / Read-only (or a refusing Supervisor) falls back to the card's agent.
 * The real route and ledger, a stubbed Workspace agent and Supervisor link, in a temp data dir.
 */
assert.ok(process.env.SHEPHRD_DATA_DIR, 'run through `npm test` (SHEPHRD_DATA_DIR must be a temp dir)');
process.env.SHEPHRD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'card-reply-'));

const { WorkspaceAgent } = await import('./agent.ts');
const { Attention } = await import('./attention.ts');
const { workspaceAgentRouter } = await import('./routes.ts');
const { recordDecision } = await import('./chat-ask.ts');
const { getRequest } = await import('./ledger.ts');
const { supervisorLink, cardInstructionId } = await import('./card-reply.ts');
const { writeSupervisorSettings } = await import('../supervisor/store.ts');
const { resetClientIds } = await import('../http/client-ids.ts');

const card: AttentionItem = {
  id: 'blocked:t1',
  workspaceId: 'w1',
  kind: 'blocked',
  title: 'Add login: which provider?',
  summary: 'The Session needs a provider choice before it can continue.',
  orchestratorId: 'tab1',
  requestId: 'req_abc',
  pr: { url: 'https://github.com/o/r/pull/7', number: 7, repo: 'o/r', title: 't' },
  options: [],
  actions: ['answer', 'dismiss'],
} as unknown as AttentionItem;

describe('card replies to the Supervisor', () => {
  let server: http.Server;
  let base: string;
  let fleet: EventEmitter;
  const toAgent: string[] = [];
  const toSupervisor: string[] = [];
  const reports: string[] = [];
  let refuse = false;
  let dismissed: string[] = [];

  before(async () => {
    mock.method(WorkspaceAgent.prototype, 'send', (text: string) => void toAgent.push(text));
    mock.method(Attention.prototype, 'card', (id: string) => (id === card.id ? card : null));
    mock.method(Attention.prototype, 'dismiss', (id: string) => (dismissed.push(id), true));
    fleet = Object.assign(new EventEmitter(), {
      state: { workspaces: [{ id: 'w1', name: 'repo', root: null, orchestrators: [], profile: { name: 'Acme' } }] },
      orchestrators: () => [],
      content: async () => null,
      channel: () => null,
      lastMessage: async () => null,
      publishStateSoon: () => {},
      refreshNow: () => {},
    });
    mock.timers.enable({ apis: ['setInterval'] });
    const api = express.Router();
    api.use(express.json());
    api.use(workspaceAgentRouter(fleet as never, {} as never));
    mock.timers.reset();
    server = http.createServer(express().use(api));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    supervisorLink.deliver = (m) => {
      if (refuse) throw new Error('The Supervisor reached its daily limit of turns.');
      toSupervisor.push(m);
    };
    supervisorLink.report = (m) => void reports.push(m);
  });
  after(() => {
    mock.restoreAll();
    server.closeAllConnections();
    server.close();
  });
  afterEach(() => {
    toAgent.length = toSupervisor.length = reports.length = 0;
    dismissed = [];
    refuse = false;
    resetClientIds();
  });

  const mode = (m: SupervisorMode) => writeSupervisorSettings({ mode: m });
  const post = async (url: string, body: unknown) => {
    const r = await fetch(`${base}${url}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: (await r.json()) as Record<string, unknown> };
  };
  const reply = (text: string, extra: Record<string, unknown> = {}) =>
    post('/workspaces/w1/agent/messages', { text: `Re: ${card.title} (blocked ${card.id}) — ${text}`, ...extra });

  it('typed reply: delivered to the Supervisor with the card context and a card-scoped id, not to the agent', async () => {
    mode('on');
    const out = await reply('Use GitHub OAuth', { clientId: 'c-1' });
    assert.equal(out.body.via, 'supervisor');
    assert.deepEqual(toAgent, []);
    assert.equal(toSupervisor.length, 1);
    const m = toSupervisor[0]!;
    assert.match(m, /^Re: Add login: which provider\? \(blocked blocked:t1\) — Use GitHub OAuth\n/);
    for (const part of ['Kind: blocked', 'card blocked:t1', 'Acme (w1)', 'Summary: The Session needs', 'request req_abc', 'PR o/r#7 https://github.com/o/r/pull/7', 'Session tab1']) assert.ok(m.includes(part), part);
    const id = cardInstructionId(card.id, 'c-1');
    assert.match(id, /^card-[0-9a-f]{10}$/);
    assert.ok(m.includes(`requestId "${id}"`));
    assert.notEqual(id, card.requestId);
  });

  it('a double submit does not message twice (same clientId, or same words without one)', async () => {
    mode('on');
    await reply('Use GitHub OAuth', { clientId: 'c-2' });
    const again = await reply('Use GitHub OAuth', { clientId: 'c-2' });
    assert.equal(again.body.duplicate, true);
    await reply('Or Google');
    const twice = await reply('Or Google');
    assert.equal(twice.body.duplicate, true);
    assert.equal(toSupervisor.length, 2);
    assert.deepEqual(toAgent, []);
  });

  for (const m of ['off', 'read-only'] as const) {
    it(`${m}: the typed reply goes to the card's own agent, as today`, async () => {
      mode(m);
      const out = await reply('Use GitHub OAuth', { clientId: `c-${m}` });
      assert.equal(out.body.via, undefined);
      assert.equal(toSupervisor.length, 0);
      assert.deepEqual(toAgent, [`Re: ${card.title} (blocked ${card.id}) — Use GitHub OAuth`]);
    });
  }

  it('a Supervisor that refuses the turn (daily cap) never drops the reply', async () => {
    mode('on');
    refuse = true;
    await reply('Use GitHub OAuth', { clientId: 'c-refuse' });
    assert.equal(toAgent.length, 1);
    // The refused submit gave its claim back: the retry reaches the Supervisor once it takes turns again.
    refuse = false;
    const retry = await reply('Use GitHub OAuth', { clientId: 'c-refuse' });
    assert.equal(retry.body.via, 'supervisor');
  });

  it('a message that is no card reply, or names no open card, goes to the agent', async () => {
    mode('on');
    await post('/workspaces/w1/agent/messages', { text: 'plain words' });
    await post('/workspaces/w1/agent/messages', { text: 'Re: Gone (blocked blocked:old) — hi' });
    assert.equal(toSupervisor.length, 0);
    assert.equal(toAgent.length, 2);
  });

  it('a button pick resolves the card as before and the Supervisor is told in a report', async () => {
    mode('on');
    const asked = await recordDecision(fleet as never, 'w1', { question: 'Merge #24?', choices: [{ label: 'Merge' }, { label: 'Not now' }] }, 'agent:w1');
    const pickCard = { ...card, id: asked.card, kind: 'approval', title: 'Merge #24?' } as AttentionItem;
    (Attention.prototype.card as unknown as ReturnType<typeof mock.fn>).mock.mockImplementation((id: string) => (id === asked.card ? pickCard : null));
    try {
      const out = await post('/workspaces/w1/agent/messages', { text: `Re: Merge #24? (approval ${asked.card}) — Merge` });
      assert.equal(out.body.via, undefined);
      assert.equal(toSupervisor.length, 0);
      assert.equal(toAgent.length, 1, 'still resolves through the agent, as today');
      assert.equal(getRequest(asked.requestId)!.chat?.chosen, 'c1');
      assert.equal(reports.length, 1);
      assert.match(reports[0]!, /picked "Merge" on the Needs-you card "Merge #24\?"/);
      // Typed words on the same decision card are not a pick: they go to the Supervisor.
      const typed = await post('/workspaces/w1/agent/messages', { text: `Re: Merge #24? (approval ${asked.card}) — wait, is CI green?` });
      assert.equal(typed.body.via, 'supervisor');
    } finally {
      (Attention.prototype.card as unknown as ReturnType<typeof mock.fn>).mock.mockImplementation((id: string) => (id === card.id ? card : null));
    }
  });

  it('Dismiss resolves the card and the Supervisor is told; Off tells nobody', async () => {
    mode('on');
    assert.equal((await post('/attention/dismiss', { id: card.id })).status, 200);
    assert.deepEqual(dismissed, [card.id]);
    assert.equal(reports.length, 1);
    assert.match(reports[0]!, /dismissed it on the Needs-you card "Add login: which provider\?"/);
    mode('off');
    await post('/attention/dismiss', { id: card.id });
    assert.equal(reports.length, 1);
  });
});
