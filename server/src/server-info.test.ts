import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import express from 'express';
import { API_COMPAT, buildNumber, checkoutVersion, computeVersion, loadServerId, parseHerdrVersion, ServerIdentity, serverName, serverRoute } from './server-info.ts';
import { hostFingerprint } from './host-servers.ts';
import { PAIR_SCHEME, pairLink, withName } from './lan/link.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-server-info-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('server id', () => {
  it('is made once and survives restarts (a new ServerIdentity on the same data dir)', () => {
    const dir = path.join(tmp, 'a');
    const first = new ServerIdentity({ dataDir: dir, herdrVersion: async () => null });
    assert.match(first.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    const again = new ServerIdentity({ dataDir: dir, herdrVersion: async () => null });
    assert.equal(again.id, first.id);
    const file = path.join(dir, 'server-id');
    assert.equal(fs.readFileSync(file, 'utf8').trim(), first.id);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  });

  it('differs between data dirs, and replaces a file that does not hold a UUID', () => {
    const a = loadServerId(path.join(tmp, 'b1'));
    const b = loadServerId(path.join(tmp, 'b2'));
    assert.notEqual(a, b);
    const dir = path.join(tmp, 'c');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'server-id'), 'not-a-uuid\n');
    const id = loadServerId(dir);
    assert.notEqual(id, 'not-a-uuid');
    assert.equal(loadServerId(dir), id);
  });
});

describe('server name and herdr version', () => {
  it('name: SHEPHRD_SERVER_NAME (trimmed, capped), else the hostname', () => {
    assert.equal(serverName({}, 'box.local'), 'box.local');
    assert.equal(serverName({ SHEPHRD_SERVER_NAME: '  hetzner-1  ' }, 'box'), 'hetzner-1');
    assert.equal(serverName({ SHEPHRD_SERVER_NAME: '   ' }, 'box'), 'box');
    assert.equal(serverName({ SHEPHRD_SERVER_NAME: 'x'.repeat(100) }, 'box').length, 64);
  });

  it('parses `herdr --version`', () => {
    assert.equal(parseHerdrVersion('herdr 0.9.5\n'), '0.9.5');
    assert.equal(parseHerdrVersion('0.10.0'), '0.10.0');
    assert.equal(parseHerdrVersion(''), null);
  });

  it('current() does not wait for herdr; info() does', async () => {
    let answer!: (v: string | null) => void;
    const id = new ServerIdentity({
      dataDir: path.join(tmp, 'd'),
      hostname: 'box',
      version: '1.2.3',
      env: {},
      herdrVersion: () => new Promise((r) => (answer = r)),
      machineId: () => 'mid',
      hostWarning: () => null,
    });
    assert.equal(id.current().herdrVersion, null);
    const pending = id.info();
    answer('0.9.5');
    assert.deepEqual(await pending, { id: id.id, name: 'box', hostname: 'box', os: process.platform, version: '1.2.3', herdrVersion: '0.9.5', api: API_COMPAT, hostId: hostFingerprint('box', () => 'mid') });
  });

  it('a failing herdr probe reads as null, not an error', async () => {
    const id = new ServerIdentity({ dataDir: path.join(tmp, 'e'), herdrVersion: () => Promise.reject(new Error('ENOENT')) });
    assert.equal((await id.info()).herdrVersion, null);
  });
});

describe('GET /api/server', () => {
  it('serves ServerInfo with the same id on every request', async () => {
    const identity = new ServerIdentity({ dataDir: path.join(tmp, 'f'), hostname: 'box', env: { SHEPHRD_SERVER_NAME: 'my box' }, herdrVersion: async () => '0.9.5', machineId: () => 'mid', hostWarning: () => null });
    const app = express();
    app.get('/api/server', serverRoute(identity));
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    try {
      const get = async () => (await fetch(`http://127.0.0.1:${port}/api/server`)).json();
      const one = await get();
      assert.deepEqual(one, { id: identity.id, name: 'my box', hostname: 'box', os: process.platform, version: identity.current().version, herdrVersion: '0.9.5', api: API_COMPAT, hostId: hostFingerprint('box', () => 'mid') });
      assert.match(one.version, /^\d+\.\d+\.\d+/, 'the root package.json version');
      assert.deepEqual(await get(), one);
    } finally {
      server.close();
    }
  });
});

