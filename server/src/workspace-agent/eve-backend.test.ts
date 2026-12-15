import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { BackendEvents, SettledInput } from './backend.ts';
import { EveBackend, isGoneSession, type EveClient, type EveDelivery, type EveRuntimeLike, type EveSession } from './eve-backend.ts';

/**
 * An eve session that steers, queues and settles the way eve 1.9 does (its harness/session-machine: `receive` starts a
 * turn and names the delivery that began it, `join` consumes into the running one, every delivery settles by itself with
 * its turn's reply). Turns end when the test says so.
 */
function steerableSession(id = 's') {
  interface D { id: string; text: string; policy?: string; events: { type: string; data?: unknown }[]; wake: () => void; done?: { status: string; reply?: string }; turnId?: string }
  const all: D[] = [];
  let turn: { id: string; ds: D[] } | null = null;
  let turns = 0;
  const publish = (type: string, data: unknown) => { for (const d of all) if (!d.done) { d.events.push({ type, data }); d.wake(); } };
  const begin = (d: D) => {
    turn = { id: `t${++turns}`, ds: [d] };
    d.turnId = turn.id;
    publish('turn.started', { turnId: turn.id, cause: { deliveryId: d.id } });
    publish('delivery.consumed', { deliveryId: d.id, turnId: turn.id });
  };
  const cancelled: (string | undefined)[] = [];
  const session: EveSession = {
    id,
    async send(text, o) {
      const d: D = { id: `d${all.length + 1}`, text, policy: o?.turnPolicy, events: [], wake: () => {} };
      all.push(d);
      if (!turn) begin(d);
      else if (d.policy === 'steer') {
        d.turnId = turn.id;
        turn.ds.push(d);
        publish('delivery.consumed', { deliveryId: d.id, turnId: turn.id });
      }
      return {
        deliveryId: d.id,
        async *stream() {
          for (let i = 0; ; i++) {
            while (i >= d.events.length) {
              if (d.done) return;
              await new Promise<void>((resolve) => { d.wake = resolve; });
            }
            yield d.events[i]!;
          }
        },
        result: async () => d.done!,
      };
    },
    async cancel(o) {
      cancelled.push(o?.turnId);
    },
  };
  return {
    session, cancelled,
    sent: () => all.map((d) => d.text),
    endTurn(status: string, reply?: string) {
      const t = turn!;
      turn = null;
      for (const d of t.ds) { d.done = { status, reply }; d.wake(); }
      const next = all.find((d) => !d.turnId);
      if (next) begin(next);
    },
  };
}

const settle = () => new Promise((r) => setTimeout(r, 10));

