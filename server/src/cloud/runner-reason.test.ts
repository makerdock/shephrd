import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import type { Orchestrator, RunnerPin } from '@shephrd/shared';
import { buildSystemPrompt } from '../workspace-agent/agent.ts';
import { readRunnerPin, writeRunnerPin } from '../workspaces/runner-pin.ts';
import { runnerPinRouter } from '../workspaces/runner-pin-routes.ts';
import { executionOf } from './execution.ts';

describe('runner reason (M7)', () => {
  it('the Workspace agent prompt tells it to pass local with a reason for Simulator and local-services work', () => {
    const p = buildSystemPrompt({ name: 'W', root: '/r' }, '');
    assert.match(p, /Simulator/);
    assert.match(p, /local services or ports/);
    assert.match(p, /runner: 'local'/);
    assert.match(p, /runnerReason/);
  });

  it('execution carries the Session reason and who chose it, and stays absent for older Sessions', () => {
    const o = { session: { runnerReason: 'needs this machine: uses the Simulator', runnerBy: 'workspace-agent' }, spawned: [] } as unknown as Orchestrator;
    const e = executionOf(o, null);
    assert.equal(e.reason, 'needs this machine: uses the Simulator');
    assert.equal(e.chosenBy, 'workspace-agent');
    const old = executionOf({ session: {}, spawned: [] } as unknown as Orchestrator, null);
    assert.equal(old.reason, undefined);
    assert.equal(old.chosenBy, undefined);
  });

  it('a Workspace pin is stored by root, auto clears it', () => {
    assert.equal(readRunnerPin('/tmp/x-pin'), 'auto');
    writeRunnerPin('/tmp/x-pin', 'local');
    assert.equal(readRunnerPin('/tmp/x-pin'), 'local');
    writeRunnerPin('/tmp/x-pin', 'auto');
    assert.equal(readRunnerPin('/tmp/x-pin'), 'auto');
    assert.equal(readRunnerPin(null), 'auto');
  });
});

describe('runner-default route', () => {
  const changed: string[] = [];
  const app = express();
  app.use(express.json());
  app.use('/api', runnerPinRouter({ workspaceRoot: (id) => (id === 'wA' ? '/tmp/route-pin' : null), runnerPinChanged: (id) => void changed.push(id) }));
  const server = app.listen(0, '127.0.0.1');
  before(() => new Promise<void>((resolve) => (server.listening ? resolve() : server.once('listening', () => resolve()))));
  after(() => server.close());

  const call = (method: string, p: string, body?: unknown) =>
    new Promise<{ status: number; json: { runner?: RunnerPin; error?: string } }>((resolve, reject) => {
      const { port } = server.address() as AddressInfo;
      const data = body === undefined ? undefined : JSON.stringify(body);
      const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: data ? { 'content-type': 'application/json' } : {} }, (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => resolve({ status: res.statusCode!, json: JSON.parse(raw) }));
      });
      req.on('error', reject);
      req.end(data);
    });

  it('reads and sets the pin, refuses bad values and unknown Workspaces', async () => {
    assert.deepEqual((await call('GET', '/api/workspaces/wA/runner-default')).json, { runner: 'auto' });
    assert.equal((await call('PUT', '/api/workspaces/wA/runner-default', { runner: 'cloud' })).status, 200);
    assert.deepEqual((await call('GET', '/api/workspaces/wA/runner-default')).json, { runner: 'cloud' });
    assert.deepEqual(changed, ['wA']);
    assert.equal((await call('PUT', '/api/workspaces/wA/runner-default', { runner: 'mars' })).status, 400);
    assert.equal((await call('GET', '/api/workspaces/nope/runner-default')).status, 404);
    await call('PUT', '/api/workspaces/wA/runner-default', { runner: 'auto' });
  });
});
