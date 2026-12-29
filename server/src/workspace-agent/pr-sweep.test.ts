import { after, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AttentionItem, AttentionPr, Orchestrator, SessionPr } from '@shephrd/shared';
import { db } from '../store/db.ts';
import { activeInfra, infraCardText, classifyRuns, type RunFact } from './actions-infra.ts';
import { fixPrompt } from './merge-gate.ts';
import { rerunDone } from './pr-ctas.ts';
import {
  PrSweep,
  closedCardText,
  decidePr,
  emptyMemory,
  getMemory,
  planTick,
  recentClosures,
  sweepLine,
  type Candidate,
  type PrSweepDeps,
  type SweepAction,
  type SweepContext,
  type SweepOwner,
} from './pr-sweep.ts';
import { Recovery, blockedSame, markBlocked, verdict, type RecoveryDeps, type RecoveryRow } from './recovery.ts';

/**
 * The PR-ready routine (pr-sweep.ts): the per-PR decision table (conflicts first, never a merge), the tick's caps and
 * batching, and whole passes over fake GitHub and Sessions.
 */

const NOW = Date.parse('2026-12-16T12:00:00Z');
const DAY = 86_400_000;
const WS = 'wSweepUnit';
let seq = 0;

const pr = (p: Partial<AttentionPr> = {}): AttentionPr => ({
  url: `https://github.com/o/sweep/pull/${++seq}`,
  number: seq,
  repo: 'o/sweep',
  title: 'Change',
  additions: 1,
  deletions: 1,
  author: 'me',
  state: 'open',
  checks: 'passing',
  reviewDecision: null,
  mergeable: true,
  mergeState: 'CLEAN',
  base: 'main',
  head: `feat/${seq}`,
  headSha: `${seq}`.padStart(40, 'a'),
  updatedAt: NOW - DAY,
  ...p,
});
const live: SweepOwner = { live: { id: `${WS}:t1`, name: 'Mirror reattach' }, closedId: null, busy: false };
const ctx = (c: Partial<SweepContext> = {}): SweepContext => ({ owned: true, owner: live, fixing: false, escalated: false, now: NOW, ...c });
const never = () => false;
const decide = (p: Partial<AttentionPr>, c: Partial<SweepContext> = {}, m = emptyMemory(), reran: (s: string | null | undefined) => boolean = never) =>
  decidePr(pr(p), ctx(c), m, reran);

const wipe = () => {
  db.prepare(`DELETE FROM pr_sweep WHERE workspace_id = ?`).run(WS);
  db.prepare(`DELETE FROM pr_sweep_closed WHERE workspace_id = ?`).run(WS);
  db.prepare(`DELETE FROM attention_recovery WHERE workspace_id = ?`).run(WS);
  db.prepare(`DELETE FROM actions_infra`).run();
  db.prepare(`DELETE FROM attention_blocked WHERE pr_url LIKE 'https://github.com/billing-org/%' OR pr_url LIKE 'https://github.com/o/sweep/%'`).run();
};
beforeEach(wipe);
after(wipe);

