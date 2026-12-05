import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import { localOnly } from '../http/guard.ts';
import { isAllowed } from '../lan/app.ts';
import { deflateSync, crc32 } from 'node:zlib';
import { createHash } from 'node:crypto';
import { TEMPLATE_DEFAULTS, classify, discoverLogos, icnsPng, imageSize, repoTop } from './logo-discovery.ts';
import { decodePng, logoGround, trimMargin } from './logo-ground.ts';
import { logoRouter } from './logo-routes.ts';
import { LogoFetcher, ORIGINAL_FALLBACK_BYTES, RETRY_MS, SCAN_VERSION, type LogoDeps, keepOriginal, normalizeCommand, readCandidates, readRecord, shouldFetch } from './logos.ts';

// Fixture repos are built in a temp dir per test, so nothing logo-shaped is ever committed to this repo (the scan of
// shephrd itself must not find them).
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-logos-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

let n = 0;
/** A repo with `files` (path → content); `png(w, h)` makes a PNG header of that size. */
function repo(files: Record<string, string | Buffer>): string {
  const root = path.join(tmp, `repo-${++n}`);
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  }
  fs.mkdirSync(root, { recursive: true });
  return root;
}

function png(width: number, height: number): Buffer {
  const b = Buffer.alloc(33);
  b.writeUInt32BE(0x89504e47, 0);
  b.writeUInt32BE(0x0d0a1a0a, 4);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}
/** An `.icns` holding a PNG of each `[size, type]`, plus a legacy ARGB entry. */
function icns(entries: [number, string][]): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8);
    head.write(type, 0, 'ascii');
    head.writeUInt32BE(data.length + 8, 4);
    return Buffer.concat([head, data]);
  };
  const body = Buffer.concat([chunk('ic04', Buffer.from('ARGB....')), ...entries.map(([px, t]) => chunk(t, png(px, px)))]);
  const head = Buffer.alloc(8);
  head.write('icns', 0, 'ascii');
  head.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([head, body]);
}
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>';

const rels = (root: string, agent: string[] = [], names: string[] = []) => discoverLogos(root, agent, names).map((c) => c.rel);

