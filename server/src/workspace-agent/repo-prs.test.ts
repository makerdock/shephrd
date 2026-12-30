import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { RepoPr, SessionPr } from '@shephrd/shared';
import { cachedRepoPr, checksOf, classifyCheck, countChecks, filterPrs, listPrs, otherPrs, parsePrFilter, peekRepoPrs, readRepoPrs, repoGroups, setRepoPrRunnerForTest, toRepoPr, workspaceRepoPrs } from './repo-prs.ts';
import { orchestratorTools, type OrchestratorToolContext } from './orchestrator-tools.ts';
import { setWorkspaceReposForTest } from './scope.ts';

/** `gh pr list` rows → the sidebar's "Other open PRs" and the `pr_list` tool, with `gh` faked (no network). */

const row = (number: number, p: Record<string, unknown> = {}) => ({
  number,
  title: `PR ${number}`,
  url: `https://github.com/o/r/pull/${number}`,
  author: { login: 'ann' },
  isDraft: false,
  state: 'OPEN',
  reviewDecision: '',
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  statusCheckRollup: [{ conclusion: 'SUCCESS', status: 'COMPLETED' }],
  additions: 4,
  deletions: 2,
  headRefName: `b${number}`,
  baseRefName: 'main',
  createdAt: '2026-12-01T10:00:00Z',
  updatedAt: `2026-12-0${number}T10:00:00Z`,
  ...p,
});
const rows = [
  row(1),
  row(2, { isDraft: true }),
  row(3, { author: { login: 'bob' }, mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }),
  row(4, { statusCheckRollup: [{ conclusion: 'FAILURE', status: 'COMPLETED' }] }),
  row(5, { statusCheckRollup: [{ status: 'IN_PROGRESS' }] }),
  row(6, { statusCheckRollup: [], reviewDecision: 'REVIEW_REQUIRED' }),
];
const calls: string[] = [];
const fake = (all = rows) => setRepoPrRunnerForTest(async (repo, state) => {
  calls.push(`${repo} ${state}`);
  return JSON.stringify(state === 'merged' ? [row(9, { state: 'MERGED' })] : all);
});
const ids = (l: { number: number }[]) => l.map((p) => p.number).sort((a, b) => a - b);

test('toRepoPr maps checks, mergeable, draft, review and ready', async () => {
  fake();
  const by = new Map((await readRepoPrs('o/r')).map((p) => [p.number, p]));
  assert.equal(by.get(1)?.ready, true);
  assert.equal(by.get(1)?.author, 'ann');
  assert.equal(by.get(2)?.state, 'draft');
  assert.deepEqual([by.get(3)?.mergeable, by.get(3)?.blocker], [false, 'conflicts']);
  assert.deepEqual([by.get(4)?.checks, by.get(4)?.blocker], ['failing', 'checks failing']);
  assert.equal(by.get(5)?.checks, 'pending');
  assert.deepEqual([by.get(6)?.checks, by.get(6)?.blocker], [null, 'needs review']);
  assert.equal(toRepoPr({ title: 'no number' }, 'o/r'), null);
});

test('reads are newest-update first and cached: one gh call for repeated reads', async () => {
  calls.length = 0;
  fake();
  const first = await readRepoPrs('o/r');
  await readRepoPrs('o/r');
  assert.deepEqual(first.map((p) => p.number), [6, 5, 4, 3, 2, 1]);
  assert.equal(calls.length, 1);
});

test('a failing gh serves the last good list, backs off, and reads again after the backoff', async (t) => {
  let n = 0;
  let fail = true;
  setRepoPrRunnerForTest(async () => {
    n++;
    if (fail) throw new Error('offline');
    return JSON.stringify(rows);
  });
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  assert.deepEqual(await readRepoPrs('o/r'), []);
  assert.deepEqual(peekRepoPrs('o/r'), [], 'a failed first read is empty, not pending');
  assert.deepEqual(await readRepoPrs('o/r'), []);
  assert.equal(n, 1, 'no second gh call inside the backoff');
  fail = false;
  t.mock.timers.tick(31_000);
  assert.equal((await readRepoPrs('o/r')).length, 6);
  fail = true;
  t.mock.timers.tick(61_000);
  assert.equal((await readRepoPrs('o/r')).length, 6, 'a failure keeps the last good list');
  assert.equal(n, 3);
  t.mock.timers.reset();
});

