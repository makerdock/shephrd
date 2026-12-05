import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Orchestrator } from '@shephrd/shared';
import { executionLabel, executionOf } from './execution.ts';
import { parseNomacStatus } from './nomac.ts';
import { chooseWorkerRunner, isAppleWork } from './worker-runner.ts';

const facts = { enabled: true, repo: 'a/b', harness: 'claude' as const, apple: false, nomacInBoxes: false };

test('Workers default to a box; the caller, Instabox, the repo, the harness and Swift work can change that', () => {
  assert.deepEqual(chooseWorkerRunner(facts), { runner: 'cloud', note: null, chosenBy: 'global-default' });
  assert.equal(chooseWorkerRunner({ ...facts, runner: 'local' }).runner, 'local');
  assert.equal(chooseWorkerRunner({ ...facts, runner: 'local' }).chosenBy, 'workspace-agent');
  assert.equal(chooseWorkerRunner({ ...facts, enabled: false }).chosenBy, 'server-fallback');
  assert.equal(chooseWorkerRunner({ ...facts, enabled: false, runner: 'cloud' }).runner, 'cloud');
  assert.equal(chooseWorkerRunner({ ...facts, enabled: false }).runner, 'local');
  assert.equal(chooseWorkerRunner({ ...facts, apple: true }).runner, 'local');
  assert.equal(chooseWorkerRunner({ ...facts, apple: true, nomacInBoxes: true }).runner, 'cloud');
});

test('Apple work is spotted by path, tool and extension', () => {
  for (const t of ['edit mac/Sources/Shephrd/App.swift', 'run xcodebuild', 'Simulator screenshot', 'under `mobile/`']) assert.ok(isAppleWork('t', t), t);
  for (const t of ['fix the server route', 'update docs/API.md', 'the macro and a mobile-first layout']) assert.ok(!isAppleWork('t', t), t);
});

test('execution: where the Session and its Workers run, with the first local reason', () => {
  const o = {
    session: { cloud: { box: 'box-1' } },
    spawned: [
      { role: 'task', runner: 'cloud', box: 'box-2' },
      { role: 'task', runner: 'cloud', box: 'box-3' },
      { role: 'task', runner: 'local', note: 'Instabox is off' },
      { role: 'planner', runner: 'local' },
    ],
  } as unknown as Orchestrator;
  const e = executionOf(o, { signedIn: true, active: true, machine: 'mac_1', inBoxes: false });
  assert.deepEqual({ runner: e.runner, box: e.box, workers: e.workers, localReason: e.localReason }, { runner: 'cloud', box: 'box-1', workers: { cloud: 2, local: 1, boxes: ['box-2', 'box-3'] }, localReason: 'Instabox is off' });
  assert.equal(executionLabel(e), '☁︎ Instabox · Workers ☁︎ ×2 · Workers local ×1 · NoMac');
  assert.equal(executionLabel(executionOf({ spawned: [] } as unknown as Orchestrator, null)), 'Local');
});

test('nomac status: a running Mac is active; stopped or none is not', () => {
  assert.deepEqual(parseNomacStatus('Mac mac_abc123  running  ~/drive/src/shephrd'), { active: true, machine: 'mac_abc123' });
  assert.equal(parseNomacStatus('No Mac in this folder').active, false);
  assert.equal(parseNomacStatus('mac_abc stopped').active, false);
  assert.equal(parseNomacStatus('').active, false);
  // Real CLI output (nomac 2026-12): Macs are `ses_…`, and another folder's Mac is not this folder's.
  assert.deepEqual(parseNomacStatus('ses_87e94479edc64906ae1d8fd64ee3c4cc: ready'), { active: true, machine: 'ses_87e94479edc64906ae1d8fd64ee3c4cc' });
  assert.equal(parseNomacStatus("No Mac in this folder, but your account's Mac ses_f86f780d is ready: run nomac in the project folder that started it").active, false);
});
