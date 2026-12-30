import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AttentionItem, ServerEvent } from '@shephrd/shared';

/**
 * Live PR status on a Needs-you card, through the real `Attention` feed and ledger with a fake `gh` on PATH:
 * - a card's PR is read again when it comes into view (`prStatus`), every list that changed is pushed, and one PR is
 *   read once however many cards ask at the same moment;
 * - a PR merged elsewhere clears its card by itself, into the history (cleared.ts, more in cleared-flow.test.ts), and so
 *   does a PR closed without merging ("Closed #N"), through rebuilds; the LAN's Dismiss refuses an open PR's card;
 * - a merge that `gh` refuses answers one plain line, `gh`'s words only as `detail`, and the card read again
 *   (conflicts), never the raw command.
 */

const bin = mkdtempSync(path.join(tmpdir(), 'shephrd-fake-gh-'));
const stateFile = path.join(bin, 'state.json');
const callsFile = path.join(bin, 'calls.log');
writeFileSync(callsFile, '');
writeFileSync(
  path.join(bin, 'gh'),
  `#!/usr/bin/env node
const fs = require('node:fs');
const [cmd, sub, url] = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
fs.appendFileSync(${JSON.stringify(callsFile)}, cmd + ' ' + sub + ' ' + (url || '') + '\\n');
if (cmd === 'pr' && sub === 'view' && state.prs[url]) {
  setTimeout(() => process.stdout.write(JSON.stringify(state.prs[url])), state.delayMs || 0);
} else if (cmd === 'pr' && sub === 'merge' && state.prs[url]) {
  if (state.mergeFail) {
    if (state.afterFail) Object.assign(state.prs[url], state.afterFail);
    fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(state));
    process.stderr.write(state.mergeFail);
    process.exit(1);
  }
  state.prs[url].state = 'MERGED';
  fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(state));
  process.stdout.write('merged');
} else {
  process.stderr.write('not found');
  process.exit(1);
}
`,
);
chmodSync(path.join(bin, 'gh'), 0o755);
// attention.ts and scope.ts read PATH when they load.
process.env.PATH = `${bin}:${process.env.PATH}`;

const realInterval = globalThis.setInterval;
globalThis.setInterval = ((fn: () => void, ms: number) => realInterval(fn, ms).unref()) as typeof setInterval;

const { Attention, MergeError, prInfo } = await import('./attention.ts');
const { newRequest, saveRequest } = await import('./ledger.ts');

const URL_A = 'https://github.com/o/r/pull/84';
const URL_B = 'https://github.com/o/r/pull/85';
const URL_C = 'https://github.com/o/r/pull/86';
const view = (number: number, p: Record<string, unknown> = {}) => ({
  number,
  title: `PR ${number}`,
  additions: 3,
  deletions: 1,
  author: { login: 'a' },
  state: 'OPEN',
  isDraft: false,
  reviewDecision: null,
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  statusCheckRollup: [{ conclusion: 'SUCCESS', status: 'COMPLETED' }],
  baseRefName: 'main',
  headRefName: `b${number}`,
  updatedAt: '2026-11-24T10:00:00Z',
  body: '',
  ...p,
});
const setState = (s: object) => writeFileSync(stateFile, JSON.stringify(s));
const readState = () => JSON.parse(readFileSync(stateFile, 'utf8'));
const calls = (what: string) => readFileSync(callsFile, 'utf8').split('\n').filter((l) => l === what).length;

