import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it, mock } from 'node:test';
import express from 'express';
import type { Fleet } from '../fleet.ts';
import { createLanApp } from '../lan/app.ts';
import { LanDevices } from '../lan/devices.ts';
import { Pairing } from '../lan/pairing.ts';
import { WorkspaceAgent } from './agent.ts';
import { workspaceAgentRouter } from './routes.ts';

/** The phone's Stop end to end: the real route behind the real LAN app (lan.test.ts covers the allowlist on a stub). */
describe('POST /workspaces/:id/agent/interrupt with a phone token', () => {
  let server: http.Server;
  let base: string;
  let token: string;
  const stopped: string[] = [];

  before(async () => {
    mock.method(WorkspaceAgent.prototype, 'interrupt', async function (this: WorkspaceAgent) {
      stopped.push(this.state.workspaceId);
    });
    const fleet = Object.assign(new EventEmitter(), {
      state: { workspaces: [{ id: 'w1', name: 'repo', root: null, orchestrators: [] }] },
      content: async () => null,
    }) as unknown as Fleet;
    // The router starts its polls when it is made: nothing here waits for one, and they would keep the test alive.
    mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
    const api = express.Router();
    api.use(express.json());
    api.use(workspaceAgentRouter(fleet, {} as never));
    mock.timers.reset();
    const devices = new LanDevices(new DatabaseSync(':memory:'));
    const pairing = new Pairing();
    const lan = createLanApp({ api, devices, pairing, host: () => '127.0.0.1' });
    server = http.createServer(lan.app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const paired = await fetch(`${base}/lan/pair`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: pairing.start().code, deviceName: 'iPhone' }),
    });
    token = ((await paired.json()) as { token: string }).token;
  });
  after(() => {
    mock.restoreAll();
    server.closeAllConnections();
    server.close();
  });

  const stop = (id: string, init: RequestInit = {}) =>
    fetch(`${base}/api/workspaces/${id}/agent/interrupt`, { method: 'POST', ...init, headers: { authorization: `Bearer ${token}`, ...init.headers } });

  it('stops the named Workspace agent, with no body, and takes nothing from one', async () => {
    const r = await stop('w1');
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { ok: true });
    const body = JSON.stringify({ id: 'w2', workspaceId: 'supervisor' });
    assert.equal((await stop('w1', { body, headers: { 'content-type': 'application/json' } })).status, 200);
    assert.deepEqual(stopped.splice(0), ['w1', 'w1']);
  });

  it('an unknown Workspace, and the Supervisor named as one, are 404 and stop nothing', async () => {
    for (const id of ['nope', 'supervisor', '__proto__', 'w1%2F..%2Fw1']) {
      const r = await stop(id);
      assert.equal(r.status, 404, id);
      assert.deepEqual(await r.json(), { error: 'Workspace not found' }, id);
    }
    assert.equal((await stop('w1', { headers: { authorization: '' } })).status, 401);
    assert.deepEqual(stopped, []);
  });

  it('an agent that is not running is left as it is', async () => {
    mock.restoreAll();
    assert.equal((await stop('w1')).status, 200);
    const agent = await fetch(`${base}/api/workspaces/w1/agent`, { headers: { authorization: `Bearer ${token}` } });
    const { agent: state } = (await agent.json()) as { agent: { status: string; queued: number } };
    assert.equal(state.status, 'off');
    assert.equal(state.queued, 0);
  });
});
