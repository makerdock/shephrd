import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AttentionItem, ServerEvent } from '@shephrd/shared';

/**
 * Agent recovery through the real `Attention` feed, ledger and archive, with a fake `gh` and no herdr:
 * - a PR listed by a Session in the wrong Workspace is carded in the open Workspace that owns its repo, where Merge
 *   works; with none open it has no Merge and its Session is asked, once;
 * - a conflicting PR goes to the Session that owns it, its card leaves Needs you for `recovering`, and it comes back
 *   with Merge once GitHub says so, or as one card with what to do;
 * - a pressed Merge that fails never shows Retry merge while an agent is on it, and nothing is merged by itself.
 */

const bin = mkdtempSync(path.join(tmpdir(), 'shephrd-fake-gh-recovery-'));
const stateFile = path.join(bin, 'state.json');
const merges = path.join(bin, 'merges.log');
writeFileSync(merges, '');
writeFileSync(
  path.join(bin, 'gh'),
  `#!/usr/bin/env node
const fs = require('node:fs');
const [cmd, sub, url] = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
if (cmd === 'pr' && sub === 'view' && state.prs[url]) process.stdout.write(JSON.stringify(state.prs[url]));
else if (cmd === 'pr' && sub === 'merge' && state.prs[url]) {
  fs.appendFileSync(${JSON.stringify(merges)}, url + '\\n');
  if (state.mergeFail) { process.stderr.write(state.mergeFail); process.exit(1); }
  state.prs[url].state = 'MERGED';
  fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(state));
} else { process.stderr.write('not found'); process.exit(1); }
`,
);
chmodSync(path.join(bin, 'gh'), 0o755);
// attention.ts and scope.ts read PATH when they load.
process.env.PATH = `${bin}:${process.env.PATH}`;

const realInterval = globalThis.setInterval;
globalThis.setInterval = ((fn: () => void, ms: number) => realInterval(fn, ms).unref()) as typeof setInterval;

const { Attention, MergeError, recoverySend, prInfo } = await import('./attention.ts');
const { newRequest, saveRequest } = await import('./ledger.ts');
const { setWorkspaceReposForTest } = await import('./scope.ts');
const { recordClosed } = await import('./archive.ts');
const { Notifier } = await import('../notify/notifier.ts');
const { db } = await import('../store/db.ts');
const { checkRuns, activeInfra } = await import('./actions-infra.ts');
const { markBlocked } = await import('./recovery.ts');

const view = (number: number, p: Record<string, unknown> = {}) => ({
  number, title: `PR ${number}`, additions: 3, deletions: 1, author: { login: 'a' }, state: 'OPEN', isDraft: false, reviewDecision: null,
  mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', statusCheckRollup: [{ conclusion: 'SUCCESS', status: 'COMPLETED' }],
  baseRefName: 'main', headRefName: `feat/b${number}`, headRefOid: `sha${number}`, updatedAt: '2026-12-01T10:00:00Z', body: '', ...p,
});
type State = { prs: Record<string, object>; mergeFail?: string };
const read = () => JSON.parse(readFileSync(stateFile, 'utf8')) as State;
const set = (s: State) => writeFileSync(stateFile, JSON.stringify(s));
const merged = () => readFileSync(merges, 'utf8').split('\n').filter(Boolean);

const tab = (ws: string, n: number, p: object = {}) => ({
  id: `${ws}:t${n}`, workspaceId: ws, name: `Session ${n}`, level: 'project', leadPaneId: `${ws}:p${n}`, status: 'idle', lastActivityAt: 1, needsYou: false,
  agents: [{ paneId: `${ws}:p${n}`, kind: 'claude', status: 'idle', lastActivityAt: 1 }], spawned: [], plan: null, ...p,
});
const plan = (url: string) => ({ title: 'p', status: 'review', waves: [], pullRequests: [{ number: 1, title: 'chore(deps): align', url, state: 'review' }], finalPr: null, updatedAt: 5 });

