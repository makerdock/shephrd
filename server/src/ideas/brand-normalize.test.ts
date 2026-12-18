import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { brandFound, normalizeBrand, renderSvg } from './brand-normalize.ts';
import { PNG, snapshot, svg, writeCanonical, writeEmberline, writePickleSwap } from './brand-fixtures.ts';
import { brandDone, readBrandJson, readBrandOptions, recommendedBrand } from './pipeline.ts';

const PAST = new Date(Date.now() - 3 * 60 * 60_000);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'brand-norm-'));
const read = (root: string, rel: string) => fs.readFileSync(path.join(root, rel));
const recommended = (root: string) => [1, 2, 3].filter((n) => readBrandJson(path.join(root, `design/brand/option-${n}/brand.json`))?.recommended);

/** Everything the originals held is still there, byte for byte. */
function assertKept(before: Record<string, string>, root: string) {
  const after = snapshot(root);
  for (const [f, hex] of Object.entries(before)) assert.equal(after[f], hex, `${f} was kept`);
}

describe('brand normaliser', () => {
  it('the canonical layout is left alone, and a second run changes nothing', () => {
    const root = tmp();
    writeCanonical(root);
    const before = snapshot(root);
    const r = normalizeBrand(root);
    assert.deepEqual(r.options, []);
    assert.deepEqual(snapshot(root), before);
    assert.equal(brandDone(root, null), 3);
  });

  it("Emberline's layout (01-thread/ 02-index/ 03-banked/, written long ago) becomes option-1..3 with a rendered logo.png", () => {
    const root = tmp();
    writeEmberline(root, PAST);
    const before = snapshot(root);
    assert.equal(brandDone(root, null), 0);
    const r = normalizeBrand(root);
    assert.deepEqual(r.options, [1, 2, 3]);
    assertKept(before, root);
    assert.equal(brandDone(root, Date.now() - 60_000), 3, 'the new files are fresh, so they pass the since gate');
    const names = readBrandOptions(root, 'x', Date.now() - 60_000)!.map((o) => o.name);
    assert.deepEqual(names, ['Thread', 'Index', 'Banked']);
    assert.deepEqual(readBrandOptions(root, 'x')!.map((o) => o.palette[0]!.hex), ['#E4572E', '#1B1B1F', '#2E86AB'], 'palette from each folder\'s tokens');
    assert.match(readBrandOptions(root, 'x')![0]!.tagline, /^A mark built on the idea of thread\./);
    assert.deepEqual(recommended(root), [1], 'exactly one recommended');
    assert.equal(recommendedBrand(root), 1);
    // The vector stays next to the PNG and is listed in brand.json.
    const j = JSON.parse(read(root, 'design/brand/option-2/brand.json').toString()) as Record<string, unknown>;
    assert.equal(j.svg, 'logo.svg');
    assert.equal(j.logo, 'logo.png');
    assert.equal(j.source, 'design/brand/02-index/mark.svg');
    assert.equal(read(root, 'design/brand/option-2/logo.svg').toString(), svg('#1B1B1F', 'Index'));
    assert.ok(fs.existsSync(path.join(root, 'design/brand/option-2/mono.svg')));
    assert.equal(read(root, 'design/brand/option-1/logo.png').subarray(1, 4).toString(), 'PNG');
    // Idempotent.
    const mid = snapshot(root);
    assert.deepEqual(normalizeBrand(root).options, []);
    assert.deepEqual(snapshot(root), mid);
  });

  it("Pickle Swap's layout (loose SVGs and logo-options.html) maps the first 3 non-variant SVGs by filename", () => {
    const root = tmp();
    writePickleSwap(root, PAST);
    const before = snapshot(root);
    const r = normalizeBrand(root);
    assert.deepEqual(r.options, [1, 2, 3]);
    assertKept(before, root);
    assert.equal(brandDone(root, Date.now() - 60_000), 3);
    assert.deepEqual(
      readBrandOptions(root, 'x')!.map((o) => o.name),
      ['Gherkin Stamp', 'Jar Lid', 'Swap Arrows'],
      'the html alt names the first; the others come from the filename; the -mono variant is not an option',
    );
    // Design-system tokens/DESIGN.md absent here: the palette comes from the SVG's own colours.
    assert.equal(readBrandOptions(root, 'x')![0]!.palette[0]!.hex, '#FFFFFF');
    assert.deepEqual(recommended(root), [1]);
  });

  it('fills only the empty slots: an existing valid option is never overwritten', () => {
    const root = tmp();
    writeCanonical(root, ['Keep', 'Gone', 'Gone'], PAST);
    fs.rmSync(path.join(root, 'design/brand/option-2'), { recursive: true });
    fs.rmSync(path.join(root, 'design/brand/option-3'), { recursive: true });
    fs.writeFileSync(path.join(root, 'design/brand/a.svg'), svg('#112233'));
    fs.writeFileSync(path.join(root, 'design/brand/b.svg'), svg('#445566'));
    const before = snapshot(root);
    assert.deepEqual(normalizeBrand(root).options, [2, 3]);
    assertKept(before, root);
    assert.equal(readBrandJson(path.join(root, 'design/brand/option-1/brand.json'))!.name, 'Keep');
    assert.deepEqual(recommended(root), [2], 'none was marked after option 2 left: the first one built is, so exactly one is');
  });

  it('an option-N/ with only an SVG gets its PNG; a brand.json already there is kept', () => {
    const root = tmp();
    writeCanonical(root, ['A', 'B', 'C']);
    fs.rmSync(path.join(root, 'design/brand/option-3/logo.png'));
    fs.writeFileSync(path.join(root, 'design/brand/option-3/mark.svg'), svg('#778899'));
    assert.deepEqual(normalizeBrand(root).options, [3]);
    assert.equal(brandDone(root, null), 3);
    assert.equal(readBrandJson(path.join(root, 'design/brand/option-3/brand.json'))!.name, 'C');
  });

  it('a source it cannot render leaves the slot empty and does not throw; found lists the real paths', () => {
    const root = tmp();
    fs.mkdirSync(path.join(root, 'design/brand'), { recursive: true });
    fs.writeFileSync(path.join(root, 'design/brand/broken.svg'), '<svg this is not xml');
    fs.writeFileSync(path.join(root, 'design/brand/good.svg'), svg('#123456'));
    const r = normalizeBrand(root);
    assert.deepEqual(r.options, [2]);
    assert.deepEqual(r.failed, [1]);
    assert.equal(brandDone(root, null), 1);
    assert.ok(r.found.includes('design/brand/broken.svg'));
    assert.equal(renderSvg(path.join(root, 'design/brand/broken.svg')), null);
  });

  it('a PNG next to a folder is copied as it is; nothing under design/brand/ is not an error', () => {
    const root = tmp();
    assert.deepEqual(normalizeBrand(root), { options: [], failed: [], found: [] });
    fs.mkdirSync(path.join(root, 'design/brand/01-sun'), { recursive: true });
    fs.writeFileSync(path.join(root, 'design/brand/01-sun/logo.png'), PNG);
    assert.deepEqual(normalizeBrand(root).options, [1]);
    assert.equal(brandDone(root, null), 1, 'one of three');
    assert.deepEqual(brandFound(root).sort(), ['design/brand/01-sun/logo.png', 'design/brand/option-1/brand.json', 'design/brand/option-1/brand.md', 'design/brand/option-1/logo.png'].sort());
  });
});
