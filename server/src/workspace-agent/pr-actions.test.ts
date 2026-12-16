import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { AttentionPr, PrActionResult, WorkspacePrs } from '@shephrd/shared';
import { PrActionError, PrActions, prActionsRouter, REFRESH_FLOOR_MS, type PrActionsDeps } from './pr-actions.ts';
import { PrReviewError, type PrTarget } from './pr-review.ts';
import { isReviewing, rerunDone } from './pr-ctas.ts';

const DAY = 86_400_000;
const SHA = 'a'.repeat(40);
let n = 100;

const pr = (p: Partial<AttentionPr> = {}): AttentionPr => ({
  url: 'https://github.com/o/r/pull/1',
  number: 1,
  repo: 'o/r',
  title: 'A change',
  additions: 1,
  deletions: 1,
  author: 'me',
  state: 'open',
  checks: 'passing',
  reviewDecision: null,
  mergeable: true,
  mergeState: 'CLEAN',
  base: 'main',
  head: 'feat/x',
  headSha: SHA,
  updatedAt: Date.now() - DAY,
  ...p,
});

/** A service over one PR with every effect recorded. Each call gets its own PR number, so the db marks don't leak. */
function setup(state: Partial<AttentionPr> = {}, over: Partial<PrActionsDeps> = {}) {
  const num = ++n;
  const url = `https://github.com/o/r/pull/${num}`;
  const calls: string[] = [];
  let current = pr({ ...state, url, number: num });
  const deps: PrActionsDeps = {
    target: async (ws, number) => {
      if (number !== String(num)) throw new PrReviewError(403, 'not this repo');
      return { workspaceId: ws, ref: { owner: 'o', name: 'r', number: num }, url };
    },
    read: async () => current,
    facts: () => ({ now: Date.now() }),
    merge: async (_ws, u, sha) => {
      calls.push(`merge ${u} ${sha}`);
      current = { ...current, state: 'merged' };
      return { message: 'Merged', pr: current };
    },
    fix: async (_ws, u, code) => {
      calls.push(`fix ${code}`);
      return { message: `asked`, pr: current, sentTo: 'tab-1' };
    },
    github: {
      close: async (_r, comment) => void calls.push(`close: ${comment}`),
      updateBranch: async (_r, sha) => (calls.push(`update ${sha}`), 'ok'),
      markReady: async () => void calls.push('ready'),
      rerunFailed: async (_r, sha) => (calls.push(`rerun ${sha}`), 2),
    },
    owner: async () => ({ orchestratorId: 'tab-1', name: 'S', requestId: null, live: true, closedId: null }),
    toSession: async (id, text) => void calls.push(`session ${id}: ${text}`),
    toWorkspaceAgent: (_ws, text) => void calls.push(`agent: ${text}`),
    changed: async () => current,
    record: (_ws, _u, text) => void calls.push(`record: ${text}`),
    refresh: async () => {
      calls.push('refresh');
      return { workspaceId: 'w', prs: [] };
    },
    ...over,
  };
  const svc = new PrActions(deps);
  const t: PrTarget = { workspaceId: 'w', ref: { owner: 'o', name: 'r', number: num }, url };
  return { svc, t, calls, url, num, deps };
}

const refused = async (p: Promise<unknown>, status: number, re: RegExp) => {
  await assert.rejects(p, (err: unknown) => err instanceof PrActionError && err.status === status && re.test(err.message));
};

