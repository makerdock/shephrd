import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { LanDevices } from './devices.ts';
import { noteEndpoint } from './endpoint.ts';
import { pairLink } from './link.ts';

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-endpoint-'));
const A = { url: 'https://192.168.1.5:4849', fingerprint: 'aa' };

describe('lan: a changed address or certificate marks phones for re-pair', () => {
  it('marks live phones once, and not on the first start or an unchanged one', () => {
    const d = dir();
    const devices = new LanDevices(new DatabaseSync(':memory:'));
    const phone = devices.issue('iPhone', 'phone').device;
    const mac = devices.issue('Mac', 'full').device;
    const gone = devices.issue('Old', 'phone').device;
    devices.revoke(gone.id);

    assert.equal(noteEndpoint(d, A, devices), 0, 'first start has nothing to compare');
    assert.equal(noteEndpoint(d, A, devices), 0, 'unchanged');
    assert.equal(devices.get(phone.id)!.needsRepairAt, undefined);

    assert.equal(noteEndpoint(d, { ...A, url: 'https://10.0.0.9:4849' }, devices), 1, 'new address');
    assert.ok(devices.get(phone.id)!.needsRepairAt);
    assert.equal(devices.get(mac.id)!.needsRepairAt, undefined, 'a full-scope Mac is not a phone');
    assert.equal(devices.get(gone.id)!.needsRepairAt, undefined);
    assert.equal(noteEndpoint(d, { ...A, url: 'https://10.0.0.9:4849' }, devices), 0, 'once');

    const fresh = devices.issue('New phone', 'phone').device;
    assert.equal(noteEndpoint(d, { url: 'https://10.0.0.9:4849', fingerprint: 'bb' }, devices), 1, 'new certificate');
    assert.ok(devices.get(fresh.id)!.needsRepairAt);
  });

  it('clears when the phone gets through again', () => {
    let t = 1_000;
    const devices = new LanDevices(new DatabaseSync(':memory:'), { now: () => t });
    const { device, token } = devices.issue('iPhone');
    assert.equal(devices.markNeedsRepair(), 1);
    t += 10;
    assert.equal(devices.markNeedsRepair(), 0, 'already marked');
    assert.ok(devices.verify(token));
    assert.equal(devices.get(device.id)!.needsRepairAt, undefined);
  });

  it('a phone link carries the server id and name so the phone updates its entry in place', () => {
    const link = pairLink({ scope: 'phone', url: A.url, code: 'ABCDE12345', fingerprint: 'aa', name: 'studio box', serverId: 'srv-1' });
    const u = new URL(link);
    assert.equal(u.protocol, 'shephrd-mobile:');
    assert.equal(u.searchParams.get('sid'), 'srv-1');
    assert.equal(u.searchParams.get('name'), 'studio box');
  });
});
