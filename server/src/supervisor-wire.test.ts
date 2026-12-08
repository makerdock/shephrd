import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SUPERVISOR_DEFAULT_SETTINGS, SUPERVISOR_ID, SUPERVISOR_PANE_ID } from '@shephrd/shared';
import type { ChatNotice, ShephrdEvent, SupervisorResponse } from '@shephrd/shared';

// The same JSON the Swift decode tests use (mac/Tests/ShephrdTests/SupervisorDecodingTests.swift).
const RESPONSE: SupervisorResponse = {
  agent: { workspaceId: SUPERVISOR_ID, harness: 'claude', sessionId: 's1', status: 'idle', approval: null, queued: 0, queue: [], error: null, lastActivityAt: 1 },
  paneId: SUPERVISOR_PANE_ID,
  content: { mode: 'transcript', sessionId: 's1', messages: [], page: { cursor: null, hasMore: false } },
  state: { turnsToday: 3, dayStartedAt: 1000, unanswered: { w1: 1 }, lastTurnAt: 2000 },
  settings: SUPERVISOR_DEFAULT_SETTINGS,
};

test('supervisor defaults and ids', () => {
  assert.equal(SUPERVISOR_ID, 'supervisor');
  assert.equal(SUPERVISOR_PANE_ID, 'agent:supervisor');
  assert.deepEqual(SUPERVISOR_DEFAULT_SETTINGS, {
    mode: 'on',
    caps: { perTurn: 5, perWorkspacePerHour: 6, unansweredPerWorkspace: 1, turnsPerDay: 60 },
    phoneWrites: true,
  });
});

test('SupervisorResponse and its event round-trip as JSON', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(RESPONSE)), RESPONSE);
  const ev: ShephrdEvent = { type: 'supervisor', agent: RESPONSE.agent, state: RESPONSE.state };
  assert.equal(JSON.parse(JSON.stringify(ev)).type, 'supervisor');
});

test('ChatNotice.kind accepts supervisor', () => {
  const n: ChatNotice = { kind: 'supervisor', summary: 's', body: 'b' };
  assert.equal(n.kind, 'supervisor');
});
