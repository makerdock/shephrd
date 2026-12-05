import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { hostFingerprint, hostWarning, otherServers, registerServer, trustedDir } from './host-servers.ts';
import { ServerIdentity } from './server-info.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-host-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const entry = (id: string, pid: number, dataDir = `/home/${id}/.shephrd`) => ({ id, pid, port: 4848, dataDir, startedAt: 1 });

describe('two servers on one host', () => {
  it('finds a live other server, ignores itself, and sweeps a dead one', () => {
    const dir = path.join(tmp, 'reg');
    registerServer(entry('self', 1), dir);
    registerServer(entry('other', 2, '/root/.shephrd'), dir);
    registerServer(entry('dead', 3), dir);
    const found = otherServers('self', dir, (pid) => pid !== 3);
    assert.deepEqual(found.map((e) => e.id), ['other']);
    assert.equal(fs.existsSync(path.join(dir, 'dead.json')), false);
    assert.deepEqual(otherServers('self', path.join(tmp, 'missing')), []);
  });

  it('words the warning, and says nothing for a lone server', () => {
    assert.equal(hostWarning([]), null);
    assert.equal(
      hostWarning([entry('o', 2, '/root/.shephrd')]),
      'Another Shephrd server runs on this host (data dir /root/.shephrd, port 4848): check you are pairing the one you mean.',
    );
  });

  it('reaches GET /api/server (ServerInfo.hostWarning) from the registry', async () => {
    const dir = path.join(tmp, 'reg2');
    registerServer(entry('other', process.pid, '/srv/other'), dir);
    const id = new ServerIdentity({ dataDir: path.join(tmp, 'd'), herdrVersion: async () => null, hostWarning: (self) => hostWarning(otherServers(self, dir)) });
    const info = await id.info();
    assert.match(info.hostWarning ?? '', /Another Shephrd server runs on this host \(data dir \/srv\/other/);
    const alone = new ServerIdentity({ dataDir: path.join(tmp, 'd2'), herdrVersion: async () => null, hostWarning: () => null });
    assert.equal((await alone.info()).hostWarning, undefined);
  });

  it('hostId is stable per machine id and differs across hosts', () => {
    assert.equal(hostFingerprint('a', () => 'abc\n'), hostFingerprint('b', () => 'abc'));
    assert.notEqual(hostFingerprint('a', () => 'abc'), hostFingerprint('a', () => 'xyz'));
    assert.equal(hostFingerprint('a', () => null), hostFingerprint('a', () => ''));
  });

  it('never follows a symlink planted at its entry name', () => {
    const dir = path.join(tmp, 'reg-link');
    fs.mkdirSync(dir, { mode: 0o1777 });
    fs.chmodSync(dir, 0o1777);
    const victim = path.join(tmp, 'victim.txt');
    fs.writeFileSync(victim, 'precious\n');
    fs.symlinkSync(victim, path.join(dir, 'self.json'));
    registerServer(entry('self', 1), dir);
    assert.equal(fs.readFileSync(victim, 'utf8'), 'precious\n');
  });

  it('skips a registry that is a symlink, not sticky, or owned by another user', () => {
    const real = path.join(tmp, 'reg-real');
    fs.mkdirSync(real, { mode: 0o1777 });
    fs.chmodSync(real, 0o1777);
    const link = path.join(tmp, 'reg-symlink');
    fs.symlinkSync(real, link);
    assert.equal(trustedDir(link), null);
    const plain = path.join(tmp, 'reg-plain');
    fs.mkdirSync(plain, { mode: 0o777 });
    fs.chmodSync(plain, 0o777);
    assert.equal(trustedDir(plain), null);
    const mine = typeof process.getuid === 'function' ? process.getuid() : 0;
    assert.equal(trustedDir(real, mine), real);
    if (mine !== 0) assert.equal(trustedDir(real, mine + 1), null, 'owned by someone who is neither root nor us');
    registerServer(entry('self', 1), link);
    assert.equal(fs.existsSync(path.join(real, 'self.json')), false);
  });

  it('ignores symlinked or oversized entries and cleans the text it shows', () => {
    const dir = path.join(tmp, 'reg-hostile');
    fs.mkdirSync(dir, { mode: 0o1777 });
    fs.chmodSync(dir, 0o1777);
    fs.writeFileSync(path.join(dir, 'big.json'), JSON.stringify({ ...entry('big', process.pid), pad: 'x'.repeat(5000) }));
    fs.writeFileSync(path.join(tmp, 'outside.json'), JSON.stringify(entry('outside', process.pid)));
    fs.symlinkSync(path.join(tmp, 'outside.json'), path.join(dir, 'outside.json'));
    fs.writeFileSync(path.join(dir, 'noisy.json'), JSON.stringify(entry('noisy', process.pid, '/srv/a\nFAKE LINE' + 'y'.repeat(400))));
    const found = otherServers('self', dir);
    assert.deepEqual(found.map((e) => e.id), ['noisy']);
    assert.ok(!found[0]!.dataDir.includes('\n'));
    assert.ok(found[0]!.dataDir.length <= 200);
  });
});
