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
const { headShaOf, recordApprovalFromDecision, approvalFor } = await import('./merge-approvals.ts');

const root = mkdtempSync(path.join(tmpdir(), 'shephrd-ws-pass-'));
execFileSync('git', ['init', '-q', root]);
execFileSync('git', ['-C', root, 'remote', 'add', 'origin', 'https://github.com/o/c.git']);

const BILLING = 'The job was not started because recent account payments have failed or your spending limit needs to be increased.';
const infraRun = (name: string) => ({ name, status: 'completed', conclusion: 'failure', annotations: [BILLING], app: 'github-actions' });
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

/** The user picks "merge" on a card that names this PR, while the PR's head is `seenSha`. */
function approve(url: string, seenSha: string, label = 'Apply migration 0022 and merge PR for me'): void {
  headShaOf.fn = () => seenSha;
  const r = {
    id: `req_${Math.random().toString(36).slice(2)}`,
    workspaceId: 'wPass',
    chat: { kind: 'decision', question: 'Merge?', choices: [{ key: 'merge', label }, { key: 'wait', label: 'Not yet' }], refs: [{ kind: 'pr', label: '#14', url }], chosen: 'merge' },
  } as unknown as RequestRecord;
  assert.ok(recordApprovalFromDecision(r), 'the pick is recorded as an approval');
}
const log = () => readFileSync(logFile, 'utf8');

test('allowed: approved at this head, every failing check is an Actions start-up failure → merges, records who/what/why', async () => {
  const { url } = setup('aaa1111');
  approve(url, 'aaa1111');
  const out = await mergePr(url, root);
  assert.equal(out.merged, true, out.reason);
  const calls = log();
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

test('a pick that is not a merge records no approval', () => {
  headShaOf.fn = () => 'zzz';
  const r = { id: 'req_x', workspaceId: 'w', chat: { kind: 'decision', question: 'q', choices: [{ key: 'wait', label: 'Not yet' }], refs: [{ kind: 'pr', label: 'p', url: 'https://github.com/o/c/pull/9' }], chosen: 'wait' } } as unknown as RequestRecord;
  assert.equal(recordApprovalFromDecision(r), null);
});
