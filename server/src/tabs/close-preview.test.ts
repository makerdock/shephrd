import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AgentStatus, Orchestrator, ProjectPlan, SpawnedAgent } from '@shephrd/shared';
import { type UnsavedFacts, describeUnsaved, previewFacts, readSummary, withSummary } from './close-preview.ts';

/** A Project tab with one Lead agent; override what a test needs. */
function tab(over: { status?: AgentStatus; needsYou?: boolean; spawned?: Partial<SpawnedAgent>[]; plan?: Partial<ProjectPlan> | null } = {}): Orchestrator {
  const status = over.status ?? 'idle';
  return {
    id: 'wH:t7',
    workspaceId: 'wH',
    name: 'Share links',
    leadPaneId: 'wH:p1',
    agents: [{ paneId: 'wH:p1', tabId: 'wH:t7', workspaceId: 'wH', kind: 'claude', name: 'Share links', topic: '', status, cwd: '/tmp/wt', sessionId: null, hasTranscript: true, lastActivityAt: 0, handle: 'claude' }],
    status,
    lastActivityAt: 0,
    spawnCount: { planners: { total: 0, working: 0, blocked: 0, inProcess: 0 }, tasks: { total: 0, working: 0, blocked: 0 } },
    spawned: (over.spawned ?? []).map((w, i) => ({ paneId: `wH:w${i}`, workspaceId: 'wW', kind: 'claude', role: 'task', status: 'working', topic: '', ...w })),
    needsYou: over.needsYou ?? false,
    level: 'project',
    plan: over.plan ? ({ orchestratorId: 'wH:t7', workspaceId: 'wH', title: 'Share links', status: 'running', branch: null, prd: null, prdUrl: null, waves: [], pullRequests: [], finalPr: null, startedAt: null, updatedAt: 0, ...over.plan } as ProjectPlan) : null,
  } as Orchestrator;
}

const clean: UnsavedFacts = { readable: true, uncommitted: 0, unpushed: 0, noUpstream: false };

describe('previewFacts', () => {
  it('an idle tab with a clean worktree needs no confirmation', () => {
    const p = previewFacts({ o: tab(), branch: 'feat/share-links', git: clean, running: null });
    assert.equal(p.active, false);
    assert.equal(p.lossy, false);
    assert.deepEqual(p.reasons, []);
    assert.equal(p.facts.branch, 'feat/share-links');
    assert.equal(p.summaryStatus, 'skipped');
  });

  it('a Project tab in the primary checkout has no git facts and is idle', () => {
    const p = previewFacts({ o: tab(), branch: 'main', git: null, running: null });
    assert.equal(p.active, false);
    assert.equal(p.facts.gitRead, false);
    assert.equal(p.facts.uncommitted, 0);
  });

  it('a fresh branch with nothing of its own and no upstream is safe', () => {
    const p = previewFacts({ o: tab(), branch: 'feat/x', git: { readable: true, uncommitted: 0, unpushed: 0, noUpstream: true }, running: null });
    assert.equal(p.active, false);
    assert.equal(p.lossy, false);
  });

  it('a working agent needs confirmation but loses nothing', () => {
    const p = previewFacts({ o: tab({ status: 'working' }), branch: 'feat/x', git: clean, running: null });
    assert.equal(p.active, true);
    assert.equal(p.lossy, false);
    assert.equal(p.facts.working, true);
    assert.deepEqual(p.reasons, ['working right now']);
  });

  it('a dirty worktree is active and lossy, with the real counts', () => {
    const p = previewFacts({ o: tab(), branch: 'feat/x', git: { readable: true, uncommitted: 3, unpushed: 2, noUpstream: true }, running: null });
    assert.equal(p.active, true);
    assert.equal(p.lossy, true);
    assert.equal(p.facts.uncommitted, 3);
    assert.equal(p.facts.unpushed, 2);
    assert.deepEqual(p.reasons, ['3 uncommitted files', '2 unpushed commits (branch not pushed)']);
  });

  it('an unreadable worktree counts as lossy', () => {
    const p = previewFacts({ o: tab(), branch: null, git: { readable: false, uncommitted: 0, unpushed: 0, noUpstream: false }, running: null });
    assert.equal(p.lossy, true);
    assert.equal(p.facts.gitRead, false);
    assert.deepEqual(p.reasons, ['not a readable git checkout']);
  });

  it('live Workers, a plan in progress and a question make it active', () => {
    const o = tab({
      needsYou: true,
      spawned: [{ status: 'working' }, { status: 'blocked' }, { status: 'done' }],
      plan: { status: 'running', waves: [{ n: 1, status: 'running', summary: null, note: null, todos: [{ status: 'merged' }, { status: 'running' }] }] as unknown as ProjectPlan['waves'] },
    });
    const p = previewFacts({ o, branch: null, git: null, running: '2 Workers are still running' });
    assert.equal(p.active, true);
    assert.equal(p.facts.workers, 2, 'only working or blocked Workers are live');
    assert.equal(p.facts.waiting, true);
    assert.equal(p.facts.plan, 'Share links: running, 1/2 merged');
    assert.deepEqual(p.reasons, ['waiting on your answer', '2 Workers are still running']);
  });

  it('counts live Workers itself when stillRunning gave another reason', () => {
    const p = previewFacts({ o: tab({ spawned: [{ status: 'working' }] }), branch: null, git: null, running: null });
    assert.deepEqual(p.reasons, ['1 live Worker']);
  });
});

