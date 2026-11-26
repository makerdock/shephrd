import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Chat images that outlive their files (chat-media.ts): finding local markdown images, copying them into the media store
 * on first sight, the limits on what is copied, the backfill, and the transcript tracker end to end (the bug: a Session
 * closed, its scratchpad went, and the chat showed "Image not found").
 */

const { config } = await import('../config.ts');
const cm = await import('./chat-media.ts');
const { TranscriptTracker } = await import('../transcripts/claude.ts');

const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201ffa65a2b0000000049454e44ae426082', 'hex');
const png2 = Buffer.concat([png, Buffer.from('extra')]);

/** A fresh folder playing a Session scratchpad (`roots` is set to it, so tests don't depend on where tmp is). */
function scratch() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-chat-media-')));
  const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-chat-data-')));
  cm.resetChatMediaMemo();
  return { dir, dataDir, opts: { dataDir, roots: [dir] } };
}

const storedOf = (text: string) => {
  const m = /\/api\/media\?path=([^&)]+)&from=([^)]+)\)/.exec(text);
  return m ? { stored: decodeURIComponent(m[1]!), from: decodeURIComponent(m[2]!) } : null;
};

test('chatImagePaths: local markdown images only, outside code', () => {
  const text = [
    '![Before](/tmp/claude-1/s/before.png) and ![](~/shots/a.JPG)',
    '![spaced](</Users/me/Shot 1.png> "title")',
    '![remote](https://example.com/a.png) ![api](/api/media?path=%2Fx.png) ![vid](/tmp/v.mp4) [link](/tmp/l.png)',
    '`![code](/tmp/inline.png)` ![proto](//host/x.png)',
    '```',
    '![fenced](/tmp/fenced.png)',
    '```',
    '![after](/tmp/claude-1/s/before.png)',
  ].join('\n');
  assert.deepEqual(cm.chatImagePaths(text), ['/tmp/claude-1/s/before.png', '~/shots/a.JPG', '/Users/me/Shot 1.png']);
  assert.deepEqual(cm.chatImagePaths('no images here /tmp/a.png'), []);
});

