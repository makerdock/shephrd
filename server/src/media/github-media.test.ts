import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

/**
 * PR body images from a private repo (github-media.ts), with GitHub mocked: each URL form a PR body uses is resolved at
 * the PR's commit, fetched with the token (only on GitHub's own hosts), stored, and shown on the card from the store.
 * The bug: the #112 card listed "Image no longer available" for screenshots that were on GitHub, because the apps
 * fetched private raw.githubusercontent URLs without a token and got a 404.
 */

const { config } = await import('../config.ts');
const { prBodyMedia } = await import('./media.ts');
const { cardPrMedia } = await import('./chat-media.ts');
const gm = await import('./github-media.ts');

const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201ffa65a2b0000000049454e44ae426082', 'hex');
const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32, 1)]);

const REPO = 'acme/app';
const HEAD = 'fleet/calling';
const MERGE = '8e2e0e56aa5a9f597a39f90e716f775f350f52ba';
const TOKEN = 'gho_test_token_never_printed';

type Call = { url: string; auth: string | null };

/**
 * A fake GitHub: raw files at `MERGE` (the head branch is gone, as after a merge) need the token; an attachment needs the
 * token and redirects to a signed S3 URL, which must not get the token.
 */
function fakeGithub(files: Record<string, Buffer>, opts: { failFirst?: Set<string>; status?: Record<string, number> } = {}) {
  const calls: Call[] = [];
  const fetcher: import('./github-media.ts').GithubFetcher = async (url, headers) => {
    const auth = headers.Authorization ?? null;
    calls.push({ url, auth });
    if (opts.failFirst?.has(url)) {
      opts.failFirst.delete(url);
      throw new Error('socket hang up');
    }
    if (opts.status?.[url]) return { status: opts.status[url]! };
    const u = new URL(url);
    if (u.hostname === 's3.example') return files[u.pathname] ? { status: 200, bytes: files[u.pathname] } : { status: 404 };
    if (auth !== `token ${TOKEN}`) return { status: 404 };
    if (u.hostname === 'github.com' && u.pathname.startsWith('/user-attachments/assets/')) {
      const id = u.pathname.split('/').pop()!;
      return files[`/${id}`] ? { status: 302, location: `https://s3.example/${id}?X-Amz-Signature=abc` } : { status: 404 };
    }
    if (u.hostname === 'raw.githubusercontent.com') {
      const file = files[decodeURIComponent(u.pathname)];
      return file ? { status: 200, bytes: file } : { status: 404 };
    }
    return { status: 404 };
  };
  return { calls, fetcher };
}

const query = (url: string) => {
  const q = new URLSearchParams(url.split('?')[1] ?? '');
  return { path: q.get('path'), from: q.get('from') };
};