describe('decidePr: the routine decision table', () => {
  const rows: [string, Partial<AttentionPr>, Partial<SweepContext>, SweepAction['kind'], string?][] = [
    ['ready: nothing to do (Merge is the user’s)', {}, {}, 'none'],
    ['conflicts → the Session resolves them', { mergeable: false, mergeState: 'DIRTY' }, {}, 'fix', 'conflicts'],
    ['DIRTY with mergeable unknown is still conflicts', { mergeable: null, mergeState: 'DIRTY' }, {}, 'fix', 'conflicts'],
    ['conflicts beat failing checks', { mergeable: false, checks: 'failing' }, {}, 'fix', 'conflicts'],
    ['conflicts beat behind', { mergeable: false, mergeState: 'BEHIND' }, {}, 'fix', 'conflicts'],
    ['conflicts beat changes requested', { mergeable: false, reviewDecision: 'CHANGES_REQUESTED' }, {}, 'fix', 'conflicts'],
    ['conflicts even green and approved', { mergeable: false, checks: 'passing', reviewDecision: 'APPROVED' }, {}, 'fix', 'conflicts'],
    ['mergeable unknown: wait for GitHub', { mergeable: null, mergeState: 'UNKNOWN' }, {}, 'wait'],
    ['checks failing: re-run first', { checks: 'failing' }, {}, 'rerun'],
    ['behind, clean: update the branch on GitHub', { mergeState: 'BEHIND' }, {}, 'update-branch'],
    ['checks running: nothing', { checks: 'pending' }, {}, 'none'],
    ['changes requested: review triage handles it, not decidePr', { reviewDecision: 'CHANGES_REQUESTED', mergeState: 'BLOCKED' }, {}, 'none'],
    ['a human’s PR is never touched', { mergeable: false }, { owned: false }, 'none'],
    ['a fix under way: nothing again', { mergeable: false }, { fixing: true }, 'none'],
    ['a failed fix went on: not again by itself', { checks: 'failing' }, { escalated: true }, 'none'],
    ['merged', { state: 'merged' }, {}, 'none'],
    [
      'stale draft, Session closed → close',
      { state: 'draft', updatedAt: NOW - 20 * DAY },
      { owner: { live: null, closedId: 'c1', busy: false } },
      'close-stale',
      'draft, inactive 20d',
    ],
    ['stale draft, no Session at all → close', { state: 'draft', updatedAt: NOW - 20 * DAY }, { owner: null }, 'close-stale'],
    ['stale draft, Session live → kept', { state: 'draft', updatedAt: NOW - 20 * DAY }, {}, 'none'],
    ['fresh draft → kept', { state: 'draft', updatedAt: NOW - 3 * DAY }, { owner: null }, 'none'],
    ['old open PR is never closed by the routine', { updatedAt: NOW - 60 * DAY, checks: 'pending' }, { owner: null }, 'none'],
  ];
  for (const [name, p, c, kind, extra] of rows) {
    it(name, () => {
      const a = decide(p, c);
      assert.equal(a.kind, kind);
      if (extra && a.kind === 'fix') assert.equal(a.code, extra);
      if (extra && a.kind === 'close-stale') assert.equal(a.reason, extra);
    });
  }

  it('failing checks go to the Session once this head was re-run', () => {
    const a = decide({ checks: 'failing' }, {}, emptyMemory(), () => true);
    assert.deepEqual(a, { kind: 'fix', code: 'checks-failing' });
  });

  it('behind goes to the Session when GitHub refused to update this head', () => {
    const p = pr({ mergeState: 'BEHIND' });
    assert.deepEqual(decidePr(p, ctx(), { ...emptyMemory(), updateFailedHead: p.headSha! }, never), { kind: 'fix', code: 'behind' });
  });

  it('unknown mergeability asks for a fresh read on the second unknown read', () => {
    assert.deepEqual(decide({ mergeable: null }, {}, emptyMemory()), { kind: 'wait', refetch: false });
    assert.deepEqual(decide({ mergeable: null }, {}, { ...emptyMemory(), nullReads: 1 }), { kind: 'wait', refetch: true });
  });

  it('no merge path: no state, owner or memory ever yields a merge', () => {
    const kinds = new Set<string>();
    const states: AttentionPr['state'][] = ['open', 'draft', 'merged', 'closed'];
    const checks: AttentionPr['checks'][] = ['passing', 'failing', 'pending', null];
    const merges = [true, false, null];
    const mstates = ['CLEAN', 'DIRTY', 'BEHIND', 'BLOCKED', 'UNSTABLE', 'UNKNOWN', null];
    const reviews = [null, 'APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED'];
    for (const state of states)
      for (const c of checks)
        for (const m of merges)
          for (const ms of mstates)
            for (const r of reviews)
              for (const owner of [live, null])
                kinds.add(decide({ state, checks: c, mergeable: m, mergeState: ms, reviewDecision: r, updatedAt: NOW - 40 * DAY }, { owner }).kind);
    assert.deepEqual([...kinds].sort(), ['close-stale', 'fix', 'none', 'rerun', 'update-branch', 'wait']);
  });
});