describe('logo discovery ranking', () => {
  it('svg beats png of the same kind', () => {
    const root = repo({ 'public/logo.png': png(512, 512), 'public/logo.svg': SVG });
    assert.deepEqual(rels(root), ['public/logo.svg', 'public/logo.png']);
  });

  it('an app icon beats a favicon, even an svg one', () => {
    const root = repo({
      'public/favicon.svg': SVG,
      'ios/App/Assets.xcassets/AppIcon.appiconset/icon-1024.png': png(1024, 1024),
      'ios/App/Assets.xcassets/AppIcon.appiconset/icon-40.png': png(40, 40),
    });
    const ranked = discoverLogos(root);
    assert.equal(ranked[0]!.rel, 'ios/App/Assets.xcassets/AppIcon.appiconset/icon-1024.png');
    assert.equal(ranked[0]!.kind, 'app-icon');
    assert.equal(ranked.at(-1)!.rel, 'public/favicon.svg');
  });

  it('the largest square png wins among rasters', () => {
    const root = repo({ 'assets/logo-64.png': png(64, 64), 'assets/logo-wide.png': png(800, 200), 'assets/logo-512.png': png(512, 512) });
    assert.deepEqual(rels(root), ['assets/logo-512.png', 'assets/logo-64.png', 'assets/logo-wide.png']);
  });

  it('a logo beats a favicon, and an og image comes last', () => {
    const root = repo({ 'public/og-image.png': png(1200, 630), 'public/favicon.ico': Buffer.from([0, 0, 1, 0, 1, 0, 64, 64]), 'static/logo.png': png(256, 256) });
    assert.deepEqual(rels(root), ['static/logo.png', 'public/favicon.ico', 'public/og-image.png']);
  });

  it('no logo at all → nothing (the client draws a monogram)', () => {
    const root = repo({ 'src/index.ts': 'export {}', 'docs/screenshot.png': png(1400, 900), 'README.md': '# thing\n\n![screenshot](docs/screenshot.png)' });
    assert.deepEqual(rels(root), []);
  });

  it('skips node_modules, dot folders and test fixtures', () => {
    const root = repo({ 'node_modules/pkg/logo.svg': SVG, 'tests/fixtures/logo.svg': SVG, '.claude/worktrees/x/logo.svg': SVG, 'src/index.ts': '' });
    assert.deepEqual(rels(root), []);
  });

  it('Android mipmap, .icns, Expo app.json icon and README logos are found', () => {
    const root = repo({
      'android/app/src/main/res/mipmap-xxxhdpi/ic_launcher.png': png(192, 192),
      'mac/Shephrd.icns': Buffer.from('icns'),
      'app.json': JSON.stringify({ expo: { icon: './assets/images/brand.png' } }),
      'assets/images/brand.png': png(1024, 1024),
      'README.md': '<p align="center"><img src="./media/mark.png" alt="mark"></p>',
      'media/mark.png': png(300, 300),
    });
    const ranked = discoverLogos(root);
    const kind = (rel: string) => ranked.find((c) => c.rel === rel)?.kind;
    assert.equal(kind('android/app/src/main/res/mipmap-xxxhdpi/ic_launcher.png'), 'app-icon');
    assert.equal(kind('mac/Shephrd.icns'), 'app-icon');
    assert.equal(kind('assets/images/brand.png'), 'manifest');
    assert.equal(kind('media/mark.png'), 'readme');
    assert.equal(ranked[0]!.rel, 'mac/Shephrd.icns', 'the 1024 icns is the largest square app icon');
  });

  it("adds the agent's paths, but never one outside the repo", () => {
    const other = repo({ 'logo.svg': SVG });
    const root = repo({ 'media/brand-mark.png': png(400, 400) });
    fs.symlinkSync(path.join(other, 'logo.svg'), path.join(root, 'escape.svg'));
    const ranked = discoverLogos(root, ['media/brand-mark.png', '../' + path.basename(other) + '/logo.svg', path.join(other, 'logo.svg'), 'escape.svg']);
    assert.deepEqual(ranked.map((c) => [c.rel, c.kind]), [['media/brand-mark.png', 'agent']]);
  });

  it('classify and imageSize', () => {
    assert.equal(classify('src/app/icon.svg'), 'favicon');
    assert.equal(classify('assets/icon.png'), 'app-icon');
    assert.equal(classify('docs/diagram.png'), null);
    assert.equal(classify('logo.txt'), null);
    assert.deepEqual(imageSize(png(48, 32)), { width: 48, height: 32 });
  });

  it('reads the agent reply', () => {
    assert.deepEqual(readCandidates('Looking around…\n{"candidates": ["a.svg", 3, "b.png"]}'), ['a.svg', 'b.png']);
    assert.equal(readCandidates('no json'), undefined);
  });
});