test('a card clears itself when its PR merged or closed elsewhere, conflicts read as one plain line', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'shephrd-ws-'));
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['-C', root, 'remote', 'add', 'origin', 'https://github.com/o/r.git']);
  setState({ prs: { [URL_A]: view(84), [URL_B]: view(85), [URL_C]: view(86) } });

  const ws = { id: 'wP', name: 'PRs', root, orchestrators: [] as unknown[] };
  const fleet = Object.assign(new EventEmitter(), {
    state: { workspaces: [ws] },
    orchestrators: () => [],
    content: async () => null,
    channel: () => null,
    lastMessage: async () => null,
    publishStateSoon: () => {},
    refreshNow: () => {},
  });
  const events: ServerEvent[] = [];
  const agents = { state: () => ({ approval: null, lastActivityAt: 0 }), get: () => ({ report: () => {} }) };
  const attention = new Attention(fleet as never, agents as never, {} as never, (ev: ServerEvent) => events.push(ev));
  const settle = () => attention.flush();
  // A rebuild runs `gh` once per PR (a process each): wait for what it should show, not for a fixed time.
  const until = async (ok: () => boolean, what: string) => {
    for (let t = Date.now(); !ok(); await new Promise((r) => setTimeout(r, 100))) if (Date.now() - t > 10_000) assert.fail(`timed out: ${what}`);
  };

  const r = newRequest('wP', 'Short cards', null);
  r.prs = [
    { url: URL_A, number: 84, title: 'Short cards' },
    { url: URL_B, number: 85, title: 'Other' },
    { url: URL_C, number: 86, title: 'Third' },
  ];
  saveRequest(r);
  const card = (id: string) => attention.list('wP').find((i: AttentionItem) => i.id === id);
  await until(() => !!card(`pr:${URL_A}`) && !!card(`pr:${URL_B}`) && !!card(`pr:${URL_C}`), 'the PR cards');
  assert.deepEqual(card(`pr:${URL_A}`)?.actions.includes('merge'), true, 'open and green: Merge');

  // In view within 15 s of the feed's read: no new gh call.
  const before = calls(`pr view ${URL_A}`);
  assert.equal((await attention.prStatus(`pr:${URL_A}`)).pr?.state, 'open');
  assert.equal(calls(`pr view ${URL_A}`), before, 'fresh enough: served from the cache');

  // Concurrent reads of one PR share one gh call.
  setState({ ...readState(), delayMs: 150 });
  const n = calls(`pr view ${URL_B}`);
  await Promise.all([prInfo(URL_B, 0), prInfo(URL_B, 0), prInfo(URL_B, 0)]);
  assert.equal(calls(`pr view ${URL_B}`), n + 1, 'de-duped per PR');
  setState({ ...readState(), delayMs: 0 });

  // Merged on GitHub: the card clears itself as soon as it is looked at again, and the change is pushed.
  setState({ ...readState(), prs: { ...readState().prs, [URL_A]: view(84, { state: 'MERGED' }) } });
  events.length = 0;
  const merged = await attention.prStatus(`pr:${URL_A}`, 0);
  assert.equal(merged.pr?.state, 'merged');
  assert.equal(merged.mergeBlocker, 'merged');
  assert.equal(card(`pr:${URL_A}`), undefined, 'a merged card leaves by itself');
  const pushed = events.filter((e) => e.type === 'attention').at(-1) as Extract<ServerEvent, { type: 'attention' }> | undefined;
  assert.equal(pushed?.items.some((i) => i.id === `pr:${URL_A}`), false, 'other apps hear it over SSE');
  assert.equal(pushed?.cleared?.[0]?.label, 'Merged #84 · auto-dismissed');

  // Closed on GitHub without merging: the card clears itself too ("Closed #86"), with nothing left to dismiss.
  setState({ ...readState(), prs: { ...readState().prs, [URL_C]: view(86, { state: 'CLOSED' }) } });
  events.length = 0;
  const closed = await attention.prStatus(`pr:${URL_C}`, 0);
  assert.equal(closed.mergeBlocker, 'closed');
  assert.equal(card(`pr:${URL_C}`), undefined, 'a closed card leaves by itself');
  const pushedClosed = events.filter((e) => e.type === 'attention').at(-1) as Extract<ServerEvent, { type: 'attention' }> | undefined;
  assert.equal(pushedClosed?.cleared?.[0]?.label, 'Closed #86 · auto-dismissed');
  assert.throws(() => attention.dismissSettled(`pr:${URL_B}`), /only a merged or closed/, 'the LAN dismiss refuses an open PR card');
  attention.soon();
  await settle();
  assert.equal(card(`pr:${URL_C}`), undefined, 'and stays gone');
  assert.equal(card(`pr:${URL_A}`), undefined, 'the merged one stays gone too');

  // A merge gh refuses for conflicts: one plain line, gh's words as detail, the card read again.
  setState({
    ...readState(),
    mergeFail: 'X Pull request o/r#85 is not mergeable: the merge commit cannot be cleanly created.',
    afterFail: { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' },
  });
  await assert.rejects(attention.merge(`pr:${URL_B}`, URL_B), (err: unknown) => {
    assert.ok(err instanceof MergeError);
    assert.equal(err.message, "Can't merge: it conflicts with main.");
    assert.ok(!/gh pr merge|Command failed/.test(err.message));
    assert.match(err.detail ?? '', /not mergeable/);
    assert.equal(err.item?.mergeBlocker, 'conflicts');
    assert.equal(err.item?.actions.includes('merge'), false);
    return true;
  });
  assert.equal(card(`pr:${URL_B}`)?.mergeBlocker, 'conflicts', 'the list shows it too');

  // A card's merge refused before gh runs (conflicts already known) says the same, with nothing raw.
  await assert.rejects(attention.merge(`pr:${URL_B}`, URL_B), /^MergeError: Can't merge: it conflicts with main\.$|Can't merge: it conflicts with main\./);

  // Fix conflicts on a card with no Session to send it to: refused, nothing sent.
  await assert.rejects(attention.fix(`pr:${URL_B}`, 'conflicts'), /no Session/);
  // A PR outside the Workspace's repo is never read for a card.
  await assert.rejects(attention.prStatus('pr:nope'), /no such item/);
});

test('prInfo: a rollup of only STARTUP_FAILURE reads failing, never passing', async () => {
  const mk = (n: number, rollup: object[]) => view(n, { statusCheckRollup: rollup });
  const run = (conclusion: string) => ({ status: 'COMPLETED', conclusion });
  const [u1, u2, u3] = ['901', '902', '903'].map((n) => `https://github.com/o/r/pull/${n}`) as [string, string, string];
  setState({
    prs: {
      [u1]: mk(901, [run('STARTUP_FAILURE')]),
      [u2]: mk(902, [run('STARTUP_FAILURE'), run('SUCCESS')]),
      [u3]: mk(903, [run('SUCCESS'), run('NEUTRAL'), run('SKIPPED')]),
    },
  });
  const [a, b, c] = await Promise.all([u1, u2, u3].map((u) => prInfo(u, 0)));
  assert.equal(a?.checks, 'failing');
  assert.deepEqual(a?.checkCounts, { passing: 0, failing: 1, pending: 0 });
  assert.equal(b?.checks, 'failing');
  assert.deepEqual(b?.checkCounts, { passing: 1, failing: 1, pending: 0 });
  assert.equal(c?.checks, 'passing');
  assert.deepEqual(c?.checkCounts, { passing: 3, failing: 0, pending: 0 });
});