function steering(contextForTurn: (text: string) => Promise<string> = async () => '') {
  const h = harness();
  const eve = steerableSession();
  const runtime: EveRuntimeLike = { ...h.runtime, client: () => ({ sessions: { create: async () => ({ session: eve.session }), attach: () => eve.session } }) };
  const b = new EveBackend({ workspaceId: 'w', resume: 's', contextForTurn, runtime }, h.events);
  const joined = () => h.log.filter((l) => l.startsWith('joined'));
  return { ...h, eve, b, joined };
}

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
  const settled: (SettledInput | undefined)[] = [];
  let done: () => void = () => {};
  const events: BackendEvents = {
    sessionReady: (id) => log.push(`ready:${id}`),
    turnActivity: () => log.push('activity'),
    chatChanged: () => log.push('chat'),
    inputJoined: (id, joined) => log.push(`joined:${id}:${joined}`),
    turnEnded: (err, input) => {
      ended.push(err);
      settled.push(input);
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
  return { sent, cancelled, log, ended, settled, events, runtime, waitFor, crash: (r: string) => exits.forEach((fn) => fn(r)) };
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
    assert.match(p.ended[0] ?? '', /asked for input/);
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

  it('names each input as it settles, with the reply of the turn that answered it', async () => {
    const { b, eve, settled, joined } = steering();
    b.start();
    b.pushUser('A', 'a');
    b.pushSystem('S', 's');
    b.pushUser('B', 'b');
    await settle();
    assert.deepEqual(joined().at(-1), 'joined:b:true', 'B was steered into the turn A began');
    assert.ok(!joined().includes('joined:a:true'));
    eve.endTurn('completed', 'for A and B');
    await settle();
    assert.deepEqual(settled.map((x) => [x!.id, x!.reply]).sort(), [['a', 'for A and B'], ['b', 'for A and B']]);
    eve.endTurn('completed', 'a failed try\uE000for S');
    await settle();
    assert.deepEqual(settled[2], { id: 's', reply: 'for S' });
    assert.ok(!joined().some((l) => l.startsWith('joined:s')), 'a queued report is never "in this turn"');
  });

  it('takes the label back when the message began a turn of its own', async () => {
    const { b, eve, joined } = steering();
    b.start();
    b.pushUser('A', 'a');
    await settle();
    // eve's side of the race: A's turn ends while B is on its way, before this backend hears of it.
    const send = eve.session.send.bind(eve.session);
    eve.session.send = async (text, o) => {
      eve.endTurn('completed', 'x');
      return send(text, o);
    };
    b.pushUser('B', 'b');
    await settle();
    assert.equal(joined().filter((l) => l.startsWith('joined:b')).at(-1), 'joined:b:false');
  });

  it('keeps the order of quick messages when the first one\'s context is slow, without waiting for a turn to end', async () => {
    let release = () => {};
    const slow = new Promise<string>((r) => { release = () => r(''); });
    const { b, eve, ended } = steering((text) => (text === 'one' ? slow : Promise.resolve('')));
    b.pushUser('one', '1'); // before the session is ready: held, and released in order too
    b.pushSystem('two', '2');
    b.start();
    await settle();
    b.pushUser('three', '3');
    await settle();
    assert.deepEqual(eve.sent(), []);
    release();
    await settle();
    assert.deepEqual(eve.sent(), ['one', 'two', 'three']);
    assert.deepEqual(ended, [], 'accepted, nothing settled: a message can still steer the running turn');
  });

  it('creates one session, not two, when two messages find the old one gone, and a failed send does not block the next', async () => {
    const h = harness({ gone: new Set(['old']) });
    const b = new EveBackend({ workspaceId: 'w', resume: 'old', contextForTurn: async () => '', runtime: h.runtime }, h.events);
    b.start();
    b.pushUser('one', '1');
    b.pushUser('two', '2');
    await h.waitFor(2);
    assert.deepEqual(h.log.filter((l) => l.startsWith('ready')), ['ready:old', 'ready:new-1']);
    assert.deepEqual(h.sent.map((s) => [s.sessionId, s.message]), [['new-1', 'one'], ['new-1', 'two']]);

    const s = steering();
    const send = s.eve.session.send.bind(s.eve.session);
    let first = true;
    s.eve.session.send = async (text, o) => {
      if (first) { first = false; throw new Error('fetch failed'); }
      return send(text, o);
    };
    s.b.start();
    s.b.pushUser('one', '1');
    s.b.pushUser('two', '2');
    await settle();
    assert.deepEqual(s.ended, ['fetch failed']);
    assert.deepEqual(s.settled, [{ id: '1', reply: null }]);
    assert.deepEqual(s.eve.sent(), ['two']);
    assert.ok(!s.joined().includes('joined:2:true'), 'the failed one is not a turn to join');
  });

  it('cancels only the turn that asked for input, and close() says which inputs still settle', async () => {
    const { b, eve, ended, events } = steering();
    b.start();
    b.pushUser('A', 'a');
    b.pushUser('B', 'b');
    b.pushSystem('S', 's');
    await settle();
    eve.endTurn('awaiting-input');
    await settle();
    assert.equal(ended.length, 2);
    assert.deepEqual(eve.cancelled, ['t1', 't1'], 'never the turn S runs in by now');
    let settling: readonly string[] | undefined;
    events.processEnded = (ids) => { settling = ids; };
    b.close();
    assert.deepEqual(settling, ['s']);
  });

  it('sends nothing more and opens no session once eve exited: its inputs were reported lost', async () => {
    let release = () => {};
    const slow = new Promise<string>((r) => { release = () => r(''); });
    const s = steering(() => slow);
    s.b.start();
    s.b.pushUser('one', '1');
    s.b.pushSystem('two', '2');
    await settle();
    s.crash('eve exited (1)');
    release();
    await settle();
    assert.deepEqual(s.eve.sent(), []);
    assert.deepEqual(s.settled.map((x) => x!.id), ['1', '2'], 'each still ends once');

    // The exit comes while the replacement of a gone session is being created.
    const h = harness({ gone: new Set(['old']) });
    const client = h.runtime.client('w');
    const create = client.sessions.create.bind(client.sessions);
    client.sessions.create = async () => {
      h.crash('eve exited (1)');
      return create();
    };
    const b = new EveBackend({ workspaceId: 'w', resume: 'old', contextForTurn: async () => '', runtime: h.runtime }, h.events);
    b.start();
    b.pushUser('hi', '1');
    await settle();
    assert.deepEqual(h.log.filter((l) => l.startsWith('ready')), ['ready:old'], 'a late sessionReady would set a dead agent working');
    assert.deepEqual(h.sent, []);
  });

  it('recognizes a session eve no longer has', () => {
    assert.equal(isGoneSession(Object.assign(new Error('x'), { name: 'ClientSessionStrandedError' })), true);
    assert.equal(isGoneSession(Object.assign(new Error('x'), { status: 404 })), true);
    assert.equal(isGoneSession(new Error('network down')), false);
  });
});
