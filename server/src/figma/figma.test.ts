import './test-isolate.ts';
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { FigmaError, createFigmaClient, isFigmaImageUrl, observedState, resetObserved } from './client.ts';
import { FigmaLinkError, nodeIdOf, parseFigmaLink } from './link.ts';
import { redact } from '../redact.ts';

const TOKEN = 'figd_FAKEtesttoken_Zx81qLmn4412abcdef';
const KEY = 'AbCdEfGhIjKlMnOpQrStUv';
beforeEach(resetObserved);

const reply = (status: number, body: string, headers: Record<string, string> = {}) => new Response(body, { status, headers });

function make(replies: (() => Response)[], over: { token?: string | null; now?: () => number } = {}) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const sleeps: number[] = [];
  let i = 0;
  const f = (async (url: URL | string, init?: RequestInit) => {
    calls.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string> });
    const next = replies[Math.min(i++, replies.length - 1)]!;
    return next();
  }) as typeof fetch;
  const client = createFigmaClient({ fetch: f, token: () => (over.token === undefined ? TOKEN : over.token), now: over.now ?? (() => 1_000_000), sleep: async (ms) => void sleeps.push(ms) });
  return { client, calls, sleeps };
}

test('link: design, file, proto and board links, with a node id', () => {
  assert.deepEqual(parseFigmaLink(`https://www.figma.com/design/${KEY}/Herdr-Dashboard?node-id=12-34&t=x`), { fileKey: KEY, nodeId: '12:34', kind: 'design', name: 'Herdr-Dashboard' });
  assert.equal(parseFigmaLink(`https://figma.com/file/${KEY}/My+file`).name, 'My file');
  assert.equal(parseFigmaLink(`https://www.figma.com/proto/${KEY}/x?node-id=1%3A2`).nodeId, '1:2');
  assert.equal(parseFigmaLink(`https://www.figma.com/board/${KEY}/Jam`).kind, 'board');
  assert.equal(parseFigmaLink(`https://www.figma.com/design/${KEY}`).name, null);
});

test('link: a branch link names the branch key', () => {
  assert.equal(parseFigmaLink(`https://www.figma.com/design/${KEY}/branch/ZyXwVuTsRqPoNmLkJiHgFe/Name`).fileKey, 'ZyXwVuTsRqPoNmLkJiHgFe');
});

test('link: refuses other hosts, schemes, userinfo, ports, kinds, and short keys', () => {
  for (const bad of [
    `http://www.figma.com/design/${KEY}/x`,
    `https://evil.com/design/${KEY}/x`,
    `https://www.figma.com.evil.com/design/${KEY}/x`,
    `https://user:pw@www.figma.com/design/${KEY}/x`,
    `https://www.figma.com:8443/design/${KEY}/x`,
    `https://www.figma.com/community/file/${KEY}`,
    `https://www.figma.com/design/short/x`,
    'figma',
    '',
    'x'.repeat(3000),
  ]) assert.throws(() => parseFigmaLink(bad), FigmaLinkError, bad.slice(0, 40));
  assert.throws(() => parseFigmaLink(42), FigmaLinkError);
});

