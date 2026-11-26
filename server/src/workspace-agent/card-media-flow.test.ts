import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { AttentionItem } from '@shephrd/shared';

/**
 * Needs-you card images go through the chat images' store (chat-media.ts), through the real `Attention` feed: a card
 * that points at a Session's scratchpad screenshot keeps showing it after the file is deleted (the bug: the card served
 * the file in place, so it broke when the Session closed, while the same image in chat kept rendering).
 */

const realInterval = globalThis.setInterval;
globalThis.setInterval = ((fn: () => void, ms: number) => realInterval(fn, ms).unref()) as typeof setInterval;

const { config } = await import('../config.ts');
const { Attention, cardGithubCache } = await import('./attention.ts');
const { newRequest, saveRequest } = await import('./ledger.ts');
const { applyDelivery, readDelivery } = await import('./outcomes.ts');
const { mediaUrl } = await import('../media/media.ts');
const { resetChatMediaMemo } = await import('../media/chat-media.ts');
const gm = await import('../media/github-media.ts');

const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201ffa65a2b0000000049454e44ae426082', 'hex');

/** `/api/media?path=<stored>&from=<original>` → both paths. */
const parse = (url: string) => {
  const q = new URLSearchParams(url.split('?')[1] ?? '');
  return { path: q.get('path'), from: q.get('from') };
};

test('a card image in a Session scratchpad is stored on first sight and still shows after the file is deleted', async () => {
  const ws = { id: 'wCM', name: 'Card media', root: null, orchestrators: [] as unknown[] };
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
  const attention = new Attention(fleet as never, agents as never, {} as never, () => {});
  const settle = () => new Promise((r) => setTimeout(r, 1300));

  // A scratchpad like a Session's (/tmp/claude-*/…): under /tmp, which chat images may be copied from.
  const scratch = fs.realpathSync(fs.mkdtempSync('/tmp/shephrd-card-media-'));
  const shot = path.join(scratch, 'needs-you.png');
  fs.writeFileSync(shot, png);
  resetChatMediaMemo();

  const r = newRequest('wCM', 'Fix the login screen', null);
  r.outcome = 'ops';
  // Served in place, as a card's PR image from a Session worktree was: `/api/media?path=<the scratch file>`.
  r.media = [{ kind: 'image', url: mediaUrl(shot), caption: 'Login, after', source: 'report' }];
  applyDelivery(r, readDelivery({ summary: 'Fixed the login screen', details: 'Verified on the simulator' }, 'ops', null));
  saveRequest(r);

  await settle();
  const first = attention.list('wCM').find((i: AttentionItem) => i.id === `outcome:${r.id}`)!;
  const m = first.media?.[0];
  assert.ok(m, 'the card has its image');
  const { path: stored, from } = parse(m.url);
  assert.ok(stored?.startsWith(path.join(config.dataDir, 'media') + path.sep), `stored in the media store, not served in place: ${m.url}`);
  assert.equal(from, shot, 'the original path rides along, like a chat image');
  assert.equal(m.caption, 'Login, after');
  assert.deepEqual(fs.readFileSync(stored!), png);

  // The Session closes: its scratchpad goes. The card still renders from the stored copy.
  fs.rmSync(scratch, { recursive: true, force: true });
  resetChatMediaMemo();
  attention.soon();
  await settle();
  const again = attention.list('wCM').find((i: AttentionItem) => i.id === `outcome:${r.id}`)!;
  assert.equal(parse(again.media![0]!.url).path, stored, 'the same stored copy after the file is gone');
  assert.ok(fs.existsSync(stored!));
});

test('a GitHub image URL in reported media is fetched into the store and the card swaps to it', async () => {
  const ws = { id: 'wGH', name: 'GitHub card media', root: null, orchestrators: [] as unknown[] };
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
  const attention = new Attention(fleet as never, agents as never, {} as never, () => {});
  const settle = () => new Promise((r) => setTimeout(r, 1300));

  // The bug: a card carried a user-attachments URL nobody fetched, so the apps 404'd on it forever ("Image no longer
  // available"). The fetch is injected here as the test's GitHub (a token would leak nowhere anyway).
  // Its own asset id: the suite shares one data dir, and github_media rows are keyed by URL.
  const url = 'https://github.com/user-attachments/assets/deadbeef-1234-4bad-8bed-0badf00d1234';
  gm.resetGithubMedia();
  const saw: string[] = [];
  const prev = cardGithubCache.fn;
  cardGithubCache.fn = (l) => {
    for (const m of l) if (m.url === url) saw.push(m.url);
    return gm.cacheGithubImages(l, { fetcher: async (u) => (u === url ? { status: 200, bytes: png } : { status: 404 }), token: 'gho_test' });
  };
  try {
    const r = newRequest('wGH', 'Diagram on the PR', null);
    r.outcome = 'ops';
    r.media = [{ kind: 'image', url, caption: 'Change overview', source: 'report' }];
    applyDelivery(r, readDelivery({ summary: 'Attached the diagram', details: 'Checked the card' }, 'ops', null));
    saveRequest(r);

    attention.soon();
    await settle();
    assert.ok(saw.includes(url), 'the card triggers the fetch of a reported GitHub image');
    await settle(); // 'stored' → rebuild → the card now serves the copy
    const it = attention.list('wGH').find((i: AttentionItem) => i.id === `outcome:${r.id}`)!;
    const { path: stored, from } = parse(it.media![0]!.url);
    assert.ok(stored?.startsWith(path.join(config.dataDir, 'media') + path.sep), `served from the store, not GitHub: ${it.media![0]!.url}`);
    assert.equal(from, url);
    assert.deepEqual(fs.readFileSync(stored!), png);
  } finally {
    cardGithubCache.fn = prev;
  }
});
