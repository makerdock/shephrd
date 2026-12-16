import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import express from 'express';
import type { InstaboxSettingsRequest, InstaboxStatus } from '@shephrd/shared';
import { config } from './config.ts';
import { InstaboxError } from './cloud/service.ts';
import { parsePhoneSettingsUpdate, phoneSettingsRouter, PhoneSettingsError } from './phone-settings.ts';
import { readHarnessSettings } from './settings.ts';
import { orchestratorHarnessStatus } from './workspace-agent/orchestrator-harness.ts';
import { orchestratorModelStatus, readOrchestratorModel } from './workspace-agent/model.ts';

const TOKEN = 'sk-endpoint-token-must-never-leave-0123456789';
const EVE_KEY = 'subq-key-must-never-leave-0123456789';
const LOGIN_CODE = 'WXYZ-9876';

/** An Instabox that answers from memory, like the CLI would, with a sign-in code and account a phone must not see. */
function fakeInstabox(ready = true) {
  const s: InstaboxStatus = {
    cli: 'ok', installing: false, account: { login: 'someone@example.com', plan: 'pro' }, login: { url: 'https://auth.instabox.sh/device', code: LOGIN_CODE },
    github: { set: ready, name: 'GH_TOKEN' }, claude: { set: ready, name: 'CLAUDE_CODE_OAUTH_TOKEN' }, ready, enabled: false, maxBoxes: 4, dailyUsd: 5, boxes: 1, error: null,
  };
  const calls: InstaboxSettingsRequest[] = [];
  return {
    calls,
    async status() { return structuredClone(s); },
    async setSettings(p: InstaboxSettingsRequest) {
      calls.push(p);
      if (p.enabled && !s.ready) throw new InstaboxError(409, 'Sign in to Instabox and add the GitHub and Claude tokens first.');
      Object.assign(s, p);
      return structuredClone(s);
    },
  };
}

