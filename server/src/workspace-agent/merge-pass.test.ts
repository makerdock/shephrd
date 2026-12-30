import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { RequestRecord } from '@shephrd/shared';

/**
 * `merge_pr` past failing checks (merge-approvals.ts): the waykit #14 case. Every job failed because Actions could not
 * start (billing), and the user approved the merge on a card. It merges only while ALL of these hold; each test breaks
 * exactly one: an approval of this PR, at this head commit, only start-up failures among the failing checks, no missing
 * review, no conflicts. Fake `gh` on PATH, as cleared-flow.test.ts.
 */

const bin = mkdtempSync(path.join(tmpdir(), 'shephrd-fake-gh-pass-'));
const stateFile = path.join(bin, 'state.json');
const logFile = path.join(bin, 'log.txt');
writeFileSync(logFile, '');
writeFileSync(
  path.join(bin, 'gh'),
  `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const [cmd, sub, url] = args;
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
if (cmd === 'pr' && sub === 'view' && state.prs[url]) process.stdout.write(JSON.stringify(state.prs[url]));
else if (cmd === 'pr' && sub === 'comment' && state.failComment) { process.stderr.write('comment failed'); process.exit(1); }
else if (cmd === 'pr' && (sub === 'merge' || sub === 'comment') && state.prs[url]) {
  fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
  if (sub === 'merge') { state.prs[url].state = 'MERGED'; fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(state)); }
  process.stdout.write('ok');
} else { process.stderr.write('not found'); process.exit(1); }
`,
);
chmodSync(path.join(bin, 'gh'), 0o755);
process.env.PATH = `${bin}:${process.env.PATH}`;

const { mergePr } = await import('./attention.ts');
const { checkRuns } = await import('./actions-infra.ts');
const { headShaOf, noteCardHead, recordApprovalFromDecision, approvalFor, APPROVAL_TTL_MS } = await import('./merge-approvals.ts');

const root = mkdtempSync(path.join(tmpdir(), 'shephrd-ws-pass-'));
execFileSync('git', ['init', '-q', root]);
execFileSync('git', ['-C', root, 'remote', 'add', 'origin', 'https://github.com/o/c.git']);

const BILLING = 'The job was not started because recent account payments have failed or your spending limit needs to be increased.';
const infraRun = (name: string) => ({ name, status: 'completed', conclusion: 'failure', annotations: [BILLING], app: 'github-actions', steps: 0 });
let n = 200;
/** A PR whose three jobs all failed at start-up, head `sha`. `patch` changes the gh view; `runs` replaces the check runs. */
function setup(sha: string, patch: Record<string, unknown> = {}, runs: unknown[] = [infraRun('lint'), infraRun('test'), infraRun('build')], failing = runs.length) {
  const num = ++n;
  const url = `https://github.com/o/c/pull/${num}`;
  const roll = Array.from({ length: failing }, () => ({ conclusion: 'FAILURE', status: 'COMPLETED' }));
  const state = existsState();
  state.prs[url] = { number: num, title: `PR ${num}`, additions: 1, deletions: 1, author: { login: 'a' }, state: 'OPEN', isDraft: false, reviewDecision: null, mergeable: 'MERGEABLE', mergeStateStatus: 'UNSTABLE', statusCheckRollup: roll, baseRefName: 'main', headRefName: `b${num}`, headRefOid: sha, updatedAt: '2026-12-30T10:00:00Z', body: '', ...patch };
  writeFileSync(stateFile, JSON.stringify(state));
  checkRuns.fn = async (ref, s) => (ref.number === num && s === (readState().prs[url] as { headRefOid: string }).headRefOid ? (runs as never) : []);
  return { url, num };
}
function existsState() {
  try {
    return readState();
  } catch {
    return { prs: {} as Record<string, Record<string, unknown>> };
  }
}
const readState = () => JSON.parse(readFileSync(stateFile, 'utf8')) as { prs: Record<string, Record<string, unknown>> };

/** The user picks a choice on a card that names this PR. The card showed head `seenSha`; the PR cache holds `cacheSha`. */
function pick(url: string, seenSha: string, label: string, opts: { cacheSha?: string; now?: number } = {}) {
  headShaOf.fn = () => opts.cacheSha ?? seenSha;
  const id = `req_${Math.random().toString(36).slice(2)}`;
  noteCardHead(`ask:${id}`, url, seenSha);
  const r = {
    id,
    workspaceId: 'wPass',
    chat: { kind: 'decision', question: 'Merge?', choices: [{ key: 'merge', label }, { key: 'wait', label: 'Not yet' }], refs: [{ kind: 'pr', label: '#14', url }], chosen: 'merge' },
  } as unknown as RequestRecord;
  return recordApprovalFromDecision(r, opts.now);
}
function approve(url: string, seenSha: string, label = 'Apply migration 0022 and merge PR #14 for me', opts: { cacheSha?: string; now?: number } = {}): void {
  assert.ok(pick(url, seenSha, label, opts), 'the pick is recorded as an approval');
}
const log = () => readFileSync(logFile, 'utf8');