describe('pairing link', () => {
  const base = { url: 'https://100.101.102.103:4849', code: 'ABCDEFGHJK', fingerprint: 'ab'.repeat(32), name: 'my box' };

  it('phone → shephrd-mobile://pair, full → shephrd://pair, both with url, code, fp and name', () => {
    const phone = new URL(pairLink({ ...base, scope: 'phone' }));
    assert.equal(`${phone.protocol}//${phone.host}`, PAIR_SCHEME.phone);
    const full = new URL(pairLink({ ...base, scope: 'full' }));
    assert.equal(`${full.protocol}//${full.host}`, PAIR_SCHEME.full);
    assert.equal(PAIR_SCHEME.full, 'shephrd://pair');
    for (const u of [phone, full]) {
      assert.equal(u.searchParams.get('url'), base.url);
      assert.equal(u.searchParams.get('code'), base.code);
      assert.equal(u.searchParams.get('fp'), base.fingerprint);
      assert.equal(u.searchParams.get('name'), 'my box');
    }
    assert.ok(pairLink({ ...base, scope: 'phone' }).startsWith('shephrd-mobile://pair?url=https%3A%2F%2F'), 'URL-encoded');
  });

  it('leaves fp out without TLS', () => {
    const u = new URL(pairLink({ ...base, fingerprint: null, scope: 'phone' }));
    assert.equal(u.searchParams.has('fp'), false);
  });

  it('withName replaces only the name', () => {
    const link = pairLink({ ...base, scope: 'full' });
    const renamed = new URL(withName(link, 'Hetzner & co'));
    assert.equal(renamed.searchParams.get('name'), 'Hetzner & co');
    assert.equal(renamed.searchParams.getAll('name').length, 1);
    assert.equal(renamed.searchParams.get('code'), base.code);
    assert.ok(withName(link, 'x').startsWith('shephrd://pair?'));
    // Spaces as %20 (Swift's URLComponents keeps a `+` as a plus), a real plus as %2B.
    assert.ok(withName(link, 'my box+1').endsWith('&name=my%20box%2B1'));
    assert.ok(pairLink({ ...base, scope: 'phone' }).endsWith('&name=my%20box'));
  });
});

describe('build version', () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'ignore' });

  it('computeVersion adds build metadata and keeps major.minor.patch', () => {
    assert.equal(computeVersion('0.1.0', { count: 1312, sha: 'abc1234' }), '0.1.0+1312.abc1234');
    assert.equal(computeVersion('0.1.0+9.dead', { count: 10, sha: 'abc1234' }), '0.1.0+10.abc1234');
    assert.equal(computeVersion('0.1.0', null), '0.1.0');
    assert.equal(computeVersion('0.1.0', { count: 0, sha: 'abc1234' }), '0.1.0');
    assert.equal(buildNumber('0.1.0+1312.abc1234'), 1312);
    assert.equal(buildNumber('0.1.0'), null);
  });

  it('rises with every commit and is stable for one commit', () => {
    const repo = fs.mkdtempSync(path.join(tmp, 'repo-'));
    fs.writeFileSync(path.join(repo, 'package.json'), '{"version":"0.1.0"}');
    git(repo, 'init', '-q');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'one');
    const first = checkoutVersion(repo);
    assert.match(first, /^0\.1\.0\+1\.[0-9a-f]{7}$/);
    assert.equal(checkoutVersion(repo), first);
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'two');
    const second = checkoutVersion(repo);
    assert.equal(buildNumber(second), 2);
    assert.ok(buildNumber(second)! > buildNumber(first)!);
    assert.equal(checkoutVersion(repo), second);
  });

  it('keeps the package version without git', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'tarball-'));
    fs.writeFileSync(path.join(dir, 'package.json'), '{"version":"0.1.0"}');
    assert.equal(checkoutVersion(dir), '0.1.0');
  });

  it('does not touch the compat check', () => {
    const mk = (version: string, dir: string) =>
      new ServerIdentity({ dataDir: path.join(tmp, dir), version, herdrVersion: async () => null, hostWarning: () => null }).current();
    assert.deepEqual(mk('0.1.0+1312.abc1234', 'v1').api, API_COMPAT);
    assert.deepEqual(mk('0.1.0', 'v2').api, API_COMPAT);
  });
});
