import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { imageBlocks, MAX_BLOCK_BYTES, MAX_BLOCKS_TOTAL_BYTES } from './new-tab.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-blocks-'));
const png = (name: string, bytes: number) => {
  const p = path.join(dir, name);
  fs.writeFileSync(p, Buffer.alloc(bytes, 1));
  return p;
};

test('an uploaded image named in the message becomes a base64 image block, and the path stays in the text', () => {
  const p = png('a.png', 100);
  const message = `look at this\n${p}`;
  const blocks = imageBlocks(message);
  assert.equal(blocks.length, 1);
  assert.deepEqual(blocks[0]!.source, { type: 'base64', media_type: 'image/png', data: Buffer.alloc(100, 1).toString('base64') });
  assert.ok(message.includes(p));
});

test('an image over the per-block limit falls back to its path alone', () => {
  const big = png('big.png', MAX_BLOCK_BYTES + 1);
  assert.deepEqual(imageBlocks(`see ${big}`), []);
});

test('images past the total budget fall back to their paths; the earlier ones keep their blocks', () => {
  const each = MAX_BLOCK_BYTES; // 5 MB: two fit in 12 MB, the third doesn't
  const [a, b, c] = ['t1.jpg', 't2.jpg', 't3.jpg'].map((n) => png(n, each));
  const blocks = imageBlocks(`${a}\n${b}\n${c}`);
  assert.ok(MAX_BLOCKS_TOTAL_BYTES < each * 3 && MAX_BLOCKS_TOTAL_BYTES >= each * 2);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0]!.source.media_type, 'image/jpeg');
});
