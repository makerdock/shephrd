import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import express from 'express';
import type { Fleet } from '../fleet.ts';
import { mcpRouter } from '../http/mcp-routes.ts';
import { RELAY_REFUSAL, isCloudSessionCaller } from './relay-guard.ts';
import type { Caller } from './scope.ts';

/** Panes: C1 = Lead of a cloud Session, L1 = Lead of a local Project, W0 = the Workspace agent. */
const mk = (id: string, level: 'workspace' | 'project', cloud: boolean) =>
  ({ id, level, name: id, leadPaneId: id, agents: [{ paneId: id, handle: id, kind: 'claude' }], spawned: [], ...(cloud ? { session: { cloud: { box: 'b1' } } } : {}) }) as never;
const orchs: Record<string, ReturnType<typeof mk>> = { W0: mk('W0', 'workspace', false), L1: mk('L1', 'project', false), C1: mk('C1', 'project', true) };
const ws = { id: 'ws', name: 'ws', root: '/x', orchestrators: Object.values(orchs) };
const fleet = { orchestratorOf: (p: string) => orchs[p], workspaceOf: () => ws } as unknown as Fleet;

let server: import('node:http').Server;
let base = '';
before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/', mcpRouter(fleet, {} as never, {} as never));
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

const post = async (route: string, pane: string, body: object = {}) => {
  const r = await fetch(base + route, { method: 'POST', headers: { 'content-type': 'application/json', 'x-shephrd-pane': pane }, body: JSON.stringify(body) });
  return { status: r.status, json: (await r.json()) as { error?: string } };
};

describe('relay guard: a cloud Session never starts another agent', () => {
  test('isCloudSessionCaller: the Lead of a cloud Session yes; the Workspace agent and local Projects no', () => {
    const c = (id: string, level: Caller['level']) => ({ paneId: id, level, workspace: ws, orchestrator: orchs[id] }) as unknown as Caller;
    assert.equal(isCloudSessionCaller(c('C1', 'project')), true);
    assert.equal(isCloudSessionCaller(c('L1', 'project')), false);
    assert.equal(isCloudSessionCaller(c('W0', 'workspace')), false);
  });

  test('spawn_worker from a cloud Session: 403 with the relay text', async () => {
    const r = await post('/workers', 'C1', { title: 't', brief: 'b' });
    assert.equal(r.status, 403);
    assert.equal(r.json.error, RELAY_REFUSAL);
    assert.match(r.json.error!, /report_to_workspace/);
  });

  test('start_project from a cloud Session: 403 with the relay text', async () => {
    const r = await post('/projects', 'C1', { prompt: 'do it' });
    assert.equal(r.status, 403);
    assert.equal(r.json.error, RELAY_REFUSAL);
  });

  test('a local Project agent still gets past the guard on spawn_worker (400 for the missing brief, not the relay 403)', async () => {
    const r = await post('/workers', 'L1', {});
    assert.equal(r.status, 400);
  });

  test('the Workspace agent still gets past the guard on start_project (400 for the missing prompt)', async () => {
    const r = await post('/projects', 'W0', {});
    assert.equal(r.status, 400);
    const w = await post('/workers', 'W0', {});
    assert.equal(w.status, 403);
    assert.notEqual(w.json.error, RELAY_REFUSAL);
  });
});
