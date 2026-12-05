import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import type { AttentionPr, Orchestrator, Workspace } from '@shephrd/shared';
import { headlessEnv, spawnHeadless, planPrInScope, prInScope, prRepo, refWorkspace, repoOfRemote, scopePrs, setWorkspaceReposForTest } from './scope.ts';
import { type Classifier, type FactSources, gatherFacts, runHealthCheck, scopeAction } from './health.ts';
import { mergePr } from './attention.ts';
import { WorkspaceAgent } from './agent.ts';
import { config } from '../config.ts';
import { getTracker, isHeadlessTranscript } from '../transcripts/claude.ts';

// Regression for the shephrd tab (w13P:t1) that carried capacitr's (wH) PRs: the 2-hourly health check told the
// shephrd Workspace agent to `merge_pr #2560`, a PR in another repo. No herdr, no gh, no model: everything is injected.

const FOREIGN = 'https://github.com/Capacitr-Inc/capacitr-app/pull/2560';
const OWN = 'https://github.com/acme/shephrd/pull/12';
const T0 = Date.parse('2026-11-23T12:00:00Z');

const pr = (url: string, over: Partial<AttentionPr> = {}): AttentionPr => ({
  url,
  number: Number(url.split('/').pop()),
  repo: null,
  title: 't',
  additions: 1,
  deletions: 1,
  author: null,
  state: 'open',
  checks: 'passing',
  reviewDecision: null,
  mergeable: true,
  base: 'main',
  head: 'x',
  checkCounts: null,
  updatedAt: null,
  ...over,
});

function tab(id: string, workspaceId: string, over: Partial<Orchestrator> = {}): Orchestrator {
  return {
    id,
    workspaceId,
    name: 'Shephrd — Swift Mac app + TS server',
    leadPaneId: `${workspaceId}:p1`,
    agents: [{ paneId: `${workspaceId}:p1`, kind: 'claude', status: 'idle', lastActivityAt: T0 - 3 * 3_600_000 } as unknown as Orchestrator['agents'][number]],
    status: 'idle',
    lastActivityAt: T0 - 3 * 3_600_000,
    spawnCount: { total: 0 } as unknown as Orchestrator['spawnCount'],
    spawned: [],
    needsYou: false,
    level: 'project',
    plan: null,
    ...over,
  } as Orchestrator;
}

/** A tab whose transcript relays another Workspace's Sessions and names their green PR. */
function leakySources(repos: Set<string>, prs: AttentionPr[]): FactSources {
  return {
    ship: async () => ({ prs, unsaved: [], prompt: null }),
    activity: () => [{ at: T0 - 3 * 3_600_000, who: 'lead', paneId: 'w13P:p1', text: `Bash gh pr view ${FOREIGN}` } as never],
    failedTests: () => 0,
    lastMessage: async () => `The Trump session (wH:tCH) is idle. ${FOREIGN} and the 1.2.78 release are both waiting on you.`,
    isTestCommand: () => false,
    repos,
  };
}

// ---- Matching ----------------------------------------------------------------------------------

test('PRs are matched by owner/repo against the Workspace repo; an unknown repo owns no GitHub PR', () => {
  assert.equal(repoOfRemote('git@github.com:Acme/Shephrd.git'), 'acme/shephrd');
  assert.equal(repoOfRemote('https://github.com/Capacitr-Inc/capacitr-app.git'), 'capacitr-inc/capacitr-app');
  assert.equal(repoOfRemote('ssh://git@github.com/acme/shephrd'), 'acme/shephrd');
  assert.equal(repoOfRemote('/Users/me/some/local/path'), null);
  assert.equal(prRepo(FOREIGN), 'capacitr-inc/capacitr-app');
  const mine = new Set(['acme/shephrd']);
  assert.equal(prInScope(OWN, mine), true);
  assert.equal(prInScope(OWN.replace('acme', 'ACME'), mine), true);
  assert.equal(prInScope(FOREIGN, mine), false);
  assert.equal(prInScope(FOREIGN, new Set()), false, 'no remote: a foreign github.com PR is not ours');
  assert.deepEqual(scopePrs([{ url: OWN }, { url: FOREIGN }, { url: null }], mine), [{ url: OWN }]);
  assert.equal(planPrInScope({ url: null }, mine), true, 'a bare number means the known repo');
  assert.equal(planPrInScope({ url: null }, new Set()), false, 'a bare number means nothing without a repo');
  assert.equal(refWorkspace('wH:tCH'), 'wH');
  assert.equal(refWorkspace('w13P:p1'), 'w13P');
  assert.equal(refWorkspace(FOREIGN), null);
});

