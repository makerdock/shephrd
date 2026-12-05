import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { hostFingerprint, hostWarning, otherServers, registerServer } from './host-servers.ts';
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
});
