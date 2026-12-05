import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AttentionItem, ServerEvent } from '@shephrd/shared';

/**
 * A feedback card (`feedback:<id>`, feedback.ts) keeps itself current, through the real `Attention` feed, ledger and
 * feedback store with a fake `gh` on PATH:
 * - it shows where its fix is ("Fix: PR #N open") and clears itself into the history once the fix's PR merges or its
 *   request is done (the card that said "a fix is underway" after #246 merged), or when triaged invalid;
 * - the phone's Dismiss (`dismissSettled`, `POST /attention/pr-dismiss`) clears it, and it stays dismissed through the
 *   fix's progress (the line changing) and a rebuild; a dismissal made before this release still holds;
 * - the Workspace agent's `resolve_card` takes it off with a reason kept in the history, in its own Workspace only.
 */

const bin = mkdtempSync(path.join(tmpdir(), 'shephrd-fake-gh-feedback-'));
const stateFile = path.join(bin, 'state.json');
writeFileSync(
  path.join(bin, 'gh'),
  `#!/usr/bin/env node
const fs = require('node:fs');
const [cmd, sub, url] = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
if (cmd === 'pr' && sub === 'view' && state.prs[url]) process.stdout.write(JSON.stringify(state.prs[url]));
else { process.stderr.write('not found'); process.exit(1); }
`,
);
chmodSync(path.join(bin, 'gh'), 0o755);
process.env.PATH = `${bin}:${process.env.PATH}`;

const realInterval = globalThis.setInterval;
globalThis.setInterval = ((fn: () => void, ms: number) => realInterval(fn, ms).unref()) as typeof setInterval;

const { Attention, prInfo } = await import('./attention.ts');
const { newRequest, saveRequest } = await import('./ledger.ts');
const { submitFeedback, triageFeedback } = await import('./feedback.ts');
const { resolveCard } = await import('./chat-ask.ts');
const { db } = await import('../store/db.ts');

const pr = (n: number) => `https://github.com/o/f/pull/${n}`;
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
  statusCheckRollup: [],
  baseRefName: 'main',
  headRefName: `b${number}`,
  updatedAt: '2026-12-04T10:00:00Z',
  body: '',
  ...p,
});
const setPr = (n: number, p: Record<string, unknown> = {}) => {
  const s = JSON.parse(readFileSync(stateFile, 'utf8')) as { prs: Record<string, unknown> };
  s.prs[pr(n)] = view(n, p);
  writeFileSync(stateFile, JSON.stringify(s));
};