/** A real RGBA PNG, `pixel(x, y)` → [r, g, b, a]. */
function rgba(size: number, pixel: (x: number, y: number) => [number, number, number, number]): Buffer {
  const chunk = (type: string, body: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(body.length);
    const tb = Buffer.concat([Buffer.from(type, 'ascii'), body]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(tb));
    return Buffer.concat([len, tb, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const rows: Buffer[] = [];
  for (let y = 0; y < size; y++) {
    const row = Buffer.alloc(1 + size * 4);
    row[0] = y % 2; // filter 0 and 1 alternately, so unfiltering is exercised
    let prev = [0, 0, 0, 0];
    for (let x = 0; x < size; x++) {
      const px = pixel(x, y);
      for (let c = 0; c < 4; c++) row[1 + x * 4 + c] = (row[0] === 1 ? px[c]! - prev[c]! : px[c]!) & 0xff;
      prev = px;
    }
    rows.push(row);
  }
  return Buffer.concat([png(0, 0).subarray(0, 8), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
}

describe('own logos only (fixes from the first backfill)', () => {
  it("a portfolio's client logos and a vendored skill's logo are not the project's (utkarsh-portfolio)", () => {
    const root = repo({
      'agent/skills/avoid-ai-writing/assets/logo-dark.svg': SVG,
      'public/capacitr/logo.png': png(160, 160),
      'public/outlier-qr/icon-512.png': png(512, 512),
      'public/favicon.svg': SVG,
    });
    assert.deepEqual(rels(root), ['public/favicon.svg']);
    assert.deepEqual(rels(root, ['public/capacitr/logo.png', 'agent/skills/avoid-ai-writing/assets/logo-dark.svg']), ['public/favicon.svg'], "the agent's foreign picks are refused too");
  });

  it("another brand's logo and an icon set's glyph are not the project's (Exo)", () => {
    const root = repo({ 'assets/icons/data/icon.svg': SVG, 'assets/icons/data/microsoft-logo.svg': SVG, 'assets/google-logo.png': png(64, 64) });
    assert.deepEqual(rels(root), []);
  });

  it("a logo named after the project is kept, by folder, package, Xcode app or Workspace name", () => {
    const root = repo({
      'apps/web/public/brand-kit/capacitr-logo-tile.svg': SVG,
      'package.json': JSON.stringify({ name: '@acme/rocket-app' }),
      'static/rocket-logo.svg': SVG,
      'apps/mobile/ios/YOLO/yolo-logo.png': png(64, 64),
      'media/totalis-logo.svg': SVG,
    });
    const found = rels(root, [], ['Capacitr', 'totalis-client']);
    assert.ok(found.includes('apps/web/public/brand-kit/capacitr-logo-tile.svg'));
    assert.ok(found.includes('static/rocket-logo.svg'));
    assert.ok(found.includes('apps/mobile/ios/YOLO/yolo-logo.png'));
    assert.ok(found.includes('media/totalis-logo.svg'));
  });

  it('an Icon Composer .icon bundle gives its layer as the app icon, after a full app icon (Exo)', () => {
    const icon = { groups: [{ layers: [{ 'image-name': 'Path.svg', name: 'Path' }] }] };
    const root = repo({ 'assets/AppIcon.icon/icon.json': JSON.stringify(icon), 'assets/AppIcon.icon/Assets/Path.svg': SVG, 'public/favicon.svg': SVG });
    const ranked = discoverLogos(root);
    assert.equal(ranked[0]!.rel, 'assets/AppIcon.icon/Assets/Path.svg');
    assert.equal(ranked[0]!.kind, 'app-icon');
    fs.mkdirSync(path.join(root, 'ios/App/Assets.xcassets/AppIcon.appiconset'), { recursive: true });
    fs.writeFileSync(path.join(root, 'ios/App/Assets.xcassets/AppIcon.appiconset/icon.png'), png(1024, 1024));
    assert.equal(discoverLogos(root)[0]!.rel, 'ios/App/Assets.xcassets/AppIcon.appiconset/icon.png', 'the full icon beats the bare glyph');
  });

  it("a framework template's default icon is not a logo, nor its .icon layers (Jane: create-expo-app)", () => {
    const template = png(1024, 1024);
    template.write('expo', 29, 'ascii'); // distinct bytes standing in for the template file
    TEMPLATE_DEFAULTS.set(createHash('sha256').update(template).digest('hex'), 'test template');
    const icon = { groups: [{ layers: [{ 'image-name': 'expo-symbol 2.svg' }, { 'image-name': 'grid.png' }] }] };
    const root = repo({
      'apps/mobile/assets/images/icon.png': template,
      'apps/mobile/assets/expo.icon/icon.json': JSON.stringify(icon),
      'apps/mobile/assets/expo.icon/Assets/expo-symbol 2.svg': SVG,
      'apps/mobile/assets/expo.icon/Assets/grid.png': png(1024, 1024),
    });
    assert.deepEqual(rels(root), []);
  });

  it('any image in a logo/brand folder is a logo (shephrd: assets/logo/shephrd-icon.svg)', () => {
    const root = path.join(tmp, 'shephrd');
    fs.mkdirSync(path.join(root, 'assets/logo'), { recursive: true });
    fs.writeFileSync(path.join(root, 'assets/logo/shephrd-icon.svg'), SVG);
    assert.equal(classify('assets/logo/shephrd-icon.svg'), 'logo');
    assert.deepEqual(rels(root), ['assets/logo/shephrd-icon.svg']);
  });
});

describe('logo ground', () => {
  const glyph = (on: [number, number, number]) => rgba(32, (x, y) => (x > 8 && x < 24 && y > 8 && y < 24 ? [...on, 255] : [0, 0, 0, 0]));
  it('decodes a filtered RGBA PNG', () => {
    const img = decodePng(glyph([255, 255, 255]))!;
    assert.equal(img.width, 32);
    assert.equal(img.channels, 4);
    assert.equal(img.data[(16 * 32 + 16) * 4 + 3], 255);
    assert.equal(img.data[3], 0);
  });
  it('a white glyph on transparent needs a dark ground (Exo), a black one a light ground', () => {
    assert.equal(logoGround(glyph([255, 255, 255])), 'dark');
    assert.equal(logoGround(glyph([10, 10, 10])), 'light');
  });
  it('an opaque icon, or a rounded tile with clear corners, brings its own ground', () => {
    assert.equal(logoGround(rgba(32, () => [255, 255, 255, 255])), null);
    assert.equal(logoGround(rgba(32, (x, y) => ((x < 2 || x > 29) && (y < 2 || y > 29) ? [0, 0, 0, 0] : [1, 255, 170, 255]))), null);
    assert.equal(logoGround(png(8, 8)), null, 'unreadable → no opinion');
  });
  it('trims a macOS-grid app icon to its tile, which then brings its own ground (shephrd mac/Resources/AppIcon.icns)', () => {
    // A dark tile in the middle 24 px of a 32 px canvas, like the 824-in-1024 macOS grid.
    const padded = rgba(32, (x, y) => (x >= 4 && x < 28 && y >= 3 && y < 27 ? [22, 64, 56, 255] : [0, 0, 0, 0]));
    assert.equal(logoGround(padded), 'light', 'untrimmed, the tile reads as a dark glyph on transparent');
    const img = decodePng(trimMargin(padded)!)!;
    assert.deepEqual([img.width, img.height], [24, 24]);
    assert.equal(img.data[3], 255, 'the corner is the tile');
    assert.equal(logoGround(trimMargin(padded)!), null);
    assert.equal(trimMargin(rgba(32, () => [1, 2, 3, 255])), null, 'nothing to trim');
    assert.equal(trimMargin(png(8, 8)), null, 'unreadable');
  });
});

describe('logo trigger', () => {
  let clock = 1_700_000_000_000;
  let ws = 0;
  const id = () => `wT${++ws}`;
  const notProfilable = (root: string) => root !== os.homedir();

  function fetcher(over: Partial<LogoDeps> = {}) {
    const dir = path.join(tmp, `logos-${++n}`);
    const changes: number[] = [];
    const f = new LogoFetcher(
      () => changes.push(1),
      {
        agent: async () => [],
        github: async () => null,
        avatar: async () => null,
        normalize: async (src, dest) => (fs.copyFileSync(src, dest), true),
        repoTop,
        now: () => clock,
        ...over,
      },
      dir,
    );
    return { f, dir, changes };
  }

  it('fires once per new Workspace and stores the logo centrally', async () => {
    const { f, dir } = fetcher();
    const w = { id: id(), root: repo({ 'public/logo.svg': SVG }) };
    f.observe([w], notProfilable);
    f.observe([w], notProfilable); // queued: not again
    assert.equal(f.logo(w.id, w.root)?.status, 'pending');
    await f.idle();
    f.observe([w], notProfilable); // found: never again
    await f.idle();
    assert.equal(f.runs, 1);
    const logo = f.logo(w.id, w.root)!;
    assert.equal(logo.status, 'found');
    assert.equal(logo.kind, 'logo');
    assert.equal(logo.source, 'public/logo.svg');
    assert.equal(logo.foundAt, clock);
    assert.match(logo.url!, new RegExp(`^/api/workspaces/${w.id}/logo\\?v=${clock}$`));
    assert.ok(fs.existsSync(path.join(dir, `${w.id}.svg`)));
    assert.ok(fs.existsSync(path.join(dir, `${w.id}-256.png`)));
    assert.equal(f.file(w.id, w.root)!.type, 'image/png');
    assert.equal(f.file(w.id, w.root, true)!.type, 'image/svg+xml');
    // The repo is never written to.
    assert.deepEqual(fs.readdirSync(w.root), ['public']);
  });

  it('backfills existing Workspaces with no logo after a restart, and leaves the rest', async () => {
    const a = { id: id(), root: repo({ 'logo.png': png(128, 128) }) };
    const b = { id: id(), root: repo({ 'static/logo.svg': SVG }) };
    const first = fetcher();
    first.f.observe([a], notProfilable);
    await first.f.idle();
    // A new server process: same database, new fetcher.
    const second = fetcher();
    fs.cpSync(first.dir, second.dir, { recursive: true });
    second.f.observe([a, b], notProfilable);
    await second.f.idle();
    assert.equal(second.f.runs, 1, 'only b, which had no logo, ran');
    assert.equal(second.f.logo(b.id, b.root)?.status, 'found');
    assert.equal(second.f.logo(a.id, a.root)?.status, 'found');
  });

  it('records none (monogram) and retries only after RETRY_MS', async () => {
    const { f } = fetcher();
    const w = { id: id(), root: repo({ 'src/main.rs': 'fn main() {}' }) };
    f.observe([w], notProfilable);
    await f.idle();
    assert.deepEqual({ ...f.logo(w.id, w.root), attemptedAt: 0 }, { status: 'none', url: null, kind: null, source: null, ground: null, foundAt: null, attemptedAt: 0, error: null });
    clock += RETRY_MS - 1;
    f.observe([w], notProfilable);
    await f.idle();
    assert.equal(f.runs, 1, 'a recent attempt is not repeated');
    clock += 2;
    f.observe([w], notProfilable);
    await f.idle();
    assert.equal(f.runs, 2);
  });

  it('refetch runs again, and keeps the old logo when the new run finds nothing', async () => {
    const { f } = fetcher();
    const w = { id: id(), root: repo({ 'logo.svg': SVG }) };
    f.observe([w], notProfilable);
    await f.idle();
    fs.rmSync(path.join(w.root, 'logo.svg'));
    assert.equal(f.refetch(w.id, w.root, notProfilable), true);
    await f.idle();
    assert.equal(f.runs, 2);
    assert.equal(f.logo(w.id, w.root)?.status, 'found');
    fs.writeFileSync(path.join(w.root, 'icon.png'), png(512, 512));
    f.refetch(w.id, w.root, notProfilable);
    await f.idle();
    assert.equal(f.logo(w.id, w.root)?.source, 'icon.png');
    assert.equal(f.refetch(w.id, os.homedir(), notProfilable), false, 'home is never read');
  });

  it('runs again when the Workspace id now points at another root', async () => {
    const { f } = fetcher();
    const w = { id: id(), root: repo({ 'logo.svg': SVG }) };
    f.observe([w], notProfilable);
    await f.idle();
    const moved = { id: w.id, root: repo({ 'favicon.png': png(32, 32) }) };
    assert.equal(f.logo(moved.id, moved.root), undefined, "another root's logo is never shown");
    f.observe([moved], notProfilable);
    await f.idle();
    assert.equal(f.runs, 2);
    assert.equal(f.logo(moved.id, moved.root)?.source, 'favicon.png');
  });

  it("uses the agent's finds, and the scan when the agent fails", async () => {
    const root = repo({ 'design/brand-final.png': png(600, 600), 'public/favicon.png': png(32, 32) });
    const withAgent = fetcher({ agent: async (r) => (assert.equal(r, root), ['design/brand-final.png']) });
    const w = { id: id(), root };
    withAgent.f.observe([w], notProfilable);
    await withAgent.f.idle();
    // A favicon ranks above an agent-only find; the agent's path still counts as a candidate.
    assert.equal(withAgent.f.logo(w.id, root)?.source, 'public/favicon.png');

    const failing = fetcher({ agent: async () => { throw new Error('acpx missing'); } });
    const v = { id: id(), root: repo({ 'logo.png': png(64, 64) }) };
    failing.f.observe([v], notProfilable);
    await failing.f.idle();
    assert.equal(failing.f.logo(v.id, v.root)?.status, 'found');
  });

  it("a run for one Workspace never takes another repo's file", async () => {
    const other = repo({ 'logo.svg': SVG });
    const { f } = fetcher({ agent: async () => [path.join(other, 'logo.svg'), `../${path.basename(other)}/logo.svg`] });
    const w = { id: id(), root: repo({ 'README.md': '# x' }) };
    f.observe([w], notProfilable);
    await f.idle();
    assert.equal(f.logo(w.id, w.root)?.status, 'none');
  });

  it("falls back to the GitHub organisation's avatar", async () => {
    const { f } = fetcher({ github: async () => 'acme/rockets', avatar: async (g) => (assert.equal(g, 'acme/rockets'), { bytes: png(256, 256), ext: '.png' }) });
    const w = { id: id(), root: repo({ 'README.md': '# rockets' }) };
    f.observe([w], notProfilable);
    await f.idle();
    const logo = f.logo(w.id, w.root)!;
    assert.equal(logo.kind, 'github');
    assert.equal(logo.source, 'github:acme');
  });

  it('a Workspace rooted in a package of a repo gets the repo\'s app icon, not the GitHub avatar (shephrd-dev: <repo>/server)', async () => {
    const top = repo({ '.git/HEAD': 'ref: refs/heads/main\n', 'mac/Resources/AppIcon.icns': icns([[256, 'ic08'], [1024, 'ic10']]), 'server/src/index.ts': 'export {}' });
    const { f } = fetcher({ github: async () => 'acme/rockets', avatar: async () => ({ bytes: png(256, 256), ext: '.png' }) });
    const w = { id: id(), root: path.join(top, 'server') };
    f.observe([w], notProfilable);
    await f.idle();
    const logo = f.logo(w.id, w.root)!;
    assert.equal(logo.kind, 'app-icon');
    assert.equal(logo.source, 'mac/Resources/AppIcon.icns');
  });

  it('stores a full app icon without its clear margin, so it fills the tile; a plain logo is left as is', async () => {
    const padded = rgba(32, (x, y) => (x >= 4 && x < 28 && y >= 4 && y < 28 ? [22, 64, 56, 255] : [0, 0, 0, 0]));
    const { f } = fetcher();
    const app = { id: id(), root: repo({ 'ios/App/Assets.xcassets/AppIcon.appiconset/icon.png': padded }) };
    const logo = { id: id(), root: repo({ 'public/logo.png': padded }) };
    f.observe([app, logo], notProfilable);
    await f.idle();
    assert.equal(decodePng(fs.readFileSync(f.file(app.id, app.root)!.file))!.width, 24);
    assert.equal(f.logo(app.id, app.root)!.ground, null);
    assert.equal(decodePng(fs.readFileSync(f.file(logo.id, logo.root)!.file))!.width, 32);
  });

  it("a package's own logo still beats the repo's", async () => {
    const top = repo({ '.git/HEAD': 'x', 'mac/Resources/AppIcon.icns': icns([[256, 'ic08']]), 'apps/web/public/logo.svg': SVG });
    const { f } = fetcher();
    const w = { id: id(), root: path.join(top, 'apps/web') };
    f.observe([w], notProfilable);
    await f.idle();
    assert.equal(f.logo(w.id, w.root)?.source, 'public/logo.svg');
  });

  it('a GitHub avatar from an older search is fetched once more; a repo logo is not', () => {
    const base = { root: '/r', status: 'found' as const, source: 'x', file: 'w.png', png: null, foundAt: 1, attemptedAt: 1, error: null };
    assert.equal(shouldFetch({ ...base, kind: 'github' }, '/r', 2, () => true), true);
    assert.equal(shouldFetch({ ...base, kind: 'github', scan: SCAN_VERSION }, '/r', 2, () => true), false);
    assert.equal(shouldFetch({ ...base, kind: 'logo' }, '/r', 2, () => true), false);
  });

  it('shouldFetch', () => {
    const exists = () => true;
    const base = { root: '/r', kind: null, source: null, file: null, png: null, foundAt: null, error: null };
    assert.equal(shouldFetch(null, '/r', 0, exists), true);
    assert.equal(shouldFetch({ ...base, status: 'found', file: 'w.svg', attemptedAt: 0 }, '/r', 1e15, exists), false);
    assert.equal(shouldFetch({ ...base, status: 'found', file: 'w.svg', attemptedAt: 0 }, '/r', 0, () => false), true);
    assert.equal(shouldFetch({ ...base, status: 'found', file: 'w.svg', attemptedAt: 0 }, '/other', 0, exists), true);
    assert.equal(shouldFetch({ ...base, status: 'failed', attemptedAt: 10 }, '/r', 10 + RETRY_MS, exists), false);
    assert.equal(shouldFetch({ ...base, status: 'fetching', attemptedAt: 10 }, '/r', 11 + RETRY_MS, exists), true);
  });

  it('a manual override is stored as kind manual and survives a refetch that finds nothing', async () => {
    const { f } = fetcher();
    const w = { id: id(), root: repo({ 'README.md': '# shephrd' }) };
    const art = path.join(tmp, 'shephrd-icon.svg');
    fs.writeFileSync(art, SVG);
    assert.equal(await f.override(w.id, w.root, art), true);
    assert.deepEqual([f.logo(w.id, w.root)?.kind, f.logo(w.id, w.root)?.source], ['manual', 'override:shephrd-icon.svg']);
    f.observe([w], notProfilable);
    await f.idle();
    assert.equal(f.runs, 0, 'a found (overridden) logo is never re-run by the trigger');
    f.refetch(w.id, w.root, notProfilable);
    await f.idle();
    assert.equal(f.logo(w.id, w.root)?.kind, 'manual');
    assert.equal(await f.override(w.id, w.root, path.join(tmp, 'missing.svg')), false);
  });

  it('records the ground of what it stored', async () => {
    const { f } = fetcher();
    const w = { id: id(), root: repo({ 'assets/logo.png': rgba(32, (x, y) => (x > 8 && x < 24 && y > 8 && y < 24 ? [250, 250, 250, 255] : [0, 0, 0, 0])) }) };
    f.observe([w], notProfilable);
    await f.idle();
    assert.equal(f.logo(w.id, w.root)?.ground, 'dark');
  });

  it('keeps the record in SQLite', async () => {
    const { f } = fetcher();
    const w = { id: id(), root: repo({ 'logo.svg': SVG }) };
    f.observe([w], notProfilable);
    await f.idle();
    assert.equal(readRecord(w.id)?.source, 'logo.svg');
    assert.equal(readRecord(w.id)?.root, w.root);
  });
});

describe('logo normalising off macOS', () => {
  it('uses sips on macOS, ImageMagick from PATH elsewhere (magick v7, then convert v6), else nothing', () => {
    const none = () => null;
    assert.equal(normalizeCommand('darwin', 'a.svg', 'b.png', none)![0], '/usr/bin/sips');
    const v7 = normalizeCommand('linux', 'a.svg', 'b.png', (bin) => (bin === 'magick' ? '/usr/bin/magick' : '/usr/bin/convert'))!;
    assert.deepEqual(v7, ['/usr/bin/magick', '-background', 'none', 'a.svg[0]', '-resize', '256x256', 'png:b.png']);
    assert.equal(normalizeCommand('linux', 'a.svg', 'b.png', (bin) => (bin === 'convert' ? '/usr/bin/convert' : null))![0], '/usr/bin/convert');
    assert.equal(normalizeCommand('linux', 'a.svg', 'b.png', none), null);
  });

  it('keeps an unnormalised original: any raster on macOS; only a small PNG/JPEG elsewhere', () => {
    for (const ext of ['.svg', '.icns']) for (const p of ['darwin', 'linux'] as const) assert.equal(keepOriginal(ext, 10, p), false, `${ext} ${p}`);
    for (const ext of ['.png', '.ico', '.webp']) assert.equal(keepOriginal(ext, 4 * 1024 * 1024, 'darwin'), true, ext);
    for (const ext of ['.png', '.jpg', '.jpeg']) assert.equal(keepOriginal(ext, ORIGINAL_FALLBACK_BYTES, 'linux'), true, ext);
    assert.equal(keepOriginal('.png', ORIGINAL_FALLBACK_BYTES + 1, 'linux'), false);
    for (const ext of ['.ico', '.webp', '.gif']) assert.equal(keepOriginal(ext, 100, 'linux'), false, ext);
  });

  it('on Linux without ImageMagick: an .icns app icon is served as its embedded 256 px PNG', async () => {
    const dir = path.join(tmp, `logos-${++n}`);
    const f = new LogoFetcher(() => {}, { agent: async () => [], github: async () => null, avatar: async () => null, normalize: async () => false, now: () => 1, platform: 'linux' }, dir);
    const w = { id: 'wLinuxIcns', root: repo({ 'mac/Resources/AppIcon.icns': icns([[32, 'ic11'], [1024, 'ic10'], [256, 'ic08'], [512, 'ic09']]) }) };
    f.observe([w], () => true);
    await f.idle();
    assert.equal(f.logo(w.id, w.root)!.status, 'found');
    const served = f.file(w.id, w.root)!;
    assert.equal(served.type, 'image/png');
    assert.deepEqual(imageSize(fs.readFileSync(served.file)), { width: 256, height: 256 });
    assert.equal(f.file(w.id, w.root, true)!.type, 'image/icns');
  });

  it('icnsPng: the smallest PNG of at least 256 px, else the largest; null for no PNG or not an icns', () => {
    assert.equal(imageSize(icnsPng(icns([[1024, 'ic10'], [512, 'ic09']]))!)!.width, 512);
    assert.equal(imageSize(icnsPng(icns([[32, 'ic11'], [64, 'ic12']]))!)!.width, 64);
    assert.equal(icnsPng(icns([])), null);
    assert.equal(icnsPng(png(10, 10)), null);
  });

  it('on Linux without ImageMagick: a small PNG is kept as found, an SVG or a large PNG gives no logo, nothing throws', async () => {
    const dir = path.join(tmp, `logos-${++n}`);
    const deps: Partial<LogoDeps> = { agent: async () => [], github: async () => null, avatar: async () => null, normalize: async () => false, now: () => 1, platform: 'linux' };
    const f = new LogoFetcher(() => {}, deps, dir);
    const small = { id: 'wLinuxPng', root: repo({ 'logo.png': png(128, 128) }) };
    const svg = { id: 'wLinuxSvg', root: repo({ 'public/logo.svg': SVG }) };
    const big = { id: 'wLinuxBig', root: repo({ 'logo.png': Buffer.concat([png(512, 512), Buffer.alloc(ORIGINAL_FALLBACK_BYTES)]) }) };
    f.observe([small, svg, big], () => true);
    await f.idle();
    const kept = f.logo(small.id, small.root)!;
    assert.equal(kept.status, 'found');
    assert.equal(f.file(small.id, small.root)!.type, 'image/png');
    assert.ok(f.file(small.id, small.root)!.file.endsWith(`${small.id}.png`), 'the original, no -256.png');
    for (const w of [svg, big]) {
      assert.equal(f.logo(w.id, w.root)!.status, 'none', w.id);
      assert.equal(f.file(w.id, w.root), null, w.id);
    }
  });
});

describe('logo routes', () => {
  const file = path.join(tmp, 'served-256.png');
  fs.writeFileSync(file, png(256, 256));
  const refetched: string[] = [];
  const app = express();
  app.use(localOnly);
  app.use(
    '/api',
    logoRouter({
      workspaceLogo: (id, original) => (id === 'wA' ? { file, type: original ? 'image/svg+xml' : 'image/png' } : null),
      refetchLogo: (id) => (id === 'wA' ? (refetched.push(id), true) : id === 'wHome' ? false : null),
    }),
  );
  const server = app.listen(0, '127.0.0.1');
  before(() => new Promise<void>((resolve) => (server.listening ? resolve() : server.once('listening', () => resolve()))));
  after(() => server.close());

  function request(method: string, p: string, headers: Record<string, string> = {}) {
    return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
      const { port } = server.address() as AddressInfo;
      const req = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      req.end();
    });
  }

  it('serves the logo sandboxed, 404 without one', async () => {
    const ok = await request('GET', '/api/workspaces/wA/logo?v=1');
    assert.equal(ok.status, 200);
    assert.equal(ok.headers['content-type'], 'image/png');
    assert.match(String(ok.headers['content-security-policy']), /sandbox/);
    assert.deepEqual(ok.body, png(256, 256));
    assert.equal((await request('GET', '/api/workspaces/wA/logo?original=1')).headers['content-type'], 'image/svg+xml');
    assert.equal((await request('GET', '/api/workspaces/wB/logo')).status, 404);
  });

  it('refetch needs the guard header, and answers 202 / 404 / 400', async () => {
    assert.equal((await request('POST', '/api/workspaces/wA/logo/refetch')).status, 403, 'guard.ts: no X-Shephrd');
    assert.equal((await request('POST', '/api/workspaces/wA/logo/refetch', { 'X-Shephrd': '1' })).status, 202);
    assert.deepEqual(refetched, ['wA']);
    assert.equal((await request('POST', '/api/workspaces/nope/logo/refetch', { 'X-Shephrd': '1' })).status, 404);
    assert.equal((await request('POST', '/api/workspaces/wHome/logo/refetch', { 'X-Shephrd': '1' })).status, 400);
  });

  it('the phone may read a logo but not refetch one', () => {
    assert.ok(isAllowed('GET', '/api/workspaces/wA/logo'));
    assert.ok(!isAllowed('POST', '/api/workspaces/wA/logo/refetch'));
  });
});
