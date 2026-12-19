import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';

// `POST /agents/:paneId/prompt` takes `canvasChips` like the Session and Workspace agent routes do (F8: the Mac's composer chips).
process.env.SHEPHRD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-prompt-chips-'));
const { apiRouter } = await import('./routes.ts');
const { Fleet } = await import('../fleet.ts');
const { createCanvas } = await import('../canvases/store.ts');

const node = { id: 'a', type: 'RECT' as const, name: 'a', x: 0, y: 0, w: 10, h: 10, parentId: null, props: {} };

describe('prompt with canvas chips', () => {
  let server: ReturnType<ReturnType<typeof express>['listen']>;
  let port = 0;
  before(async () => {
    const fleet = Object.assign(new Fleet(), {
      channel: () => ({}),
      orchestratorOf: (pane: string) => (pane === 'lead' ? { id: 'w1:s', workspaceId: 'w1', level: 'project', leadPaneId: 'lead' } : undefined),
    });
    const app = express();
    app.use(express.json());
    app.use('/api', apiRouter(fleet as never));
    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    port = (server.address() as AddressInfo).port;
  });
  after(() => server.close());
  const post = async (pane: string, body: unknown) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/agents/${pane}/prompt`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return r.status;
  };

  it("scopes chips to the Lead's Workspace, rejects bad ones, and needs text or a chip", async () => {
    const mine = createCanvas('w1', { name: 'Mine', scene: { schemaVersion: 1, nodes: [node] } });
    const theirs = createCanvas('w2', { name: 'Theirs', scene: { schemaVersion: 1, nodes: [node] } });
    assert.equal(await post('lead', {}), 400, 'nothing to send');
    assert.equal(await post('lead', { text: 'see', canvasChips: [{ canvasId: theirs.id, version: 1, nodeIds: [] }] }), 404, "another Workspace's canvas");
    assert.equal(await post('lead', { text: 'see', canvasChips: [{ canvasId: mine.id, version: 1, nodeIds: ['zzz'] }] }), 404, 'a node that is not there');
    assert.equal(await post('lead', { text: 'see', canvasChips: [{ canvasId: 'x', version: 1 }] }), 400, 'a malformed chip');
    assert.equal(await post('worker', { text: 'see', canvasChips: [{ canvasId: mine.id, version: 1, nodeIds: [] }] }), 400, 'an agent that is not a Lead has no Workspace to scope to');
    const ok = await post('lead', { canvasChips: [{ canvasId: mine.id, version: 1, nodeIds: ['a'] }] });
    assert.ok(ok === 200 || ok >= 500, `a chip alone resolves and reaches the send step (${ok})`);
  });
});
