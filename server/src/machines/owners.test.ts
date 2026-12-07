import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { SystemLoad } from '@shephrd/shared';
import { FakeProvider } from '../cloud/provider.ts';
import { NOMAC_SHIM } from '../cloud/nomac.ts';
import { assembleMachines, type MachineDeps } from './assemble.ts';
import { macInfo, readLeases, recordMacLease, type LiveMac } from './nomac-macs.ts';

const NOW = 1_800_000_000_000;

function deps(over: Partial<MachineDeps> = {}): MachineDeps {
  const provider = new FakeProvider();
  const meta = { shephrd: '1', shephrd_workspace: 'wA' };
  provider.boxes.set('b1', { id: 'b1', name: 'sess', state: 'running', meta, createdAt: NOW - 3_600_000 });
  provider.boxes.set('b2', { id: 'b2', name: 'work', state: 'running', meta: { ...meta, shephrd_role: 'worker' }, createdAt: NOW - 3_600_000 });
  provider.boxes.set('b3', { id: 'b3', name: 'old', state: 'paused', meta });
  return {
    server: () => ({ id: 'srv', name: 'studio' }),
    herdrConnected: () => true,
    load: () => ({ level: 'ok', cpu: { perCore: 0.1, cores: 4 }, memory: 'normal', disk: { freeBytes: 1, totalBytes: 2 }, manualPause: false }) as unknown as SystemLoad,
    sessions: () => [{ id: 'wA:t2', box: 'b1', title: 'Chat bubbles show image thumbnails, not paths', workspaceName: 'shephrd', branch: 'feat/x', panes: ['wA:p1'] }],
    workerBoxes: () => ['b2'],
    workerParents: () => [{ boxId: 'b2', paneId: 'wA:p9', parentPaneId: 'wA:p1' }],
    workspaceName: (id) => (id === 'wA' ? 'shephrd' : null),
    devices: () => [],
    cloud: { provider, enabled: () => true, capUsd: () => 5 },
    nomac: async (a) => (a[0] === 'whoami' ? { code: 0, stdout: 'Mac credit:  $8.00 (x)', stderr: '' } : { code: 0, stdout: '{"session":null}', stderr: '' }),
    now: () => NOW,
    ...over,
  };
}

