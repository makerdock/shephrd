import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { SUPERVISOR_DEFAULT_SETTINGS, type SupervisorCaps, type Workspace } from '@shephrd/shared';
import { WorkspaceAgent } from '../workspace-agent/agent.ts';
import { SupervisorAgent } from './agent.ts';
import { TurnBudget, checkInstruction, recordInstruction, sweepOpen } from './limits.ts';
import { countSupervisorTurn, readSupervisorState, writeSupervisorSettings } from './store.ts';
import { supervisorTools, type SupervisorToolContext } from './tools.ts';

assert.ok(process.env.SHEPHRD_DATA_DIR, 'run through `npm test`');
const ws = (id: string) => ({ id, name: `N ${id}`, root: `/r/${id}`, orchestrators: [] }) as unknown as Workspace;
const caps = (o: Partial<SupervisorCaps> = {}): SupervisorCaps => ({ ...SUPERVISOR_DEFAULT_SETTINGS.caps, ...o });
const restore = () => writeSupervisorSettings({ mode: 'on', phoneWrites: true, caps: SUPERVISOR_DEFAULT_SETTINGS.caps });
after(restore);
const text = (r: unknown) => (r as { content: { text: string }[] }).content[0]!.text;
const realAgent = (id: string) => new WorkspaceAgent(id, { state: { workspaces: [ws(id)] } } as never, () => {});
const priv = (a: WorkspaceAgent) => a as unknown as { watches: Map<string, unknown>; state: { status: string; queued: number }; forwardReply(r: string, e: string | null, reply?: string | null): Promise<void> };
const watch = { subject: 's', id: '', others: new Set(), userJoined: false };

function rig(id: string, agent: { instruct(t: string, r: string): void; instructionPending?(r: string): boolean }, c: Partial<SupervisorCaps> = {}) {
  const turn = new TurnBudget();
  const ctx: SupervisorToolContext = { fleet: { state: { workspaces: [ws(id)] } } as never, mode: () => 'on', agents: { get: () => agent }, turn, caps: () => caps(c) };
  const msg = async () => text(await supervisorTools(ctx).find((t) => t.name === 'message_workspace_agent')!.run({ id, text: 'go' } as never));
  return { turn, msg };
}