describe('planTick: one message per Session, capped', () => {
  const cand = (owner: SweepOwner | null, action: Candidate['action'] = { kind: 'fix', code: 'conflicts' }): Candidate => {
    const p = pr();
    return { url: p.url, pr: p, row: {} as SessionPr, action, owner };
  };
  const other: SweepOwner = { live: { id: `${WS}:t2`, name: 'Other' }, closedId: null, busy: false };

  it('batches a Session’s PRs into one message', () => {
    const plan = planTick([cand(live), cand(live), cand(other)], 0, 3);
    assert.equal(plan.fixes.length, 2);
    assert.equal(plan.fixes.find((g) => g.owner === live)?.items.length, 2);
  });

  it('keeps under the Workspace’s fix cap, counting fixes already under way', () => {
    const plan = planTick([cand(live), cand(live), cand(other)], 2, 3);
    assert.equal(plan.fixes.flatMap((g) => g.items).length, 1);
    assert.equal(plan.deferred.length, 2);
  });

  it('reopens at most one closed Session a tick, and never sends to a busy one', () => {
    const c1: SweepOwner = { live: null, closedId: 'c1', busy: false };
    const c2: SweepOwner = { live: null, closedId: 'c2', busy: false };
    const plan = planTick([cand(c1), cand(c2), cand({ ...live, busy: true })], 0, 3);
    assert.deepEqual(
      plan.fixes.map((g) => [g.owner.closedId, g.reopen]),
      [['c1', true]],
    );
    assert.equal(plan.deferred.length, 2);
  });

  it('hands one Session-less PR to the Workspace agent a tick, and caps GitHub writes at five', () => {
    const plan = planTick([cand(null), cand(null), ...Array.from({ length: 7 }, () => cand(live, { kind: 'update-branch' }))], 0, 3);
    assert.equal(plan.gone.length, 1);
    assert.equal(plan.writes.length, 5);
    assert.equal(plan.deferred.length, 3);
  });
});

const BILLING_MSG = 'The job was not started because recent account payments have failed or your spending limit needs to be increased. Please check the "Billing & plans" section in your settings';
const billingRun: RunFact[] = [{ name: 'test', status: 'completed', conclusion: 'failure', annotations: [BILLING_MSG] }];
const ranRun: RunFact[] = [{ name: 'test', status: 'completed', conclusion: 'success', annotations: [] }];

describe('classifyRuns: Actions infra vs code failures', () => {
  it('billing annotation, startup_failure and runner annotations are infra', () => {
    assert.equal(classifyRuns(billingRun).infra?.kind, 'billing');
    assert.equal(classifyRuns([{ name: 'ci', status: 'completed', conclusion: 'startup_failure', annotations: [] }]).infra?.kind, 'billing');
    const r = classifyRuns([{ name: 'ci', status: 'completed', conclusion: 'failure', annotations: ['The job was not started because no hosted runners are available'] }]);
    assert.equal(r.infra?.kind, 'runner');
  });
  it('a test failure (even one that mentions billing) is not infra, and a run that ran counts as started', () => {
    const r = classifyRuns([{ name: 'test', status: 'completed', conclusion: 'failure', annotations: ['billing.test.ts: expected 3, got 4'] }]);
    assert.equal(r.infra, null);
    assert.equal(r.started, true);
    assert.deepEqual(classifyRuns(ranRun), { infra: null, started: true, codeFailing: false });
  });
});

describe('classifyRuns: wording, apps, mixed failures', () => {
  const run = (annotations: string[], conclusion: string | null = 'failure', app: string | null = 'github-actions'): RunFact => ({ name: 'x', status: 'completed', conclusion, annotations, app });
  it('known GitHub wording variants, case-insensitive, are infra', () => {
    for (const text of ['Job NOT STARTED BECAUSE your account is locked', 'The job was not started because no hosted runners are available', 'The job was not started because the hosted runner is currently unavailable', 'The job was not started: your Spending Limit needs to be increased'])
      assert.ok(classifyRuns([run([text])]).infra, text);
  });
  it('a real test failure that mentions billing words, with no "not started" context, stays code', () => {
    for (const text of ['expected spending limit to be 100', 'AssertionError: recent account payments have failed', 'No hosted runners are available (fixture)']) {
      const r = classifyRuns([run([text])]);
      assert.equal(r.infra, null, text);
      assert.equal(r.codeFailing, true, text);
    }
  });
  it('a Vercel annotation mentioning a spending limit is not Actions billing, and a passing Vercel run clears nothing', () => {
    assert.equal(classifyRuns([run(['Your spending limit was reached'], 'failure', 'vercel')]).infra, null);
    const ok = classifyRuns([run([], 'success', 'vercel')]);
    assert.equal(ok.started, false);
  });
  it('the billing annotation is quoted over the generic startup_failure line, whatever the order', () => {
    const startup = run([], 'startup_failure');
    const bill = run([BILLING_MSG]);
    assert.match(classifyRuns([startup, bill]).infra!.reason, /recent account payments/);
    assert.match(classifyRuns([bill, startup]).infra!.reason, /recent account payments/);
  });
  it('a billing failure next to a real code failure reports both', () => {
    const r = classifyRuns([run([BILLING_MSG]), run(['Error: expected 1 to equal 2'])]);
    assert.ok(r.infra);
    assert.equal(r.codeFailing, true);
  });
});

