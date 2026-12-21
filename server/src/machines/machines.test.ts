import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { LanDevice, SystemLoad } from '@shephrd/shared';
import { CliMissingError } from '../cloud/instabox.ts';
import { FakeProvider } from '../cloud/provider.ts';
import { assembleMachines, relative, type MachineDeps } from './assemble.ts';
import { nomacMachine, parseCredit, parseStatus, type NomacRunner } from '../cloud/nomac.ts';

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;

const LOAD = {
  level: 'busy',
  reasons: [],
  at: NOW,
  since: NOW,
  cpu: { load1: 8, load5: 6, cores: 10, perCore: 0.8 },
  memory: 'normal',
  thermal: { state: null, source: null, speedLimit: null },
  disk: { path: '/', freeBytes: 120 * 1_073_741_824, totalBytes: 500 * 1_073_741_824 },
  panes: [],
  simulators: { booted: 0, lockHeld: false, lockOwner: null },
  orphans: [],
  paused: [],
  manualPause: false,
  queue: [],
  warnings: [],
  thresholds: {},
} as unknown as SystemLoad;

const device = (id: string, over: Partial<LanDevice> = {}): LanDevice => ({
  id,
  name: `Phone ${id}`,
  createdAt: NOW - 5 * DAY,
  lastSeenAt: NOW - 120_000,
  expiresAt: NOW + 12 * DAY,
  revokedAt: null,
  scope: 'phone',
  ...over,
});

/** `nomac` answering as a signed-in account with no Mac running; the key id line must never reach the output. */
const nomacOk: NomacRunner = async (args) =>
  args[0] === 'whoami'
    ? { code: 0, stdout: 'org:         Personal (org_x)\nMac credit:  $8.23 (9h 08m of Mac time)\nauth:        api_key (key_SECRETID)\n', stderr: '' }
    : { code: 0, stdout: '{"session":null,"running_elsewhere":null}', stderr: '' };

const missing = () => Object.assign(new Error('spawn nomac ENOENT'), { code: 'ENOENT' });

function setup(over: Partial<MachineDeps> = {}) {
  const provider = new FakeProvider();
  provider.spent = 1.25;
  provider.boxes.set('b1', { id: 'b1', name: 'shephrd-share-links', state: 'running', meta: { shephrd: '1', shephrd_session: 'r1' } });
  provider.boxes.set('b2', { id: 'b2', name: 'shephrd-old', state: 'paused', meta: { shephrd: '1', shephrd_session: 'r0' } });
  provider.boxes.set('b3', { id: 'b3', name: 'shephrd-w1', state: 'running', meta: { shephrd: '1', shephrd_session: 'w1', shephrd_role: 'worker' } });
  provider.boxes.set('b4', { id: 'b4', name: 'not-ours', state: 'running', meta: {} });
  provider.boxes.set('b5', { id: 'b5', name: 'gone', state: 'gone', meta: { shephrd: '1' } });
  const deps: MachineDeps = {
    server: () => ({ id: 'srv-1', name: 'studio' }),
    herdrConnected: () => true,
    load: () => LOAD,
    sessions: () => [
      { id: 'wA:t1', box: null },
      { id: 'wA:t2', box: 'b1' },
      { id: 'wA:t3', box: null },
    ],
    workerBoxes: () => ['b3'],
    devices: () => [device('aa'), device('bb', { revokedAt: NOW - DAY }), device('cc', { expiresAt: NOW - 2 * DAY, scope: 'full', name: 'Laptop' })],
    cloud: { provider, enabled: () => true, capUsd: () => 5 },
    nomac: nomacOk,
    now: () => NOW,
    ...over,
  };
  return { deps, provider };
}