test('peek never waits: null before the first read, then the cached list; a stale one refreshes in the background', async () => {
  let n = 0;
  setRepoPrRunnerForTest(async () => {
    n++;
    return JSON.stringify(rows);
  });
  assert.equal(peekRepoPrs('o/r'), null);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(peekRepoPrs('o/r')?.length, 6);
  assert.equal(n, 1);
  assert.equal(cachedRepoPr('https://github.com/O/R/pull/3')?.number, 3);
});

test('repoGroups: open first, then recent merged/closed within 14 days; own and branch-owned PRs leave the repo rows', () => {
  const now = Date.parse('2026-12-15T00:00:00Z');
  const open = rows.map((r) => toRepoPr(r, 'o/r')!);
  const recent = [
    toRepoPr(row(30, { state: 'MERGED', mergedAt: '2026-12-14T00:00:00Z', closedAt: '2026-12-14T00:00:00Z' }), 'o/r')!,
    toRepoPr(row(31, { state: 'CLOSED', closedAt: '2026-11-01T00:00:00Z' }), 'o/r')!,
    toRepoPr(row(32, { state: 'CLOSED', closedAt: '2026-12-10T00:00:00Z', headRefName: 'feat/x' }), 'o/r')!,
    toRepoPr(row(1, { state: 'MERGED' }), 'o/r')!,
  ];
  const s = { orchestratorId: 't1', name: 'X', requestId: null };
  const g = repoGroups([{ url: 'https://github.com/o/r/pull/1', number: 1, repo: 'o/r' }], open, recent, new Map([['feat/x', s], ['b2', s], ['main', s]]), now);
  assert.deepEqual(g.repoPrs.map((p) => p.number), [3, 4, 5, 6, 30], 'own #1 out; #2 is a Session branch; #31 too old');
  assert.deepEqual(g.owned.map((p) => [p.number, p.session.orchestratorId]), [[2, 't1'], [32, 't1']]);
  assert.equal(g.repoPrs.at(-1)?.mergedAt, Date.parse('2026-12-14T00:00:00Z'));
});

test('repoGroups: a merged or closed Session PR is never also a repo row, and the repo rows keep every state intact', () => {
  const now = Date.parse('2026-12-15T00:00:00Z');
  const open = [toRepoPr(row(40), 'o/r')!, toRepoPr(row(41, { isDraft: true }), 'o/r')!];
  const recent = [
    toRepoPr(row(50, { state: 'MERGED', mergedAt: '2026-12-14T00:00:00Z', closedAt: '2026-12-14T00:00:00Z' }), 'o/r')!,
    toRepoPr(row(51, { state: 'CLOSED', closedAt: '2026-12-13T00:00:00Z' }), 'o/r')!,
    toRepoPr(row(52, { state: 'MERGED', mergedAt: '2026-12-12T00:00:00Z', closedAt: '2026-12-12T00:00:00Z' }), 'o/r')!,
  ];
  // #50 (merged) and #51 (closed) are Session PRs, as the list's Session half has them.
  const own = [50, 51].map((n) => ({ url: `https://github.com/o/r/pull/${n}`, number: n, repo: 'o/r' }));
  const g = repoGroups(own, open, recent, new Map(), now);
  assert.deepEqual(g.repoPrs.map((p) => [p.number, p.state]), [[40, 'open'], [41, 'draft'], [52, 'merged']]);
  assert.deepEqual(g.owned, []);
});

test('a renamed repo: rows carry the repo in their URL, so one PR read under both names is listed once', () => {
  const j = (n: number) => row(n, { url: `https://github.com/new/x/pull/${n}` });
  const open = [toRepoPr(j(7), 'old/x')!, toRepoPr(j(7), 'new/x')!, toRepoPr(j(9), 'old/x')!];
  assert.deepEqual(open.map((p) => p.repo), ['new/x', 'new/x', 'new/x']);
  const g = repoGroups([{ url: 'https://github.com/new/x/pull/9', number: 9, repo: 'new/x' }], open, []);
  assert.deepEqual(g.repoPrs.map((p) => `${p.repo}#${p.number}`), ['new/x#7']);
});

