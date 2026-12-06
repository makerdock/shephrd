import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isAllowed } from '../lan/app.ts';
import type { GhResult } from '../github/gh.ts';
import { ReleaseError, Releases, parseRelease } from './releases.ts';

const TOKEN = 'gho_secretsecretsecretsecretsecretsecret1';
const raw = {
  tag_name: 'v0.2.0',
  name: 'Shephrd 0.2.0',
  body: '## What\'s Changed\n* feat: x by @u in #1',
  draft: false,
  prerelease: false,
  published_at: '2026-12-05T10:00:00Z',
  html_url: 'https://github.com/makerdock/shephrd/releases/tag/v0.2.0',
  assets: [
    { id: 11, name: 'Shephrd-0.2.0.zip', size: 100, browser_download_url: 'https://github.com/x/Shephrd-0.2.0.zip', uploader: { login: 'x' } },
    { id: 12, name: 'Shephrd-0.2.0.zip.sha256', size: 90, browser_download_url: 'https://github.com/x/Shephrd-0.2.0.zip.sha256' },
  ],
};
const res = (code: number, stdout = '', stderr = ''): GhResult => ({ code, stdout, stderr });

function make(over: { release?: GhResult; fetch?: typeof fetch } = {}) {
  const seen: { gh: string[][]; fetch: { url: string; headers: Record<string, string> }[] } = { gh: [], fetch: [] };
  const rel = new Releases({
    gh: async (args) => (seen.gh.push(args), args[0] === 'auth' ? res(0, `${TOKEN}\n`) : (over.release ?? res(0, JSON.stringify(raw)))),
    fetch:
      over.fetch ??
      (async (url, init) => {
        seen.fetch.push({ url: String(url), headers: init!.headers as Record<string, string> });
        return new Response(null, { status: 302, headers: { location: 'https://release-assets.githubusercontent.com/signed?sig=abc' } });
      }),
  });
  return { rel, seen };
}

test('a release is cut down to what the app needs; drafts, pre-releases and odd tags are not releases', () => {
  const r = parseRelease(raw)!;
  assert.deepEqual([r.tag, r.version, r.assets.length, r.assets[0]], ['v0.2.0', '0.2.0', 2, { id: 11, name: 'Shephrd-0.2.0.zip', size: 100, url: 'https://github.com/x/Shephrd-0.2.0.zip' }]);
  assert.equal(parseRelease({ ...raw, draft: true }), null);
  assert.equal(parseRelease({ ...raw, prerelease: true }), null);
  assert.equal(parseRelease({ ...raw, tag_name: 'nightly' }), null);
  assert.equal(parseRelease(null), null);
});

test('latest: the release, null for a repo with none, an error for anything else', async () => {
  assert.equal((await make().rel.latest()).release?.version, '0.2.0');
  assert.equal((await make({ release: res(1, '', 'gh: Not Found (HTTP 404)') }).rel.latest()).release, null);
  await assert.rejects(make({ release: res(1, '', 'gh: bad credentials (HTTP 401)') }).rel.latest(), (e: ReleaseError) => e.status === 502);
});

test('a signed address for an asset of the newest release; the token is used once and never answered', async () => {
  const { rel, seen } = make();
  const d = await rel.download('11');
  assert.match(d.url, /^https:\/\/release-assets\.githubusercontent\.com\//);
  assert.equal(seen.fetch.length, 1);
  assert.match(seen.fetch[0]!.url, /^https:\/\/api\.github\.com\/repos\/makerdock\/shephrd\/releases\/assets\/11$/);
  assert.ok(!JSON.stringify(d).includes(TOKEN) && !JSON.stringify(await rel.latest()).includes(TOKEN));
});

test('only assets of the newest release, only a signed githubusercontent address', async () => {
  const { rel } = make();
  for (const id of ['99', 'abc', '../11', '11/../x', '']) await assert.rejects(rel.download(id), (e: ReleaseError) => e.status === 400 || e.status === 404);
  const evil = make({ fetch: async () => new Response(null, { status: 302, headers: { location: 'https://evil.example/x' } }) });
  await assert.rejects(evil.rel.download('11'), (e: ReleaseError) => e.status === 502);
  const plain = make({ fetch: async () => new Response('bytes', { status: 200 }) });
  await assert.rejects(plain.rel.download('11'), (e: ReleaseError) => e.status === 502);
});

test('an error never carries the token', async () => {
  const { rel } = make({ fetch: async () => { throw new Error(`boom with ${TOKEN}`); } });
  await assert.rejects(rel.download('11'), (e: ReleaseError) => !e.message.includes(TOKEN));
});

test('releases are not on the phone allowlist', () => {
  for (const p of ['/api/releases/latest', '/api/releases/assets/11/url']) assert.equal(isAllowed('GET', p), false);
});
