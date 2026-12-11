import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NEEDS, type Machine } from '@shephrd/shared';
import { capsOf, needsNote, parseNeeds, type CapsContext } from './caps.ts';

const ctx: CapsContext = {
  server: { os: 'macos', arch: 'arm64', slots: { limit: 3, used: 2 }, clis: { gh: 'logged-in' }, xcode: true, simulator: true },
  boxUsdPerHour: 0.05,
  dailyBudgetLeftUsd: 3.5,
  deviceReports: { mac1: { xcode: true, simulator: true, arch: 'arm64' } },
  now: 1000,
};
const row = (over: Partial<Machine>): Machine => ({ id: 'x', kind: 'server', name: 'x', status: 'ok', detail: '', sessions: [], actions: [], ...over });

describe('capsOf', () => {
  it('server: own hardware, its slots, load level and host logins', () => {
    const out = capsOf(row({ status: 'busy', server: { herdrConnected: true, load: { level: 'busy', perCore: 1, cores: 4, manualPause: false }, disk: { freeBytes: 120 * 1_073_741_824, totalBytes: 1 }, memory: null } }), ctx)!;
    assert.equal(out.caps.trust, 'own');
    assert.equal(out.caps.agentHost, true);
    assert.deepEqual(out.caps.clis, { gh: 'logged-in', railway: 'absent', vercel: 'absent' });
    assert.equal(out.caps.diskFreeGb, 120);
    assert.deepEqual([out.capacity.slots, out.capacity.used, out.capacity.load], [3, 2, 'busy']);
    assert.equal(out.health.protocol, 'local');
  });

  it('box: Linux, ephemeral, provider-run, priced from the spend module', () => {
    const out = capsOf(row({ kind: 'box', id: 'box:b1' }), ctx)!;
    assert.deepEqual([out.caps.os, out.caps.trust, out.caps.agentHost, out.caps.xcode], ['linux', 'ephemeral', true, false]);
    assert.ok(out.caps.tags.includes('claude-only') && out.caps.tags.includes('github-origin'));
    assert.deepEqual([out.capacity.usdPerHour, out.capacity.dailyBudgetLeftUsd], [0.05, 3.5]);
    assert.equal(out.health.protocol, 'instabox');
  });

  it('nomac: macOS with Xcode and Simulator, a build target and never an agent host', () => {
    const out = capsOf(row({ kind: 'nomac', id: 'nomac', nomac: { running: false, capUsd: 3, spentTodayUsd: 1 } }), ctx)!;
    assert.deepEqual([out.caps.os, out.caps.xcode, out.caps.simulator, out.caps.nomacAccess, out.caps.trust], ['macos', true, true, true, 'provider']);
    assert.equal(out.caps.agentHost, false);
    assert.equal(out.capacity.dailyBudgetLeftUsd, 2);
  });

  it('LAN Mac: own hardware, Xcode and Simulator from what it reports; a phone reports none', () => {
    const mac = capsOf(row({ kind: 'device', id: 'device:mac1', device: { scope: 'full', lastSeenAt: 500, expiresAt: 9e9 } }), ctx)!;
    assert.deepEqual([mac.caps.os, mac.caps.trust, mac.caps.xcode, mac.caps.simulator, mac.health.lastSeen], ['macos', 'own', true, true, 500]);
    const phone = capsOf(row({ kind: 'device', id: 'device:p', device: { scope: 'phone', lastSeenAt: null, expiresAt: 9e9 } }), ctx)!;
    assert.deepEqual([phone.caps.os, phone.caps.xcode, phone.caps.agentHost], ['ios', false, false]);
  });

  it('ssh has no caps', () => assert.equal(capsOf(row({ kind: 'ssh' }), ctx), null));
});

describe('needs', () => {
  it('accepts every listed value and drops duplicates', () => {
    assert.equal(NEEDS.length, 10);
    assert.deepEqual(parseNeeds([...NEEDS, 'xcode']), { ok: true, needs: [...NEEDS] });
    assert.deepEqual(parseNeeds(undefined), { ok: true, needs: [] });
  });
  it('rejects unknown values and non-lists, naming the valid ones', () => {
    const r = parseNeeds(['xcode', 'tpu']);
    assert.equal(r.ok, false);
    assert.match((r as { error: string }).error, /"tpu".*valid: xcode/);
    assert.equal(parseNeeds('xcode').ok, false);
  });
  it('the audit note records them and is empty without any', () => {
    assert.match(needsNote(['xcode', 'gh']), /needs: xcode, gh; recorded, not used to place/);
    assert.equal(needsNote([]), '');
  });
});
