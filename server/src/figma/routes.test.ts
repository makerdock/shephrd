import './test-isolate.ts';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { figmaRouter } from './routes.ts';
import { createFigmaClient, resetObserved } from './client.ts';

let server: Server;
let base = '';
const saved = process.env.FIGMA_TOKEN;
before(async () => {
  const app = express();
  const client = createFigmaClient({ fetch: (async () => new Response('{"handle":"ada","email":null}', { status: 200 })) as typeof fetch });
  app.use(figmaRouter(client));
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
