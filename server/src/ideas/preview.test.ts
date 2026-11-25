import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DESIGN_PREVIEW, PREVIEW_MAX_BYTES, cardMarkdown, ensurePreview, previewCardHtml, previewPath, usablePreview } from './preview.ts';
import { previewOf } from './home.ts';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(128, 1)]);
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-preview-test-')));

test('previewPath: beside the doc in previews/, or preview.png in a folder', () => {
  assert.equal(previewPath('docs/PRD.md'), 'docs/previews/PRD.png');
  assert.equal(previewPath('research/RESEARCH.md'), 'research/previews/RESEARCH.png');
  assert.equal(previewPath('PRD.md'), 'previews/PRD.png');
  assert.equal(previewPath('design/brand/'), 'design/brand/preview.png');
  assert.equal(DESIGN_PREVIEW, 'design/brand/preview.png');
});

test('usablePreview: a real PNG under the cap, not a symlink, not stale', () => {
  const d = tmp();
  const ok = path.join(d, 'ok.png');
  fs.writeFileSync(ok, PNG);
  assert.equal(usablePreview(ok), true);
  fs.writeFileSync(path.join(d, 'text.png'), 'not a png at all, just some text that is long enough to pass the size check....');
  assert.equal(usablePreview(path.join(d, 'text.png')), false);
  fs.symlinkSync(ok, path.join(d, 'link.png'));
  assert.equal(usablePreview(path.join(d, 'link.png')), false);
  assert.equal(usablePreview(ok, Date.now() + 60_000), false, 'written before the run started');
  assert.equal(usablePreview(path.join(d, 'missing.png')), false);
  assert.ok(PREVIEW_MAX_BYTES <= 8 * 1024 * 1024, 'well under the 25 MB publish limit');
});

test('the card: escaped, the doc top without its title, no images or scripts', () => {
  const md = `# PRD — <Kite>\n\n## Problem\nIt is hard.\n\n![x](https://example.com/x.png)\n<script>alert(1)</script>\n${'line\n'.repeat(2000)}`;
  const body = cardMarkdown(md);
  assert.doesNotMatch(body, /^# PRD/);
  assert.ok(body.length <= 2600);
  const html = previewCardHtml({ ideaName: 'Kite & <Co>', label: 'PRD', file: 'docs/PRD.md', md });
  assert.match(html, /Kite &amp; &lt;Co&gt;/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /<h2[^>]*>Problem<\/h2>/);
});

test('ensurePreview: keeps the agent\'s own, else renders a card; null without a doc or when rendering fails', async () => {
  const root = tmp();
  fs.mkdirSync(path.join(root, 'docs/previews'), { recursive: true });
  fs.writeFileSync(path.join(root, 'docs/PRD.md'), '# PRD\n\nSome text.');
  const calls: string[] = [];
  const render = async (_html: string, out: string) => {
    calls.push(out);
    fs.writeFileSync(out, PNG);
    return true;
  };
  assert.equal(await ensurePreview(root, 'docs/PRD.md', { ideaName: 'Kite', label: 'PRD' }, render), 'docs/previews/PRD.png');
  assert.equal(calls.length, 1);
  // Now there is one: kept, not rendered again.
  assert.equal(await ensurePreview(root, 'docs/PRD.md', { ideaName: 'Kite', label: 'PRD' }, render), 'docs/previews/PRD.png');
  assert.equal(calls.length, 1);
  assert.equal(await ensurePreview(root, 'docs/NONE.md', { ideaName: 'Kite', label: 'PRD' }, render), null);
  assert.equal(await ensurePreview(root, 'docs/PRD.md', { ideaName: 'Kite', label: 'PRD', out: 'docs/previews/X.png' }, async () => false), null);
});

test('previewOf: the doc preview, the design-system sheet, else the first image', () => {
  const root = tmp();
  fs.mkdirSync(path.join(root, 'docs/previews'), { recursive: true });
  fs.writeFileSync(path.join(root, 'docs/previews/PRD.png'), PNG);
  assert.match(previewOf(root, 'kite', 'prd', 'docs/PRD.md', ['docs/PRD.md']) ?? '', /\/api\/ideas\/kite\/files\/docs\/previews\/PRD\.png$/);
  assert.equal(previewOf(root, 'kite', 'flows', 'docs/FLOWS.md', ['docs/FLOWS.md']), null);
  assert.match(previewOf(root, 'kite', 'landing', 'landing/', ['landing/LANDING.md', 'landing/shots/desktop.png', 'landing/shots/mobile.png']) ?? '', /desktop\.png$/);
  assert.match(previewOf(root, 'kite', 'brand', 'design/brand/', ['design/brand/option-1/logo.png']) ?? '', /option-1\/logo\.png$/);
  fs.mkdirSync(path.join(root, 'design/brand'), { recursive: true });
  fs.writeFileSync(path.join(root, DESIGN_PREVIEW), PNG);
  assert.match(previewOf(root, 'kite', 'brand', 'design/brand/', ['design/brand/option-1/logo.png', DESIGN_PREVIEW]) ?? '', /design\/brand\/preview\.png$/);
});