test('link: the title is capped, one line, and backtick free', () => {
  const name = parseFigmaLink(`https://www.figma.com/design/${KEY}/${encodeURIComponent('a`b\n' + 'x'.repeat(300))}`).name!;
  assert.ok(name.length <= 140 && !/[`\n]/.test(name));
  assert.equal(nodeIdOf('abc'), null);
});

test('client: sends the token only to api.figma.com, only to allowlisted read paths', async () => {
  const { client, calls } = make([() => reply(200, '{"handle":"ada","email":"a@b.co"}')]);
  assert.deepEqual(await client.me(), { handle: 'ada', email: 'a@b.co' });
  assert.equal(calls[0]!.url, 'https://api.figma.com/v1/me');
  assert.equal(calls[0]!.headers['X-Figma-Token'], TOKEN);
  await assert.rejects(client.getJson('/v1/files/../../x'), (e: FigmaError) => e.code === 'refused');
  await assert.rejects(client.getJson('/v2/anything'), (e: FigmaError) => e.code === 'refused');
  assert.equal(calls.length, 1);
});

test('client: no token is a 409 and calls nothing', async () => {
  const { client, calls } = make([() => reply(200, '{}')], { token: null });
  await assert.rejects(client.fileMeta(KEY), (e: FigmaError) => e.code === 'no-token' && e.status === 409);
  assert.equal(calls.length, 0);
  assert.equal(observedState().state, 'unconfigured');
});

test('client: 403 invalid token, 403 missing scope, 404', async () => {
  let { client } = make([() => reply(403, '{"status":403,"err":"Invalid token"}')]);
  await assert.rejects(client.fileMeta(KEY), (e: FigmaError) => e.code === 'invalid-token');
  assert.equal(observedState().state, 'invalid');
  ({ client } = make([() => reply(404, '{}')]));
  await assert.rejects(client.fileMeta(KEY), (e: FigmaError) => e.code === 'not-found' && e.status === 404);
  // /me without current_user:read: the token is fine for files.
  resetObserved();
  ({ client } = make([() => reply(403, '{"err":"Invalid scope(s). This endpoint requires the current_user:read scope"}')]));
  assert.equal(await client.me(), null);
  assert.equal(observedState().state, 'ok');
});

test('client: a short Retry-After is slept and retried; the tier headers are kept', async () => {
  const { client, sleeps, calls } = make([() => reply(429, '{}', { 'retry-after': '2', 'x-figma-plan-tier': 'starter', 'x-figma-rate-limit-type': 'low' }), () => reply(200, '{"name":"f"}')]);
  assert.deepEqual(await client.fileMeta(KEY), { name: 'f' });
  assert.deepEqual(sleeps, [2000]);
  assert.equal(calls.length, 2);
  assert.equal(observedState().rate?.planTier, 'starter');
  assert.equal(observedState().rate?.limitType, 'low');
});

test('client: a long Retry-After fails at once and later calls make no request until it passes', async () => {
  let t = 1_000_000;
  const { client, calls } = make([() => reply(429, '{}', { 'retry-after': '3600', 'x-figma-plan-tier': 'pro' }), () => reply(200, '{}')], { now: () => t });
  await assert.rejects(client.fileMeta(KEY), (e: FigmaError) => e.code === 'rate-limited' && e.retryAfterSec === 3600 && e.status === 429);
  assert.equal(observedState().state, 'limited');
  assert.equal(observedState().rate?.limitedUntil, 1_000_000 + 3_600_000);
  await assert.rejects(client.fileMeta(KEY), (e: FigmaError) => e.code === 'rate-limited');
  assert.equal(calls.length, 1);
  t += 3_600_001;
  await client.fileMeta(KEY);
  assert.equal(calls.length, 2);
  assert.equal(observedState().state, 'ok');
  assert.equal(observedState().rate?.limitedUntil, null);
});

test('client: a 5xx is retried once; a body over the cap is refused; non-JSON is a bad response', async () => {
  let { client, calls } = make([() => reply(503, 'x'), () => reply(200, '{"a":1}')]);
  assert.deepEqual(await client.fileMeta(KEY), { a: 1 });
  assert.equal(calls.length, 2);
  ({ client } = make([() => reply(200, '{', { 'content-length': String(100 * 1024 * 1024) })]));
  await assert.rejects(client.fileMeta(KEY), (e: FigmaError) => e.code === 'too-large');
  ({ client } = make([() => reply(200, 'not json')]));
  await assert.rejects(client.fileMeta(KEY), (e: FigmaError) => e.code === 'bad-response');
});

test('client: an error never carries the token, and the redactor knows the shape', async () => {
  const { client } = make([() => reply(200, 'not json')]);
  const err = await client.fileMeta(KEY).catch((e: Error) => e);
  assert.ok(!(err as Error).message.includes(TOKEN));
  assert.ok(!redact(`token ${TOKEN}`).includes('Zx81qLmn4412'));
  assert.ok(!redact(`Authorization: figd_abcdefghijklmnopqrstuvwxyz`).includes('abcdefghijklmnop'));
});

test('download: only Figma image hosts, no credentials, redirects re-checked, types checked', async () => {
  assert.ok(isFigmaImageUrl('https://s3-alpha-sig.figma.com/img/ab/cd'));
  assert.ok(isFigmaImageUrl('https://s3-alpha.figma.com/img/ab'));
  for (const other of ['https://www.figma.com/x', 'https://api.figma.com/x', 'https://static.figma.com/x', 'https://evil.figma.com/x']) assert.equal(isFigmaImageUrl(other), false, other);
  assert.ok(isFigmaImageUrl('https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/x'));
  for (const bad of ['http://s3-alpha.figma.com/x', 'https://evil.com/x', 'https://figma.com.evil.com/x', 'https://169.254.169.254/x', 'https://a.figma.com:444/x', 'https://u@a.figma.com/x', 'file:///etc/passwd']) assert.equal(isFigmaImageUrl(bad), false, bad);
  const png = () => new Response(Buffer.from([0x89, 0x50]), { status: 200, headers: { 'content-type': 'image/png' } });
  let { client, calls } = make([png]);
  const got = await client.download('https://s3-alpha-sig.figma.com/img/ab');
  assert.equal(got.contentType, 'image/png');
  assert.equal(calls[0]!.headers['X-Figma-Token'], undefined);
  await assert.rejects(client.download('https://evil.com/x'), (e: FigmaError) => e.code === 'refused');
  ({ client, calls } = make([() => new Response(null, { status: 302, headers: { location: 'https://evil.com/x' } })]));
  await assert.rejects(client.download('https://s3-alpha-sig.figma.com/img/ab'), (e: FigmaError) => e.code === 'refused');
  assert.equal(calls.length, 1);
  ({ client } = make([() => new Response('<svg/>', { status: 200, headers: { 'content-type': 'image/svg+xml' } })]));
  await assert.rejects(client.download('https://s3-alpha-sig.figma.com/img/ab'), (e: FigmaError) => e.code === 'bad-response');
});