test('listPrs reads only the name gh resolved a renamed repo to', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'shephrd-repo-prs-renamed-'));
  setWorkspaceReposForTest(root, ['old/x', 'new/x']);
  calls.length = 0;
  fake();
  const out = await listPrs(root, {});
  assert.deepEqual(out.repos, ['new/x']);
  assert.ok(calls.every((c) => c.startsWith('new/x ')), calls.join(','));
  setRepoPrRunnerForTest();
});

test('grouping: a Session\'s own PRs never show in the repo list; drafts do, settled ones do not', async () => {
  fake([...rows, row(7, { state: 'MERGED' })]);
  const all = await readRepoPrs('o/r');
  const own = [
    { url: 'https://github.com/o/r/pull/1', number: 1, repo: 'o/r' },
    // same PR through a differently-cased URL and no number
    { url: 'HTTPS://github.com/O/R/pull/3', number: 3, repo: 'O/R' },
  ] as Pick<SessionPr, 'url' | 'number' | 'repo'>[];
  const others = otherPrs(own, all);
  assert.deepEqual(ids(others), [2, 4, 5, 6]);
  assert.ok(others.some((p) => p.state === 'draft'));
  const everyOwn = otherPrs(rows.map((r) => ({ url: r.url, number: r.number, repo: 'o/r' })), all);
  assert.deepEqual(everyOwn, []);
  assert.equal(otherPrs([], all, undefined, 2).length, 2, 'capped');
});

test('a renamed repo, read under both names, lists each PR once and knows the Sessions\' own by their old links', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'shephrd-repo-prs-renamed-'));
  setWorkspaceReposForTest(root, ['o/old', 'o/r']);
  fake(); // GitHub answers the old name too, with the new name's URLs.
  const all = await workspaceRepoPrs(root);
  assert.deepEqual(ids(all), [1, 2, 3, 4, 5, 6]);
  assert.ok(all.every((p) => p.repo === 'o/r'));
  assert.equal((await listPrs(root, {})).total, 6);
  const own = [{ url: 'https://github.com/o/old/pull/1', number: 1, repo: 'o/old' }];
  assert.deepEqual(ids(otherPrs(own, all, new Set(['o/old', 'o/r']))), [2, 3, 4, 5, 6]);
  // The same number in an unrelated repo is another PR.
  assert.equal(otherPrs([{ url: 'https://github.com/x/y/pull/1', number: 1, repo: 'x/y' }], all, new Set(['o/old', 'o/r'])).length, 6);
});

test('an unreadable gh answer is a failed read, not a throw', async () => {
  setRepoPrRunnerForTest(async () => 'not json');
  assert.deepEqual(await readRepoPrs('o/r'), []);
});