describe('PrSweep: whole passes', () => {
  function world(prs: AttentionPr[], owners: Record<string, SweepOwner | null> = {}) {
    const calls: string[] = [];
    const fixing = new Set<string>();
    const w = { prs, calls, fixing, updateFails: false, runs: {} as Record<string, RunFact[]> };
    const deps: PrSweepDeps = {
      prs: async () =>
        w.prs.map(
          (p) =>
            ({ url: p.url, number: p.number, state: p.state, session: { orchestratorId: live.live!.id, name: 'S', requestId: null } }) as unknown as SessionPr,
        ),
      read: async (url) => w.prs.find((p) => p.url === url) ?? null,
      owner: (_ws, row) => (row.url in owners ? owners[row.url]! : live),
      recovery: (url) => (fixing.has(url) ? ({ status: 'fixing' } as RecoveryRow) : null),
      activeFixes: () => fixing.size,
      fix: async (_ws, items, reopen) => {
        calls.push(`fix${reopen ? ' (reopen)' : ''}: ${items.map((i) => `#${i.pr.number} ${i.code}`).join(', ')}`);
        for (const i of items) fixing.add(i.pr.url);
        return items.map((i) => ({ prUrl: i.pr.url, code: i.code, status: 'fixing', sessionName: 'Mirror reattach' }) as RecoveryRow);
      },
      github: {
        updateBranch: async (ref) => {
          if (w.updateFails) throw new Error('merge conflict between base and head');
          calls.push(`update #${ref.number}`);
        },
        rerunFailed: async (ref) => (calls.push(`rerun #${ref.number}`), 1),
        checkRunFacts: async (ref) => w.runs[`${ref.owner}/${ref.name}#${ref.number}`] ?? [],
        close: async (ref, comment) => void calls.push(`close #${ref.number}: ${comment}`),
      },
      toSession: async (id) => void calls.push(`tell ${id}`),
      record: (_ws, _u, text) => void calls.push(`record: ${text}`),
      changed: () => {},
      now: () => NOW,
    };
    assert.ok(
      !Object.keys(deps).some((k) => /merge/i.test(k)) && !Object.keys(deps.github).some((k) => /merge/i.test(k)),
      'the routine is given no way to merge',
    );
    return Object.assign(w, { sweep: new PrSweep(deps) });
  }

  it('one pass: conflicts and failing checks of one Session in one message, flaky checks re-run, a stale branch updated', async () => {
    const conflicts = pr({ mergeable: false, mergeState: 'DIRTY' });
    const failing = pr({ checks: 'failing' });
    const failingReran = pr({ checks: 'failing' });
    const behind = pr({ mergeState: 'BEHIND' });
    const ready = pr();
    // This head's failed checks were already re-run once.
    db.prepare(`INSERT OR REPLACE INTO pr_cta_marks (pr_url, kind, value, at) VALUES (?, 'rerun', ?, ?)`).run(
      failingReran.url.toLowerCase(),
      failingReran.headSha!,
      NOW,
    );
    const w = world([conflicts, failing, failingReran, behind, ready]);
    const out = await w.sweep.run(WS);
    assert.deepEqual(
      w.calls.filter((c) => c.startsWith('fix')),
      [`fix: #${conflicts.number} conflicts, #${failingReran.number} checks-failing`],
    );
    assert.ok(w.calls.includes(`rerun #${failing.number}`));
    assert.ok(w.calls.includes(`update #${behind.number}`));
    assert.ok(w.calls.includes(`tell ${live.live!.id}`), 'the live owner is told to pull after the update');
    assert.ok(rerunDone(failing.url, failing.headSha));
    assert.match(out.message ?? '', /don't merge_pr these/);
    assert.ok(!w.calls.some((c) => c.includes(`#${ready.number}`)), 'a ready PR is left for the user’s Merge');
  });

  it('billing failure: no re-run, no dispatch, one card for two PRs of one owner, cleared once checks start', async () => {
    const a = pr({ checks: 'failing', url: 'https://github.com/billing-org/one/pull/5', number: 5, repo: 'billing-org/one' });
    const b = pr({ checks: 'failing', url: 'https://github.com/billing-org/two/pull/7', number: 7, repo: 'billing-org/two' });
    const w = world([a, b]);
    w.runs['billing-org/one#5'] = billingRun;
    w.runs['billing-org/two#7'] = billingRun;
    const out = await w.sweep.run(WS);
    assert.deepEqual(w.calls.filter((c) => /^(rerun|fix)/.test(c)), []);
    assert.equal(rerunDone(a.url, a.headSha), false);
    const cards = activeInfra();
    assert.equal(cards.length, 1);
    assert.equal(cards[0]!.owner, 'billing-org');
    assert.equal(cards[0]!.prs.length, 2);
    const text = infraCardText(cards[0]!);
    assert.match(text.summary, /https:\/\/github\.com\/organizations\/billing-org\/settings\/billing/);
    assert.match(out.message ?? '', /can't start jobs for billing-org/);
    // Still failing next tick: nothing sent, still one card, no repeated message.
    const again = await w.sweep.run(WS);
    assert.deepEqual(w.calls.filter((c) => /^(rerun|fix)/.test(c)), []);
    assert.equal(activeInfra().length, 1);
    assert.equal(again.message, null);
    // Billing fixed: a run starts on a PR of that owner (checks pending or passing) and the card clears.
    w.prs = [{ ...a, checks: 'pending' }, b];
    w.runs['billing-org/one#5'] = [{ name: 'test', status: 'in_progress', conclusion: null, annotations: [] }];
    w.runs['billing-org/two#7'] = ranRun;
    await w.sweep.run(WS);
    assert.equal(activeInfra().length, 0);
  });

  it('mixed: a billing failure and a real failure on one PR raise the card and still take the code path', async () => {
    const mixed = pr({ checks: 'failing', url: 'https://github.com/billing-org/one/pull/9', number: 9, repo: 'billing-org/one' });
    db.prepare(`INSERT OR REPLACE INTO pr_cta_marks (pr_url, kind, value, at) VALUES (?, 'rerun', ?, ?)`).run(mixed.url.toLowerCase(), mixed.headSha!, NOW);
    const w = world([mixed]);
    w.runs['billing-org/one#9'] = [...billingRun, { name: 'unit', status: 'completed', conclusion: 'failure', annotations: ['Error: expected 1 to equal 2'] }];
    await w.sweep.run(WS);
    assert.equal(activeInfra().length, 1, 'the infra card is up');
    assert.deepEqual(w.calls.filter((c) => c.startsWith('fix')), [`fix: #9 checks-failing`], 'the real failure is still fixed');
  });

  it('a block recorded without a head blocks nothing', () => {
    markBlocked('https://github.com/o/sweep/pull/99', 'checks-failing', null, 'x', NOW);
    assert.equal(blockedSame('https://github.com/o/sweep/pull/99', 'checks-failing', null, NOW), false);
    assert.equal(blockedSame('https://github.com/o/sweep/pull/99', 'checks-failing', 'a'.repeat(40), NOW), false);
  });

  it('a normal test failure still re-runs, then dispatches', async () => {
    const failing = pr({ checks: 'failing' });
    const w = world([failing]);
    w.runs['o/sweep#' + failing.number] = [{ name: 'test', status: 'completed', conclusion: 'failure', annotations: ['Error: expected 1 to equal 2'] }];
    await w.sweep.run(WS);
    assert.ok(w.calls.includes(`rerun #${failing.number}`));
    assert.equal(activeInfra().length, 0);
    // Same head, re-run done: the Session is sent the failure.
    const w2 = world([failing]);
    w2.runs['o/sweep#' + failing.number] = w.runs['o/sweep#' + failing.number]!;
    await w2.sweep.run(WS);
    assert.deepEqual(w2.calls.filter((c) => c.startsWith('fix')), [`fix: #${failing.number} checks-failing`]);
  });

  it('a Session that reported blocked on a failure is not sent the same recovery again', async () => {
    const failing = pr({ checks: 'failing' });
    db.prepare(`INSERT OR REPLACE INTO pr_cta_marks (pr_url, kind, value, at) VALUES (?, 'rerun', ?, ?)`).run(failing.url.toLowerCase(), failing.headSha!, NOW);
    markBlocked(failing.url, 'checks-failing', failing.headSha!, 'needs a secret', NOW);
    const w = world([failing]);
    await w.sweep.run(WS);
    assert.deepEqual(w.calls.filter((c) => c.startsWith('fix')), []);
    // A new head is a new question.
    w.prs = [{ ...failing, headSha: 'f'.repeat(40) }];
    db.prepare(`INSERT OR REPLACE INTO pr_cta_marks (pr_url, kind, value, at) VALUES (?, 'rerun', ?, ?)`).run(failing.url.toLowerCase(), 'f'.repeat(40), NOW);
    await w.sweep.run(WS);
    assert.equal(w.calls.filter((c) => c.startsWith('fix')).length, 1);
  });

  it('a second pass over the same state sends nothing again', async () => {
    const conflicts = pr({ mergeable: false });
    const w = world([conflicts]);
    await w.sweep.run(WS);
    const before = w.calls.length;
    const out = await w.sweep.run(WS);
    assert.equal(w.calls.length, before);
    assert.equal(out.message, null);
    assert.match(out.summary, /nothing to do/);
  });

  it('a conflict is only fixed when GitHub says MERGEABLE, not when the Session says so', () => {
    assert.equal(verdict({ code: 'conflicts' }, pr({ mergeable: false })), 'bad');
    assert.equal(verdict({ code: 'conflicts' }, pr({ mergeable: null, mergeState: 'UNKNOWN' })), 'pending');
    assert.equal(verdict({ code: 'conflicts' }, pr({ mergeable: true })), 'ok');
    assert.match(fixPrompt('conflicts', pr()), /product or scope choice.*report blocked with 2–4 choices/);
  });

  it('Update branch refused by GitHub: the Session updates it on the next pass', async () => {
    const behind = pr({ mergeState: 'BEHIND' });
    const w = world([behind]);
    w.updateFails = true;
    const first = await w.sweep.run(WS);
    assert.match(first.message ?? '', /couldn't update/);
    assert.equal(getMemory(behind.url).updateFailedHead, behind.headSha);
    await w.sweep.run(WS);
    assert.ok(w.calls.includes(`fix: #${behind.number} behind`));
  });

  it('closes a stale draft whose Session is closed, says so, and keeps it on a card', async () => {
    const stale = pr({ state: 'draft', updatedAt: NOW - 21 * DAY, title: 'Old idea' });
    const w = world([stale], { [stale.url]: { live: null, closedId: 'c9', busy: false } });
    const out = await w.sweep.run(WS);
    assert.match(w.calls.find((c) => c.startsWith('close')) ?? '', /draft, inactive 21d.*branch is kept/);
    assert.ok(w.calls.some((c) => c.startsWith('record: The PR-ready routine closed')));
    assert.match(out.message ?? '', /closed #\d+ \(draft, inactive 21d; branch kept\)/);
    const card = closedCardText(recentClosures(WS, NOW));
    assert.match(card?.title ?? '', /Closed a stale PR/);
    assert.match(card?.summary ?? '', /Old idea.*branches are kept/);
  });

  it('a PR with no Session: the Workspace agent is asked to start one, once a day', async () => {
    const orphan = pr({ mergeable: false });
    const w = world([orphan], { [orphan.url]: null });
    const out = await w.sweep.run(WS);
    assert.match(out.message ?? '', /no Session here to fix it: start one fix Session/);
    assert.ok(!w.calls.some((c) => c.startsWith('fix')), 'nothing is spawned by the tick');
    assert.equal((await w.sweep.run(WS)).message, null);
  });

  it('the row line says what is under way, then what was done', () => {
    const row = {
      status: 'fixing',
      code: 'conflicts',
      sessionName: 'Mirror reattach',
      dispatchedAt: NOW - 12 * 60_000,
      startedAt: NOW,
      updatedAt: NOW,
      action: 'sweep',
    } as RecoveryRow;
    assert.equal(sweepLine(row, null, NOW)?.text, 'Fixing: Mirror reattach asked 12m ago');
    assert.equal(
      sweepLine(null, { ...emptyMemory(), last: { text: 'Updated with main', at: NOW - 5 * 60_000, tone: 'info' } }, NOW)?.text,
      'Updated with main 5m ago',
    );
    assert.equal(sweepLine({ ...row, status: 'needs-you', reason: 'It tried twice.' }, null, NOW)?.tone, 'warning');
    assert.equal(sweepLine(null, { ...emptyMemory(), last: { text: 'old', at: NOW - 7 * 3600_000, tone: 'info' } }, NOW), null);
  });
});

describe('Recovery for the routine: batched, and failures go to the Workspace agent first', () => {
  const T = NOW;
  const o = {
    id: `${WS}:t1`,
    workspaceId: WS,
    name: 'Mirror reattach',
    leadPaneId: `${WS}:p1`,
    agents: [],
    spawned: [],
    needsYou: false,
    plan: null,
    level: 'project',
  } as unknown as Orchestrator;
  function rec() {
    const w = { sent: [] as string[], reports: [] as string[] };
    const deps: RecoveryDeps = {
      pr: async () => null,
      target: () => ({ live: o, closedId: null }),
      stillForeign: async () => false,
      send: async (_o, text) => void w.sent.push(text),
      reopen: async () => ({ tabId: 'x', name: 'x' }),
      report: (_ws, t) => void w.reports.push(t),
      changed: () => {},
      now: () => T,
    };
    return Object.assign(w, { r: new Recovery(deps) });
  }
  const item = (p: AttentionPr): AttentionItem => ({
    id: `pr:${p.url}`,
    workspaceId: WS,
    kind: 'pr',
    title: 'x',
    summary: '',
    at: 0,
    orchestratorId: o.id,
    paneId: null,
    requestId: null,
    pr: p,
    options: [],
    actions: [],
  });

  it('claims each PR and sends one message for all of them', async () => {
    const w = rec();
    const a = pr({ mergeable: false });
    const b = pr({ checks: 'failing' });
    const rows = [a, b].map(
      (p, i) =>
        w.r.begin({
          item: item(p),
          workspaceId: WS,
          pr: p,
          action: 'sweep',
          code: i ? 'checks-failing' : 'conflicts',
          message: 'm',
          detail: null,
          ownRepo: true,
          hold: true,
        }).row,
    );
    assert.equal(w.sent.length, 0, 'held: nothing sent yet');
    const out = await w.r.dispatchBatch(rows, new Map([a, b].map((p) => [p.url, p])), false);
    assert.equal(w.sent.length, 1);
    assert.match(w.sent[0]!, /found 2 of your PRs/);
    assert.ok(w.sent[0]!.includes(a.url) && w.sent[0]!.includes(b.url));
    assert.match(w.sent[0]!, /PR-ready routine \(it keeps every PR ready/);
    assert.ok(out.every((r) => r.dispatchedAt === T));
  });

  it('a routine fix that fails goes to the Workspace agent, not Needs you; a decision the Session raises does', async () => {
    const w = rec();
    const a = pr({ mergeable: false });
    const b = pr({ mergeable: false });
    for (const p of [a, b]) {
      const { row } = w.r.begin({
        item: item(p),
        workspaceId: WS,
        pr: p,
        action: 'sweep',
        code: 'conflicts',
        message: 'm',
        detail: null,
        ownRepo: true,
        hold: true,
      });
      await w.r.dispatchBatch([row], new Map([[p.url, p]]), false);
    }
    // a: the Session says only the user can decide, with a decision card.
    w.r.reported(o.id, {
      status: 'blocked',
      summary: `${a.url}: both sides change the retry policy`,
      needs: 'Pick which retry policy wins',
      askCard: 'ask:req_1',
    });
    assert.match(w.reports.at(-1)!, /went to the user as a Needs-you card/);
    // b: it just failed.
    w.r.reported(o.id, { status: 'blocked', summary: `${b.url}: could not resolve`, needs: null, askCard: null });
    assert.match(w.reports.at(-1)!, /found by the PR-ready routine, failed.*It is not on Needs you/);
  });
});