test('allowed: approved at this head, every failing check is an Actions start-up failure → merges, records who/what/why', async () => {
  const { url } = setup('aaa1111');
  approve(url, 'aaa1111');
  const out = await mergePr(url, root);
  assert.equal(out.merged, true, out.reason);
  const calls = log();
  assert.match(calls, /"--match-head-commit","aaa1111"/, 'the merge is pinned to the approved head');
  assert.match(calls, /"pr","merge".*"--body".*Approved by the user on card ask:req_/s, 'squash body carries the record');
  assert.match(calls, /"pr","comment".*lint \(.*not started because recent account payments have failed/s, 'PR comment names the checks and why');
  assert.ok(approvalFor(url, 'aaa1111'));
});

test('no approval: still refused', async () => {
  const { url } = setup('bbb2222');
  const out = await mergePr(url, root);
  assert.equal(out.merged, false);
  assert.match(out.reason ?? '', /Checks are failing/);
  assert.match(out.reason ?? '', /not approved/);
});

test('approval for an older head commit does not count', async () => {
  const { url } = setup('ccc3333');
  approve(url, 'ccc0000');
  const out = await mergePr(url, root);
  assert.equal(out.merged, false);
  assert.match(out.reason ?? '', /head changed since.*Ask the user again/);
});

test('a real failing check among the infra ones blocks', async () => {
  const real = { name: 'test', status: 'completed', conclusion: 'failure', annotations: ['Process completed with exit code 1.'], app: 'github-actions' };
  const { url } = setup('ddd4444', {}, [infraRun('lint'), real]);
  approve(url, 'ddd4444');
  const out = await mergePr(url, root);
  assert.equal(out.merged, false);
  assert.match(out.reason ?? '', /did not fail at start-up: test/);
});

test('a failing non-Actions check (or a failing commit status) blocks', async () => {
  const vercel = { name: 'vercel', status: 'completed', conclusion: 'failure', annotations: [BILLING], app: 'vercel' };
  const a = setup('eee5555', {}, [infraRun('lint'), vercel]);
  approve(a.url, 'eee5555');
  assert.equal((await mergePr(a.url, root)).merged, false);
  const b = setup('fff6666', {}, [infraRun('lint')], 2);
  approve(b.url, 'fff6666');
  assert.match((await mergePr(b.url, root)).reason ?? '', /not a GitHub Actions run/);
});

test('conflicts block', async () => {
  const { url } = setup('ggg7777', { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' });
  approve(url, 'ggg7777');
  const out = await mergePr(url, root);
  assert.equal(out.merged, false);
  assert.match(out.reason ?? '', /conflicts/);
});

test('a required review missing blocks', async () => {
  const { url } = setup('hhh8888', { reviewDecision: 'REVIEW_REQUIRED', mergeStateStatus: 'BLOCKED' });
  approve(url, 'hhh8888');
  const out = await mergePr(url, root);
  assert.equal(out.merged, false);
  assert.match(out.reason ?? '', /required review is missing/);
});

test('a negated or merely-mentioning label never approves; explicit merge labels do', () => {
  const url = 'https://github.com/o/c/pull/9';
  for (const label of ["Don't merge", 'Do not merge yet', 'Never merge this', 'Merge later', 'Wait for the merge', 'Not yet', 'Merge it, but not until Monday', 'Review the PR before merge']) {
    assert.equal(pick(url, 'zzz', label), null, label);
  }
  for (const label of ['Merge', 'Merge it', 'Merge PR #14', 'Merge #14', 'Merge anyway', 'Apply migration 0022 and merge PR #14 for me']) {
    assert.ok(pick(url, 'zzz', label), label);
  }
});

test('a job that ran steps and failed is a code failure, even if its annotation says "not started"', async () => {
  const spoof = { name: 'test', status: 'completed', conclusion: 'failure', annotations: [BILLING], app: 'github-actions', steps: 4 };
  const a = setup('iii9999', {}, [infraRun('lint'), spoof]);
  approve(a.url, 'iii9999');
  assert.equal((await mergePr(a.url, root)).merged, false);
  // steps unknown (not read) is not proof either
  const b = setup('iii9998', {}, [{ ...spoof, steps: null }]);
  approve(b.url, 'iii9998');
  assert.equal((await mergePr(b.url, root)).merged, false);
});

test('startup_failure needs billing or runner evidence: an invalid workflow file refuses', async () => {
  const invalid = { name: 'ci', status: 'completed', conclusion: 'startup_failure', annotations: ['Invalid workflow file: .github/workflows/ci.yml#L12'], app: 'github-actions' };
  const a = setup('jjj1111', {}, [invalid]);
  approve(a.url, 'jjj1111');
  assert.equal((await mergePr(a.url, root)).merged, false);
  const b = setup('jjj1112', {}, [{ ...invalid, annotations: [] as string[] }]);
  approve(b.url, 'jjj1112');
  assert.equal((await mergePr(b.url, root)).merged, false);
  const c = setup('jjj1113', {}, [{ ...invalid, annotations: [BILLING] }]);
  approve(c.url, 'jjj1113');
  assert.equal((await mergePr(c.url, root)).merged, true);
});

test('an approval older than 24h is refused', async () => {
  const { url } = setup('kkk2222');
  approve(url, 'kkk2222', undefined, { now: Date.now() - APPROVAL_TTL_MS - 3_600_000 });
  const out = await mergePr(url, root);
  assert.equal(out.merged, false);
  assert.match(out.reason ?? '', /older than 24 hours/);
});

test('the approval binds to the head the card showed: if the PR cache disagrees, nothing is approved', () => {
  const url = 'https://github.com/o/c/pull/12';
  assert.equal(pick(url, 'lll1111', 'Merge', { cacheSha: 'lll2222' }), null);
  assert.equal(approvalFor(url, 'lll1111'), null);
  assert.equal(approvalFor(url, 'lll2222'), null);
});

test('a failing PR comment after a successful merge does not report the merge as failed', async () => {
  const { url } = setup('mmm3333');
  approve(url, 'mmm3333');
  const state = readState() as ReturnType<typeof readState> & { failComment?: boolean };
  state.failComment = true;
  writeFileSync(stateFile, JSON.stringify(state));
  const out = await mergePr(url, root);
  assert.equal(out.merged, true, out.reason);
});
