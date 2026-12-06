import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AttentionItem, ServerEvent } from '@shephrd/shared';

/**
 * Snoozing a Needs-you card, through the real `Attention` feed, ledger and SQLite with a fake `gh` on PATH:
 * - a snoozed card leaves the list at once and is published as `snoozed`, and stays snoozed through rebuilds and a
 *   restart (a new `Attention` over the same db);
 * - it comes back when its time is up (a short snooze, without waiting for the minute tick), when its PR's checks
 *   change, when its Session reports, and when you message the Session;
 * - Unsnooze brings it back with `quiet`, so no notification is sent for it.
 */

const bin = mkdtempSync(path.join(tmpdir(), 'shephrd-fake-gh-'));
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
const { markActed } = await import('./phase.ts');
const { getSnooze } = await import('./snooze.ts');

const URL = 'https://github.com/o/r/pull/90';
const view = (checks: string) => ({
  number: 90,
  title: 'PR 90',
  additions: 3,
  deletions: 1,
  author: { login: 'a' },
  state: 'OPEN',
  isDraft: false,
  reviewDecision: null,
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  statusCheckRollup: [{ conclusion: checks, status: 'COMPLETED' }],
  baseRefName: 'main',
  headRefName: 'b90',
  updatedAt: '2026-11-24T10:00:00Z',
  body: '',
});
const setPr = (checks: string) => writeFileSync(stateFile, JSON.stringify({ prs: { [URL]: view(checks) } }));

test('a snoozed card hides until its time, its PR, its Session or you wake it', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'shephrd-ws-'));
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['-C', root, 'remote', 'add', 'origin', 'https://github.com/o/r.git']);
  setPr('SUCCESS');

  // The card's Session, live (not a Project, so the feed builds no cards of its own for it).
  const session = { id: 't-snooze', leadPaneId: 'p-snooze', level: 'workspace', needsYou: false, agents: [], spawned: [] };
  const ws = { id: 'wS', name: 'Snooze', root, orchestrators: [session] as unknown[] };
  const fleet = Object.assign(new EventEmitter(), {
    state: { workspaces: [ws] },
    orchestrators: () => [],
    content: async () => null,
    channel: () => null,
    lastMessage: async () => null,
    publishStateSoon: () => {},
    refreshNow: () => {},
  });
  const events: Extract<ServerEvent, { type: 'attention' }>[] = [];
  const agents = { state: () => ({ approval: null, lastActivityAt: 0 }), get: () => ({ report: () => {} }) };
  const make = () => new Attention(fleet as never, agents as never, {} as never, (ev: ServerEvent) => void (ev.type === 'attention' && events.push(ev)));
  let attention = make();
  const until = async (ok: () => boolean, what: string) => {
    for (let t = Date.now(); !ok(); await new Promise((r) => setTimeout(r, 100))) if (Date.now() - t > 10_000) assert.fail(`timed out: ${what}`);
  };
  const settle = () => new Promise((r) => setTimeout(r, 1300));
  const id = `pr:${URL}`;
  const shown = () => attention.list('wS').some((i: AttentionItem) => i.id === id);
  const snoozed = () => attention.listSnoozed('wS').find((i: AttentionItem) => i.id === id);

  const r = newRequest('wS', 'Snooze me', null);
  r.prs = [{ url: URL, number: 90, title: 'Snooze me' }];
  r.sessions = [{ orchestratorId: 't-snooze', paneId: 'p-snooze', label: 'Snooze me' }];
  saveRequest(r);
  await until(shown, 'the PR card');

  // Snooze for an hour: gone from the list at once, listed as snoozed, pushed with both.
  assert.throws(() => attention.snooze(id, Date.now() - 1), /future/);
  assert.throws(() => attention.snooze(id, Date.now() + 40 * 86_400_000), /30 days/);
  assert.throws(() => attention.snooze('pr:nope', Date.now() + 1000), /no such item/);
  events.length = 0;
  const hour = Date.now() + 3_600_000;
  assert.equal(attention.snooze(id, hour).until, hour);
  assert.equal(shown(), false, 'gone at once');
  assert.equal(snoozed()?.snooze?.until, hour);
  const ev = events.at(-1)!;
  assert.equal(ev.items.some((i) => i.id === id), false);
  assert.equal(ev.snoozed?.[0]?.id, id);

  // Rebuilds and a restart keep it snoozed (it is in SQLite).
  attention.soon();
  await settle();
  assert.equal(shown(), false, 'still snoozed after a rebuild');
  attention = make();
  await settle();
  assert.equal(shown(), false, 'still snoozed after a restart');
  assert.equal(snoozed()?.snooze?.until, hour);

  // Its PR's checks change: it wakes.
  setPr('FAILURE');
  await prInfo(URL, 0);
  attention.soon();
  await until(shown, 'woken by the PR');
  assert.equal(getSnooze(id), null);

  // Its Session reports, or the Workspace agent nudges it (recovery, liveness): nothing is new, it stays snoozed.
  attention.snooze(id, hour);
  attention.reported('t-snooze', 'progress');
  markActed('t-snooze', Date.now(), false);
  await settle();
  assert.equal(shown(), false, 'a report or an agent nudge does not wake it');

  // You message its Session: it wakes.
  markActed('t-snooze');
  await until(shown, 'woken by a message');

  // A short snooze comes back on time, without the minute tick.
  attention.snooze(id, Date.now() + 1500);
  assert.equal(shown(), false);
  await until(shown, 'woken by its time');

  // Unsnooze: back at once, marked quiet so no notification goes out.
  attention.snooze(id, hour);
  events.length = 0;
  assert.equal(attention.unsnooze(id), true);
  assert.equal(shown(), true);
  assert.deepEqual(events.at(-1)?.quiet, [id]);
  assert.equal(attention.unsnooze(id), false, 'nothing to unsnooze');
});
