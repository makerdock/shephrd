import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { BackendEvents } from './backend.ts';
import { EveBackend, isGoneSession, type EveClient, type EveDelivery, type EveRuntimeLike, type EveSession } from './eve-backend.ts';

/**
 * The eve backend (eve-backend.ts) against a fake eve client: turn policies, one turnEnded per message, the context
 * block, a session eve no longer has, failures and pauses. No eve process runs here.
 */

interface Sent {
  sessionId: string;
  message: string;
  policy: string | undefined;
}

function fakeDelivery(status: string, error?: string): EveDelivery {
  return {
    async *stream() {
      yield { type: 'turn.started' };
      yield { type: 'content.delta' };
      yield { type: 'delivery.settled' };
    },
    result: async () => (status === 'failed' ? { status, error: { message: error ?? 'boom' } } : { status }),
  };
}

function harness(opts: { gone?: Set<string>; status?: string; ensureFails?: boolean } = {}) {
  const sent: Sent[] = [];
  const cancelled: string[] = [];
  let created = 0;
  const session = (id: string): EveSession => ({
    id,
    async send(message, o) {
      if (opts.gone?.has(id)) throw Object.assign(new Error(`session ${id} is not active`), { name: 'SessionNotActiveError' });
      sent.push({ sessionId: id, message, policy: o?.turnPolicy });
      return fakeDelivery(opts.status ?? 'completed');
    },
    async cancel() {
      cancelled.push(id);
    },
  });
  const client: EveClient = {
    sessions: {
      create: async () => ({ session: session(`new-${++created}`) }),
      attach: (id) => session(id),
    },
  };
  const exits = new Set<(r: string) => void>();
  const runtime: EveRuntimeLike = {
    ensure: async () => {
      if (opts.ensureFails) throw new Error('No model key for eve');
    },
    client: () => client,
    onExit: (fn) => {
      exits.add(fn);
      return () => exits.delete(fn);
    },
  };
  const log: string[] = [];
  const ended: (string | null)[] = [];
  let done: () => void = () => {};
  const events: BackendEvents = {
    sessionReady: (id) => log.push(`ready:${id}`),
    turnActivity: () => log.push('activity'),
    chatChanged: () => log.push('chat'),
    turnEnded: (err) => {
      ended.push(err);
      done();
    },
    processEnded: () => log.push('ended'),
    failed: (err) => {
      log.push(`failed:${err.message}`);
      done();
    },
  };
  const waitFor = (n: number) =>
    new Promise<void>((resolve) => {
      const check = () => (ended.length >= n || log.some((l) => l.startsWith('failed')) ? resolve() : undefined);
      done = check;
      check();
    });
  return { sent, cancelled, log, ended, events, runtime, waitFor, crash: (r: string) => exits.forEach((fn) => fn(r)) };
}

describe('eve backend', () => {
  it('resumes the saved session, steers your message, queues a report, one turnEnded each', async () => {
    const h = harness();
    const b = new EveBackend({ workspaceId: 'w1', resume: 'sess-1', contextForTurn: async () => '<shephrd-context now="x">ctx</shephrd-context>', runtime: h.runtime }, h.events);
    b.pushUser('hello'); // before the session is ready: held, then sent
    b.start();
    b.pushSystem('[report] done');
    await h.waitFor(2);
    assert.equal(h.log[0], 'ready:sess-1');
    assert.deepEqual(h.sent.map((s) => [s.sessionId, s.policy]), [['sess-1', 'steer'], ['sess-1', 'queue']]);
    assert.match(h.sent[0]!.message, /^<shephrd-context now="x">ctx<\/shephrd-context>\n\nhello$/);
    assert.deepEqual(h.ended, [null, null]);
    assert.ok(h.log.includes('activity'));
    assert.ok(h.log.includes('chat'), 'a text delta tells the agent to read the chat now, not at the next poll');
  });

  it('starts a fresh session when none is saved, and replaces one eve no longer has', async () => {
    const h = harness({ gone: new Set(['old']) });
    const b = new EveBackend({ workspaceId: 'w1', resume: 'old', contextForTurn: async () => '', runtime: h.runtime }, h.events);
    b.start();
    b.pushUser('hi');
    await h.waitFor(1);
    assert.deepEqual(h.log.filter((l) => l.startsWith('ready')), ['ready:old', 'ready:new-1'], 'the ledger learns the replacement');
    assert.deepEqual(h.sent.map((s) => s.sessionId), ['new-1']);
    assert.deepEqual(h.ended, [null]);
  });

  it('reports a failed turn, cancels a paused one, and fails when eve cannot start', async () => {
    const f = harness({ status: 'failed' });
    new EveBackend({ workspaceId: 'w', resume: 's', contextForTurn: async () => '', runtime: f.runtime }, f.events).start();
    const fb = new EveBackend({ workspaceId: 'w', resume: 's', contextForTurn: async () => '', runtime: f.runtime }, f.events);
    fb.start();
    fb.pushUser('x');
    await f.waitFor(1);
    assert.deepEqual(f.ended, ['boom']);

    const p = harness({ status: 'awaiting-input' });
    const pb = new EveBackend({ workspaceId: 'w', resume: 's', contextForTurn: async () => '', runtime: p.runtime }, p.events);
    pb.start();
    pb.pushUser('x');
    await p.waitFor(1);
    assert.match(p.ended[0] ?? '', /paused for input/);
    assert.deepEqual(p.cancelled, ['s']);

    const n = harness({ ensureFails: true });
    new EveBackend({ workspaceId: 'w', resume: undefined, contextForTurn: async () => '', runtime: n.runtime }, n.events).start();
    await n.waitFor(1);
    assert.deepEqual(n.log, ['failed:No model key for eve']);
  });

  it('fails the backend when the eve process exits under it, and close() ends it quietly', async () => {
    const h = harness();
    const b = new EveBackend({ workspaceId: 'w', resume: 's', contextForTurn: async () => '', runtime: h.runtime }, h.events);
    b.start();
    await new Promise((r) => setTimeout(r, 10));
    h.crash('eve exited (SIGKILL)');
    assert.ok(h.log.includes('failed:eve exited (SIGKILL)'));
    const c = harness();
    const cb = new EveBackend({ workspaceId: 'w', resume: 's', contextForTurn: async () => '', runtime: c.runtime }, c.events);
    cb.start();
    await new Promise((r) => setTimeout(r, 10));
    cb.close();
    c.crash('later');
    assert.deepEqual(c.log, ['ready:s', 'ended'], 'a closed backend ignores a later exit');
  });

  it('recognizes a session eve no longer has', () => {
    assert.equal(isGoneSession(Object.assign(new Error('x'), { name: 'ClientSessionStrandedError' })), true);
    assert.equal(isGoneSession(Object.assign(new Error('x'), { status: 404 })), true);
    assert.equal(isGoneSession(new Error('network down')), false);
  });
});
