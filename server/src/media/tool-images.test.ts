import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { config } from '../config.ts';
import { getTracker } from '../transcripts/claude.ts';
import { MAX_TOOL_IMAGES, toolResultImages } from './tool-images.ts';

/** A 2×3 PNG header + filler: enough for the magic number and IHDR size. */
const PNG = (() => {
  const b = Buffer.alloc(40);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b);
  b.writeUInt32BE(2, 16);
  b.writeUInt32BE(3, 20);
  return b;
})();
const block = (bytes: Buffer, media_type = 'image/png') => ({ type: 'image', source: { type: 'base64', media_type, data: bytes.toString('base64') } });
const dataDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-toolimg-'));

test('an image block is stored and comes back as a media URL with its size', () => {
  const d = dataDir();
  const [img] = toolResultImages([{ type: 'text', text: 'ok' }, block(PNG)], d);
  assert.ok(img!.url.startsWith('/api/media?path='));
  assert.deepEqual([img!.width, img!.height], [2, 3]);
  const stored = decodeURIComponent(img!.url.split('path=')[1]!);
  assert.ok(stored.startsWith(path.join(d, 'media')));
  assert.deepEqual(fs.readFileSync(stored), PNG);
});

test('not-an-image bytes, unknown types, string content and extra images are skipped', () => {
  const d = dataDir();
  assert.deepEqual(toolResultImages('plain text', d), []);
  assert.deepEqual(toolResultImages([block(Buffer.from('<html>not an image</html>'))], d), []);
  assert.deepEqual(toolResultImages([block(PNG, 'image/svg+xml')], d), []);
  const many = Array.from({ length: 7 }, (_, i) => block(Buffer.concat([PNG, Buffer.from([i])])));
  assert.equal(toolResultImages(many, d).length, MAX_TOOL_IMAGES);
});

test('a Session transcript attaches the result image to its tool call', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-toolimg-tr-'));
  const prev = config.claudeProjectsDir;
  (config as { claudeProjectsDir: string }).claudeProjectsDir = dir;
  try {
    const cwd = '/Users/me/shephrd';
    const proj = path.join(dir, cwd.replace(/[^a-zA-Z0-9]/g, '-'));
    fs.mkdirSync(proj);
    const sessionId = randomUUID();
    const line = (o: object) => `${JSON.stringify({ timestamp: new Date().toISOString(), cwd, ...o })}\n`;
    fs.writeFileSync(
      path.join(proj, `${sessionId}.jsonl`),
      line({ type: 'assistant', uuid: 'a1', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/tmp/shot.png' } }] } }) +
        line({ type: 'user', uuid: 'u1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [block(PNG)] }] } }),
    );
    const messages = await getTracker(sessionId, cwd)!.refresh();
    const call = messages.find((m) => m.role === 'tool')!.tools![0]!;
    assert.equal(call.state, 'ok');
    assert.equal(call.images?.length, 1);
    assert.ok(call.images![0]!.url.startsWith('/api/media?path='));
  } finally {
    (config as { claudeProjectsDir: string }).claudeProjectsDir = prev;
  }
});
