import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { SUPERVISOR_DEFAULT_SETTINGS, type SupervisorCaps, type Workspace } from '@shephrd/shared';
import { listActions } from '../audit.ts';
import type { AgentBackend } from '../workspace-agent/backend.ts';
import { SupervisorAgent } from './agent.ts';
import { safeReplyReport } from './reply.ts';
import { WorkspaceAgent } from '../workspace-agent/agent.ts';
import { TurnBudget, checkInstruction, markAnswered, recordInstruction, sweepOpen } from './limits.ts';
import { readSupervisorSettings, readSupervisorState, writeSupervisorSettings } from './store.ts';
import { supervisorTools, type SupervisorToolContext } from './tools.ts';

assert.ok(process.env.SHEPHRD_DATA_DIR, 'run through `npm test` (SHEPHRD_DATA_DIR must be a temp dir)');

const ws = (id: string) => ({ id, name: `Name ${id}`, root: `/r/${id}`, orchestrators: [] }) as unknown as Workspace;
const text = (r: unknown) => (r as { content: { text: string }[] }).content[0]!.text;
const caps = (over: Partial<SupervisorCaps> = {}): SupervisorCaps => ({ ...SUPERVISOR_DEFAULT_SETTINGS.caps, ...over });
const restore = () => writeSupervisorSettings({ mode: 'on', phoneWrites: true, caps: SUPERVISOR_DEFAULT_SETTINGS.caps });
after(restore);

/** The write tools over fake Workspace agents that only record what they were told. */
function rig(ids: string[], over: Partial<SupervisorToolContext> = {}) {
  const sent: { id: string; requestId: string }[] = [];
  const turn = new TurnBudget();
  const ctx: SupervisorToolContext = {
    fleet: { state: { workspaces: ids.map(ws) } } as never,
    mode: () => 'on',
    agents: { get: (id) => ({ instruct: (_t, requestId) => void sent.push({ id, requestId }) }) },
    turn,
    caps: () => caps(),
    ...over,
  };
  const msg = async (id: string) => text(await supervisorTools(ctx).find((t) => t.name === 'message_workspace_agent')!.run({ id, text: 'do it' } as never));
  return { sent, turn, ctx, msg };
}

