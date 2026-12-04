import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The auto-close bugs from the "Gh and harness installation gate" Session: a tab closed under a live conversation, and
// one close writing three records. Pure rule + the db (temp data dir; sessions.ts opens it).
process.env.SHEPHRD_DATA_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-autoclose-'));
const { autoCloseReason } = await import('./outcomes.ts');
const { recordClosed, wasReopened } = await import('./archive.ts');
const { closeSession } = await import('./sessions.ts');
const { db } = await import('../store/db.ts');
const { typedByUser } = await import('../transcripts/notice.ts');

const T = Date.parse('2026-12-01T19:30:00Z');
const MIN = 60_000;
const pr = (n: number, mergedAt: number) => ({ url: `https://github.com/acme/app/pull/${n}`, number: n, state: 'merged' as const, base: 'main', mergedAt });
const quiet = { asking: false, userPromptAt: null, reportedDoneAt: null };

describe('auto-close leaves a conversation the user is in', () => {
  it('a user prompt after the last merge keeps the Session open; a newer merge or a done report closes it again', () => {
    const merged = [pr(230, T), pr(231, T + MIN)];
    assert.match(autoCloseReason('pr', null, merged, 'main', quiet) ?? '', /merged to main/);
    const talking = { ...quiet, userPromptAt: T + 7 * MIN };
    assert.equal(autoCloseReason('pr', null, merged, 'main', talking), null);
    assert.match(autoCloseReason('pr', null, [...merged, pr(232, T + 9 * MIN)], 'main', talking) ?? '', /#232/);
    assert.match(autoCloseReason('pr', null, merged, 'main', { ...talking, reportedDoneAt: T + 8 * MIN }) ?? '', /merged to main/);
    // A prompt before the merge is just the work that led to it.
    assert.ok(autoCloseReason('pr', null, merged, 'main', { ...quiet, userPromptAt: T - MIN }));
  });

  it('Shephrd’s own injected turns are not the user talking', () => {
    assert.equal(typedByUser('[shephrd] standup time'), false);
    assert.equal(typedByUser('[from the Workspace agent] fix the lint'), false);
    assert.equal(typedByUser('[report] "x" reports [done]: ok'), false);
    assert.equal(typedByUser('why did the gate fail?'), true);
  });

  it('a last reply that asks the user something keeps it open', () => {
    assert.equal(autoCloseReason('pr', null, [pr(230, T)], 'main', { ...quiet, asking: true }), null);
  });

  it('plan/ops/answer rules are unchanged by the pulse', () => {
    assert.equal(autoCloseReason('ops', null, [pr(230, T)], 'main', quiet), null);
  });
});

describe('a conversation resumed another way is a reopened one', () => {
  it('matches the closed record by agent session id, not only by the reopened tab', () => {
    recordClosed({ workspaceId: 'w1', name: 'Gate', orchestratorId: 'w1F0:tM', agentKind: 'claude', agentSessionId: 'sess-abc', cwd: '/x', branch: null, isWorktree: false, worktreeKept: false, kept: [], requestId: null, kind: null, prs: [], reason: 'x', auto: true } as never);
    assert.equal(wasReopened('w1F0:tQ'), false);
    assert.equal(wasReopened('w1F0:tQ', ['sess-abc']), true);
    assert.equal(wasReopened('w1F0:tM', ['sess-abc']), false, 'the closed tab itself is not "reopened"');
    assert.equal(wasReopened('w1F0:tQ', ['sess-other', null]), false);
  });
});

describe('one close, one record', () => {
  it('concurrent closes of one tab write a single closed_sessions row', async () => {
    const fleet = { state: { workspaces: [{ id: 'w1', root: '/nonexistent' }] }, snapshot: { panes: [] }, transcriptSessionOf: () => null, orchestrators: () => [] } as never;
    const o = { id: 'w1F0:tZ', workspaceId: 'w1', name: 'Dup', level: 'project', leadPaneId: 'p1', spawned: [], session: null, agents: [{ paneId: 'p1', cwd: '/nonexistent', kind: 'claude', status: 'idle', sessionId: 'sess-dup' }] } as never;
    await Promise.allSettled([1, 2, 3].map(() => closeSession(fleet, o, { reason: 'merged', auto: true })));
    const n = (db.prepare(`SELECT COUNT(*) AS n FROM closed_sessions WHERE json_extract(json, '$.orchestratorId') = ?`).get('w1F0:tZ') as { n: number }).n;
    assert.equal(n, 1);
  });
});