describe('PrActions.run: every click re-checked against the PR now', () => {
  it('merges a ready PR, pinned to the head it showed', async () => {
    const { svc, t, calls } = setup();
    const out = await svc.run(t, { action: 'merge', expectedHeadSha: SHA });
    assert.equal(out.message, 'Merged');
    assert.deepEqual(calls, [`merge ${t.url} ${SHA}`]);
  });

  it('refuses Merge on a PR with conflicts, even green and approved', async () => {
    const { svc, t, calls } = setup({ mergeable: false, mergeState: 'DIRTY', reviewDecision: 'APPROVED' });
    await refused(svc.run(t, { action: 'merge' }), 409, /conflicts/);
    assert.deepEqual(calls, []);
  });

  it('refuses Merge on failing checks and on a moved head', async () => {
    const failing = setup({ checks: 'failing' });
    await refused(failing.svc.run(failing.t, { action: 'merge' }), 409, /checks failing/);
    const { svc, t, calls } = setup();
    await refused(svc.run(t, { action: 'merge', expectedHeadSha: 'b'.repeat(40) }), 409, /new commits/);
    assert.deepEqual(calls, []);
  });

  it('sends conflicts to the owning Session', async () => {
    const { svc, t, calls } = setup({ mergeable: false });
    const out: PrActionResult = await svc.run(t, { action: 'fix-conflicts' });
    assert.equal(out.sentTo, 'tab-1');
    assert.deepEqual(calls, ['fix conflicts']);
  });

  it('closes only an old draft, with the reason on the PR and in the ledger', async () => {
    const fresh = setup({ state: 'draft', updatedAt: Date.now() - 3 * DAY });
    await refused(fresh.svc.run(fresh.t, { action: 'close' }), 409, /quiet for 14 days/);
    assert.deepEqual(fresh.calls, []);
    const old = setup({ state: 'draft', updatedAt: Date.now() - 20 * DAY });
    const out = await old.svc.run(old.t, { action: 'close' });
    assert.match(out.message, /^Closed #\d+ \(draft, inactive 20d\)\. Its branch is kept\.$/);
    assert.match(old.calls[0]!, /^close: Closed from Shephrd: draft, inactive 20d\. The branch is kept/);
    assert.match(old.calls[1]!, /^record: Closed o\/r#\d+ "A change"/);
  });

  it('never closes a merged PR', async () => {
    const { svc, t } = setup({ state: 'merged', updatedAt: Date.now() - 90 * DAY });
    await refused(svc.run(t, { action: 'close' }), 409, /already merged/);
  });

  it('updates a branch that is behind and tells its live Session to pull', async () => {
    const { svc, t, calls } = setup({ mergeState: 'BEHIND' });
    await svc.run(t, { action: 'update-branch', expectedHeadSha: SHA });
    assert.equal(calls[0], `update ${SHA}`);
    assert.match(calls[1]!, /^session tab-1: .*git pull/);
  });

  it('refuses Update branch on conflicts: that is a fix, not an update', async () => {
    const { svc, t } = setup({ mergeable: false, mergeState: 'DIRTY' });
    await refused(svc.run(t, { action: 'update-branch' }), 409, /conflicts/);
  });

  it('re-runs failing checks once per head commit', async () => {
    const { svc, t, calls, url } = setup({ checks: 'failing' });
    const out = await svc.run(t, { action: 'rerun' });
    assert.match(out.message, /Re-running 2 failed check runs/);
    assert.equal(rerunDone(url, SHA), true);
    assert.deepEqual(calls, [`rerun ${SHA}`]);
  });

  it('marks a green draft ready', async () => {
    const { svc, t, calls } = setup({ state: 'draft', mergeState: 'DRAFT' });
    await svc.run(t, { action: 'mark-ready' });
    assert.deepEqual(calls, ['ready']);
  });

  it('asks the Workspace agent for one reviewer Session, never a merge', async () => {
    const { svc, t, calls, url } = setup({ reviewDecision: 'REVIEW_REQUIRED', mergeState: 'BLOCKED' });
    const out = await svc.run(t, { action: 'review' });
    assert.equal(out.sentTo, 'workspace-agent');
    assert.match(calls[0]!, /^agent: \[shephrd\] The user pressed Review/);
    assert.match(calls[0]!, /Do not merge this PR/);
    assert.equal(isReviewing(url), true);
  });

  it('rejects unknown actions, the app-only buttons and a bad sha', async () => {
    const { svc, t } = setup();
    await refused(svc.run(t, { action: 'explode' }), 400, /action must be/);
    await refused(svc.run(t, { action: 'open' }), 400, /app's own/);
    await refused(svc.run(t, { action: 'merge', expectedHeadSha: 'nope' }), 400, /40-character/);
  });

  it('refuses while a fix is under way', async () => {
    const { svc, t } = setup({ checks: 'failing' }, { facts: () => ({ now: Date.now(), fixing: true }) });
    await refused(svc.run(t, { action: 'fix-checks' }), 409, /under way/);
  });
});

describe('PrActions.setPrefs', () => {
  it('saves pins and hides and answers the buttons as they are now', async () => {
    const { svc, t } = setup({ checks: 'failing' });
    const out = await svc.setPrefs(t, { pinned: ['merge'], hidden: ['rerun'] });
    assert.deepEqual(out.prefs, { pinned: ['merge'], hidden: ['rerun'] });
    assert.deepEqual(
      out.ctas.map((c) => [c.id, !!c.disabled]),
      [
        ['fix-checks', false],
        ['open', false],
        ['merge', true],
        ['open-github', false],
      ],
    );
    await refused(svc.setPrefs(t, { pinned: ['nope'] }), 400, /unknown button/);
  });
});

describe('PrActions.refresh', () => {
  it('joins a running read and reuses one for 20 s', async () => {
    let now = 1_000_000;
    let release!: (v: WorkspacePrs) => void;
    let reads = 0;
    const { svc } = setup(
      {},
      {
        now: () => now,
        refresh: () => {
          reads += 1;
          return new Promise<WorkspacePrs>((r) => (release = r));
        },
      },
    );
    const a = svc.refresh('w');
    const b = svc.refresh('w');
    release({ workspaceId: 'w', prs: [] });
    assert.deepEqual([(await a).fresh, (await b).fresh], [true, true]);
    assert.equal(reads, 1);
    now += REFRESH_FLOOR_MS - 1;
    assert.equal((await svc.refresh('w')).fresh, false);
    now += 2;
    const c = svc.refresh('w');
    release({ workspaceId: 'w', prs: [] });
    assert.equal((await c).fresh, true);
    assert.equal(reads, 2);
  });
});

describe('prActionsRouter', () => {
  it('answers the routes with the service, 403 outside the repo, refresh before :number', async () => {
    const { svc, num, calls, deps } = setup({ mergeable: false });
    const app = express();
    app.use(express.json());
    app.use(prActionsRouter(svc, deps));
    const server = app.listen(0);
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/workspaces/w/pull-requests`;
      const post = (path: string, body: unknown, method = 'POST') =>
        fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const ok = await post(`/${num}/actions`, { action: 'fix-conflicts' });
      assert.equal(ok.status, 200);
      assert.equal(((await ok.json()) as PrActionResult).action, 'fix-conflicts');
      assert.equal((await post(`/${num}/actions`, { action: 'merge' })).status, 409);
      assert.equal((await post(`/999999/actions`, { action: 'merge' })).status, 403);
      assert.equal((await post(`/${num}/ctas`, { hidden: ['open'] }, 'PUT')).status, 200);
      assert.equal((await post('/refresh', {})).status, 200);
      assert.ok(calls.includes('refresh'));
    } finally {
      server.close();
    }
  });
});
