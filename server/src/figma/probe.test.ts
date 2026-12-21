import './test-isolate.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseFigmaLink, nodeIdOf } from './link.ts';
import { createFigmaClient, isFigmaImageUrl, FigmaError, observedState, resetObserved } from './client.ts';
import { redact } from '../redact.ts';
import { figmaStatus } from './routes.ts';

const K = 'AbCdEfGhIjKlMnOp12';
const TOK = 'figd_' + 'a1B2c3D4e5F6g7H8i9J0kLmN';
const ok = (u: string) => parseFigmaLink(u);
const bad = (u: unknown) => assert.throws(() => parseFigmaLink(u));

test('link shapes', () => {
  for (const kind of ['file', 'design', 'proto', 'board']) assert.equal(ok(`https://www.figma.com/${kind}/${K}/Name?node-id=1-2`).kind, kind);
  assert.equal(ok(`https://figma.com/design/${K}/N`).fileKey, K);
  const b = ok(`https://www.figma.com/design/${K}/branch/BrAnChKeY12345/My-File?node-id=3-4`);
  assert.equal(b.fileKey, 'BrAnChKeY12345'); assert.equal(b.nodeId, '3:4');
  assert.equal(ok(`https://www.figma.com/design/${K}/N?node-id=1%3A2`).nodeId, '1:2');
  assert.equal(ok(`https://www.figma.com/design/${K}/N?node-id=1:2`).nodeId, '1:2');
  assert.equal(ok(`https://www.figma.com/design/${K}/N?t=abc&node-id=12-34&m=dev&p=f`).nodeId, '12:34');
  assert.equal(ok(`https://www.figma.com/design/${K}/N?node-id=1-2&t=x#frag`).nodeId, '1:2');
  assert.equal(ok(`https://www.figma.com/design/${K}`).nodeId, null);
  assert.equal(ok(`  https://www.figma.com/board/${K}/Jam  `).kind, 'board');
  assert.equal(ok(`https://www.figma.com/proto/${K}/P?node-id=0-1&starting-point-node-id=2%3A3`).nodeId, '0:1');
  assert.equal(nodeIdOf('1-2;3-4'), '1:2');
  assert.equal(nodeIdOf('abc'), null);
  assert.equal(nodeIdOf('1-2<script>'), null);
});
test('link rejects', () => {
  for (const u of [`http://www.figma.com/design/${K}/N`, `https://figma.com.evil.io/design/${K}/N`, `https://evilfigma.com/design/${K}/N`, `https://www.figma.com.evil.io/design/${K}`,
    `https://user:p@www.figma.com/design/${K}`, `https://www.figma.com:8443/design/${K}`, `https://www.figma.com@evil.io/design/${K}`, `https://evil.io/?u=https://www.figma.com/design/${K}`,
    `https://www.figma.com/community/file/123`, `https://www.figma.com/design/short`, `https://www.figma.com/`, `figma://file/${K}`, `javascript:alert(1)`, '', 'nope',
    `https://api.figma.com/v1/files/${K}`, `https://www.figma.com/slides/${K}/N`, `https://www.figma.com/make/${K}/N`]) bad(u);
  bad(null); bad(5); bad('https://www.figma.com/design/' + K + '/' + 'a'.repeat(3000));
  assert.equal(ok(`https://WWW.FIGMA.COM/design/${K}/N`).fileKey, K);
});
test('SSRF host guard', () => {
  for (const u of ['https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/x', 'https://s3-alpha.figma.com/a', 'https://s3-alpha-sig.figma.com/a']) assert.equal(isFigmaImageUrl(u), true, u);
  for (const u of ['http://s3-alpha.figma.com/a', 'https://figma.com.evil.io/a', 'https://evilfigma.com/a', 'https://127.0.0.1/a', 'https://[::1]/a', 'https://2130706433/a', 'https://169.254.169.254/', 'https://x.amazonaws.com/a',
    'https://figma-alpha-api.s3.us-west-2.amazonaws.com.evil.io/a', 'https://s3-alpha.figma.com:444/a', 'https://u@s3-alpha.figma.com/a', 'https://evil.io/s3-alpha.figma.com', 'ftp://s3-alpha.figma.com/a', 'https://www.figma.com/a', 'https://api.figma.com/a', 'https://static.figma.com/a']) assert.equal(isFigmaImageUrl(u), false, u);
});
const img = (status: number, headers: Record<string, string> = {}, body = 'x') => new Response(body, { status, headers });
test('download redirects', async () => {
  const seen: string[] = [];
  const c = createFigmaClient({ token: () => TOK, fetch: (async (u: any) => { seen.push(String(u)); return img(302, { location: 'https://169.254.169.254/x' }); }) as any });
  await assert.rejects(c.download('https://s3-alpha.figma.com/a'), (e: any) => e.code === 'refused');
  assert.equal(seen.length, 1);
  const c2 = createFigmaClient({ fetch: (async () => img(302, { location: '/again' })) as any });
  await assert.rejects(c2.download('https://s3-alpha.figma.com/a'), (e: any) => e.code === 'refused');
  const calls: any[] = [];
  const c3 = createFigmaClient({ fetch: (async (u: any, o: any) => { calls.push(o); return img(200, { 'content-type': 'image/png' }); }) as any });
  await c3.download('https://s3-alpha.figma.com/a');
  assert.equal(JSON.stringify(calls[0].headers).includes('Token'), false);
  await assert.rejects(c3.download('https://evil.io/a'), (e: any) => e.code === 'refused');
});
test('backoff', async () => {
  resetObserved();
  const sleeps: number[] = []; let n = 0;
  const mk = (h: Record<string, string>, t = () => 1000) => createFigmaClient({ token: () => TOK, now: t, sleep: async (m) => void sleeps.push(m), fetch: (async () => { n++; return img(429, h); }) as any });
  let c = mk({ 'retry-after': '2' });
  await assert.rejects(c.fileMeta(K), (e: any) => e.code === 'rate-limited');
  assert.deepEqual(sleeps, [2000, 2000]); assert.equal(n, 3); // honoured, 2 retries then stop
  n = 0; sleeps.length = 0; resetObserved();
  c = mk({ 'retry-after': '99999999' });
  await assert.rejects(c.fileMeta(K), (e: any) => e.retryAfterSec === 86400);
  assert.equal(n, 1); assert.deepEqual(sleeps, []);
  await assert.rejects(c.fileMeta(K), (e: any) => e.code === 'rate-limited'); assert.equal(n, 1); // fail fast, no request
  n = 0; resetObserved(); c = mk({});
  await assert.rejects(c.fileMeta(K)); assert.equal(n, 1); // no header → 60s default → fail fast
});
test('redaction', async () => {
  resetObserved();
  assert.ok(!redact(`log: token=${TOK} done`).includes(TOK));
  assert.ok(!redact(`X-Figma-Token: ${TOK}`).includes(TOK));
  assert.ok(!new FigmaError('network', `boom ${TOK}`).message.includes(TOK));
  const c = createFigmaClient({ token: () => TOK, sleep: async () => {}, fetch: (async () => { throw new Error(`connect failed with header ${TOK}`); }) as any });
  const e: any = await c.fileMeta(K).catch((x) => x);
  assert.ok(!String(e.message).includes(TOK)); assert.ok(!JSON.stringify(observedState()).includes(TOK));
  const c2 = createFigmaClient({ token: () => TOK, fetch: (async () => img(500, {}, `echo ${TOK}`)) as any, sleep: async () => {} });
  const e2: any = await c2.fileMeta(K).catch((x) => x); assert.ok(!String(e2.message).includes(TOK));
  assert.ok(!JSON.stringify(figmaStatus()).includes(TOK));
  await assert.rejects(c.getJson('/v1/files/' + K + '/../me'.replace('..', 'x') + '/evil'), (x: any) => x.code === 'refused');
});