// One Workspace id per test: an earlier test's feed is still alive and would re-check this one's rows.
function setup(id: string, a: object[], b: object[] | null) {
  const wsA = { id, name: 'A', root: '/fake/rec-a', orchestrators: a };
  const wsB = b && { id: `${id}B`, name: 'B', root: '/fake/rec-b', orchestrators: b };
  setWorkspaceReposForTest('/fake/rec-a', ['o/rec-a']);
  setWorkspaceReposForTest('/fake/rec-b', ['o/rec-b']);
  const state = { workspaces: wsB ? [wsA, wsB] : [wsA] };
  const fleet = Object.assign(new EventEmitter(), {
    state,
    orchestrators: () => state.workspaces.flatMap((w) => w.orchestrators),
    content: async () => null,
    channel: () => null,
    lastMessage: async () => null,
    publishStateSoon: () => {},
    refreshNow: () => {},
  });
  const events: ServerEvent[] = [];
  const notifier = new Notifier();
  const pushes: string[] = [];
  const sent: { to: string; prompt: string }[] = [];
  const reopened: string[] = [];
  recoverySend.send = async (o, prompt) => void sent.push({ to: o.id, prompt });
  recoverySend.reopen = async (_f, id) => (reopened.push(id), { tabId: `${id}-tab`, name: 'Reopened' });
  const agents = { state: () => ({ approval: null, lastActivityAt: 0 }), get: () => ({ report: () => {} }) };
  const attention = new Attention(fleet as never, agents as never, { prompt: async () => null } as never, (ev) => {
    events.push(ev);
    if (ev.type === 'attention') for (const n of notifier.observe(ev.workspaceId, ev.items, { snoozed: [...(ev.snoozed ?? []), ...(ev.recovering ?? [])] })) pushes.push(n.cardId);
  });
  // A rebuild runs `gh` once per PR (a process each), slow on a busy machine: wait for what it should show.
  const until = async (ok: () => boolean, what: string) => {
    for (let t = Date.now(); !ok(); await new Promise((r) => setTimeout(r, 80))) {
      const lists = state.workspaces.map((x) => ({ id: x.id, items: attention.list(x.id).map((i) => [i.id, i.mergeBlocker]), recovering: attention.listRecovering(x.id).map((i) => i.id) }));
      if (Date.now() - t > 30_000) assert.fail(`timed out: ${what} ${JSON.stringify({ lists, sent: sent.map((x) => x.to) })}`);
    }
  };
  const rebuild = async () => {
    attention.soon();
    await attention.flush();
  };
  const card = (ws: string, id: string) => attention.list(ws).find((i: AttentionItem) => i.id === id);
  const recovering = (ws: string, id: string) => attention.listRecovering(ws).find((i: AttentionItem) => i.id === id);
  return { attention, state, sent, reopened, pushes, events, until, rebuild, card, recovering };
}

test('a PR of another open Workspace is carded there, and merges there with its scope check', async () => {
  const url = 'https://github.com/o/rec-b/pull/2633';
  set({ prs: { [url]: view(2633) } });
  const w = setup('wRec1', [tab('wRec1', 1, { plan: plan(url) })], []);
  await w.until(() => !!w.card('wRec1B', `pr:${url}`), 'the card in its own Workspace');
  const c = w.card('wRec1B', `pr:${url}`)!;
  assert.equal(w.card('wRec1', `pr:${url}`), undefined, 'not where it can never merge');
  assert.ok(c.actions.includes('merge'));
  assert.equal(c.originWorkspaceId, 'wRec1');
  assert.equal(c.orchestratorId, 'wRec1:t1', 'still its Session');
  assert.equal(w.sent.length, 0, 'nothing is broken, nobody is asked');
  assert.equal(await w.attention.merge(c.id, url), '');
  assert.deepEqual(merged(), [url]);

  // It conflicts instead: the Session that raised it is asked, across Workspaces, by its own Workspace's rules.
  const other = 'https://github.com/o/rec-b/pull/2634';
  set({ prs: { [other]: view(2634, { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }) } });
  (w.state.workspaces[0]!.orchestrators[0] as { plan: object }).plan = plan(other);
  await w.rebuild();
  await w.until(() => w.sent.length === 1 && !!w.recovering('wRec1B', `pr:${other}`), 'recovering');
  assert.equal(w.sent[0]!.to, 'wRec1:t1');
});

