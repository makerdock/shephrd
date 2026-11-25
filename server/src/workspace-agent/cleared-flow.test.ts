import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AttentionItem, ServerEvent } from '@shephrd/shared';

/**
 * Needs-you cards whose PRs merged clear themselves (cleared.ts), through the real `Attention` feed and ledger with a
 * fake `gh` on PATH:
 * - a PR card merged on GitHub leaves on the next live PR-status read, is pushed gone, and lands in the history once
 *   ("Merged #N · auto-dismissed"); rebuilds never bring it back or add it twice;
 * - a card that covers several PRs (a chat answer naming two) stays, carrying the next open one, until both merged;
 * - a card you dismissed yourself doesn't come back, and isn't put in the history, when its PR merges later;
 * - a merge from the card's Merge button and from the agent's `merge_pr` clear it too, and a "✓ Merged" card kept by
 *   an older server goes on the next rebuild.
 */

const bin = mkdtempSync(path.join(tmpdir(), 'shephrd-fake-gh-cleared-'));
const stateFile = path.join(bin, 'state.json');
writeFileSync(
  path.join(bin, 'gh'),
  `#!/usr/bin/env node
const fs = require('node:fs');
const [cmd, sub, url] = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
if (cmd === 'pr' && sub === 'view' && state.prs[url]) {
  process.stdout.write(JSON.stringify(state.prs[url]));
} else if (cmd === 'pr' && sub === 'merge' && state.prs[url]) {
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

const { Attention, mergePr } = await import('./attention.ts');
const { newRequest, saveRequest } = await import('./ledger.ts');
const { answerRecord } = await import('./chat-cards.ts');
const { db } = await import('../store/db.ts');

const pr = (n: number) => `https://github.com/o/c/pull/${n}`;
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
  updatedAt: '2026-11-25T10:00:00Z',
  body: '',
  ...p,
});
const readState = () => JSON.parse(readFileSync(stateFile, 'utf8')) as { prs: Record<string, unknown> };
const setPr = (n: number, p: Record<string, unknown>) => {
  const s = readState();
  s.prs[pr(n)] = view(n, p);
  writeFileSync(stateFile, JSON.stringify(s));
};