test('persistChatImages: copies on first sight, then renders from the store after the file is gone', () => {
  const { dir, dataDir, opts } = scratch();
  const file = path.join(dir, 'before.png');
  fs.writeFileSync(file, png);
  const text = `Here:\n\n![Before](${file})\n\nDone.`;

  const out = cm.persistChatImages(text, opts);
  const s = storedOf(out);
  assert.ok(s, out);
  assert.equal(s.from, file, 'the original path rides along');
  assert.ok(s.stored.startsWith(path.join(dataDir, 'media') + path.sep));
  assert.deepEqual(fs.readFileSync(s.stored), png);
  assert.match(out, /^Here:\n\n!\[Before\]\(\/api\/media\?path=/);
  assert.match(out, /\n\nDone\.$/);

  // The Session closes: its scratchpad is deleted.
  fs.rmSync(dir, { recursive: true, force: true });
  cm.resetChatMediaMemo();
  assert.equal(cm.persistChatImages(text, opts), out, 'same stored copy once the original is gone');

  // Idempotent: an already rewritten text is left alone.
  assert.equal(cm.persistChatImages(out, opts), out);
});

test('persistChatImages: a path never stored and already gone stays as written', () => {
  const { dir, opts } = scratch();
  const text = `![gone](${path.join(dir, 'never.png')})`;
  assert.equal(cm.persistChatImages(text, opts), text);
});

test('persistChatImages: a file overwritten in place is stored again; the newest copy is used once it is gone', () => {
  const { dir, opts } = scratch();
  const file = path.join(dir, 'shot.png');
  fs.writeFileSync(file, png);
  const first = storedOf(cm.persistChatImages(`![](${file})`, opts))!.stored;
  fs.writeFileSync(file, png2);
  fs.utimesSync(file, new Date(), new Date(Date.now() + 5_000));
  cm.resetChatMediaMemo();
  const second = storedOf(cm.persistChatImages(`![](${file})`, opts))!.stored;
  assert.notEqual(first, second);
  assert.deepEqual(fs.readFileSync(second), png2);
  fs.rmSync(file);
  cm.resetChatMediaMemo();
  assert.equal(storedOf(cm.persistChatImages(`![](${file})`, { ...opts, now: Date.now() + 60_000 }))!.stored, second);
});

test('limits: image types only, real image bytes, 20 MB at most, inside the roots, symlinks resolved', () => {
  const { dir, dataDir, opts } = scratch();
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-chat-outside-')));
  fs.writeFileSync(path.join(outside, 'secret.png'), png);
  fs.writeFileSync(path.join(dir, 'fake.png'), 'not an image at all');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'secret');
  fs.writeFileSync(path.join(dir, 'clip.mp4'), png);
  fs.symlinkSync(path.join(outside, 'secret.png'), path.join(dir, 'link.png'));
  const big = path.join(dir, 'big.png');
  fs.writeFileSync(big, png);
  fs.truncateSync(big, cm.CHAT_IMAGE_MAX_BYTES + 1);
  fs.writeFileSync(path.join(dir, 'ok.png'), png);

  for (const name of ['fake.png', 'notes.txt', 'clip.mp4', 'link.png', 'big.png']) {
    const text = `![x](${path.join(dir, name)})`;
    assert.equal(cm.persistChatImages(text, opts), text, `${name} is not copied`);
  }
  const outsideText = `![x](${path.join(outside, 'secret.png')})`;
  assert.equal(cm.persistChatImages(outsideText, opts), outsideText, 'outside the roots');
  assert.ok(storedOf(cm.persistChatImages(`![x](${path.join(dir, 'ok.png')})`, opts)));
  assert.ok(!fs.readdirSync(path.join(dataDir, 'media')).some((f) => f.endsWith('.mp4') || f.endsWith('.txt')));

  // Default roots: home, /tmp and /private/tmp, plus the per-user temp dir (CleanShot's unsaved captures land there).
  assert.deepEqual(cm.chatImageRoots('/Users/me'), ['/Users/me', '/tmp', '/private/tmp', fs.realpathSync(os.tmpdir())]);
  const tmpf = path.join(fs.realpathSync(os.tmpdir()), `shephrd-chat-${process.pid}.png`);
  fs.writeFileSync(tmpf, png);
  try {
    assert.ok(cm.storeChatImage(tmpf, { dataDir }), 'a $TMPDIR image (a CleanShot temp file) can be stored');
  } finally {
    fs.rmSync(tmpf, { force: true });
  }
  assert.equal(cm.chatImageSource(path.join(dir, 'ok.png'), { dataDir, roots: [dir] })?.real, path.join(dir, 'ok.png'));
  assert.equal(cm.chatImageSource(path.join(dir, 'ok.png'), { dataDir, roots: [outside] }), null);
  assert.equal(cm.chatImageSource('relative/ok.png', { dataDir, roots: [dir] }), null);
});

test('limits: files already in the data dir stores are left as they are', () => {
  const { dataDir } = scratch();
  const up = path.join(dataDir, 'uploads', 'w1');
  fs.mkdirSync(up, { recursive: true });
  fs.writeFileSync(path.join(up, 'a.png'), png);
  const text = `![](${path.join(up, 'a.png')})`;
  assert.equal(cm.persistChatImages(text, { dataDir, roots: [dataDir] }), text);
});