test('headless Claude processes never inherit the server pane identity (the binding that leaked wH into w13P:t1)', () => {
  const env = headlessEnv({ HERDR_ENV: '1', HERDR_PANE_ID: 'w13P:p1', HERDR_TAB_ID: 'w13P:t1', HERDR_WORKSPACE_ID: 'w13P', HERDR_SOCKET_PATH: '/s', PATH: '/bin' });
  assert.equal(env.HERDR_PANE_ID, undefined);
  assert.equal(env.HERDR_ENV, undefined);
  assert.equal(env.HERDR_TAB_ID, undefined);
  assert.equal(env.HERDR_WORKSPACE_ID, undefined);
  assert.equal(env.HERDR_SOCKET_PATH, '/s');
  assert.equal(env.PATH, '/bin');
});

// ---- Health check ------------------------------------------------------------------------------

test('health check: a tab in Workspace A whose transcript names Workspace B\'s green PR is not told to merge it', async () => {
  const ws = `w13P-${randomUUID().slice(0, 6)}`;
  const o = tab(`${ws}:t1`, ws);
  // Workspace A has no GitHub remote: none of the PRs the tab mentions are its own.
  const src = leakySources(new Set(), [pr(FOREIGN)]);
  const f = await gatherFacts(o, null, src, T0);
  assert.deepEqual(f.prs, [], 'foreign PR dropped from the facts');
  assert.doesNotMatch(f.lastReply ?? '', /pull\/2560/, 'foreign PR link redacted from the reply');
  assert.doesNotMatch(f.activity.join('\n'), /pull\/2560/, 'foreign PR link redacted from the activity');
  const heuristicOnly: Classifier = async () => null;
  const out = await runHealthCheck(ws, { collect: async () => [f], classify: heuristicOnly }, T0);
  assert.doesNotMatch(out.message ?? '', /merge_pr/);
  assert.doesNotMatch(out.message ?? '', /2560/);
});

test('health check: a classifier that still names a foreign PR (from a bare "#2560") never yields merge_pr', async () => {
  const ws = `w13P-${randomUUID().slice(0, 6)}`;
  const f = await gatherFacts(tab(`${ws}:t1`, ws), null, leakySources(new Set(['acme/shephrd']), [pr(FOREIGN), pr(OWN)]), T0);
  assert.deepEqual(f.prs.map((p) => p.url), [OWN]);
  const model: Classifier = async () => ({ state: 'stuck', reason: 'PR #2560 is green', question: null, sameAsBefore: false, action: 'merge_pr #2560', key: 'stuck:x' });
  const out = await runHealthCheck(ws, { collect: async () => [f], classify: model }, T0);
  assert.doesNotMatch(out.message ?? '', /merge_pr #2560/);
  assert.match(out.message ?? '', /never merge_pr it from here/);
  // Its own green PR may still be suggested.
  const own = scopeAction({ state: 'stuck', reason: 'green', question: null, sameAsBefore: false, action: 'merge_pr #12', key: 'k' }, f);
  assert.equal(own.action, 'merge_pr #12');
});

test('health check: facts about another Workspace\'s Session are dropped', async () => {
  const a = `wA${randomUUID().slice(0, 6)}`;
  const b = `wB${randomUUID().slice(0, 6)}`;
  const fa = await gatherFacts(tab(`${a}:t1`, a), null, leakySources(new Set(), []), T0);
  const fb = await gatherFacts(tab(`${b}:tCH`, b, { agents: [] }), null, leakySources(new Set(), []), T0);
  const out = await runHealthCheck(a, { collect: async () => [fa, fb], classify: async () => null }, T0);
  assert.deepEqual(out.rows.map((r) => r.orchestratorId), [`${a}:t1`]);
  assert.doesNotMatch(out.message ?? '', new RegExp(b));
});

// ---- Context block -----------------------------------------------------------------------------

test('context block and list_sessions for Workspace A leave out Workspace B\'s PRs', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-scope-'));
  setWorkspaceReposForTest(root, []); // no remote, like the shephrd repo
  const id = `w13P${randomUUID().slice(0, 6)}`;
  const o = tab(`${id}:t1`, id, {
    plan: { title: 'Shephrd mac app', status: 'running', waves: [], pullRequests: [{ number: 2560, title: 'capacitr', url: FOREIGN }, { number: 2557, title: 'capacitr' }] } as unknown as Orchestrator['plan'],
  });
  const ws = { id, name: 'shephrd', root, orchestrators: [o] } as unknown as Workspace;
  const fleet = { state: { workspaces: [ws] } } as never;
  const agent = new WorkspaceAgent(id, fleet, () => {});
  const ctx = (await (agent as unknown as { turnContext: (i: { hook_event_name: string }) => Promise<{ hookSpecificOutput?: { additionalContext: string } }> }).turnContext({ hook_event_name: 'UserPromptSubmit' })).hookSpecificOutput!.additionalContext;
  assert.match(ctx, new RegExp(`${id}:t1`));
  assert.doesNotMatch(ctx, /2560|2557/);
});

