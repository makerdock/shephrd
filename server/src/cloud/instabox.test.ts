import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runCli, secretCovers } from './instabox.ts';

test('a CLI that exits without reading stdin is a result, not a crash (EPIPE)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'instabox-epipe-'));
  const bin = path.join(dir, 'instabox');
  fs.writeFileSync(bin, '#!/bin/sh\necho \'{"login":"x"}\'\nexit 0\n', { mode: 0o755 });
  const previous = process.env.SHEPHRD_INSTABOX_BIN;
  process.env.SHEPHRD_INSTABOX_BIN = bin;
  try {
    // 1 MB is far past the pipe buffer, so the write is still going when the CLI has exited.
    for (let i = 0; i < 5; i++) {
      const r = await runCli(['whoami', '--json'], { stdin: 'x'.repeat(1 << 20), timeoutMs: 10_000 });
      assert.equal(r.code, 0);
      assert.match(r.stdout, /login/);
    }
  } finally {
    if (previous === undefined) delete process.env.SHEPHRD_INSTABOX_BIN;
    else process.env.SHEPHRD_INSTABOX_BIN = previous;
  }
});

// ── apiAuth: the REST credential for activity leases (fake values only) ─────────────────────────────────────────────

import { apiAuth } from './instabox.ts';

function withCreds(file: unknown | null, env: Record<string, string> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-auth-'));
  if (file !== null) {
    fs.mkdirSync(path.join(dir, 'instabox'));
    fs.writeFileSync(path.join(dir, 'instabox', 'credentials.json'), JSON.stringify(file));
  }
  // HOME too, so no real ~/.shephrd/.env or host env file on the machine running the test is read.
  return { XDG_CONFIG_HOME: dir, HOME: dir, ...env } as NodeJS.ProcessEnv;
}

const NOW = Date.parse('2026-12-05T12:00:00Z');

test('apiAuth: a credentials file with only an apiKey (CLI signed in with a key) sends X-API-Key', () => {
  const env = withCreds({ server: 'x', apiKey: 'fake-file-key', accessToken: '', accessExpiresAt: '0001-01-01T00:00:00Z', refreshToken: '' });
  assert.deepEqual(apiAuth(NOW, env), { 'X-API-Key': 'fake-file-key' });
});

test('apiAuth: the env key wins over the file, the file apiKey over its access token', () => {
  const file = { apiKey: 'fake-file-key', accessToken: 'fake-token', accessExpiresAt: '2027-01-01T00:00:00Z' };
  assert.deepEqual(apiAuth(NOW, withCreds(file, { INSTABOX_API_KEY: 'fake-env-key' })), { 'X-API-Key': 'fake-env-key' });
  assert.deepEqual(apiAuth(NOW, withCreds(file)), { 'X-API-Key': 'fake-file-key' });
});

test('apiAuth: an unexpired access token is a Bearer; an expired one is no credential', () => {
  assert.deepEqual(apiAuth(NOW, withCreds({ accessToken: 'fake-token', accessExpiresAt: '2026-12-05T13:00:00Z' })), { Authorization: 'Bearer fake-token' });
  assert.equal(apiAuth(NOW, withCreds({ accessToken: 'fake-token', accessExpiresAt: '2026-12-05T11:00:00Z' })), null);
});

test('apiAuth: nothing (no file, unreadable file, empty fields) is null', () => {
  assert.equal(apiAuth(NOW, withCreds(null)), null);
  assert.equal(apiAuth(NOW, withCreds({ apiKey: '', accessToken: '' })), null);
  assert.equal(apiAuth(NOW, withCreds('not an object')), null);
});

test('secretCovers: a dashboard Secret (wildcard host, no delivery field) counts; plain-env or host-less ones do not', () => {
  const H = ['nomac.app'];
  assert.equal(secretCovers([{ name: 'NOMAC_API_KEY', delivery: 'proxy', hosts: ['nomac.app'] }], 'NOMAC_API_KEY', H), true);
  assert.equal(secretCovers([{ name: 'NOMAC_API_KEY', hosts: ['nomac.app', 'x.dev'] }], 'NOMAC_API_KEY', H), true);
  assert.equal(secretCovers([{ name: 'NOMAC_API_KEY', delivery: 'proxy', hosts: ['*.nomac.app'] }], 'NOMAC_API_KEY', ['api.nomac.app']), true);
  assert.equal(secretCovers([{ name: 'NOMAC_API_KEY', delivery: 'env', hosts: ['nomac.app'] }], 'NOMAC_API_KEY', H), false);
  assert.equal(secretCovers([{ name: 'NOMAC_API_KEY', delivery: 'proxy' }], 'NOMAC_API_KEY', H), false);
  assert.equal(secretCovers([{ name: 'OTHER', delivery: 'proxy', hosts: H }], 'NOMAC_API_KEY', H), false);
});