test('with no Workspace for its repo: no Merge, its Session is asked once, a pressed Merge sends nothing more', async () => {
  const url = 'https://github.com/o/c/pull/5';
  set({ prs: { [url]: view(5) } });
  const w = setup('wRec2', [tab('wRec2', 2, { plan: plan(url) })], null);
  await w.until(() => !!w.recovering('wRec2', `pr:${url}`), 'recovering');
  assert.equal(w.card('wRec2', `pr:${url}`), undefined, 'out of Needs you');
  const r = w.recovering('wRec2', `pr:${url}`)!;
  assert.equal(r.mergeBlocker, 'other repo');
  assert.ok(!r.actions.includes('merge'));
  await w.until(() => w.sent.length === 1, 'sent');
  assert.match(w.sent[0]!.prompt, /foreign-repo/);
  const before = merged().length;
  for (let i = 0; i < 3; i++) {
    await assert.rejects(w.attention.merge(r.id, url), (e: unknown) => {
      assert.ok(e instanceof MergeError);
      assert.match(e.message, /isn't in this Workspace's repo/);
      assert.equal(e.item?.recovery?.status, 'fixing');
      assert.ok(!e.item?.actions.includes('merge'));
      return true;
    });
  }
  assert.equal(merged().length, before, 'the scope check still refuses it');
  assert.equal(w.sent.length, 1);
  // The Session takes it off its plan: the card goes, nothing is left over.
  (w.state.workspaces[0]!.orchestrators[0] as { plan: object | null }).plan = null;
  await w.rebuild();
  await w.until(() => !w.recovering('wRec2', `pr:${url}`) && !w.card('wRec2', `pr:${url}`), 'gone');
  assert.equal(w.pushes.length, 0);
});

