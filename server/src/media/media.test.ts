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

test('servablePath: images (not videos) under the Session worktree and screenshot roots, no symlink escape', (t) => {
  // Stand-ins for ~/.herdr/worktrees and ~/Downloads: a root list passed in, so the test never reads the real home dir.
  const base = fs.mkdtempSync(path.join(os.homedir(), '.shephrd-media-roots-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const herdr = path.join(base, 'herdr-worktrees');
  const downloads = path.join(base, 'Downloads with space');
  const elsewhere = path.join(base, 'elsewhere');
  for (const d of [path.join(herdr, 'repo', 'feat-x', 'docs', 'screens'), downloads, elsewhere]) fs.mkdirSync(d, { recursive: true });
  const shot = path.join(herdr, 'repo', 'feat-x', 'docs', 'screens', 'card@2x.png');
  fs.writeFileSync(shot, png);
  fs.writeFileSync(path.join(downloads, 'CleanShot 2026-11-24 at 10.00.00@2x.png'), png);
  fs.writeFileSync(path.join(herdr, 'repo', 'feat-x', 'demo.mp4'), png);
  fs.writeFileSync(path.join(herdr, 'repo', 'feat-x', '.env'), 'SECRET=1');
  fs.writeFileSync(path.join(elsewhere, 'leak.png'), png);
  fs.symlinkSync(path.join(elsewhere, 'leak.png'), path.join(downloads, 'link.png'));
  const roots = [herdr, downloads];
  const real = (p: string) => fs.realpathSync(p);

  assert.equal(m.servablePath(shot, config.dataDir, roots), real(shot), 'a Session worktree screenshot');
  const spaced = path.join(downloads, 'CleanShot 2026-11-24 at 10.00.00@2x.png');
  assert.equal(m.servablePath(spaced, config.dataDir, roots), real(spaced), 'spaces and @2x in the name');
  assert.equal(m.servablePath(path.join(herdr, 'repo', 'feat-x', 'demo.mp4'), config.dataDir, roots), null, 'videos only from the data dir');
  assert.equal(m.servablePath(path.join(herdr, 'repo', 'feat-x', '.env'), config.dataDir, roots), null, 'not media');
  assert.equal(m.servablePath(path.join(elsewhere, 'leak.png'), config.dataDir, roots), null, 'outside every root');
  assert.equal(m.servablePath(path.join(downloads, 'link.png'), config.dataDir, roots), null, 'a symlink out of a root');
  assert.equal(m.servablePath(path.join(downloads, '..', 'elsewhere', 'leak.png'), config.dataDir, roots), null, '.. out of a root');
  assert.equal(m.servablePath(`${herdr}-evil/x.png`, config.dataDir, roots), null, 'a sibling dir sharing the prefix');
  assert.equal(m.servablePath(path.join(herdr, 'repo', 'gone.png'), config.dataDir, roots), null, 'a removed file');
  assert.equal(m.servablePath(shot, config.dataDir, []), null, 'no roots, no access');
  assert.ok(m.imageRoots('/Users/u').includes('/Users/u/.herdr/worktrees'));
  assert.ok(m.imageRoots('/Users/u').includes('/Users/u/Library/Application Support/CleanShot/media'));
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

test('readMedia copies media under the screenshot roots and the temp dir too (CleanShot cases)', (t) => {
  // Not inside the checkout, not servable in place: a CleanShot recording (video under a screenshot root), a file on
  // some other folder under home, and a capture in the per-user temp dir where CleanShot's unsaved shots land.
  const base = fs.mkdtempSync(path.join(os.homedir(), '.shephrd-media-import-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const shots = path.join(base, 'CleanShot media');
  fs.mkdirSync(shots);
  fs.writeFileSync(path.join(shots, 'rec.mov'), Buffer.alloc(32, 7));
  fs.writeFileSync(path.join(base, 'desktop-ish.png'), png);
  const tmpf = path.join(fs.realpathSync(os.tmpdir()), `shephrd-import-${process.pid}.png`);
  fs.writeFileSync(tmpf, png);
  t.after(() => fs.rmSync(tmpf, { force: true }));
  fs.writeFileSync(path.join(base, 'leak.txt'), 'secret');

  const out = m.readMedia(
    [{ path: path.join(shots, 'rec.mov') }, { path: path.join(base, 'desktop-ish.png') }, { path: tmpf }, { path: path.join(base, 'leak.txt') }],
    undefined,
    [],
  );
  assert.equal(out.media.length, 3, 'a video under a screenshot root and images under home/$TMPDIR are copied');
  for (const x of out.media) assert.match(x.url, /^\/api\/media\?path=/);
  assert.equal(out.skipped.length, 1, 'a non-media file is still skipped');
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

test('prBodyMedia: an absolute link to a file on the PR head branch keeps its repo path (private repos)', () => {
  // How PR #41 linked its screenshots: github.com blob URLs with ?raw=true, on the PR's own branch.
  const body = [
    '| ![open](https://github.com/acme/app/blob/feat/quick-reply-a533/docs/screens/decision-buttons/decisions-open.png?raw=true) |',
    '<img src="https://github.com/acme/app/blob/feat/quick-reply-a533/docs/screens/decision-buttons/iphone%20open.png?raw=true" width="300">',
    '![raw](https://raw.githubusercontent.com/acme/app/feat/quick-reply-a533/docs/raw.png)',
    '![other branch](https://github.com/acme/app/blob/main/docs/main.png?raw=true)',
    '![other repo](https://github.com/acme/other/blob/feat/quick-reply-a533/docs/x.png?raw=true)',
    '![sneaky](https://raw.githubusercontent.com/acme/app/feat/quick-reply-a533/docs/%2E%2E/%2E%2E/etc.png)',
  ].join('\n');
  const media = m.prBodyMedia(body, 'acme/app', 'feat/quick-reply-a533');
  assert.deepEqual(
    media.map((x) => x.repoPath ?? null),
    ['docs/screens/decision-buttons/decisions-open.png', 'docs/raw.png', null, null, null, 'docs/screens/decision-buttons/iphone open.png'],
  );
  assert.equal(media[0]!.url, 'https://raw.githubusercontent.com/acme/app/feat/quick-reply-a533/docs/screens/decision-buttons/decisions-open.png');
});

test('prBodyMedia: an unexpanded $R/ link resolves to the PR\'s own file of that name (PR #376)', () => {
  const dir = 'docs/media/workspace-drawer';
  const files = [`${dir}/3-chip-closed.png`, `${dir}/3-chip-open.png`, `${dir}/dup.png`, 'other/dup.png', 'mac/Sources/A.swift'];
  const body = ['![chip]($R/3-chip-closed.png)', '![open](./shots/3-CHIP-open.png)', '![dup]($R/dup.png)', '![gone]($R/nowhere.png)', `![exact](${dir}/3-chip-open.png)`].join('\n');
  const media = m.prBodyMedia(body, 'acme/app', 'feat/x', 'abc123', files);
  assert.deepEqual(
    media.map((x) => x.repoPath),
    [`${dir}/3-chip-closed.png`, `${dir}/3-chip-open.png`, '$R/dup.png', '$R/nowhere.png'],
    'two names match one changed file; an ambiguous or unknown name is left as written (the card shows its placeholder)',
  );
  assert.equal(media[0]!.url, `https://raw.githubusercontent.com/acme/app/abc123/${dir}/3-chip-closed.png`);
  assert.equal(m.prBodyMedia(body, 'acme/app', 'feat/x', 'abc123')[0]!.repoPath, '$R/3-chip-closed.png', 'without the file list nothing is guessed');
});

test('mergeMedia dedupes by URL and caps', () => {
  const a = { kind: 'image' as const, url: 'https://github.com/a.png' };
  const b = { kind: 'image' as const, url: 'https://github.com/b.png' };
  assert.deepEqual(m.mergeMedia([[a], [a, b], null], 12), [a, b]);
  assert.equal(m.mergeMedia([[a, b]], 1).length, 1);
});
