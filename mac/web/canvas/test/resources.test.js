// The committed build output (mac/Sources/Shephrd/Resources/Canvas) follows the host's cache-naming rule, and index.html
// refers to files that exist. A drift from `CanvasResources.isContentHashed` (the Mac app serves hashed files `immutable`) fails here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const dir = fileURLToPath(new URL('../../../Sources/Shephrd/Resources/Canvas/', import.meta.url));
const RULE = /^[A-Za-z0-9_.]+-(?=[a-z0-9]*\d)[a-z0-9]{8,}\.[a-z0-9]+$/i;

test('every file but index.html is content-hashed as <name>-<hash>.<ext>', () => {
  const files = readdirSync(dir).filter((f) => f !== 'index.html' && !f.startsWith('.'));
  assert.ok(files.length > 10, 'the build output is committed');
  for (const f of files) assert.match(f, RULE, f);
});

test('index.html references the hashed entry and font, and they exist', () => {
  const html = readFileSync(join(dir, 'index.html'), 'utf8');
  const entry = /<script type="module" src="([^"]+)"/.exec(html)?.[1];
  const font = /url\("([^"]+\.ttf)"\)/.exec(html)?.[1];
  assert.match(entry, RULE); assert.match(font, RULE);
  assert.ok(existsSync(join(dir, entry)) && existsSync(join(dir, font)));
  assert.ok(!html.includes('__ENTRY__') && !html.includes('__INTER__'));
});

test('the manifest lists the files that are there, wasm included', () => {
  const m = JSON.parse(readFileSync(join(dir, readdirSync(dir).find((f) => f.startsWith('manifest-'))), 'utf8'));
  for (const f of Object.values(m.assets)) assert.ok(existsSync(join(dir, f)), f);
  assert.match(m.assets['canvaskit.wasm'], /^canvaskit-[a-z0-9]+\.wasm$/);
  assert.equal(m.entry, /<script type="module" src="([^"]+)"/.exec(readFileSync(join(dir, 'index.html'), 'utf8'))[1]);
});
