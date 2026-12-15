import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { RepoPr, SessionPr } from '@shephrd/shared';
import { filterPrs, listPrs, otherPrs, parsePrFilter, readRepoPrs, repoPrsSoon, setRepoPrRunnerForTest, toRepoPr, workspaceRepoPrs } from './repo-prs.ts';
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

test('a failing gh is an empty list and is read again next time', async () => {
  let n = 0;
  setRepoPrRunnerForTest(async () => {
    if (n++ === 0) throw new Error('offline');
    return JSON.stringify(rows);
  });
  assert.deepEqual(await readRepoPrs('o/r'), []);
  assert.equal((await readRepoPrs('o/r')).length, 6);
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

test('the sidebar does not wait for a slow gh: the last list, and the slow read is kept', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'shephrd-repo-prs-slow-'));
  setWorkspaceReposForTest(root, ['o/r']);
  let answer = (_: string) => {};
  setRepoPrRunnerForTest(() => new Promise((resolve) => { answer = resolve; }));
  assert.deepEqual(await repoPrsSoon(root, 5), []);
  answer(JSON.stringify(rows));
  assert.equal((await repoPrsSoon(root, 1_000)).length, 6);
  setRepoPrRunnerForTest(async () => 'not json');
  assert.deepEqual(await repoPrsSoon(root, 1_000), [], 'an unreadable answer is a failure, not a throw');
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
