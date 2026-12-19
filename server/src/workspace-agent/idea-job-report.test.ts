import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it, mock } from 'node:test';
import express from 'express';
import type { Fleet } from '../fleet.ts';
import { ROLE_TOKEN, IDEAS_ROLE } from '../herdr/model.ts';
import { ideasHome } from '../ideas/home.ts';
import { setLiveIdeaPipeline } from '../ideas/job-caller.ts';
import type { IdeaPipeline } from '../ideas/pipeline.ts';
import { workspaceAgentRouter } from './routes.ts';

/** POST /mcp/report from the Emberline Codex pane wG:p7 (prod, Dec 18): 403 "not a known agent in herdr" before this. */
describe('POST /mcp/report from an Ideas job pane', () => {
  let server: http.Server;
  let base: string;
  const rechecked: string[] = [];
  const root = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-ideareport-'))), 'emberline');
  fs.mkdirSync(root);
  const stamped = { shephrd_harness: 'codex', shephrd_idea_job: 'emberline', [ROLE_TOKEN]: IDEAS_ROLE };

  before(async () => {
    mock.method(ideasHome, 'root', (id: string) => (id === 'emberline' ? root : null));
    setLiveIdeaPipeline({ recheckIdea: async (id: string) => (rechecked.push(id), 'Logo & branding') } as unknown as IdeaPipeline);
    const fleet = Object.assign(new EventEmitter(), {
      state: { workspaces: [] },
      content: async () => null,
      orchestratorOf: () => undefined,
      snapshot: {
        panes: [
          { pane_id: 'wG:p7', tab_id: 't', workspace_id: 'wG', cwd: root, agent_status: 'blocked', tokens: stamped },
          { pane_id: 'wG:p8', tab_id: 't', workspace_id: 'wG', cwd: root, agent_status: 'blocked', tokens: { shephrd_harness: 'codex' } },
          { pane_id: 'wG:p9', tab_id: 't', workspace_id: 'wG', cwd: root, agent_status: 'blocked', tokens: { ...stamped, shephrd_idea_job: 'ghost' } },
        ],
        agents: [{ agent: 'codex', agent_status: 'blocked', cwd: root, pane_id: 'wG:p7', tab_id: 't', workspace_id: 'wG' }],
      },
    }) as unknown as Fleet;
    mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
    const api = express.Router();
    api.use(express.json());
    api.use(workspaceAgentRouter(fleet, {} as never));
    mock.timers.reset();
    const app = express();
    app.use('/api', api);
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => {
    setLiveIdeaPipeline(null);
    mock.restoreAll();
    server.closeAllConnections();
    server.close();
  });

  const report = (pane: string | null) =>
    fetch(`${base}/api/mcp/report`, { method: 'POST', headers: { 'content-type': 'application/json', ...(pane ? { 'x-shephrd-pane': pane } : {}) }, body: JSON.stringify({ status: 'delivered', summary: 'all three logos done' }) });

  it('wG:p7 is accepted, its idea is re-checked at once, and the ack names the stage', async () => {
    const r = await report('wG:p7');
    assert.equal(r.status, 200, await r.clone().text());
    const body = (await r.json()) as { ok: boolean; idea: string; note: string };
    assert.equal(body.ok, true);
    assert.equal(body.idea, 'emberline');
    assert.match(body.note, /^received; re-checking Logo & branding/);
    assert.deepEqual(rechecked, ['emberline']);
  });

  it('a pane with no Ideas stamp, an unknown job, or no such pane is still 403, with what was checked and what to do', async () => {
    for (const pane of ['wG:p8', 'wG:p9', 'wG:p99']) {
      const r = await report(pane);
      assert.equal(r.status, 403, pane);
      const { error } = (await r.json()) as { error: string };
      assert.match(error, new RegExp(`pane ${pane}`));
      assert.match(error, /Checked/);
      assert.match(error, /To fix/);
    }
    assert.deepEqual(rechecked, ['emberline'], 'no re-check for a refused pane');
  });

  it('no pane header is a 400', async () => {
    assert.equal((await report(null)).status, 400);
  });
});