async function serve(ready = true) {
  const box = fakeInstabox(ready);
  let reconfigured = 0;
  const app = express();
  app.use(express.json());
  app.use('/api', phoneSettingsRouter({ instabox: box, reconfigure: () => void reconfigured++, env: { SUBQ_API_KEY: EVE_KEY }, preflight: { which: () => '/usr/bin/codex', key: () => EVE_KEY, reach: async () => true } }));
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  const call = async (method: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/settings/phone`, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    return { status: res.status, text, body: JSON.parse(text) };
  };
  return { box, call, reconfigured: () => reconfigured, close: () => new Promise((r) => server.close(r)) };
}

describe('phone settings', () => {
  let previousDir: string;
  beforeEach(() => {
    previousDir = config.dataDir;
    config.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-phone-settings-'));
    // A third-party endpoint with a saved token: the phone may see the host and model, never the token or the URL's path.
    fs.writeFileSync(path.join(config.dataDir, 'orchestrator-model.json'), JSON.stringify({ baseUrl: 'https://api.z.ai/api/anthropic', model: 'GLM-5.3', token: TOKEN }));
  });
  afterEach(() => { config.dataDir = previousDir; });

  it('reads every setting the page shows, with secrets only as set / not set', async () => {
    const t = await serve();
    try {
      const r = await t.call('GET');
      assert.equal(r.status, 200);
      assert.deepEqual(r.body.agents, { orchestrator: 'claude', worker: 'claude' });
      assert.deepEqual(r.body.agentKinds, ['claude', 'codex', 'opencode', 'devin']);
      assert.equal(r.body.orchestrator.harness, 'claude');
      assert.deepEqual(r.body.orchestrator.harnesses, ['claude', 'codex', 'devin', 'eve']);
      assert.deepEqual(r.body.orchestrator.endpoint, { provider: 'api.z.ai', model: 'GLM-5.3', tokenSet: true, modelPinned: false });
      assert.deepEqual(r.body.orchestrator.eve, { defaultModel: 'subq-savant-1.4', provider: 'api.subq.ai', keySet: true });
      assert.equal(r.body.sandbox.enabled, false);
      assert.equal(r.body.sandbox.ready, true);
      assert.equal(r.body.sandbox.maxBoxesLimit, 50);
      assert.equal(r.body.sandbox.dailyUsdLimit, 500);
      for (const secret of [TOKEN, EVE_KEY, LOGIN_CODE, 'someone@example.com', '/api/anthropic', 'GH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']) {
        assert.ok(!r.text.includes(secret), `the response never carries ${secret}`);
      }
    } finally { await t.close(); }
  });

  it('changes each setting and answers the new state', async () => {
    const t = await serve();
    try {
      let r = await t.call('PUT', { agents: { worker: 'codex' } });
      assert.equal(r.status, 200);
      assert.equal(readHarnessSettings().worker, 'codex');
      assert.equal(r.body.agents.worker, 'codex');

      r = await t.call('PUT', { orchestrator: { harness: 'eve', model: 'gpt-5.2-mini' } });
      assert.equal(r.status, 200, r.text);
      assert.deepEqual(orchestratorHarnessStatus(), { driver: 'eve', harness: 'eve', model: 'gpt-5.2-mini' });
      assert.equal(r.body.orchestrator.model, 'gpt-5.2-mini');
      assert.equal(readHarnessSettings().orchestrator, 'claude', 'eve never becomes the primary harness');

      r = await t.call('PUT', { orchestrator: { harness: 'codex' } });
      assert.deepEqual(orchestratorHarnessStatus(), { driver: 'acpx', harness: 'codex', model: null }, "a switch drops eve's model");
      assert.equal(readHarnessSettings().orchestrator, 'codex', 'Codex as the orchestrator is the primary too, as on the Mac');

      r = await t.call('PUT', { orchestrator: { harness: 'claude', endpointModel: 'GLM-5.3-air' } });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.body.orchestrator.driver, 'sdk');
      assert.equal(readOrchestratorModel().model, 'GLM-5.3-air');
      assert.equal(readOrchestratorModel().token, TOKEN, 'the token is untouched');
      assert.equal(readOrchestratorModel().baseUrl, 'https://api.z.ai/api/anthropic', 'the endpoint is untouched');

      r = await t.call('PUT', { sandbox: { enabled: true, maxBoxes: 12, dailyUsd: 40 } });
      assert.equal(r.status, 200, r.text);
      assert.deepEqual(t.box.calls.at(-1), { enabled: true, maxBoxes: 12, dailyUsd: 40 });
      assert.equal(r.body.sandbox.enabled, true);
      assert.equal(r.body.sandbox.maxBoxes, 12);
      assert.ok(t.reconfigured() >= 3, 'running Workspace agents pick up harness and model changes');
    } finally { await t.close(); }
  });

  it('refuses unknown ids, out-of-range caps and unknown fields, and writes nothing', async () => {
    const t = await serve();
    try {
      const before = { agents: readHarnessSettings(), harness: orchestratorHarnessStatus(), model: orchestratorModelStatus() };
      for (const bad of [
        { agents: { orchestrator: 'gpt' } },
        { agents: { worker: 'eve' } },
        { agents: { admin: 'claude' } },
        { orchestrator: { harness: 'opencode' } },
        { orchestrator: { harness: 'claude', model: 'gpt-5' } },
        { orchestrator: { model: 'has spaces' } },
        { orchestrator: { endpointModel: 'https://evil.example/x?y' } },
        { orchestrator: { baseUrl: 'https://evil.example' } },
        { orchestrator: { token: 'x' } },
        { sandbox: { maxBoxes: 0 } },
        { sandbox: { maxBoxes: 51 } },
        { sandbox: { maxBoxes: 2.5 } },
        { sandbox: { dailyUsd: 0 } },
        { sandbox: { dailyUsd: 501 } },
        { sandbox: { enabled: 'yes' } },
        { sandbox: { github: 'ghp_x' } },
        { agents: { orchestrator: 'codex' }, orchestrator: { harness: 'devin' } },
        { theme: 'dark' },
        [],
      ]) {
        const r = await t.call('PUT', bad);
        assert.equal(r.status, 400, `${JSON.stringify(bad)} → ${r.text}`);
      }
      assert.deepEqual(t.box.calls, [], 'Instabox was never written');
      assert.deepEqual({ agents: readHarnessSettings(), harness: orchestratorHarnessStatus(), model: orchestratorModelStatus() }, before);
    } finally { await t.close(); }
  });

  it('turning Instabox on before it is ready is a 409 and nothing else is written', async () => {
    const t = await serve(false);
    try {
      const r = await t.call('PUT', { sandbox: { enabled: true }, agents: { worker: 'devin' } });
      assert.equal(r.status, 409);
      assert.equal(readHarnessSettings().worker, 'claude');
    } finally { await t.close(); }
  });

  it('a pinned Claude model is a 409', async () => {
    const box = fakeInstabox();
    const app = express();
    app.use(express.json());
    app.use('/api', phoneSettingsRouter({ instabox: box, reconfigure: () => {}, env: { SHEPHRD_ORCHESTRATOR_MODEL: 'pinned-model' } }));
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const port = (server.address() as AddressInfo).port;
      const res = await fetch(`http://127.0.0.1:${port}/api/settings/phone`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ orchestrator: { endpointModel: 'other' } }) });
      assert.equal(res.status, 409);
      const get = await (await fetch(`http://127.0.0.1:${port}/api/settings/phone`)).json();
      assert.equal(get.orchestrator.endpoint.modelPinned, true);
    } finally { await new Promise((r) => server.close(r)); }
  });

  it('the parser names the bad field', () => {
    assert.throws(() => parsePhoneSettingsUpdate({ sandbox: { maxBoxes: 99 } }), (e: unknown) => e instanceof PhoneSettingsError && /sandbox\.maxBoxes/.test(e.message));
    assert.deepEqual(parsePhoneSettingsUpdate({ orchestrator: { model: '  ' } }), { orchestrator: { model: null } });
  });
});