test('every PR body URL form resolves at the PR commit, is fetched with the token and shows from the store', async () => {
  gm.resetGithubMedia();
  const body = [
    // PR #112: repo-relative paths in a markdown table and an <img>.
    '| ![](docs/screens/calling/mac-you-speaking.png) | ![](./docs/screens/calling/mac-no-key.png) |',
    '<img src="docs/screens/calling/iphone-device-in-call.png" width="260">',
    // A raw URL and a blob URL on the PR's own head branch (read at the merge commit instead).
    `![raw](https://raw.githubusercontent.com/${REPO}/${HEAD}/docs/raw.png)`,
    `![blob](https://github.com/${REPO}/blob/${HEAD}/docs/blob%20shot.png?raw=true)`,
    // A blob URL pinned to main, and an uploaded attachment (markdown image and <img>).
    `![main](https://github.com/${REPO}/blob/main/docs/main.png)`,
    '![Coin](https://github.com/user-attachments/assets/1bfee527-db01-4acc-a39f-ca85e935d2a5)',
    '<img alt="Perp" src="https://github.com/user-attachments/assets/8af56048-94c0-443c-95d3-9d96bce430cb">',
  ].join('\n');
  const media = prBodyMedia(body, REPO, HEAD, MERGE);
  const at = (p: string) => `/${REPO}/${MERGE}/${p}`;
  assert.deepEqual(
    media.map((m) => [m.kind, m.url]),
    [
      ['image', `https://raw.githubusercontent.com${at('docs/screens/calling/mac-you-speaking.png')}`],
      ['image', `https://raw.githubusercontent.com${at('docs/screens/calling/mac-no-key.png')}`],
      ['image', `https://raw.githubusercontent.com${at('docs/raw.png')}`],
      ['image', `https://raw.githubusercontent.com${at('docs/blob%20shot.png')}`],
      ['image', `https://raw.githubusercontent.com/${REPO}/main/docs/main.png`],
      ['image', 'https://github.com/user-attachments/assets/1bfee527-db01-4acc-a39f-ca85e935d2a5'],
      ['image', `https://raw.githubusercontent.com${at('docs/screens/calling/iphone-device-in-call.png')}`],
      ['image', 'https://github.com/user-attachments/assets/8af56048-94c0-443c-95d3-9d96bce430cb'],
    ],
    'repo paths and own-branch links are read at the merge commit; a markdown attachment is an image, not a video',
  );

  const gh = fakeGithub({
    [at('docs/screens/calling/mac-you-speaking.png')]: png,
    [at('docs/screens/calling/mac-no-key.png')]: jpg,
    [at('docs/screens/calling/iphone-device-in-call.png')]: png,
    [at('docs/raw.png')]: png,
    [at('docs/blob shot.png')]: png,
    [`/${REPO}/main/docs/main.png`]: png,
    '/1bfee527-db01-4acc-a39f-ca85e935d2a5': png,
    '/8af56048-94c0-443c-95d3-9d96bce430cb': jpg,
  });
  let stored = 0;
  gm.githubMediaEvents.on('stored', () => stored++);
  const n = await gm.cacheGithubImages(media, { fetcher: gh.fetcher, token: TOKEN });
  assert.equal(n, media.length, 'every image stored');
  assert.equal(stored, media.length, 'each stored image tells the cards to rebuild');

  // The token went to GitHub's own hosts only, never to the signed S3 redirect.
  for (const c of gh.calls) {
    const host = new URL(c.url).hostname;
    if (host === 's3.example') assert.equal(c.auth, null, `no token on ${c.url}`);
    else assert.equal(c.auth, `token ${TOKEN}`, `token on ${c.url}`);
  }

  // The card (no Session worktree: the PR merged) shows each one from the media store, captioned by its GitHub URL.
  for (const m of media) {
    const card = gm.githubCardImage(cardPrMedia(m, null));
    const { path: p, from } = query(card.url);
    assert.ok(card.url.startsWith('/api/media?path='), card.url);
    assert.ok(p?.startsWith(path.join(config.dataDir, 'media') + path.sep), p ?? '');
    assert.equal(from, m.url);
    assert.ok(fs.existsSync(p!));
  }
  assert.ok(query(gm.githubCardImage(media[1]!).url).path!.endsWith('.jpg'), 'the extension comes from the bytes');

  // Read again (the PR is re-read every 90 s): nothing is fetched twice.
  const before = gh.calls.length;
  assert.equal(await gm.cacheGithubImages(media, { fetcher: gh.fetcher, token: TOKEN }), media.length);
  assert.equal(gh.calls.length, before);
});

test('a transient failure is retried once; a 404 or a non-image is "missing" and rests', async () => {
  gm.resetGithubMedia();
  const flaky = `https://raw.githubusercontent.com/${REPO}/${MERGE}/docs/flaky.png`;
  const busy = `https://raw.githubusercontent.com/${REPO}/${MERGE}/docs/busy.png`;
  const gone = `https://raw.githubusercontent.com/${REPO}/${MERGE}/docs/gone.png`;
  const html = `https://raw.githubusercontent.com/${REPO}/${MERGE}/docs/not-an-image.png`;
  const gh = fakeGithub(
    { [`/${REPO}/${MERGE}/docs/flaky.png`]: png, [`/${REPO}/${MERGE}/docs/not-an-image.png`]: Buffer.from('<html>login</html>') },
    { failFirst: new Set([flaky]), status: { [busy]: 503 } },
  );
  const opts = { fetcher: gh.fetcher, token: TOKEN, retryDelayMs: 0, now: 1_000_000 };

  assert.equal(await gm.cacheGithubImage(flaky, opts), 'stored', 'a dropped connection is retried once and then stored');
  assert.equal(gh.calls.filter((c) => c.url === flaky).length, 2);

  assert.equal(await gm.cacheGithubImage(busy, opts), 'failed');
  assert.equal(gh.calls.filter((c) => c.url === busy).length, 2, 'a 503 is tried twice, no more');
  assert.equal(await gm.cacheGithubImage(busy, opts), 'failed', 'and then rests');
  assert.equal(gh.calls.filter((c) => c.url === busy).length, 2);
  await gm.cacheGithubImage(busy, { ...opts, now: opts.now + gm.RETRY_FAILED_MS });
  assert.equal(gh.calls.filter((c) => c.url === busy).length, 4, 'tried again once the rest is over');

  assert.equal(await gm.cacheGithubImage(gone, opts), 'missing');
  assert.equal(gh.calls.filter((c) => c.url === gone).length, 1, 'a 404 is not retried');
  assert.equal(await gm.cacheGithubImage(html, opts), 'missing', 'bytes that are not an image are never stored');
  assert.equal(gm.storedGithubImage(html), null);

  // Without a stored copy the card keeps the GitHub URL (the apps then show "Image no longer available").
  const m = { kind: 'image' as const, url: gone, source: 'pr' as const };
  assert.equal(gm.githubCardImage(m).url, gone);
});