test('filterPrs: author, checks, mergeable, ready, draft, query, limit', async () => {
  fake();
  const all = await readRepoPrs('o/r');
  const unknown = [toRepoPr(row(7, { mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' }), 'o/r')!];
  assert.deepEqual([filterPrs(unknown, { mergeable: true }), filterPrs(unknown, { mergeable: false })], [[], []], 'not worked out yet is neither');
  assert.deepEqual(ids(filterPrs(all, { author: '@Bob' })), [3]);
  assert.deepEqual(ids(filterPrs(all, { checks: 'failing' })), [4]);
  assert.deepEqual(ids(filterPrs(all, { checks: 'none' })), [6]);
  assert.deepEqual(ids(filterPrs(all, { mergeable: false })), [3]);
  assert.deepEqual(ids(filterPrs(all, { ready: true })), [1]);
  assert.deepEqual(ids(filterPrs(all, { draft: true })), [2]);
  assert.deepEqual(ids(filterPrs(all, { query: '#5' })), [5]);
  assert.deepEqual(ids(filterPrs(all, { query: 'b4' })), [4]);
  assert.equal(filterPrs(all, { limit: 2 }).length, 2);
});

test('parsePrFilter validates query-string values', () => {
  assert.deepEqual(parsePrFilter({ state: 'all', checks: 'failing', mergeable: 'false', ready: 'true', limit: '5', author: 'ann' }), { state: 'all', checks: 'failing', mergeable: false, ready: true, limit: 5, author: 'ann', draft: undefined });
  assert.throws(() => parsePrFilter({ state: 'bogus' }), /state/);
  assert.throws(() => parsePrFilter({ checks: 'meh' }), /checks/);
  assert.throws(() => parsePrFilter({ draft: 'maybe' }), /draft/);
});

test('listPrs and the pr_list tool read the Workspace repo; an unknown repo has none', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'shephrd-repo-prs-'));
  setWorkspaceReposForTest(root, ['o/r']);
  fake();
  const out = await listPrs(root, { checks: 'failing' });
  assert.deepEqual([out.repos, out.total, ids(out.prs)], [['o/r'], 1, [4]]);
  assert.equal((await workspaceRepoPrs(root)).length, 6);
  const merged = await listPrs(root, { state: 'merged' });
  assert.deepEqual(ids(merged.prs), [9]);

  const ctx: OrchestratorToolContext = { workspaceId: 'w', fleet: {} as never, ws: () => ({ root }) as never, findSession: () => undefined, activity: () => null, report: () => {} };
  const tool = orchestratorTools(ctx).find((t) => t.name === 'pr_list')!;
  const res = JSON.parse(((await tool.run({ author: 'bob' })).content[0] as { text: string }).text);
  assert.deepEqual(ids(res.prs), [3]);
  assert.equal(res.prs[0].mergeable, false);

  const none = mkdtempSync(path.join(tmpdir(), 'shephrd-repo-prs-none-'));
  setWorkspaceReposForTest(none, []);
  assert.deepEqual(await listPrs(none, {}), { repos: [], total: 0, prs: [] });
  setRepoPrRunnerForTest();
});

test('check rollup: only SUCCESS, NEUTRAL and SKIPPED pass; STARTUP_FAILURE and every other conclusion never do', () => {
  const run = (conclusion: string) => ({ status: 'COMPLETED', conclusion });
  for (const c of ['SUCCESS', 'NEUTRAL', 'SKIPPED']) assert.equal(classifyCheck(run(c)), 'passing', c);
  for (const c of ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'STARTUP_FAILURE', 'ACTION_REQUIRED', 'STALE', 'SOMETHING_NEW'])
    assert.equal(classifyCheck(run(c)), 'failing', c);
  assert.equal(classifyCheck({ status: 'IN_PROGRESS', conclusion: '' }), 'pending');
  assert.equal(classifyCheck({ status: 'QUEUED' }), 'pending');
  assert.equal(classifyCheck({ status: 'COMPLETED' }), 'pending', 'completed without a conclusion is not green');
  // Commit statuses carry `state` only.
  assert.equal(classifyCheck({ state: 'SUCCESS' }), 'passing');
  for (const s of ['FAILURE', 'ERROR']) assert.equal(classifyCheck({ state: s }), 'failing', s);
  for (const s of ['PENDING', 'EXPECTED']) assert.equal(classifyCheck({ state: s }), 'pending', s);

  assert.equal(checksOf([run('STARTUP_FAILURE')]), 'failing');
  assert.equal(checksOf([run('STARTUP_FAILURE'), run('STARTUP_FAILURE')]), 'failing');
  assert.equal(checksOf([run('STARTUP_FAILURE'), run('SUCCESS')]), 'failing');
  assert.deepEqual(countChecks([run('STARTUP_FAILURE'), run('SUCCESS')]), { passing: 1, failing: 1, pending: 0 });
  assert.deepEqual(countChecks([run('SUCCESS'), { status: 'QUEUED' }, run('STALE')]), { passing: 1, failing: 1, pending: 1 });
  assert.equal(checksOf([run('SUCCESS'), run('SKIPPED')]), 'passing');
  assert.equal(checksOf([run('SUCCESS'), { status: 'QUEUED' }]), 'pending');
  assert.equal(checksOf([]), null);
});