describe('withSummary', () => {
  const active = () => previewFacts({ o: tab({ status: 'working' }), branch: 'feat/x', git: { readable: true, uncommitted: 1, unpushed: 0, noUpstream: false }, running: null });

  it('adds the model summary to an active preview', async () => {
    const p = await withSummary(active(), async () => '- Adding the share sheet\n- Tests not written yet\n', 1000);
    assert.equal(p.summaryStatus, 'ready');
    assert.equal(p.summary, 'Adding the share sheet\nTests not written yet');
  });

  it('never asks the model for an idle tab', async () => {
    let asked = false;
    const idle = previewFacts({ o: tab(), branch: null, git: clean, running: null });
    const p = await withSummary(idle, async () => ((asked = true), 'x'), 1000);
    assert.equal(asked, false);
    assert.equal(p.summaryStatus, 'skipped');
    assert.equal(p.summary, null);
  });

  it('falls back to facts only when the model fails', async () => {
    const base = active();
    const p = await withSummary(base, () => Promise.reject(new Error('not logged in')), 1000);
    assert.equal(p.summaryStatus, 'failed');
    assert.equal(p.summary, null);
    assert.deepEqual(p.facts, base.facts);
    assert.equal(p.active, true);
    assert.equal(p.lossy, true);
  });

  it('falls back to facts only when the model replies with nothing', async () => {
    const p = await withSummary(active(), async () => '  \n', 1000);
    assert.equal(p.summaryStatus, 'failed');
    assert.equal(p.summary, null);
  });

  it('gives up on a slow model within the budget', async () => {
    const started = Date.now();
    const p = await withSummary(active(), () => new Promise((resolve) => setTimeout(() => resolve('late'), 500)), 30);
    assert.equal(p.summaryStatus, 'timeout');
    assert.equal(p.summary, null);
    assert.ok(Date.now() - started < 400, 'returned before the model finished');
  });

  it('never takes facts from the model', async () => {
    const base = active();
    const p = await withSummary(base, async () => 'There are 40 uncommitted files on branch main.', 1000);
    assert.deepEqual(p.facts, base.facts);
  });
});

describe('readSummary and describeUnsaved', () => {
  it('keeps at most 4 plain lines', () => {
    assert.equal(readSummary('```\n1. one\n2. **two**\n\n* three\n• four\n- five\n```'), 'one\ntwo\nthree\nfour');
    assert.equal(readSummary(''), null);
  });

  it('splits a one-paragraph reply into one sentence per line', () => {
    assert.equal(readSummary('It added the route. Tests are missing. Closing drops two edits.'), 'It added the route.\nTests are missing.\nClosing drops two edits.');
  });

  it('describes unsaved work like closeSession does', () => {
    assert.deepEqual(describeUnsaved(clean), []);
    assert.deepEqual(describeUnsaved({ readable: true, uncommitted: 1, unpushed: 1, noUpstream: false }), ['1 uncommitted file', '1 unpushed commit']);
  });
});