test('conflicts: the owning Session is asked, the card recovers quietly, returns fixed with Merge; a blocked one returns once', async () => {
  const one = 'https://github.com/o/rec-a/pull/10';
  const two = 'https://github.com/o/rec-a/pull/11';
  const dirty = { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' };
  set({ prs: { [one]: view(10, dirty), [two]: view(11, dirty) } });
  // Session 4's plan also lists #10: the Session on the PR's own branch is the one that owns it.
  const s3 = tab('wRec3', 3, { session: { requestId: null, branch: 'feat/b10' } });
  const s4 = tab('wRec3', 4, { plan: plan(two) });
  (s4.plan as unknown as ReturnType<typeof plan>).pullRequests.push({ number: 10, title: 'x', url: one, state: 'review' });
  const w = setup('wRec3', [s3, s4], null);
  await w.until(() => !!w.recovering('wRec3', `pr:${one}`) && !!w.recovering('wRec3', `pr:${two}`) && w.sent.length === 2, 'both recovering');
  assert.deepEqual(w.sent.map((s) => [s.to, s.prompt.includes(one)]).sort(), [['wRec3:t3', true], ['wRec3:t4', false]]);
  assert.equal(w.attention.list('wRec3').length, 0, 'nothing demands input');
  const ev = w.events.filter((e) => e.type === 'attention').at(-1) as Extract<ServerEvent, { type: 'attention' }>;
  assert.equal(ev.recovering?.length, 2, 'and still there to look at');
  await w.rebuild();
  assert.equal(w.sent.length, 2, JSON.stringify(w.sent.map((x) => [x.to, x.prompt.slice(0, 700)])));

  set({ prs: { [one]: view(10), [two]: view(11, dirty) } });
  await prInfo(one, 0);
  w.attention.recoveryReported('wRec3:t4', { status: 'blocked', summary: 'Both sides renamed the table.', needs: 'Pick the table name', askCard: null });
  await w.rebuild();
  await w.until(() => !!w.card('wRec3', `pr:${one}`) && !!w.card('wRec3', `pr:${two}`), 'both back');
  const fixed = w.card('wRec3', `pr:${one}`)!;
  assert.equal(fixed.recovery?.status, 'fixed');
  assert.ok(fixed.actions.includes('merge'), 'Merge is yours to press');
  assert.ok(!merged().includes(one), 'never pressed for you');
  const needs = w.card('wRec3', `pr:${two}`)!;
  assert.deepEqual([needs.recovery?.status, needs.recovery?.userAction, needs.recovery?.tried], ['needs-you', 'Pick the table name', 'Both sides renamed the table.']);
  await w.rebuild();
  assert.equal(w.pushes.filter((p) => p === `pr:${two}`).length, 1, 'one notification');
  assert.equal(w.sent.length, 2);

  // Your Fix tries again, once however often it is pressed.
  const [x, y] = await Promise.all([w.attention.fix(needs.id, 'conflicts'), w.attention.fix(needs.id, 'conflicts')]);
  assert.equal(x.sentTo, 'wRec3:t4');
  assert.equal(y.sentTo, 'wRec3:t4');
  assert.equal(w.sent.length, 3);
});

test('a pressed Merge: pending checks wait, a review is yours, a closed Session reopens once, nobody owns it: yours', async () => {
  const url = (n: number) => `https://github.com/o/rec-a/pull/${n}`;
  set({ prs: { [url(20)]: view(20, { statusCheckRollup: [{ status: 'IN_PROGRESS' }], mergeStateStatus: 'BLOCKED' }), [url(21)]: view(21, { mergeStateStatus: 'BLOCKED', reviewDecision: 'REVIEW_REQUIRED' }), [url(22)]: view(22, { mergeStateStatus: 'BEHIND' }), [url(23)]: view(23, { mergeStateStatus: 'BEHIND' }) }, mergeFail: 'X Pull request is not mergeable: the base branch policy prohibits the merge.' });
  const closed = newRequest('wRec4', 'Closed work', null);
  closed.prs = [{ url: url(22), number: 22, title: 'x' }];
  closed.sessions = [{ orchestratorId: 'wRec4:t90', paneId: 'wRec4:p90', label: 'Closed' }];
  saveRequest(closed);
  const closedId = recordClosed({ workspaceId: 'wRec4', name: 'Closed', orchestratorId: 'wRec4:t90', agentKind: 'claude', agentSessionId: 's', cwd: '/fake/rec-a', branch: 'feat/b22', isWorktree: true, worktreeKept: false, kept: [], requestId: closed.id, kind: 'feature', prs: [], reason: 'x', auto: false } as never);
  const r = newRequest('wRec4', 'Others', null);
  r.prs = [20, 21, 23].map((n) => ({ url: url(n), number: n, title: 'x' }));
  saveRequest(r);
  const w = setup('wRec4', [], null);
  await w.until(() => [20, 21, 22, 23].every((n) => w.card('wRec4', `pr:${url(n)}`)?.actions.includes('merge')), 'four mergeable-looking cards');
  const press = (n: number) => w.attention.merge(`pr:${url(n)}`, url(n)).then(() => assert.fail('merged'), (e: InstanceType<typeof MergeError>) => e.item?.recovery ?? null);
  assert.equal((await press(20))?.status, 'waiting');
  const review = await press(21);
  assert.deepEqual([review?.status, review?.code], ['needs-you', 'review']);
  const both = await Promise.all([press(22), press(22)]);
  assert.deepEqual(both.map((b) => b?.status), ['fixing', 'fixing']);
  assert.deepEqual(w.reopened, [closedId]);
  const orphan = await press(23);
  assert.equal(orphan?.status, 'needs-you');
  assert.match(orphan?.userAction ?? '', /Update the branch/);
  assert.equal(w.sent.length, 0);
  await w.rebuild();
  await w.until(() => !!w.recovering('wRec4', `pr:${url(20)}`) && !!w.card('wRec4', `pr:${url(21)}`) && !!w.card('wRec4', `pr:${url(23)}`), 'split');
  assert.ok(w.card('wRec4', `pr:${url(21)}`)?.actions.includes('merge'), 'a review that lands is one press away');
  // Green: the wait ends by itself and the card is back with Merge.
  set({ prs: { ...read().prs, [url(20)]: view(20) } });
  await prInfo(url(20), 0);
  await w.rebuild();
  await w.until(() => !!w.card('wRec4', `pr:${url(20)}`)?.actions.includes('merge'), 'back');
});

test('a dropped claim is fixed only when its Session drops it; a stale read never asks a Session again', async () => {
  const foreign = 'https://github.com/o/c/pull/30';
  const one = 'https://github.com/o/rec-a/pull/31';
  const dirty = { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' };
  set({ prs: { [foreign]: view(30), [one]: view(31, dirty) } });
  const s1 = tab('wRec5', 1, { plan: plan(foreign) });
  const s2 = tab('wRec5', 2, { plan: plan(one), session: { requestId: null, branch: 'feat/b31' } });
  // Session 3 is in the same Workspace and only happens to have the other repo's branch name.
  const s3 = tab('wRec5', 3, { session: { requestId: null, branch: 'feat/b30' } });
  const w = setup('wRec5', [s1, s2, s3], null);
  await w.until(() => w.sent.length === 2, 'both asked');
  assert.deepEqual(w.sent.map((s) => s.to).sort(), ['wRec5:t1', 'wRec5:t2']);
  // The foreign PR's tab disappears: still unresolved.
  const ws = w.state.workspaces[0]!;
  ws.orchestrators = [s2, s3];
  await w.rebuild();
  assert.ok(w.recovering('wRec5', `pr:${foreign}`) || w.card('wRec5', `pr:${foreign}`), 'never just gone');
  // #31 is fixed, and the card is rebuilt from a read that is already newer than the feed's.
  set({ prs: { [foreign]: view(30), [one]: view(31) } });
  const now = Date.now;
  Date.now = () => now() + 40_000;
  try {
    await w.rebuild();
    await w.until(() => !!w.card('wRec5', `pr:${one}`)?.actions.includes('merge'), 'fixed, with Merge');
    await w.rebuild();
  } finally {
    Date.now = now;
  }
  assert.equal(w.sent.length, 2);
});

const failingChecks = { statusCheckRollup: [{ conclusion: 'FAILURE', status: 'COMPLETED' }] };
const billing = [{ name: 'test', status: 'completed', conclusion: 'failure', annotations: ['The job was not started because recent account payments have failed or your spending limit needs to be increased.'], app: 'github-actions' }];
const codeFail = [{ name: 'test', status: 'completed', conclusion: 'failure', annotations: ['Error: expected 1 to equal 2'], app: 'github-actions' }];

test('automatic recovery of failing checks: a normal failure is sent, billing is not (one card), and a blocked head is not sent again', async () => {
  const code = 'https://github.com/o/rec-a/pull/61';
  const bill = 'https://github.com/o/rec-a/pull/62';
  const blocked = 'https://github.com/o/rec-a/pull/63';
  const runs: Record<string, unknown[]> = { 61: codeFail, 62: billing, 63: codeFail };
  checkRuns.fn = async (ref) => runs[String(ref.number)] as never;
  try {
    // Session 1: a real failure (control). Session 2: Actions billing. Session 3: reported blocked on this head already.
    markBlocked(blocked, 'checks-failing', 'sha63', 'needs a secret');
    set({ prs: { [code]: view(61, failingChecks), [bill]: view(62, failingChecks), [blocked]: view(63, failingChecks) } });
    const w = setup('wRec6', [tab('wRec6', 1, { plan: plan(code) }), tab('wRec6', 2, { plan: plan(bill) }), tab('wRec6', 3, { plan: plan(blocked) })], null);
    await w.until(() => w.sent.length >= 1, 'the real failure is sent');
    await w.until(() => activeInfra().length === 1, 'the billing card');
    await w.rebuild();
    await w.rebuild();
    assert.deepEqual(w.sent.map((s) => s.to), ['wRec6:t1'], 'only the code failure reached a Session');
    assert.deepEqual(activeInfra().map((r) => r.owner), ['o']);
    assert.equal(activeInfra()[0]!.prs.length, 1);
  } finally {
    checkRuns.fn = null;
  }
});

test('Merge anyway: the card press goes through merge_pr\'s gate (infraOnlyFailures + an approval at the head it showed)', async () => {
  const bill = 'https://github.com/o/rec-a/pull/71';
  const never = billing.map((r) => ({ ...r, steps: 0 }));
  const vercel = { name: 'deploy', status: 'completed', conclusion: 'failure', annotations: ['Build failed'], app: 'vercel' };
  const runs: Record<string, unknown[]> = { 71: never };
  checkRuns.fn = async (ref) => runs[String(ref.number)] as never;
  const now = Date.now;
  const approvals = () => (db.prepare(`SELECT sha FROM merge_approvals WHERE repo = 'o/rec-a' AND number = 71`).all() as { sha: string }[]).map((r) => r.sha);
  try {
    set({ prs: { [bill]: view(71, failingChecks) } });
    const w = setup('wRec7', [tab('wRec7', 1, { plan: plan(bill) })], null);
    await w.until(() => activeInfra().length === 1 && !!w.card('wRec7', `pr:${bill}`), 'the card, with its owner flagged as infra');
    await w.rebuild();
    assert.equal(w.card('wRec7', `pr:${bill}`)?.mergeInfra, true, 'the card offers Merge anyway');
    // Without `anyway`, a failing PR is refused as before, and no approval is written.
    await assert.rejects(w.attention.merge(`pr:${bill}`, bill));
    assert.deepEqual(approvals(), []);
    // A real code failure: refused by the gate, and the refused press leaves no approval behind for merge_pr.
    runs[71] = codeFail;
    Date.now = () => now() + 70_000;
    await assert.rejects(w.attention.merge(`pr:${bill}`, bill, { anyway: true }), /Can't merge anyway/);
    assert.deepEqual(approvals(), []);
    // A failing check that is not an Actions run (a Vercel deploy) sits beside the startup failure: still refused.
    runs[71] = [...never, vercel];
    Date.now = () => now() + 140_000;
    await assert.rejects(w.attention.merge(`pr:${bill}`, bill, { anyway: true }), /Can't merge anyway/);
    assert.deepEqual(merged().filter((u) => u === bill), []);
    // Jobs never started: the press is the approval, and it goes through.
    runs[71] = never;
    Date.now = () => now() + 210_000;
    await w.attention.merge(`pr:${bill}`, bill, { anyway: true });
    assert.deepEqual(merged().filter((u) => u === bill), [bill]);
    assert.deepEqual(approvals(), ['sha71'], 'the press is recorded as the user\'s approval at the head the card showed');
  } finally {
    Date.now = now;
    checkRuns.fn = null;
  }
});

test('Merge anyway: when the gate passes but gh then fails, the press leaves no approval behind', async () => {
  const bill = 'https://github.com/o/rec-a/pull/72';
  const never = billing.map((r) => ({ ...r, steps: 0 }));
  checkRuns.fn = async () => never as never;
  const approvals = () => (db.prepare(`SELECT sha FROM merge_approvals WHERE repo = 'o/rec-a' AND number = 72`).all() as { sha: string }[]).map((r) => r.sha);
  try {
    set({ prs: { [bill]: view(72, failingChecks) }, mergeFail: 'X Head branch was modified. Review and try again.' });
    const w = setup('wRec8', [tab('wRec8', 1, { plan: plan(bill) })], null);
    await w.until(() => !!w.card('wRec8', `pr:${bill}`), 'the card');
    await w.rebuild();
    await assert.rejects(w.attention.merge(`pr:${bill}`, bill, { anyway: true }));
    assert.deepEqual(merged().filter((u) => u === bill), [bill], 'gh was asked to merge, and failed');
    assert.deepEqual(approvals(), [], 'the failed merge revoked the approval');
  } finally {
    checkRuns.fn = null;
  }
});
