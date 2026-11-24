import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

/**
 * The media route and its helpers (media.ts): what may be served (image/video files under the data dir or a
 * /tmp/claude-* scratch dir, never anything else, symlinks resolved), importing a report's path, and reading PR bodies.
 */

const { config } = await import('../config.ts');
const m = await import('./media.ts');

const data = fs.realpathSync(config.dataDir);
const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201ffa65a2b0000000049454e44ae426082', 'hex');

function files() {
  const wt = path.join(data, 'worktrees', 'ws', 'feat-x', 'docs', 'screens');
  fs.mkdirSync(wt, { recursive: true });
  fs.writeFileSync(path.join(wt, 'card.png'), png);
  fs.writeFileSync(path.join(wt, 'notes.txt'), 'secret');
  const outside = fs.mkdtempSync(path.join(os.homedir(), '.shephrd-media-test-'));
  fs.writeFileSync(path.join(outside, 'leak.png'), png);
  fs.rmSync(path.join(wt, 'link.png'), { force: true });
  fs.symlinkSync(path.join(outside, 'leak.png'), path.join(wt, 'link.png'));
  return { wt, outside };
}

test('servablePath: only image/video files under the data dir or /tmp/claude-*', (t) => {
  const { wt, outside } = files();
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  assert.equal(m.servablePath(path.join(wt, 'card.png')), path.join(wt, 'card.png'));
  assert.equal(m.servablePath(path.join(wt, 'notes.txt')), null, 'not media');
  assert.equal(m.servablePath(path.join(outside, 'leak.png')), null, 'outside the roots');
  assert.equal(m.servablePath(path.join(wt, 'link.png')), null, 'a symlink out of the data dir');
  assert.equal(m.servablePath(path.join(wt, '..', '..', '..', '..', '..', 'shephrd.db')), null);
  assert.equal(m.servablePath('docs/screens/card.png'), null, 'relative');
  assert.equal(m.servablePath(path.join(data, 'shephrd.db')), null, 'the database is not media');

  const scratch = fs.mkdtempSync('/tmp/claude-mediatest-');
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  fs.mkdirSync(path.join(scratch, 'x'));
  fs.writeFileSync(path.join(scratch, 'x', 'shot.png'), png);
  assert.ok(m.servablePath(path.join(scratch, 'x', 'shot.png'))?.endsWith('/x/shot.png'), 'a /tmp/claude-* scratch file');
  const tmp = fs.mkdtempSync('/tmp/other-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  fs.writeFileSync(path.join(tmp, 'shot.png'), png);
  assert.equal(m.servablePath(path.join(tmp, 'shot.png')), null, 'other /tmp dirs are not');
});

test('GET /media serves an allowed file with its type, 404 for anything else', async (t) => {
  const { wt, outside } = files();
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const app = express().use('/api', m.mediaRouter());
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((r) => server.once('listening', r));
  const port = (server.address() as { port: number }).port;
  const get = (p: string) => fetch(`http://127.0.0.1:${port}${m.mediaUrl(p)}`);
  const ok = await get(path.join(wt, 'card.png'));
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('content-type'), 'image/png');
  assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await ok.arrayBuffer()), png);
  for (const p of [path.join(outside, 'leak.png'), path.join(wt, 'notes.txt'), path.join(wt, 'link.png'), '/etc/passwd']) {
    assert.equal((await get(p)).status, 404, p);
  }
  const range = await fetch(`http://127.0.0.1:${port}${m.mediaUrl(path.join(wt, 'card.png'))}`, { headers: { Range: 'bytes=0-3' } });
  assert.equal(range.status, 206, 'ranges work (video seeking)');
});

test('readMedia copies a checkout path into the data dir and skips what it cannot use', (t) => {
  const checkout = fs.mkdtempSync(path.join(os.homedir(), '.shephrd-media-co-'));
  t.after(() => fs.rmSync(checkout, { recursive: true, force: true }));
  fs.mkdirSync(path.join(checkout, 'shots'));
  fs.writeFileSync(path.join(checkout, 'shots', 'a.png'), png);
  const out = m.readMedia(
    [{ path: 'shots/a.png', caption: 'Card' }, { url: 'https://github.com/user-attachments/assets/abc', kind: 'video' }, { url: 'http://x/y.png' }, { path: '/etc/hosts.png' }, { path: 'shots/missing.png' }],
    checkout,
    [checkout],
  );
  assert.equal(out.media.length, 2);
  assert.match(out.media[0]!.url, /^\/api\/media\?path=/);
  assert.ok(m.servablePath(decodeURIComponent(out.media[0]!.url.split('path=')[1]!)), 'the copy is servable');
  assert.equal(out.media[0]!.caption, 'Card');
  assert.equal(out.media[1]!.kind, 'video');
  assert.equal(out.skipped.length, 3);
});

test('prBodyMedia finds GitHub-hosted images and videos, and repo paths on the head branch', () => {
  const body = [
    '## Screens',
    '![Answer card](docs/screens/outcome-cards/chat-answer.png)',
    '<img width="380" alt="Decision" src="https://github.com/user-attachments/assets/1111-aaaa" />',
    'https://github.com/user-attachments/assets/2222-bbbb',
    '![badge](https://img.shields.io/badge/x.svg)',
    '![blob](https://github.com/acme/app/blob/main/docs/a.gif?raw=true)',
    '<!-- ![hidden](docs/hidden.png) -->',
    '![up](../secret.png)',
  ].join('\n');
  const media = m.prBodyMedia(body, 'acme/app', 'feat/x');
  assert.deepEqual(
    media.map((x) => [x.kind, x.url, x.caption]),
    [
      ['image', 'https://raw.githubusercontent.com/acme/app/feat/x/docs/screens/outcome-cards/chat-answer.png', 'Answer card'],
      ['image', 'https://raw.githubusercontent.com/acme/app/main/docs/a.gif', 'blob'],
      ['image', 'https://github.com/user-attachments/assets/1111-aaaa', 'Decision'],
      ['video', 'https://github.com/user-attachments/assets/2222-bbbb', null],
    ],
  );
  assert.equal(media[0]!.repoPath, 'docs/screens/outcome-cards/chat-answer.png');
  assert.equal(media[2]!.width, 380);
});

test('mergeMedia dedupes by URL and caps', () => {
  const a = { kind: 'image' as const, url: 'https://github.com/a.png' };
  const b = { kind: 'image' as const, url: 'https://github.com/b.png' };
  assert.deepEqual(m.mergeMedia([[a], [a, b], null], 12), [a, b]);
  assert.equal(m.mergeMedia([[a, b]], 1).length, 1);
});