test('merged PR cards clear themselves into the history: one PR, several PRs, dismissed ones, Merge and merge_pr', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'shephrd-ws-cleared-'));
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['-C', root, 'remote', 'add', 'origin', 'https://github.com/o/c.git']);
  writeFileSync(stateFile, JSON.stringify({ prs: Object.fromEntries([150, 151, 152, 153, 154, 155, 156].map((n) => [pr(n), view(n)])) }));

  const ws = { id: 'wAutoClear', name: 'Cleared', root, orchestrators: [] as unknown[] };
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
  const card = (id: string) => attention.list('wAutoClear').find((i: AttentionItem) => i.id === id);
  const history = () => attention.listCleared('wAutoClear');
  const until = async (ok: () => boolean, what: string) => {
    for (let t = Date.now(); !ok(); await new Promise((r) => setTimeout(r, 100))) if (Date.now() - t > 10_000) assert.fail(`timed out: ${what}`);
  };
  const rebuild = async () => {
    attention.soon();
    await new Promise((r) => setTimeout(r, 1300));
  };

  // PR cards from the ledger, and a chat answer that names two PRs (it carries the first open one).
  const r = newRequest('wAutoClear', 'Ship the cards', null);
  r.prs = [150, 151, 152, 155].map((n) => ({ url: pr(n), number: n, title: `PR ${n}` }));
  saveRequest(r);
  const answer = answerRecord(
    newRequest('wAutoClear', 'Is it ready?', null),
    { question: 'Is it ready?', answer: 'Both halves are up: #153 and #154.' } as never,
    [
      { kind: 'pr', label: '#153', url: pr(153) },
      { kind: 'pr', label: '#154', url: pr(154) },
    ],
    { paneId: 'agent:wAutoClear', orchestratorId: null, at: Date.now() } as never,
  );
  saveRequest(answer);
  const chatId = `outcome:${answer.id}`;
  await until(() => [150, 151, 152, 155].every((n) => !!card(`pr:${pr(n)}`)) && card(chatId)?.pr?.url === pr(153), 'the cards');

  // 1. A PR card merged on GitHub: gone on the next live read, pushed, and in the history once.
  setPr(150, { state: 'MERGED' });
  events.length = 0;
  await attention.prStatus(`pr:${pr(150)}`, 0);
  assert.equal(card(`pr:${pr(150)}`), undefined, 'cleared at once');
  const last = events.filter((e) => e.type === 'attention').at(-1) as Extract<ServerEvent, { type: 'attention' }>;
  assert.equal(last.items.some((i) => i.id === `pr:${pr(150)}`), false, 'the apps drop it live');
  assert.deepEqual(
    last.cleared?.map((c) => [c.id, c.label, c.reason]),
    [[`pr:${pr(150)}`, 'Merged #150 · auto-dismissed', 'merged']],
    'and get the history row',
  );
  const first = history()[0]!;
  assert.equal(first.prs[0]?.url, pr(150));
  await rebuild();
  await rebuild();
  assert.equal(card(`pr:${pr(150)}`), undefined, 'never comes back');
  assert.equal(history().filter((c) => c.id === `pr:${pr(150)}`).length, 1, 'one history entry');
  assert.equal(history().find((c) => c.id === `pr:${pr(150)}`)?.at, first.at, 'not written again');

  // 2. The chat card covers #153 and #154: one merged, it stays and moves on to #154; both merged, it goes.
  setPr(153, { state: 'MERGED' });
  await attention.prStatus(chatId, 0);
  await until(() => card(chatId)?.pr?.url === pr(154), 'the chat card carries the open PR');
  assert.equal(history().some((c) => c.id === chatId), false, 'not cleared while one PR is open');
  setPr(154, { state: 'MERGED' });
  await attention.prStatus(chatId, 0);
  assert.equal(card(chatId), undefined, 'cleared once both merged');
  assert.equal(history().find((c) => c.id === chatId)?.label, 'Merged #153, #154 · auto-dismissed');
  await rebuild();
  assert.equal(card(chatId), undefined, 'and stays gone');

  // 3. Dismissed by you, then merged: it stays gone and isn't put in the history.
  assert.equal(attention.dismiss(`pr:${pr(151)}`), true);
  setPr(151, { state: 'MERGED' });
  await rebuild();
  assert.equal(card(`pr:${pr(151)}`), undefined, 'a dismissed card does not reappear');
  assert.equal(history().some((c) => c.id === `pr:${pr(151)}`), false, 'nor turn up in the history');

  // 4. The card's Merge button: gone at once, in the history.
  await attention.merge(`pr:${pr(152)}`, pr(152));
  assert.equal(card(`pr:${pr(152)}`), undefined, 'merged from the card');
  assert.equal(history().find((c) => c.id === `pr:${pr(152)}`)?.label, 'Merged #152 · auto-dismissed');

  // 5. The agent's merge_pr: gone without waiting for a read.
  const out = await mergePr(pr(155), root);
  assert.equal(out.merged, true);
  await until(() => !card(`pr:${pr(155)}`), 'merge_pr clears the card');
  assert.ok(history().some((c) => c.id === `pr:${pr(155)}` && c.reason === 'merged'));

  // 6. A "✓ Merged" card an older server kept (attention_settled) goes on the next rebuild, into the history.
  const kept: AttentionItem = {
    id: `pr:${pr(156)}`,
    workspaceId: 'wAutoClear',
    kind: 'pr',
    title: 'Review PR 156',
    summary: 'Merged.',
    at: Date.now(),
    orchestratorId: null,
    paneId: null,
    requestId: null,
    pr: { url: pr(156), number: 156, repo: 'o/c', title: 'PR 156', state: 'merged', additions: 1, deletions: 1 } as never,
    options: [],
    actions: ['open', 'dismiss'],
  };
  setPr(156, { state: 'MERGED' });
  db.prepare(`INSERT OR REPLACE INTO attention_settled (id, workspace_id, json, at) VALUES (?, ?, ?, ?)`).run(kept.id, 'wAutoClear', JSON.stringify(kept), Date.now());
  await rebuild();
  assert.equal(card(kept.id), undefined, 'the kept Merged card is gone');
  assert.equal(history().find((c) => c.id === kept.id)?.label, 'Merged #156 · auto-dismissed');
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM attention_settled WHERE id = ?`).get(kept.id) as { n: number }).n, 0);
});