describe('machines: owner labels', () => {
  it('names the Session behind a Session box, a Worker box (its parent) and leaves an orphan unowned', async () => {
    const { machines } = await assembleMachines(deps());
    const b = (id: string) => machines.find((m) => m.id === `box:${id}`)!;
    assert.deepEqual(b('b1').owner, { sessionId: 'wA:t2', workspaceName: 'shephrd', sessionTitle: 'Chat bubbles show image thumbnails, not paths', branch: 'feat/x', role: 'session', sessionTodayUsd: 0.1 });
    assert.equal(b('b2').owner?.role, 'worker');
    assert.equal(b('b2').owner?.sessionId, 'wA:t2');
    assert.equal(b('b3').owner, undefined);
    assert.equal(b('b3').box?.orphan, true);
    assert.equal(b('b3').box?.workspaceName, 'shephrd');
    // The Session's day cost is its own box plus its Worker's.
    assert.equal(b('b2').owner?.sessionTodayUsd, b('b1').owner?.sessionTodayUsd);
  });

  it('lists each live Mac with its recorded Session, and unknown when nobody recorded it', async () => {
    const macs: LiveMac[] = [
      { id: 'ses_a', state: 'ready', created_at: '2026-12-06T10:00:00Z', cost: { accrued_microunits: 450_000 }, activity: { hard_deadline_at: '2026-12-06T10:15:00Z' } },
      { id: 'ses_b', state: 'ready', purpose: 'run' },
    ];
    const { machines, notes } = await assembleMachines(deps({ nomacMacs: async () => macs, nomacStarters: () => ({ ses_a: { paneId: 'wA:p9', boxId: 'b2', at: NOW } }) }));
    assert.deepEqual(notes, []);
    const a = machines.find((m) => m.id === 'nomac:ses_a')!;
    assert.equal(a.owner?.role, 'worker');
    assert.equal(a.owner?.sessionTitle, 'Chat bubbles show image thumbnails, not paths');
    assert.equal(a.nomac?.mac?.attribution, 'recorded');
    assert.equal(a.nomac?.mac?.costUsd, 0.45);
    assert.equal(a.nomac?.mac?.stopsAt, Date.parse('2026-12-06T10:15:00Z'));
    const b = machines.find((m) => m.id === 'nomac:ses_b')!;
    assert.equal(b.owner, undefined);
    assert.equal(b.nomac?.mac?.attribution, 'unknown');
    assert.equal(b.nomac?.mac?.job, true);
  });

  it('a starter whose Session is gone reads unknown, and a failing list is a note, not an error', async () => {
    const m = await assembleMachines(deps({ nomacMacs: async () => [{ id: 'ses_a', state: 'ready' }], nomacStarters: () => ({ ses_a: { paneId: 'wZ:p1', boxId: 'bx', at: NOW } }) }));
    assert.equal(m.machines.find((x) => x.id === 'nomac:ses_a')!.nomac?.mac?.attribution, 'unknown');
    const bad = await assembleMachines(deps({ nomacMacs: async () => { throw new Error('HTTP 500'); } }));
    assert.ok(bad.notes.some((n) => n.startsWith('NoMac Macs:')));
  });

  it('names the Sessions holding a lease on a Mac, and drops released or old ones', async () => {
    const leases = { ses_a: { 'fix-a': { paneId: 'wA:p1', boxId: 'b1', at: NOW - 60_000 }, 'fix-old': { paneId: 'wA:p1', boxId: 'b1', at: NOW - 2 * 3600_000 }, 'fix-gone': { paneId: 'wZ:p1', boxId: 'bx', at: NOW } } };
    const { machines } = await assembleMachines(deps({ nomacMacs: async () => [{ id: 'ses_a', state: 'ready' }, { id: 'ses_b', state: 'ready' }], nomacLeases: () => leases }));
    assert.match(machines.find((m) => m.id === 'nomac:ses_a')!.detail, /leased by Chat bubbles show image thumbnails, not paths, fix-gone$/);
    assert.doesNotMatch(machines.find((m) => m.id === 'nomac:ses_b')!.detail, /leased/);
  });

  it('the lease ledger: acquire adds a holder, release removes it, a Mac with none is forgotten', () => {
    recordMacLease('ses_x', 'fix-a', 'acquire', 'wA:p1', 'b1', NOW);
    recordMacLease('ses_x', 'fix-b', 'acquire', 'wA:p2', 'b2', NOW);
    assert.deepEqual(Object.keys(readLeases().ses_x ?? {}).sort(), ['fix-a', 'fix-b']);
    recordMacLease('ses_x', 'fix-a', 'release', 'wA:p1', 'b1', NOW);
    assert.deepEqual(Object.keys(readLeases().ses_x ?? {}), ['fix-b']);
    recordMacLease('ses_x', 'fix-b', 'release', 'wA:p2', 'b2', NOW);
    assert.equal(readLeases().ses_x, undefined);
  });

  it('macInfo tolerates missing fields', () => {
    assert.deepEqual(macInfo({ id: 's', state: 'queued' }, false), { id: 's', state: 'queued', job: false, attribution: 'unknown' });
  });
});

describe('nomac shim', () => {
  it('runs the real CLI unchanged and appends one nomac_started call after a start', () => {
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'shim-'));
    const home = path.join(dir, 'home');
    fs.mkdirSync(path.join(home, '.shephrd'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'a'));
    fs.mkdirSync(path.join(dir, 'b'));
    fs.writeFileSync(path.join(dir, 'a', 'nomac'), NOMAC_SHIM, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'b', 'nomac'), '#!/bin/bash\nif [ "$1" = status ]; then echo \'{"session":{"id":"ses_x1"}}\'; else echo "real $*"; exit 3; fi\n', { mode: 0o755 });
    const run = (...args: string[]) => {
      try {
        return { out: execFileSync(path.join(dir, 'a', 'nomac'), args, { env: { PATH: `${dir}/a:${dir}/b:${process.env.PATH}`, HOME: home }, encoding: 'utf8' }), code: 0 };
      } catch (e) {
        return { out: String((e as { stdout?: string }).stdout), code: (e as { status: number }).status };
      }
    };
    // `start` passes through; the stub's start fails here, so nothing is recorded.
    assert.deepEqual(run('start'), { out: 'real start\n', code: 3 });
    assert.equal(fs.existsSync(path.join(home, '.shephrd', 'outbox.jsonl')), false);
    // A succeeding start records the call.
    fs.writeFileSync(path.join(dir, 'b', 'nomac'), '#!/bin/bash\nif [ "$1" = status ]; then echo \'{"session":{"id":"ses_x1"}}\'; else echo "real $*"; fi\n', { mode: 0o755 });
    assert.equal(run('start', '--json').out, 'real start --json\n');
    const lines = fs.readFileSync(path.join(home, '.shephrd', 'outbox.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 1);
    assert.deepEqual([lines[0].kind, lines[0].tool, lines[0].args, lines[0].v], ['call', 'nomac_started', { mac: 'ses_x1' }, 1]);
    run('whoami');
    assert.equal(fs.readFileSync(path.join(home, '.shephrd', 'outbox.jsonl'), 'utf8').trim().split('\n').length, 1);
    fs.rmSync(dir, { recursive: true });
  });
});