// ---- merge_pr ----------------------------------------------------------------------------------

test('merge_pr refuses a PR outside the Workspace repo, and any PR when the repo is unknown, before calling gh', async () => {
  const capacitr = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-scope-'));
  setWorkspaceReposForTest(capacitr, ['Capacitr-Inc/capacitr-app']);
  const other = await mergePr('https://github.com/acme/shephrd/pull/12', capacitr);
  assert.equal(other.merged, false);
  assert.match(other.reason ?? '', /Refused: .* acme\/shephrd, not this Workspace's repo/);

  const shephrd = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-scope-'));
  setWorkspaceReposForTest(shephrd, []);
  const foreign = await mergePr(FOREIGN, shephrd);
  assert.equal(foreign.merged, false);
  assert.match(foreign.reason ?? '', /Refused: .*capacitr-inc\/capacitr-app.*unknown \(no GitHub remote\)/);

  const noWs = await mergePr(FOREIGN);
  assert.equal(noWs.merged, false);
  assert.match(noWs.reason ?? '', /refusing to merge/);
});

// ---- Transcripts -------------------------------------------------------------------------------

test('a pane is never given a headless (Agent SDK) transcript herdr bound to it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-projects-'));
  const prev = config.claudeProjectsDir;
  (config as { claudeProjectsDir: string }).claudeProjectsDir = dir;
  try {
    const proj = path.join(dir, '-Users-me-capacitr-app');
    fs.mkdirSync(proj);
    const sdk = randomUUID();
    const cli = randomUUID();
    const line = (entrypoint: string) => `${JSON.stringify({ type: 'user', entrypoint, cwd: '/Users/me/capacitr-app', message: { role: 'user', content: 'hi' } })}\n`;
    fs.writeFileSync(path.join(proj, `${sdk}.jsonl`), line('sdk-ts') + line('sdk-cli'));
    fs.writeFileSync(path.join(proj, `${cli}.jsonl`), line('cli'));
    assert.equal(isHeadlessTranscript(path.join(proj, `${sdk}.jsonl`)), true);
    assert.equal(isHeadlessTranscript(path.join(proj, `${cli}.jsonl`)), false);
    // The Workspace agent's own view still reads it; a pane (in another repo's cwd) does not.
    assert.ok(getTracker(sdk, '/Users/me/capacitr-app'));
    assert.equal(getTracker(sdk, '/Users/me/shephrd', { pane: true }), null);
    assert.ok(getTracker(cli, '/Users/me/shephrd', { pane: true }));
  } finally {
    (config as { claudeProjectsDir: string }).claudeProjectsDir = prev;
  }
});

test('spawnHeadless: the SDK Claude runs in a process group of its own, never the server terminal\'s (herdr detects agents by it)', async () => {
  const child = spawnHeadless({ command: process.execPath, args: ['-e', 'process.stdin.resume(); process.stdin.on("end", () => process.exit(0))'], cwd: os.tmpdir(), env: headlessEnv(), signal: new AbortController().signal });
  const pid = (child as unknown as { pid: number }).pid;
  // `ps`, not /proc: the same on macOS and Linux.
  const pgidOf = (p: number) => Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(p)], { encoding: 'utf8' }).trim());
  const pgid = pgidOf(pid);
  const own = pgidOf(process.pid);
  assert.equal(pgid, pid, 'it leads its own process group');
  assert.notEqual(pgid, own);
  // It still ends when the server's pipe closes.
  const exited = new Promise<number | null>((r) => child.once('exit', (code) => r(code)));
  child.stdin.end();
  assert.equal(await exited, 0);
});