test('feedback cards follow their fix: progress line, cleared when it lands, and a phone Dismiss that holds', async () => {
  writeFileSync(stateFile, JSON.stringify({ prs: {} }));
  const W = 'wFeedback';
  const ws = { id: W, name: 'Feedback', root: mkdtempSync(path.join(tmpdir(), 'shephrd-ws-feedback-')), orchestrators: [] as unknown[] };
  const fleet = Object.assign(new EventEmitter(), {
    state: { workspaces: [ws] },
    orchestrators: () => [],
    content: async () => null,
    channel: () => null,
    lastMessage: async () => null,
    publishStateSoon: () => {},
    refreshNow: () => {},
  });
  const agents = { state: () => ({ approval: null, lastActivityAt: 0 }), get: () => ({ report: () => {} }) };
  const attention = new Attention(fleet as never, agents as never, {} as never, (_ev: ServerEvent) => {});
  const card = (id: string) => attention.list(W).find((i: AttentionItem) => i.id === id);
  const history = () => attention.listCleared(W);
  const until = async (ok: () => boolean, what: string) => {
    for (let t = Date.now(); !ok(); await new Promise((r) => setTimeout(r, 100))) if (Date.now() - t > 10_000) assert.fail(`timed out: ${what}`);
  };
  const rebuild = async () => {
    attention.soon();
    await new Promise((r) => setTimeout(r, 1300));
  };
  const report = (title: string) => submitFeedback({ workspaceId: W, orchestratorId: `${W}:t0`, paneId: `${W}:p0`, reporter: 'Dev server', category: 'weird', title, details: `${title}: details.` });
  const fixSession = (tab: string, status: 'in-progress' | 'review' | 'done', prs: number[]) => {
    const r = newRequest(W, `Fix ${tab}`, null);
    r.status = status;
    r.sessions = [{ orchestratorId: tab, paneId: `${tab}-pane`, label: 'Fix' }];
    r.prs = prs.map((n) => ({ url: pr(n), number: n, title: `PR ${n}` }));
    return saveRequest(r);
  };

  // The user's card: triaged valid, its fix request done with #246 merged. It never shows; it is in the history.
  setPr(246, { state: 'MERGED' });
  fixSession(`${W}:tJ`, 'done', [246]);
  const stuck = report('MCP bridge hits :4848');
  triageFeedback(stuck.id, W, 'valid', 'Real bug. Fix Session started.', `${W}:tJ`);

  // A fix still underway: the card says where it is.
  setPr(300);
  fixSession(`${W}:t3`, 'review', [300]);
  const underway = report('Workers lose env');
  triageFeedback(underway.id, W, 'valid', 'Real bug.', `${W}:t3`);

  // Not triaged yet, and one triaged invalid.
  const fresh = report('Tests loop');
  const noise = report('Odd colours');
  triageFeedback(noise.id, W, 'invalid', 'Expected behaviour.', null);

  await until(() => !!card(`feedback:${underway.id}`) && !!card(`feedback:${fresh.id}`), 'the open feedback cards');
  assert.equal(card(`feedback:${stuck.id}`), undefined, 'a landed fix: no card');
  assert.equal(history().find((c) => c.id === `feedback:${stuck.id}`)?.label, 'Request done · auto-dismissed');
  assert.equal(card(`feedback:${noise.id}`), undefined, 'nothing to fix: no card');
  assert.equal(history().find((c) => c.id === `feedback:${noise.id}`)?.label, 'No fix needed · auto-dismissed');
  assert.match(card(`feedback:${underway.id}`)!.summary, /Fix: PR #300 open, not merged yet\.$/);

  // Its PR merges on GitHub: the card goes by itself on the next rebuild, into the history.
  setPr(300, { state: 'MERGED' });
  await prInfo(pr(300), 0); // the feed's next read once the 90 s cache is stale
  await rebuild();
  await until(() => !card(`feedback:${underway.id}`), 'the merged fix clears the card');
  assert.equal(history().find((c) => c.id === `feedback:${underway.id}`)?.label, 'Merged #300 · auto-dismissed');
  await rebuild();
  assert.equal(card(`feedback:${underway.id}`), undefined, 'and it never comes back');

  // The phone's Dismiss on a feedback card, then the fix moves on (new line): it stays dismissed.
  assert.equal(attention.dismissSettled(`feedback:${fresh.id}`), true, 'the phone can dismiss a feedback card');
  assert.equal(card(`feedback:${fresh.id}`), undefined, 'gone at once');
  setPr(301, { isDraft: true });
  fixSession(`${W}:t4`, 'in-progress', [301]);
  db.prepare(`UPDATE feedback_reports SET status = 'triaged-valid', session_id = ? WHERE id = ?`).run(`${W}:t4`, fresh.id);
  await rebuild();
  // The verdict is genuinely new, so the card shows again with it and the fix's progress.
  await until(() => !!card(`feedback:${fresh.id}`), 'the verdict re-shows it');
  assert.match(card(`feedback:${fresh.id}`)!.summary, /Fix: PR #301 \(draft\) open/);
  assert.equal(attention.dismissSettled(`feedback:${fresh.id}`), true);
  setPr(301);
  await prInfo(pr(301), 0);
  await rebuild();
  await rebuild();
  assert.equal(card(`feedback:${fresh.id}`), undefined, 'the progress line changing does not bring it back');
  setPr(301, { state: 'MERGED' });
  await prInfo(pr(301), 0);
  await rebuild();
  assert.equal(history().some((c) => c.id === `feedback:${fresh.id}`), false, 'dismissed by you: not put in the history');

  // A dismissal from before this release (the text fingerprint) still holds.
  const old = report('Old one');
  const base = `${old.details.slice(0, 500)}`;
  db.prepare(`INSERT OR REPLACE INTO attention_dismissed (id, fingerprint, at) VALUES (?, ?, ?)`).run(`feedback:${old.id}`, `${base.length}:${base.slice(0, 60)}`, Date.now());
  await rebuild();
  assert.equal(card(`feedback:${old.id}`), undefined, 'a legacy dismissal holds');
  assert.equal(attention.dismissSettled('feedback:fb-nope'), false, 'an unknown card: 404');

  // The Workspace agent's resolve_card: any open card goes, with its reason in the history, and stays gone.
  const stale = report('Stale one');
  await rebuild();
  await until(() => !!card(`feedback:${stale.id}`), 'the stale card');
  assert.throws(() => resolveCard(W, { card: `feedback:${stale.id}` }), /reason is required/);
  assert.throws(() => resolveCard(W, { card: 'feedback:fb-nope', reason: 'x' }), /No open card/);
  assert.throws(() => resolveCard('wOther', { card: `feedback:${stale.id}`, reason: 'x' }), /No open card/, 'only its own Workspace');
  const out = resolveCard(W, { card: `feedback:${stale.id}`, reason: 'Fixed in #246, merged and live.' });
  assert.equal(out.label, 'Resolved by the Workspace agent: Fixed in #246, merged and live.');
  assert.equal(card(`feedback:${stale.id}`), undefined, 'gone at once');
  const entry = history().find((c) => c.id === `feedback:${stale.id}`);
  assert.deepEqual([entry?.reason, entry?.note], ['resolved', 'Fixed in #246, merged and live.']);
  await rebuild();
  assert.equal(card(`feedback:${stale.id}`), undefined, 'and stays gone');
});