describe('instruction caps (limits.ts)', () => {
  it('the 6th instruction to one Workspace in an hour is refused, and says when the next is allowed', async () => {
    const { sent, turn, msg } = rig(['wHour'], { caps: () => caps({ unansweredPerWorkspace: 99 }) });
    for (let i = 0; i < 6; i++) {
      assert.match(await msg('wHour'), /"ok":true/);
      turn.reset();
    }
    const refused = await msg('wHour');
    assert.match(refused, /^cap reached: 6 instructions to Name wHour in the last hour \(limit 6\); next allowed at \d\d:\d\d\./);
    assert.equal(sent.length, 6);
    const audit = (await listActions(50)).find((a) => a.what === 'message_workspace_agent' && a.target === 'wHour' && a.outcome === 'refused');
    assert.ok(audit, 'the refusal is audited');
    // An hour later the window has moved on.
    assert.equal(checkInstruction('wHour', 'x', caps({ unansweredPerWorkspace: 99 }), new TurnBudget(), Date.now() + 61 * 60_000), null);
  });

  it('a 2nd unanswered instruction is refused until the reply comes back, and the state shows it', async () => {
    const { sent, turn, msg } = rig(['wUn']);
    assert.match(await msg('wUn'), /"ok":true/);
    assert.equal(readSupervisorState().unanswered.wUn, 1);
    turn.reset();
    assert.match(await msg('wUn'), /^cap reached: 1 instruction to Name wUn still unanswered/);
    markAnswered('wUn', sent[0]!.requestId);
    assert.equal(readSupervisorState().unanswered.wUn, undefined);
    turn.reset();
    assert.match(await msg('wUn'), /"ok":true/);
    assert.equal(sent.length, 2);
  });

  it('a lost reply stops counting after 30 minutes, and the refusal says when to retry', () => {
    const turn = new TurnBudget();
    recordInstruction('wLost', 'sup-lost', turn, 1_000);
    const why = checkInstruction('wLost', 'X', caps(), new TurnBudget(), 2_000)!;
    assert.match(why, /unanswered \(request sup-lost, sent \d\d:\d\d; at most 1 at a time\) and X is still working on it\. It counts as answered when its \[report\] reply arrives, when X is idle, or at \d\d:\d\d; retry then/);
    assert.equal(checkInstruction('wLost', 'X', caps(), new TurnBudget(), 1_000 + 30 * 60_000 - 1)?.startsWith('cap reached'), true);
    assert.equal(checkInstruction('wLost', 'X', caps(), new TurnBudget(), 1_000 + 30 * 60_000 + 1), null);
  });

  it('an idle target never blocks: its stale entry is dropped and the send goes out', async () => {
    const turn = new TurnBudget();
    const t0 = Date.now() - 60_000;
    recordInstruction('wIdle', 'sup-idle', turn, t0);
    // Working on it: still refused, with the reason.
    assert.match(checkInstruction('wIdle', 'X', caps(), new TurnBudget(), Date.now(), () => true)!, /still working on it/);
    // Idle, nothing owed: allowed, and the entry is gone from the state too.
    assert.equal(checkInstruction('wIdle', 'X', caps(), new TurnBudget(), Date.now(), () => false), null);
    assert.equal(readSupervisorState().unanswered.wIdle, undefined);
    // Through the tool, with an agent that says it is idle.
    const { msg, turn: t } = rig(['wIdle2'], { agents: { get: () => ({ instruct: () => {}, instructionPending: () => false }) } });
    assert.match(await msg('wIdle2'), /"ok":true/);
    t.reset();
    assert.match(await msg('wIdle2'), /"ok":true/);
  });

  it('after a restart with a pending message the sweep clears it, and so does the next send', () => {
    recordInstruction('wRestart', 'sup-r1', new TurnBudget(), Date.now() - 120_000);
    recordInstruction('wRestartB', 'sup-r2', new TurnBudget(), Date.now() - 120_000);
    // The fresh agents hold no watch for either request.
    const fresh = new Set<string>();
    assert.ok(sweepOpen((ws, rid) => fresh.has(`${ws}/${rid}`)) >= 2);
    assert.equal(readSupervisorState().unanswered.wRestartB, undefined);
    assert.equal(readSupervisorState().unanswered.wRestart, undefined);
    recordInstruction('wRestart2', 'sup-r3', new TurnBudget(), Date.now() - 120_000);
    assert.equal(checkInstruction('wRestart2', 'X', caps(), new TurnBudget(), Date.now(), (ws, rid) => fresh.has(`${ws}/${rid}`)), null);
  });

  it('a real WorkspaceAgent that was never told of the request is not pending (a restart loses its watches)', () => {
    const agent = new WorkspaceAgent('wReal', { state: { workspaces: [ws('wReal')] } } as never, () => {});
    assert.equal(agent.instructionPending('sup-gone'), false);
  });

  it('a reply with no text (the agent only used tool calls) clears the counter', async () => {
    const { sent, msg, turn } = rig(['wTool']);
    assert.match(await msg('wTool'), /"ok":true/);
    const sup = new SupervisorAgent(rig([]).ctx.fleet, () => {}, { get: () => ({ instruct: () => {} }) });
    // A stub harness, so the turn `replied` starts spawns no real SDK child.
    sup.makeBackend = (ev) => ({
      kind: 'acpx', supportsImages: false,
      start: () => queueMicrotask(() => ev.sessionReady('sess-limits')),
      pushUser: () => ev.turnEnded(null),
      pushSystem: () => ev.turnEnded(null),
      interrupt: async () => {},
      close: () => {},
    }) as never;
    try {
      sup.replied({ workspaceId: 'wTool', requestId: sent[0]!.requestId }, 'Name wTool replied: (no text reply) (request x)');
      assert.equal(readSupervisorState().unanswered.wTool, undefined);
    } finally {
      sup.stop(); // `replied` starts a turn, hence a real harness child
    }
    turn.reset();
    assert.match(await msg('wTool'), /"ok":true/);
  });

  it('a flood to an idle target still hits the hourly cap', async () => {
    const { turn, msg } = rig(['wFlood'], { agents: { get: () => ({ instruct: () => {}, instructionPending: () => false }) } });
    for (let i = 0; i < 6; i++) {
      assert.match(await msg('wFlood'), /"ok":true/);
      turn.reset();
    }
    assert.match(await msg('wFlood'), /in the last hour \(limit 6\); next allowed at/);
  });

  it('a reply report that cannot be built still yields a line, so the reply can end the instruction', () => {
    const boom = { get state(): never { throw new Error('boom'); } };
    assert.match(safeReplyReport(boom as never, { workspaceId: 'wBoom', requestId: 'sup-b', text: 'x', error: null }), /wBoom replied \(request sup-b\); its report could not be built: boom/);
  });

  it('at most 5 instructions in one turn (opening a Workspace counts too); a new turn starts over', async () => {
    const ids = ['wP1', 'wP2', 'wP3', 'wP4', 'wP5', 'wP6'];
    const { sent, turn, msg } = rig(ids);
    for (const id of ids.slice(0, 5)) assert.match(await msg(id), /"ok":true/);
    assert.match(await msg('wP6'), /^cap reached: 5 instructions in one turn/);
    assert.equal(sent.length, 5);
    turn.reset();
    assert.match(await msg('wP6'), /"ok":true/);
  });

  it('create_workspace is refused past the per-turn cap', async () => {
    const { turn, ctx } = rig(['wC']);
    turn.used = 5;
    const out = text(await supervisorTools(ctx).find((t) => t.name === 'create_workspace')!.run({ root: '/x' } as never));
    assert.match(out, /^cap reached: 5 instructions in one turn/);
  });

  it('read-only refuses the writes server-side', async () => {
    const { sent, ctx, msg } = rig(['wRo'], { mode: () => 'read-only' });
    assert.match(await msg('wRo'), /read-only/);
    assert.match(text(await supervisorTools(ctx).find((t) => t.name === 'create_workspace')!.run({ root: '/x' } as never)), /read-only/);
    assert.equal(sent.length, 0);
  });
});