describe('machines: assembly', () => {
  it('a phone whose server address changed reads needs-repair with the reason', async () => {
    const { deps } = setup({ devices: () => [device('aa', { needsRepairAt: NOW - 5 })] });
    const m = (await assembleMachines(deps)).machines.find((x) => x.id === 'device:aa')!;
    assert.equal(m.status, 'needs-repair');
    assert.match(m.detail, /address changed: re-pair/);
  });

  it('says once that box activity leases have no credential, and nothing when they do', async () => {
    const { deps } = setup();
    const missing = await assembleMachines({ ...deps, leaseCredential: () => false });
    assert.equal(missing.notes.filter((n) => n.includes('activity leases')).length, 1);
    assert.deepEqual((await assembleMachines({ ...deps, leaseCredential: () => true })).notes, []);
  });

  it('returns caps, capacity and health for the server, boxes and NoMac', async () => {
    const { deps } = setup({ capsFacts: () => ({ server: { os: 'linux', arch: 'x64', slots: { limit: 3, used: 1 } } }) });
    const ms = (await assembleMachines(deps)).machines;
    const by = (id: string) => ms.find((m) => m.id === id)!;
    assert.deepEqual([by('srv-1').caps?.os, by('srv-1').capacity?.slots, by('srv-1').capacity?.load], ['linux', 3, 'busy']);
    assert.deepEqual([by('box:b1').caps?.trust, by('box:b1').capacity?.dailyBudgetLeftUsd], ['ephemeral', 3.75]);
    assert.equal(by('nomac').caps?.agentHost, false);
    assert.ok(ms.every((m) => m.caps && m.capacity && m.health));
  });

  it('lists the server first, then devices, boxes and NoMac, with Sessions where they run', async () => {
    const { deps } = setup();
    const list = await assembleMachines(deps);
    assert.equal(list.serverId, 'srv-1');
    assert.equal(list.serverName, 'studio');
    assert.equal(list.generatedAt, NOW);
    assert.deepEqual(list.notes, []);
    assert.deepEqual(
      list.machines.map((m) => [m.id, m.kind, m.status]),
      [
        ['srv-1', 'server', 'busy'],
        ['device:aa', 'device', 'ok'],
        ['device:cc', 'device', 'needs-repair'],
        ['box:b1', 'box', 'ok'],
        ['box:b2', 'box', 'paused'],
        ['box:b3', 'box', 'ok'],
        ['nomac', 'nomac', 'ok'],
      ],
      'revoked devices, gone boxes and boxes without the shephrd label are left out',
    );
    const [server, phone, laptop, b1, , b3, nomac] = list.machines;
    assert.deepEqual(server!.sessions, ['wA:t1', 'wA:t3'], 'local Sessions run on the server');
    assert.equal(server!.detail, 'load 0.8×/core · 120 GB free');
    assert.deepEqual(server!.server, { herdrConnected: true, load: { level: 'busy', perCore: 0.8, cores: 10, manualPause: false }, disk: { freeBytes: LOAD.disk.freeBytes, totalBytes: LOAD.disk.totalBytes }, memory: 'normal' });
    assert.equal(phone!.detail, 'phone · seen 2 min ago');
    assert.deepEqual(phone!.actions, ['revoke']);
    assert.deepEqual(phone!.device, { scope: 'phone', lastSeenAt: NOW - 120_000, expiresAt: NOW + 12 * DAY, lapsed: false });
    assert.equal(laptop!.device!.lapsed, true, 'the server says lapsed, by its own clock');
    assert.equal(laptop!.detail, 'Mac · lapsed 2 days ago, unused: pair it again');
    assert.deepEqual(laptop!.actions, ['revoke'], 'a lapsed device can be removed');
    assert.deepEqual(b1!.sessions, ['wA:t2']);
    assert.deepEqual(b1!.box, { state: 'running', ownerSessionId: 'wA:t2', orphan: false, worker: false });
    assert.deepEqual(b3!.box, { state: 'running', ownerSessionId: null, orphan: false, worker: true });
    assert.deepEqual(b1!.actions, ['stop', 'delete']);
    assert.deepEqual(list.machines[4]!.actions, ['resume', 'delete']);
    assert.equal(nomac!.detail, 'No Mac running · $8.23 credit left');
    assert.deepEqual(nomac!.nomac, { running: false, creditUsd: 8.23 });
    assert.deepEqual(list.spend, { capUsd: 5, instaboxAccountTodayUsd: 1.25 });
    assert.ok(!JSON.stringify(list).includes('SECRETID'), 'nothing but the credit line of whoami is passed on');
    assert.ok(!list.machines.some((m) => m.kind === 'ssh'), 'ssh is reserved');
  });

  it('flags a box no live Session or Worker owns as an orphan', async () => {
    const { deps } = setup();
    const b2 = (await assembleMachines(deps)).machines.find((m) => m.id === 'box:b2')!;
    assert.deepEqual(b2.box, { state: 'paused', ownerSessionId: null, orphan: true, worker: false });
    assert.equal(b2.detail, 'paused · orphan: no Session owns it');
    assert.deepEqual(b2.sessions, []);
    // The Worker's pane closed: its box is an orphan too.
    const { deps: d2 } = setup({ workerBoxes: () => [] });
    assert.equal((await assembleMachines(d2)).machines.find((m) => m.id === 'box:b3')!.box!.orphan, true);
  });

  it("the server row says when herdr isn't connected or Pause all is on", async () => {
    let { deps } = setup({ herdrConnected: () => false });
    let server = (await assembleMachines(deps)).machines[0]!;
    assert.equal(server.status, 'unreachable');
    assert.match(server.detail, /^herdr isn't connected · /);
    ({ deps } = setup({ load: () => ({ ...LOAD, level: 'ok', manualPause: true }) }));
    server = (await assembleMachines(deps)).machines[0]!;
    assert.equal(server.status, 'paused');
    assert.match(server.detail, /Pause all is on$/);
  });
});

describe('machines: spend', () => {
  it("estimates each box and sums Shephrd's boxes next to the account total; the cap stays on the account", async () => {
    const { deps, provider } = setup();
    const start = Math.floor(NOW / DAY) * DAY;
    for (const id of ['b1', 'b3']) provider.boxes.get(id)!.createdAt = Math.max(start, NOW - 2 * 3_600_000);
    provider.boxes.get('b2')!.createdAt = NOW - DAY;
    const list = await assembleMachines(deps);
    const b1 = list.machines.find((m) => m.id === 'box:b1')!;
    assert.equal(b1.cost!.estimated, true);
    assert.equal(list.machines.find((m) => m.id === 'box:b2')!.cost!.spentUsd, 0, 'a paused box costs nothing');
    assert.equal(list.spend!.shephrdBoxesTodayUsd, Math.round(b1.cost!.spentUsd! * 2 * 100) / 100);
    assert.equal(list.spend!.instaboxAccountTodayUsd, 1.25);
    assert.equal(list.spend!.capUsd, 5);
  });
});

describe('machines: each source fails soft', () => {
  it('a failing provider, device table, load reading and Session list each leave a note, and the route still answers', async () => {
    const { deps, provider } = setup({
      load: () => {
        throw new Error('sysctl exploded');
      },
      devices: () => {
        throw new Error('database is locked');
      },
      sessions: () => {
        throw new Error('no fleet');
      },
    });
    provider.list = async () => {
      throw new Error('instabox: not signed in\nrun instabox login');
    };
    const list = await assembleMachines(deps);
    assert.deepEqual(list.machines.map((m) => m.id), ['srv-1', 'nomac']);
    assert.equal(list.machines[0]!.detail, 'load unread');
    assert.deepEqual(list.notes, ['Sessions: no fleet', 'Load: sysctl exploded', 'Paired devices: database is locked', 'Instabox: instabox: not signed in']);
    assert.deepEqual(list.spend, { capUsd: 5, instaboxAccountTodayUsd: 1.25 }, 'the cap still shows while Instabox is on');
  });

  it('a hanging source times out instead of holding the route', async () => {
    const { deps, provider } = setup({ timeoutMs: 30 });
    provider.list = () => new Promise(() => {});
    const t = Date.now();
    const list = await assembleMachines(deps);
    assert.ok(Date.now() - t < 2000);
    assert.deepEqual(list.notes, ['Instabox: timed out after 0 s']);
    assert.ok(!list.machines.some((m) => m.kind === 'box'));
  });

  it('Instabox off and its CLI missing: no boxes, no spend, no note', async () => {
    const { deps, provider } = setup();
    deps.cloud.enabled = () => false;
    provider.list = async () => {
      throw new CliMissingError();
    };
    const list = await assembleMachines(deps);
    assert.deepEqual(list.notes, []);
    assert.equal(list.spend, undefined);
    assert.ok(!list.machines.some((m) => m.kind === 'box'));
  });

  it('a failed spend read leaves the account total out, never a confident zero', async () => {
    const { deps, provider } = setup();
    provider.spentToday = async () => {
      throw new Error('usage failed');
    };
    const list = await assembleMachines(deps);
    assert.deepEqual(list.spend, { capUsd: 5 });
    assert.deepEqual(list.notes, ['Instabox spend: usage failed']);
  });

  it('without the Worker list, a Worker box is not called an orphan', async () => {
    const { deps } = setup({
      workerBoxes: () => {
        throw new Error('no snapshot');
      },
    });
    const list = await assembleMachines(deps);
    assert.equal(list.machines.find((m) => m.id === 'box:b3')!.box!.orphan, false);
    assert.deepEqual(list.notes, ['Cloud Workers: no snapshot']);
  });
});

describe('machines: NoMac', () => {
  it('no CLI: no row', async () => {
    assert.equal(
      await nomacMachine(async () => {
        throw missing();
      }),
      null,
    );
    const { deps } = setup({
      nomac: async () => {
        throw missing();
      },
    });
    const list = await assembleMachines(deps);
    assert.ok(!list.machines.some((m) => m.kind === 'nomac'));
    assert.deepEqual(list.notes, []);
  });

  it('signed out → needs-repair; a Mac running elsewhere → running; a broken status → unreachable', async () => {
    const out = await nomacMachine(async () => ({ code: 1, stdout: '', stderr: 'not logged in' }));
    assert.equal(out!.status, 'needs-repair');
    const elsewhere = await nomacMachine(async (a) => (a[0] === 'whoami' ? { code: 0, stdout: 'Mac credit:  $1.50 (x)', stderr: '' } : { code: 0, stdout: '{"session":null,"running_elsewhere":"ses_1"}', stderr: '' }));
    assert.deepEqual(elsewhere!.nomac, { running: true, creditUsd: 1.5, elsewhere: true });
    assert.deepEqual(elsewhere!.actions, [], 'a Mac another folder started is not ours to stop');
    assert.equal(elsewhere!.detail, 'A Mac is running (started from another folder) · $1.50 credit left');
    const broken = await nomacMachine(async (a) => (a[0] === 'whoami' ? { code: 0, stdout: '', stderr: '' } : { code: 0, stdout: 'not json', stderr: '' }));
    assert.equal(broken!.status, 'unreachable');
    assert.deepEqual(broken!.nomac, { running: false });
  });

  it('parses the credit line and the status JSON', () => {
    assert.equal(parseCredit('org: x\nMac credit:  $8.23 (9h)\n'), 8.23);
    assert.equal(parseCredit('nothing'), null);
    assert.deepEqual(parseStatus('{"session":{"id":"ses_1"},"running_elsewhere":null}'), { running: true, elsewhere: false });
    assert.deepEqual(parseStatus('{"session":null,"running_elsewhere":null}'), { running: false, elsewhere: false });
    assert.equal(parseStatus('nope'), null);
  });
});

describe('machines: relative', () => {
  it('reads like a person would say it', () => {
    assert.equal(relative(NOW - 10_000, NOW), 'just now');
    assert.equal(relative(NOW - 5 * 60_000, NOW), '5 min ago');
    assert.equal(relative(NOW + 3 * 3_600_000, NOW), 'in 3 h');
    assert.equal(relative(NOW - DAY, NOW), '1 day ago');
  });
});
