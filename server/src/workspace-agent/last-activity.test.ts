import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Workspace } from '@shephrd/shared';
import { workspaceActivityAt } from './last-activity.ts';

const ws = (over: Record<string, unknown> = {}): Workspace =>
  ({ id: 'w1', orchestrators: [], closedSessions: [], agentSessions: [], workspaceAgent: { lastActivityAt: 0 }, ...over }) as unknown as Workspace;
const none = () => null;

test('no signal is 0', () => assert.equal(workspaceActivityAt(ws(), none), 0));

test('takes the newest of agent turns, the Workspace agent, Sessions and closed Sessions', () => {
  const w = ws({
    workspaceAgent: { lastActivityAt: 500 },
    orchestrators: [{ lastActivityAt: 100, agents: [{ lastActivityAt: 900 }] }],
    closedSessions: [{ closedAt: 800 }],
    agentSessions: [{ startedAt: 300, endedAt: 600, prs: [] }],
  });
  assert.equal(workspaceActivityAt(w, none), 900);
});

test('a merged PR counts, and a Session started or ended counts (cloud boxes too)', () => {
  const w = ws({ agentSessions: [{ startedAt: 10, endedAt: 20, cloud: true, prs: [{ url: 'u1' }] }] });
  assert.equal(workspaceActivityAt(w, (u) => (u === 'u1' ? 5000 : null)), 5000);
  assert.equal(workspaceActivityAt(w, none), 20);
});