test('only raw.githubusercontent and user-attachments images are fetched', async () => {
  gm.resetGithubMedia();
  const gh = fakeGithub({});
  const list = [
    { kind: 'video' as const, url: 'https://github.com/user-attachments/assets/2222-bbbb' },
    { kind: 'image' as const, url: 'https://user-images.githubusercontent.com/1/a.png' },
    { kind: 'image' as const, url: '/api/media?path=%2Fx.png' },
    { kind: 'image' as const, url: 'https://example.com/a.png' },
  ];
  assert.equal(await gm.cacheGithubImages(list, { fetcher: gh.fetcher, token: TOKEN }), 0);
  assert.equal(gh.calls.length, 0);
});

test('an SVG user-attachment is rasterized to PNG and stored (the broken-card bug)', { skip: !fs.existsSync('/usr/bin/sips') && 'needs sips' }, async () => {
  gm.resetGithubMedia();
  // PR #2578's diagram: an attachment that redirects to an SVG. Apps can't draw SVG (ImageIO doesn't decode it), so the
  // stored copy is a PNG rendered by sips.
  const url = 'https://github.com/user-attachments/assets/9ec34f48-3776-426d-8066-7c8796f1a80c';
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 10"><title>Change overview</title><rect width="20" height="10" fill="red"/></svg>');
  const gh = fakeGithub({ '/9ec34f48-3776-426d-8066-7c8796f1a80c': svg });
  assert.equal(await gm.cacheGithubImage(url, { fetcher: gh.fetcher, token: TOKEN }), 'stored');
  const stored = gm.storedGithubImage(url)!;
  assert.ok(stored.endsWith('.png'), stored);
  assert.equal(fs.readFileSync(stored).readUInt32BE(0), 0x89504e47, 'the stored copy is a PNG, not the SVG');
  const card = gm.githubCardImage({ kind: 'image', url });
  assert.equal(query(card.url).path, stored);
  assert.equal(query(card.url).from, url);
});

test('a github.com blob/raw URL in reported media is normalized to the raw file and fetched', async () => {
  gm.resetGithubMedia();
  const blob = `https://github.com/${REPO}/blob/${MERGE}/docs/screens/shot.png?raw=true`;
  const raw = `https://raw.githubusercontent.com/${REPO}/${MERGE}/docs/screens/shot.png`;
  const gh = fakeGithub({ [`/${REPO}/${MERGE}/docs/screens/shot.png`]: png });
  assert.equal(await gm.cacheGithubImage(blob, { fetcher: gh.fetcher, token: TOKEN }), 'stored');
  assert.ok(gh.calls.some((c) => c.url === raw), 'the blob URL was fetched as its raw file');
  // The blob URL and the raw URL share one stored copy.
  assert.equal(gm.storedGithubImage(blob), gm.storedGithubImage(raw));
  const card = gm.githubCardImage({ kind: 'image', url: blob });
  assert.equal(query(card.url).from, blob, 'the written link rides along as the caption path');
});

test('the token is never sent to a redirect off GitHub, even one back to a lookalike host', async () => {
  gm.resetGithubMedia();
  const url = 'https://github.com/user-attachments/assets/aaaa-1111';
  const calls: Call[] = [];
  const fetcher: import('./github-media.ts').GithubFetcher = async (u, headers) => {
    calls.push({ url: u, auth: headers.Authorization ?? null });
    if (u === url) return { status: 302, location: 'https://github.com.evil.example/x.png' };
    return { status: 200, bytes: png };
  };
  assert.equal(await gm.cacheGithubImage(url, { fetcher, token: TOKEN }), 'stored');
  assert.deepEqual(
    calls.map((c) => c.auth),
    [`token ${TOKEN}`, null],
  );
});
