import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import type { KeysStatus } from '@shephrd/shared';

/**
 * The secrets registry (Settings → Keys & secrets): every reader finds its key through it in today's places, and the
 * routes list, set, replace, remove and revoke without a value ever coming back.
 */
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-keys-')));
const data = path.join(tmp, 'data');
const home = path.join(tmp, 'home');
fs.mkdirSync(data, { recursive: true });
fs.mkdirSync(home, { recursive: true });
process.env.SHEPHRD_DATA_DIR = data;
process.env.HOME = home;
delete process.env.XDG_CONFIG_HOME;
delete process.env.GH_CONFIG_DIR;

const reg = await import('./registry.ts');
const { keysRouter } = await import('./keys-routes.ts');
const { localOnly } = await import('../http/guard.ts');
const { createLanApp, isAllowed } = await import('../lan/app.ts');
const { LanDevices } = await import('../lan/devices.ts');
const { Pairing } = await import('../lan/pairing.ts');
const { eveModelSettings } = await import('../eve/settings.ts');
const { openaiKey } = await import('../calls/openai.ts');
const { apiKey } = await import('../composio/settings.ts');
const { orchestratorModelStatus, orchestratorModelEnv } = await import('../workspace-agent/model.ts');
const { redact } = await import('../redact.ts');

// Long enough for a hint; never printed by the test either.
const FAKE = 'fake-key-0123456789abcdefWXYZ';
const FAKE2 = 'fake-key-replaced-9876543210QRST';
const envFile = path.join(data, '.env');
const hostEnv = path.join(home, '.config', 'shephrd', 'env');
const mode = (f: string) => (fs.statSync(f).mode & 0o777).toString(8);

describe('readers go through the registry', () => {
  it('eve: SUBQ_API_KEY from the env file, SHEPHRD_EVE_API_KEY wins, the process env wins over files', () => {
    fs.writeFileSync(envFile, `SUBQ_API_KEY=${FAKE}\n`, { mode: 0o600 });
    const env = { HOME: home } as NodeJS.ProcessEnv;
    assert.equal(eveModelSettings(env).apiKey, FAKE);
    assert.equal(eveModelSettings({ ...env, SHEPHRD_EVE_API_KEY: 'eve-key' }).apiKey, 'eve-key');
    assert.equal(eveModelSettings({ ...env, SUBQ_API_KEY: 'proc-key' }).apiKey, 'proc-key');
    fs.rmSync(envFile);
  });

  it('a hosted box: CLAUDE_CODE_OAUTH_TOKEN and SUBQ_API_KEY in ~/.config/shephrd/env, loaded by systemd or not', () => {
    fs.mkdirSync(path.dirname(hostEnv), { recursive: true });
    fs.writeFileSync(hostEnv, `CLAUDE_CODE_OAUTH_TOKEN=${FAKE}\nSUBQ_API_KEY=${FAKE2}\n`, { mode: 0o600 });
    const env = { HOME: home } as NodeJS.ProcessEnv;
    assert.equal(eveModelSettings(env).apiKey, FAKE2);
    assert.equal(reg.keyValue('claude-token', env), FAKE);
    // systemd's EnvironmentFile: the same value in the process env is reported as the host file, and stays changeable.
    const loaded = { ...env, CLAUDE_CODE_OAUTH_TOKEN: FAKE } as NodeJS.ProcessEnv;
    assert.equal(reg.keyLookup('claude-token', loaded)?.location.kind, 'host-env-file');
    fs.rmSync(hostEnv);
  });

  it('openai, Composio and the orchestrator token keep their order (env, app settings, env file)', () => {
    fs.writeFileSync(envFile, `OPENAI_API_KEY=${FAKE}\nCOMPOSIO_API_KEY=${FAKE}\nSHEPHRD_ORCHESTRATOR_AUTH_TOKEN=${FAKE}\n`, { mode: 0o600 });
    const env = { HOME: home } as NodeJS.ProcessEnv;
    assert.equal(openaiKey(env), FAKE);
    assert.deepEqual(apiKey(undefined, env), { key: FAKE, source: 'env-file' });
    assert.equal(orchestratorModelStatus(env).tokenSource, 'env-file');
    fs.writeFileSync(path.join(data, 'composio.json'), JSON.stringify({ apiKey: FAKE2 }), { mode: 0o600 });
    assert.deepEqual(apiKey(undefined, env), { key: FAKE2, source: 'file' });
    assert.deepEqual(apiKey(undefined, { ...env, COMPOSIO_API_KEY: 'proc' }), { key: 'proc', source: 'env' });
    fs.writeFileSync(path.join(data, 'orchestrator-model.json'), JSON.stringify({ baseUrl: 'https://x.example', token: FAKE2 }), { mode: 0o600 });
    assert.equal(orchestratorModelStatus(env).tokenSource, 'file');
    assert.equal(orchestratorModelEnv(env).env.ANTHROPIC_AUTH_TOKEN, FAKE2);
    for (const f of [envFile, path.join(data, 'composio.json'), path.join(data, 'orchestrator-model.json')]) fs.rmSync(f);
  });

  it('Instabox and NoMac sign-ins are read from the CLIs\' own files', () => {
    fs.mkdirSync(path.join(home, '.config', 'instabox'), { recursive: true });
    fs.writeFileSync(path.join(home, '.config', 'instabox', 'credentials.json'), JSON.stringify({ accessToken: FAKE }), { mode: 0o600 });
    assert.match(reg.loginFileText('instabox-login', { HOME: home }) ?? '', /accessToken/);
    fs.mkdirSync(path.join(home, '.nomac'), { recursive: true });
    fs.writeFileSync(path.join(home, '.nomac', 'credentials.json'), '{"key":"x"}', { mode: 0o600 });
    assert.ok(reg.loginFileText('nomac', { HOME: home }));
  });
});