describe('#613 verification', () => {
  it('1 idle real agent with stale entry: next send accepted', async () => {
    const a = realAgent('v1');
    recordInstruction('v1', 'sup-1', new TurnBudget(), Date.now() - 60_000);
    a.instruct = (() => {}) as never; // no backend in test; only the ledger path is under test
    const { msg } = rig('v1', a);
    assert.match(await msg(), /"ok":true/);
  });

  it('2 working real agent holding the watch: refused with a retry time', async () => {
    const a = realAgent('v2');
    const p = priv(a);
    let id = '';
    a.instruct = ((_t: string, r: string) => { id = r; p.watches.set(r, watch); p.state.status = 'working'; }) as never;
    const { msg, turn } = rig('v2', a);
    assert.match(await msg(), /"ok":true/);
    turn.reset();
    const why = await msg();
    assert.match(why, /still unanswered \(request sup-.*\).*retry then/s);
    assert.match(why, /at \d\d:\d\d/);
    // Same, but status idle and nothing queued: dropped (watch lingering is not enough).
    p.state.status = 'idle';
    turn.reset();
    assert.match(await msg(), /"ok":true/);
    assert.ok(id);
  });

  it('2b waiting-for-approval and queued>0 count as pending; error/off do not', () => {
    const a = realAgent('v2b');
    const p = priv(a);
    p.watches.set('r', watch);
    for (const [status, queued, want] of [['waiting', 0, true], ['idle', 1, true], ['starting', 0, true], ['error', 0, false], ['off', 0, false], ['idle', 0, false]] as const) {
      p.state.status = status; p.state.queued = queued;
      assert.equal(a.instructionPending('r'), want, `${status}/${queued}`);
    }
  });

  it('3 tool-call-only reply (empty text) clears via the real forwardReply -> replied path', async () => {
    const a = realAgent('v3');
    const sup = new SupervisorAgent({ state: { workspaces: [ws('v3')] } } as never, () => {}, { get: () => ({ instruct: () => {} }) });
    a.onSupervisorReply = (r) => sup.replied(r, 'report');
    recordInstruction('v3', 'sup-3', new TurnBudget());
    priv(a).watches.set('sup-3', watch);
    await priv(a).forwardReply('sup-3', null, null); // null = turn said nothing
    sup.stop();
    assert.equal(readSupervisorState().unanswered.v3, undefined);
  });

  it('4 restart: ledger persisted, fresh agent has no watch -> sweep clears; startup sweep survives a workspace the fleet no longer has', () => {
    recordInstruction('v4', 'sup-4', new TurnBudget(), Date.now() - 5_000);
    recordInstruction('ghost', 'sup-4g', new TurnBudget(), Date.now() - 5_000);
    const fresh = new Map<string, WorkspaceAgent>();
    const get = (id: string) => fresh.get(id) ?? (fresh.set(id, id === 'ghost' ? new WorkspaceAgent(id, { state: { workspaces: [] } } as never, () => {}) : realAgent(id)), fresh.get(id)!);
    assert.ok(sweepOpen((w, r) => get(w).instructionPending(r)) >= 2);
    assert.equal(readSupervisorState().unanswered.v4, undefined);
    assert.equal(readSupervisorState().unanswered.ghost, undefined);
  });

  it('5 reply path throws: onSupervisorReply throwing / report throwing leaves no permanent block', async () => {
    const a = realAgent('v5');
    recordInstruction('v5', 'sup-5', new TurnBudget());
    priv(a).watches.set('sup-5', watch);
    const sup = new SupervisorAgent({ state: { workspaces: [ws('v5')] } } as never, () => {}, { get: () => ({ instruct: () => {} }) });
    sup.report = () => { throw new Error('boom'); };
    a.onSupervisorReply = (r) => sup.replied(r, 'x');
    await priv(a).forwardReply('sup-5', null, 'hi').catch(() => {});
    assert.equal(readSupervisorState().unanswered.v5, undefined, 'markAnswered runs before report');
    // And with no handler wired at all: reconcile frees it (watch deleted).
    recordInstruction('v5b', 'sup-5b', new TurnBudget());
    const b = realAgent('v5b');
    priv(b).watches.set('sup-5b', watch);
    await priv(b).forwardReply('sup-5b', null, 'hi');
    assert.equal(checkInstruction('v5b', 'X', caps(), new TurnBudget(), Date.now(), (w, r) => b.instructionPending(r)), null);
  });

  it('6 30 minutes: clears even with a target that claims to be working; just under does not', () => {
    const t0 = 10_000_000;
    recordInstruction('v6', 'sup-6', new TurnBudget(), t0);
    assert.ok(checkInstruction('v6', 'X', caps(), new TurnBudget(), t0 + 30 * 60_000 - 1, () => true));
    assert.equal(checkInstruction('v6', 'X', caps(), new TurnBudget(), t0 + 30 * 60_000, () => true), null);
  });

  it('7 flood caps: per-turn (5) and per-hour (6), idle targets', async () => {
    const agent = { instruct: () => {}, instructionPending: () => false };
    const { msg, turn } = rig('v7', agent);
    for (let i = 0; i < 5; i++) assert.match(await msg(), /"ok":true/);
    assert.match(await msg(), /in one turn/);
    turn.reset();
    assert.match(await msg(), /"ok":true/); // 6th this hour
    turn.reset();
    assert.match(await msg(), /in the last hour \(limit 6\)/);
  });

  it('8 reconcile cannot bypass hourly cap across an unreconciled idle target, nor the daily turn cap', async () => {
    // Hour: the sent[] ledger is untouched by dropStale, over many separate turns and a target that always reports idle.
    const now = Date.now();
    for (let i = 0; i < 6; i++) { recordInstruction('v8', `sup-8-${i}`, new TurnBudget(), now - 10_000 + i); checkInstruction('v8', 'X', caps(), new TurnBudget(), now, () => false); }
    assert.match(checkInstruction('v8', 'X', caps(), new TurnBudget(), now, () => false)!, /last hour/);
    // After sweepOpen too.
    sweepOpen(() => false);
    assert.match(checkInstruction('v8', 'X', caps(), new TurnBudget(), now, () => false)!, /last hour/);
    // Daily: replies that clear instantly still start Supervisor turns, which stop at turnsPerDay.
    writeSupervisorSettings({ mode: 'on', phoneWrites: true, caps: caps({ turnsPerDay: 1 }) });
    const sup = new SupervisorAgent({ state: { workspaces: [ws('v8')] } } as never, () => {}, { get: () => ({ instruct: () => {} }) });
    countSupervisorTurn(); // the day's one turn is spent
    assert.equal(sup.digest('d2'), false, 'daily cap refuses a further digest turn');
    assert.throws(() => sup.send('hi'), /daily limit/);
    // Observation (pre-existing, unchanged by #613): report() (the reply turn) does not count against turnsPerDay.
  });
});
