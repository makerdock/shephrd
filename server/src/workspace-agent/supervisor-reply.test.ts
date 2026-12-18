import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { WorkspaceAgent } from './agent.ts';
import type { AgentBackend, BackendEvents } from './backend.ts';
import type { Fleet } from '../fleet.ts';
import { instructionSubject, supervisorReplyReport, type SupervisorReply } from '../supervisor/reply.ts';

const made: WorkspaceAgent[] = [];
afterEach(() => {
  for (const agent of made.splice(0)) clearTimeout((agent as unknown as { idleTimer: NodeJS.Timeout | null }).idleTimer ?? undefined);
});

function setup(id: string, kind: AgentBackend['kind'] = 'sdk') {
  const agent = new WorkspaceAgent(id, {} as Fleet, () => {});
  made.push(agent);
  const internal = agent as unknown as { backend: AgentBackend | null; scopedBackendEvents(): BackendEvents };
  internal.backend = { kind, supportsImages: false, pushUser: () => {}, pushSystem: () => {}, close: () => {} } as unknown as AgentBackend;
  const replies: SupervisorReply[] = [];
  agent.onSupervisorReply = (r) => replies.push(r);
  (agent as unknown as { finalText(): Promise<string | null> }).finalText = async () => 'the answer';
  return { agent, events: internal.scopedBackendEvents(), replies };
}
const tick = () => new Promise((r) => setTimeout(r, 5));
const fleet = { state: { workspaces: [{ id: 'w', name: 'Acme' }] } } as unknown as Fleet;

test('a clean turn is forwarded with its subject and no flag', async () => {
  const { agent, events, replies } = setup('sr-clean');
  agent.instruct('Fix the login bug\n\nlong brief…', 'r1');
  events.turnEnded(null);
  await tick();
  assert.equal(replies[0]!.subject, 'Fix the login bug');
  assert.equal(replies[0]!.flag, null);
  const body = supervisorReplyReport(fleet, { ...replies[0]!, workspaceId: 'w' });
  assert.match(body, /Acme replied: the answer \(request r1\)\nSubject: Fix the login bug$/);
});

test('an instruction batched with other inputs is flagged mixed', async () => {
  const { agent, events, replies } = setup('sr-batched');
  agent.send('user question');
  agent.instruct('Plan the migration', 'r2');
  agent.report('Session finished.');
  await tick();
  events.turnEnded(null);
  events.turnEnded(null);
  await tick();
  assert.equal(replies[0]!.flag?.kind, 'mixed');
  const body = supervisorReplyReport(fleet, { ...replies[0]!, workspaceId: 'w' });
  assert.match(body, /⚠ This reply may not answer request r2 \(its turn also handled other messages\); do not treat it as the answer, ask again\./);
});

test('eve: a queued report is its own turn, but a user message joining the instruction\'s turn mixes it', async () => {
  const a = setup('sr-eve-clean', 'eve');
  a.agent.instruct('S', 'r3');
  a.agent.report('R');
  a.events.turnEnded(null, { id: 'q1', reply: 'ok' });
  await tick();
  assert.equal(a.replies[0]?.flag, null);
  const b = setup('sr-eve-join', 'eve');
  b.agent.instruct('S', 'r4');
  b.agent.send('hey');
  await tick();
  b.events.inputJoined!('q2', true);
  b.events.turnEnded(null, { id: 'q1', reply: 'ok' });
  await tick();
  assert.equal(b.replies[0]?.flag?.kind, 'mixed');
});

test('an instruction with no recorded subject (made before subjects) is never flagged', async () => {
  const { agent, events, replies } = setup('sr-old');
  agent.send('user question');
  agent.report('x');
  // a reply for a request this agent holds no watch for, as after an upgrade
  (agent as unknown as { forwardReply(r: string, e: string | null): Promise<void> }).forwardReply('old-1', null);
  await tick();
  assert.equal(replies[0]!.subject, null);
  assert.equal(replies[0]!.flag, null);
  const body = supervisorReplyReport(fleet, { ...replies[0]!, workspaceId: 'w', text: 'hi' });
  assert.match(body, /Subject: unknown/);
  assert.ok(!body.includes('⚠'));
  void events;
});

test('a failed turn and an empty reply are flagged', async () => {
  const f = setup('sr-failed');
  f.agent.instruct('Do X', 'r5');
  f.events.turnEnded('boom');
  await tick();
  assert.equal(f.replies[0]!.flag?.kind, 'failed');
  assert.match(supervisorReplyReport(fleet, { ...f.replies[0]!, workspaceId: 'w' }), /⚠ .*request r5 \(its turn failed\)/);
  const e = setup('sr-empty');
  (e.agent as unknown as { finalText(): Promise<string | null> }).finalText = async () => null;
  e.agent.instruct('Do Y', 'r6');
  e.events.turnEnded(null);
  await tick();
  assert.equal(e.replies[0]!.flag?.kind, 'failed');
});

test('instructionSubject: explicit wins, else the first line, capped at 120', () => {
  assert.equal(instructionSubject('\n\n  Hello   world \nmore'), 'Hello world');
  assert.equal(instructionSubject('body', ' Given '), 'Given');
  assert.equal(instructionSubject('x'.repeat(300)).length, 120);
});

test('two instructions in one turn: the reply is about the other item, so both are flagged, not forwarded as the answer', async () => {
  const { agent, events, replies } = setup('sr-two');
  (agent as unknown as { finalText(): Promise<string | null> }).finalText = async () => 'Done: the billing migration is planned.';
  agent.instruct('Plan the auth rewrite', 'rA');
  agent.instruct('Plan the billing migration', 'rB');
  await tick();
  events.turnEnded(null);
  events.turnEnded(null);
  await tick();
  assert.deepEqual(replies.map((r) => [r.requestId, r.flag?.kind]), [['rA', 'mixed'], ['rB', 'mixed']]);
  const body = supervisorReplyReport(fleet, { ...replies[0]!, workspaceId: 'w' });
  assert.match(body, /Subject: Plan the auth rewrite\n⚠ This reply may not answer request rA/);
});
