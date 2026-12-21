import './test-isolate.ts';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { figmaRouter } from './routes.ts';
import { FigmaError, createFigmaClient, resetObserved, type FigmaClient } from './client.ts';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Fleet } from '../fleet.ts';

const fleet = { state: { workspaces: [{ id: 'ws-r1' }, { id: 'ws-r2' }] } } as unknown as Fleet;
const fx = (n: string) => JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', n), 'utf8')) as unknown;
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('x')]);
let limited = false;
const files = {
  fileMeta: async () => fx('meta.json'),
  file: async () => (limited ? Promise.reject(new FigmaError('rate-limited', 'Figma rate limit', 429, 90)) : fx('file-depth1.json')),
  fileNodes: async () => fx('nodes-page1.json'),
  fileImages: async () => fx('file-images.json'),
  renderImages: async () => fx('render.json'),
  download: async () => ({ bytes: png, contentType: 'image/png' }),
} as unknown as FigmaClient;
let server: Server;
let base = '';
const saved = process.env.FIGMA_TOKEN;
before(async () => {
  const app = express();
  const client = createFigmaClient({ fetch: (async () => new Response('{"handle":"ada","email":null}', { status: 200 })) as typeof fetch });
  app.use(figmaRouter(fleet, Object.assign(client, files)));
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.close();
  if (saved === undefined) delete process.env.FIGMA_TOKEN;
  else process.env.FIGMA_TOKEN = saved;
});

test('status: unconfigured without a token, with no call', async () => {
  delete process.env.FIGMA_TOKEN;
  resetObserved();
  const s = (await (await fetch(`${base}/figma/status?check=1`)).json()) as { configured: boolean; state: string };
  assert.equal(s.configured, false);
  assert.equal(s.state, 'unconfigured');
});

test('status: ?check=1 asks Figma who the token is, and never returns the token', async () => {
  process.env.FIGMA_TOKEN = 'figd_FAKEtesttoken_Zx81qLmn4412abcdef';
  resetObserved();
  const plain = await (await fetch(`${base}/figma/status`)).text();
  assert.ok(plain.includes('"state":"unknown"'));
  const text = await (await fetch(`${base}/figma/status?check=1`)).text();
  const s = JSON.parse(text) as { configured: boolean; hint: string; state: string; user: { handle: string } };
  assert.equal(s.state, 'ok');
  assert.equal(s.user.handle, 'ada');
  assert.equal(s.hint, 'cdef');
  assert.ok(!text.includes('Zx81qLmn'));
});

test('parse-link: a link answers, a bad one is 400', async () => {
  const post = (url: string) => fetch(`${base}/figma/parse-link`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url }) });
  const ok = await post('https://www.figma.com/design/AbCdEfGhIjKlMnOpQrStUv/Name?node-id=1-2');
  assert.equal(ok.status, 200);
  assert.equal(((await ok.json()) as { nodeId: string }).nodeId, '1:2');
  assert.equal((await post('https://evil.com/design/AbCdEfGhIjKlMnOpQrStUv/x')).status, 400);
});

const KEY = 'AbCdEfGhIjKlMnOpQrStUv';
const j = (url: string, init?: RequestInit) => fetch(`${base}${url}`, { ...init, headers: { 'content-type': 'application/json', ...init?.headers }, body: init?.body });
const post = (url: string, body: unknown = {}) => j(url, { method: 'POST', body: JSON.stringify(body) });

test('files: link, list, open, import a page, all inside one Workspace', async () => {
  limited = false;
  const linked = await post('/workspaces/ws-r1/figma/files', { url: `https://www.figma.com/design/${KEY}/Herdr-Dashboard?node-id=0-1` });
  assert.equal(linked.status, 201);
  const f = (await linked.json()) as { key: string; pages: { id: string }[] };
  assert.equal(f.key, KEY);
  assert.equal(((await (await j('/workspaces/ws-r1/figma/files')).json()) as unknown[]).length, 1);
  assert.equal(((await (await j('/workspaces/ws-r2/figma/files')).json()) as unknown[]).length, 0);
  assert.equal((await j(`/workspaces/ws-r2/figma/files/${KEY}`)).status, 404);
  assert.equal((await j(`/workspaces/ws-r1/figma/files/${KEY}`)).status, 200);
  const imp = await post(`/workspaces/ws-r1/figma/files/${KEY}/pages/${f.pages[0]!.id}/import`);
  assert.equal(imp.status, 200);
  const body = (await imp.json()) as { canvas: { source: { kind: string } }; stats: { nodes: number } };
  assert.equal(body.canvas.source.kind, 'figma');
  assert.ok(body.stats.nodes > 5);
  // Another Workspace can't import into a file it hasn't linked.
  assert.equal((await post(`/workspaces/ws-r2/figma/files/${KEY}/pages/0:1/import`)).status, 404);
});

test('files: bad input is 400, an unknown Workspace is 404, and a Figma 429 is a 429 with Retry-After', async () => {
  assert.equal((await post('/workspaces/ws-r1/figma/files', { url: 'https://evil.com/design/x' })).status, 400);
  assert.equal((await post('/workspaces/ws-r1/figma/files/not-a-key/pages/0:1/import')).status, 400);
  assert.equal((await post(`/workspaces/ws-r1/figma/files/${KEY}/pages/oops/import`)).status, 400);
  assert.equal((await j('/workspaces/nope/figma/files')).status, 404);
  limited = true;
  const r = await post('/workspaces/ws-r1/figma/files', { url: `https://www.figma.com/design/${KEY}/x` });
  assert.equal(r.status, 429);
  assert.equal(r.headers.get('retry-after'), '90');
  limited = false;
});

test('update: an imported file at Figma\'s version is up to date; another Workspace gets a 404', async () => {
  limited = false;
  await post('/workspaces/ws-r1/figma/files', { url: `https://www.figma.com/design/${KEY}/x` });
  await post(`/workspaces/ws-r1/figma/files/${KEY}/pages/0:1/import`);
  const r = await post(`/workspaces/ws-r1/figma/files/${KEY}/update`);
  assert.equal(r.status, 200);
  assert.equal(((await r.json()) as { status: string }).status, 'up-to-date');
  assert.equal((await post(`/workspaces/ws-r2/figma/files/${KEY}/update`)).status, 404);
});