describe('/api/keys', () => {
  let local: http.Server;
  let lanServer: http.Server;
  let port = 0;
  let lanPort = 0;
  let phoneToken = '';
  const instaboxCalls: string[] = [];
  let secrets = ['CLAUDE_CODE_OAUTH_TOKEN'];
  const instabox = {
    secretNames: async () => secrets,
    setSecret: async (which: string) => void instaboxCalls.push(`set ${which}`),
    removeSecret: async (name: string) => {
      instaboxCalls.push(`rm ${name}`);
      secrets = secrets.filter((s) => s !== name);
    },
    logout: async () => void instaboxCalls.push('logout'),
  };
  const bodies: string[] = [];

  before(async () => {
    const devices = new LanDevices(new DatabaseSync(':memory:'));
    phoneToken = devices.issue('Test iPhone').token;
    const api = express.Router();
    api.use(express.json());
    api.use(keysRouter({ devices: () => devices.list(), instabox }));
    const app = express();
    app.use(localOnly);
    app.use('/api', api);
    local = http.createServer(app);
    await new Promise<void>((r) => local.listen(0, '127.0.0.1', r));
    port = (local.address() as AddressInfo).port;
    const lan = createLanApp({ api, devices, pairing: new Pairing(), host: () => '127.0.0.1' });
    lanServer = http.createServer(lan.app);
    await new Promise<void>((r) => lanServer.listen(0, '127.0.0.1', r));
    lanPort = (lanServer.address() as AddressInfo).port;
  });
  after(() => {
    local.close();
    lanServer.close();
    // Every response body: not one carries a value.
    const all = bodies.join('\n');
    assert.ok(!all.includes(FAKE) && !all.includes(FAKE2), 'a value came back in a response');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const call = async (method: string, route: string, body?: unknown, headers: Record<string, string> = { 'X-Shephrd': '1' }, p = port) => {
    const res = await fetch(`http://127.0.0.1:${p}/api${route}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    bodies.push(text);
    return { status: res.status, json: JSON.parse(text) as KeysStatus & { error?: string } };
  };
  const key = (s: KeysStatus, id: string) => s.keys.find((k) => k.id === id)!;

  it('lists every key in the catalog, metadata only', async () => {
    const { status, json } = await call('GET', '/keys');
    assert.equal(status, 200);
    for (const id of ['eve', 'claude-token', 'orchestrator-token', 'composio', 'openai', 'instabox-api-key', 'instabox-login', 'instabox-secret-claude', 'instabox-secret-github', 'nomac', 'github-cli', 'apns']) assert.ok(key(json, id), id);
    assert.equal(key(json, 'eve').set, false);
    assert.equal(key(json, 'instabox-secret-claude').set, true);
    assert.equal(key(json, 'instabox-secret-github').set, false);
    assert.equal(key(json, 'nomac').set, true);
    assert.equal(key(json, 'instabox-login').actions.revoke, true);
    assert.equal(json.devices.length, 1);
  });

  it('sets, replaces and removes a key; the file stays mode 600 and the value never comes back', async () => {
    const set = await call('PUT', '/keys/eve', { value: FAKE });
    assert.equal(set.status, 200);
    assert.equal(key(set.json, 'eve').set, true);
    assert.equal(key(set.json, 'eve').hint, '…WXYZ');
    assert.equal(key(set.json, 'eve').location?.kind, 'env-file');
    assert.ok(key(set.json, 'eve').changedAt);
    assert.equal(fs.readFileSync(envFile, 'utf8'), `SUBQ_API_KEY=${FAKE}\n`);
    assert.equal(mode(envFile), '600');
    assert.equal(eveModelSettings({ HOME: home }).apiKey, FAKE);
    // Registered with redact.ts: a log line that held it is scrubbed.
    assert.ok(!redact(`saved ${FAKE}`).includes(FAKE));

    const replaced = await call('PUT', '/keys/eve', { value: FAKE2 });
    assert.equal(key(replaced.json, 'eve').hint, '…QRST');
    assert.equal(eveModelSettings({ HOME: home }).apiKey, FAKE2);

    const removed = await call('DELETE', '/keys/eve');
    assert.equal(key(removed.json, 'eve').set, false);
    assert.equal(eveModelSettings({ HOME: home }).apiKey, null);
    assert.equal((await call('DELETE', '/keys/eve')).status, 404);
  });

  it('a key in the server\'s own environment is pinned: 409, and listed as such', async () => {
    process.env.OPENAI_API_KEY = FAKE;
    try {
      const { json } = await call('GET', '/keys');
      assert.equal(key(json, 'openai').location?.kind, 'server-env');
      assert.equal(key(json, 'openai').actions.set, false);
      assert.equal((await call('PUT', '/keys/openai', { value: FAKE2 })).status, 409);
      assert.equal((await call('DELETE', '/keys/openai')).status, 409);
    } finally {
      delete process.env.OPENAI_API_KEY;
    }
  });

  it('Composio\'s key goes to its settings file, where Settings → Apps reads it', async () => {
    await call('PUT', '/keys/composio', { value: FAKE });
    assert.deepEqual(apiKey(undefined, { HOME: home }), { key: FAKE, source: 'file' });
    assert.equal(mode(path.join(data, 'composio.json')), '600');
    await call('DELETE', '/keys/composio');
    assert.equal(apiKey(undefined, { HOME: home }).key, null);
  });

  it('lists keys request_secret saved, and removes them', async () => {
    const proj = path.join(tmp, 'proj.env');
    fs.writeFileSync(proj, `OTHER=1\nSTRIPE_TEST_KEY=${FAKE}\n`, { mode: 0o600 });
    reg.recordSaved('STRIPE_TEST_KEY', proj);
    const { json } = await call('GET', '/keys');
    const row = json.keys.find((k) => k.name === 'STRIPE_TEST_KEY')!;
    assert.equal(row.location?.kind, 'project-env');
    assert.equal(row.set, true);
    await call('DELETE', `/keys/${row.id}`);
    assert.equal(fs.readFileSync(proj, 'utf8'), 'OTHER=1\n');
  });

  it('revokes at the provider only with confirm', async () => {
    assert.equal((await call('POST', '/keys/instabox-secret-claude/revoke', {})).status, 400);
    const { json } = await call('POST', '/keys/instabox-secret-claude/revoke', { confirm: true });
    assert.deepEqual(instaboxCalls, ['rm CLAUDE_CODE_OAUTH_TOKEN']);
    assert.equal(key(json, 'instabox-secret-claude').set, false);
    await call('POST', '/keys/instabox-login/revoke', { confirm: true });
    assert.equal(instaboxCalls.at(-1), 'logout');
    assert.equal((await call('POST', '/keys/openai/revoke', { confirm: true })).status, 405);
  });

  it('removes the NoMac sign-in locally (NoMac has no sign-out)', async () => {
    const { json } = await call('DELETE', '/keys/nomac');
    assert.equal(key(json, 'nomac').set, false);
    assert.ok(!fs.existsSync(path.join(home, '.nomac', 'credentials.json')));
  });

  it('guard.ts: a write without X-Shephrd is refused', async () => {
    assert.equal((await call('PUT', '/keys/openai', { value: FAKE }, {})).status, 403);
  });

  it('the phone reads /keys/phone (no hints) and nothing else', async () => {
    await call('PUT', '/keys/openai', { value: FAKE });
    const auth = { Authorization: `Bearer ${phoneToken}` };
    const phone = await call('GET', '/keys/phone', undefined, auth, lanPort);
    assert.equal(phone.status, 200);
    assert.ok(phone.json.keys.every((k) => k.hint === null));
    assert.equal(key(phone.json, 'openai').set, true);
    // Off the allowlist: the LAN app answers 404 before the router.
    assert.equal((await call('GET', '/keys', undefined, auth, lanPort)).status, 404);
    assert.equal((await call('PUT', '/keys/openai', { value: FAKE2 }, auth, lanPort)).status, 404);
    assert.equal((await call('DELETE', '/keys/openai', undefined, auth, lanPort)).status, 404);
    assert.equal((await call('POST', '/keys/instabox-login/revoke', { confirm: true }, auth, lanPort)).status, 404);
    assert.equal(openaiKey({ HOME: home }), FAKE);
    assert.ok(isAllowed('GET', '/api/keys/phone'));
    assert.ok(!isAllowed('PUT', '/api/keys/openai'));
  });
});