/** A Supervisor whose model answers every turn (user or report) by instructing again; Workspace agents reply at once. */
function loopRig(wsId: string) {
  const fleet = { state: { workspaces: [ws(wsId)] } };
  const instructed: string[] = [];
  const results: string[] = [];
  const sup = new SupervisorAgent(fleet as never, () => {}, {
    get: (id) => ({
      instruct: (_t, requestId) => {
        instructed.push(requestId);
        setTimeout(() => sup.replied({ workspaceId: id, requestId }, `${id} replied: done (request ${requestId})`), 5);
      },
    }),
  });
  let model!: () => Promise<void>;
  sup.makeBackend = (events) => {
    model = async () => {
      results.push(text(await sup.callTool('message_workspace_agent', { id: wsId, text: 'again' })));
      events.turnEnded(null);
    };
    return { kind: 'acpx', supportsImages: false, start: () => queueMicrotask(() => events.sessionReady('loop-sess')), pushUser: () => void model(), pushSystem: () => void model(), interrupt: async () => {}, close() {} } as AgentBackend;
  };
  return { sup, instructed, results };
}
/** Start a turn without `send()`: it counts toward the daily total that supervisor.test.ts asserts on, in a data dir the test files share. */
const startTurn = (sup: SupervisorAgent, opts: { phone?: boolean } = {}) => {
  (sup as unknown as { phoneTurn: boolean }).phoneTurn = !!opts.phone;
  sup.report('[test] start');
};
const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('no echo loop', () => {
  it('instruct → instant reply → instruct again stops at the per-Workspace hourly cap', async () => {
    const { sup, instructed, results } = loopRig('wLoop');
    startTurn(sup);
    await settle(600);
    assert.equal(instructed.length, 6, 'the replies each started a turn, and the 7th instruction was refused');
    assert.match(results.at(-1)!, /^cap reached: 6 instructions to Name wLoop in the last hour/);
    assert.equal(readSupervisorState().unanswered.wLoop, undefined);
    sup.stop();
  });

  it('with one unanswered at a time and slow replies the 2nd instruction in a turn chain is refused', async () => {
    const fleet = { state: { workspaces: [ws('wSlow')] } };
    const sup = new SupervisorAgent(fleet as never, () => {}, { get: () => ({ instruct: () => {} }) });
    const results: string[] = [];
    sup.makeBackend = (events) => ({
      kind: 'acpx', supportsImages: false, start: () => queueMicrotask(() => events.sessionReady('slow-sess')),
      pushSystem: async () => {
        for (let i = 0; i < 2; i++) results.push(text(await sup.callTool('message_workspace_agent', { id: 'wSlow', text: 'go' })));
        events.turnEnded(null);
      },
      pushUser() {}, interrupt: async () => {}, close() {},
    }) as unknown as AgentBackend;
    startTurn(sup);
    await settle(100);
    assert.match(results[0]!, /"ok":true/);
    assert.match(results[1]!, /still unanswered/);
    sup.stop();
  });
});

describe('kill switch and the phone', () => {
  it('off refuses turns and tool calls; reports are dropped', async () => {
    const { sup, instructed } = loopRig('wOff');
    writeSupervisorSettings({ mode: 'off' });
    try {
      assert.throws(() => sup.send('hi'), /Supervisor is off/);
      assert.match(text(await sup.callTool('message_workspace_agent', { id: 'wOff', text: 'x' })), /off/);
      sup.report('x replied: y');
      await settle(50);
      assert.equal(instructed.length, 0);
    } finally {
      restore();
    }
  });

  it('a phone turn runs read-only while the phone setting is off; a Mac turn does not', async () => {
    const { sup, instructed, results } = loopRig('wPhone');
    writeSupervisorSettings({ phoneWrites: false });
    try {
      startTurn(sup, { phone: true });
      await settle(100);
      assert.equal(instructed.length, 0);
      assert.match(results[0]!, /read-only/);
      startTurn(sup);
      await settle(100);
      assert.equal(instructed.length > 0, true);
      assert.equal(readSupervisorSettings().phoneWrites, false);
    } finally {
      restore();
      sup.stop();
    }
  });

  it('with the phone setting on (default) a phone turn may write', async () => {
    const { sup, instructed } = loopRig('wPhoneOn');
    startTurn(sup, { phone: true });
    await settle(100);
    assert.ok(instructed.length > 0);
    sup.stop();
  });
});

describe('phoneWrites setting', () => {
  it('is validated, persisted, and what the phone reads as supervisorWrites', async () => {
    const { parseSupervisorSettings } = await import('./store.ts');
    const { phoneSettings } = await import('../phone-settings.ts');
    assert.equal(parseSupervisorSettings({ phoneWrites: 'no' }), null);
    assert.equal(phoneSettings(null).supervisorWrites, true);
    try {
      writeSupervisorSettings(parseSupervisorSettings({ phoneWrites: false })!);
      assert.equal(readSupervisorSettings().phoneWrites, false);
      assert.equal(phoneSettings(null).supervisorWrites, false);
    } finally {
      restore();
    }
  });
});