test('looksLikeImage: PNG, JPEG, GIF, WebP, HEIC by their first bytes', () => {
  assert.ok(cm.looksLikeImage(png));
  assert.ok(cm.looksLikeImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0])));
  assert.ok(cm.looksLikeImage(Buffer.from('GIF89a')));
  assert.ok(cm.looksLikeImage(Buffer.from('RIFF\0\0\0\0WEBPVP8 ')));
  assert.ok(cm.looksLikeImage(Buffer.from('\0\0\0\x18ftypheic')));
  assert.ok(!cm.looksLikeImage(Buffer.from('-----BEGIN OPENSSH PRIVATE KEY-----')));
  assert.ok(!cm.looksLikeImage(Buffer.from('\0\0\0\x18ftypisom')), 'an mp4 is not an image');
});

test('backfill: stores the images recent transcripts name, once per data dir', async () => {
  const { dir, dataDir, opts } = scratch();
  const projects = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-chat-projects-'));
  fs.mkdirSync(path.join(projects, '-Users-me-repo'), { recursive: true });
  const shot = path.join(dir, 'after.png');
  fs.writeFileSync(shot, png);
  const lines = [
    { type: 'assistant', message: { content: [{ type: 'text', text: `After:\n\n![After](${shot})\n![gone](${path.join(dir, 'gone.png')})` }] } },
    { type: 'user', message: { content: 'no images' } },
  ];
  fs.writeFileSync(path.join(projects, '-Users-me-repo', 's1.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\nnot json ![x](/y.png)\n');

  const r = await cm.backfillChatMedia({ dirs: [projects], dataDir, roots: [dir] });
  assert.deepEqual(r, { files: 1, images: 2, stored: 1 });
  assert.ok(fs.existsSync(path.join(dataDir, 'media', '.chat-backfill-v1')));
  assert.equal(await cm.backfillChatMedia({ dirs: [projects], dataDir, roots: [dir] }), null, 'runs once');

  // The Session closes after the backfill: its image still renders.
  fs.rmSync(dir, { recursive: true, force: true });
  cm.resetChatMediaMemo();
  const s = storedOf(cm.persistChatImages(`![After](${shot})`, opts));
  assert.ok(s && fs.existsSync(s.stored));
});

test('transcript tracker: a Session chat keeps its image after the scratchpad is deleted (the bug)', async () => {
  cm.resetChatMediaMemo();
  // Under /tmp, like a Session scratchpad (/private/tmp/claude-<uid>/…/scratchpad), so the default roots apply.
  const dir = fs.realpathSync(fs.mkdtempSync('/tmp/shephrd-chat-scratch-'));
  const shot = path.join(dir, 'before.png');
  fs.writeFileSync(shot, png);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-chat-tx-')), 's.jsonl');
  const lines = [
    { type: 'user', uuid: 'u1', timestamp: '2026-11-24T10:00:00Z', message: { content: `look: ![mine](${shot})` } },
    { type: 'assistant', uuid: 'a1', timestamp: '2026-11-24T10:00:01Z', message: { id: 'm1', content: [{ type: 'text', text: `Before:\n\n![Before](${shot})` }] } },
  ];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

  const t1 = new TranscriptTracker('s', file);
  await t1.refresh();
  const before = t1.messages.map((m) => m.text);
  for (const text of before) assert.ok(storedOf(text), text);
  assert.ok(storedOf(before[1]!)!.stored.startsWith(path.join(config.dataDir, 'media') + path.sep));

  fs.rmSync(dir, { recursive: true, force: true });
  cm.resetChatMediaMemo();
  const t2 = new TranscriptTracker('s', file);
  await t2.refresh();
  assert.deepEqual(t2.messages.map((m) => m.text), before, 'the reopened chat renders from the stored copies');
  assert.ok(fs.readFileSync(file, 'utf8').includes(shot), 'the transcript file is never rewritten');
});

test('card media: a PR image in the Session worktree is stored like a chat image and outlives the worktree', () => {
  const { dir, dataDir, opts } = scratch();
  const worktree = path.join(dir, 'wt');
  fs.mkdirSync(path.join(worktree, 'docs/screens'), { recursive: true });
  const file = path.join(worktree, 'docs/screens/card.png');
  fs.writeFileSync(file, png);
  const raw = 'https://raw.githubusercontent.com/o/r/b/docs/screens/card.png';
  const pr = { kind: 'image' as const, url: raw, caption: 'After', source: 'pr' as const, repoPath: 'docs/screens/card.png' };

  const first = cm.cardPrMedia(pr, worktree, opts);
  const q = new URLSearchParams(first.url.split('?')[1]);
  assert.ok(q.get('path')!.startsWith(path.join(dataDir, 'media') + path.sep), first.url);
  assert.equal(q.get('from'), file);
  assert.equal('repoPath' in first, false, 'repoPath stays on the server');

  fs.rmSync(worktree, { recursive: true, force: true });
  cm.resetChatMediaMemo();
  assert.equal(cm.cardPrMedia(pr, worktree, opts).url, first.url, 'the stored copy after the worktree is gone');
  // Never stored and gone: the raw URL, as before.
  cm.resetChatMediaMemo();
  assert.equal(cm.cardPrMedia({ ...pr, repoPath: 'docs/screens/other.png' }, worktree, opts).url, raw);
  assert.equal(cm.cardPrMedia(pr, null, opts).url, raw);
});

test('card media: local images and videos are stored once; remote, artifact, stored and gone ones pass through', () => {
  const { dir, dataDir, opts } = scratch();
  const file = path.join(dir, 'shot.png');
  fs.writeFileSync(file, png);
  const local = { kind: 'image' as const, url: `/api/media?path=${encodeURIComponent(file)}`, caption: 'Shot', source: 'report' as const };
  const [stored] = cm.persistCardMedia([local], opts);
  const q = new URLSearchParams(stored!.url.split('?')[1]);
  assert.ok(q.get('path')!.startsWith(path.join(dataDir, 'media') + path.sep));
  assert.equal(q.get('from'), file);
  assert.equal(stored!.caption, 'Shot');
  // Again: already a stored copy (it has `from`), unchanged.
  assert.deepEqual(cm.persistCardMedia([stored!], opts), [stored]);
  // A copy already in the store with no `from` (a report's `importMedia`) is left as is.
  const inStore = { ...local, url: `/api/media?path=${encodeURIComponent(q.get('path')!)}` };
  assert.deepEqual(cm.persistCardMedia([inStore], opts), [inStore]);

  // A served-in-place video (a worktree recording) is copied into the store too, so it outlives the Session.
  const clip = path.join(dir, 'rec.mp4');
  fs.writeFileSync(clip, Buffer.concat([Buffer.from('\0\0\0\x18ftypisom', 'latin1'), Buffer.alloc(64)]));
  const vid = { kind: 'video' as const, url: `/api/media?path=${encodeURIComponent(clip)}`, source: 'report' as const };
  const [vstored] = cm.persistCardMedia([vid], opts);
  const vq = new URLSearchParams(vstored!.url.split('?')[1]);
  assert.ok(vq.get('path')!.startsWith(path.join(dataDir, 'media') + path.sep), vstored!.url);
  assert.ok(vq.get('path')!.endsWith('.mp4'));
  assert.equal(vq.get('from'), clip);
  fs.rmSync(clip);
  assert.ok(fs.existsSync(decodeURIComponent(vq.get('path')!)), 'the stored copy after the file is gone');

  const pass = [
    { kind: 'video' as const, url: `/api/media?path=${encodeURIComponent(path.join(dir, 'gone.mp4'))}` },
    { kind: 'image' as const, url: 'https://github.com/user-attachments/assets/x.png' },
    { kind: 'image' as const, url: '/api/artifacts/art-1/shot.png' },
    { kind: 'image' as const, url: `/api/media?path=${encodeURIComponent(path.join(dir, 'gone.png'))}` },
  ];
  assert.deepEqual(cm.persistCardMedia(pass, opts), pass);
});
