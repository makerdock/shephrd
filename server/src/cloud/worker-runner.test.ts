import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Orchestrator, SessionOutcome } from '@shephrd/shared';
import { executionLabel, executionOf } from './execution.ts';
import { parseNomacStatus } from './nomac.ts';
import { appleWork, chooseWorkerRunner, isAppleWork, macVerdict } from './worker-runner.ts';

const facts = { enabled: true, repo: 'a/b', harness: 'claude' as const, apple: false, nomacInBoxes: false };

test('Workers default to a box; the caller, Instabox, the repo, the harness and Swift work can change that', () => {
  assert.deepEqual(chooseWorkerRunner(facts), { runner: 'cloud', note: null, chosenBy: 'global-default' });
  assert.equal(chooseWorkerRunner({ ...facts, runner: 'local', localReason: 'user-asked' }).runner, 'local');
  assert.equal(chooseWorkerRunner({ ...facts, runner: 'local', localReason: 'user-asked' }).chosenBy, 'workspace-agent');
  assert.equal(chooseWorkerRunner({ ...facts, enabled: false }).chosenBy, 'server-fallback');
  assert.equal(chooseWorkerRunner({ ...facts, enabled: false, runner: 'cloud' }).runner, 'cloud');
  assert.equal(chooseWorkerRunner({ ...facts, enabled: false }).runner, 'local');
  assert.equal(chooseWorkerRunner({ ...facts, apple: true }).runner, 'local');
  assert.equal(chooseWorkerRunner({ ...facts, apple: true, nomacInBoxes: true }).runner, 'cloud');
});

test('Apple work is a build, test or simulator run, or a Swift edit; not a path, a word or reading Swift', () => {
  for (const t of ['edit mac/Sources/Shephrd/App.swift', 'run xcodebuild', 'Simulator screenshot', 'edit mac/Sources/Shephrd/App.swift and run swift build', 'xcodebuild test', 'swift test --filter FooTests', 'build the Mac app and take a Simulator screenshot', 'update the Swift Codable mirrors']) assert.ok(isAppleWork('t', t), t);
  // `under mobile/` was Apple work by path alone: a path mention is not a build.
  for (const t of ['fix the server route', 'update docs/API.md', 'the macro and a mobile-first layout', 'under `mobile/`', 'the app sources under mac/ and mobile/', 'read the Swift sources', "compare with the Mac app's views", 'review mobile/ShephrdMobile/ContentView.swift', 'Package.swift lists the targets', 'do not build, just read mac/', 'Do not run `xcodebuild`']) assert.ok(!isAppleWork('t', t), t);
  assert.ok(isAppleWork('Build the Swift view', ''), 'the title counts too');
  assert.ok(!isAppleWork('Swift view', ''), 'a title that only names Swift does not');
});

test('a plan or answer Session never needs NoMac; an explicit needsMac wins', () => {
  assert.equal(isAppleWork('t', 'run swift build', 'plan'), false);
  assert.equal(isAppleWork('t', 'run swift build', 'answer'), false);
  assert.equal(isAppleWork('t', 'run swift build', 'pr'), true);
  assert.equal(isAppleWork('t', 'run swift build', 'ops'), true);
  assert.deepEqual(macVerdict(true, 't', 'update docs/API.md'), { apple: true, evidence: 'needsMac: true', rule: 'asked' });
  assert.equal(macVerdict(false, 't', 'run swift build').apple, false);
  assert.equal(macVerdict(undefined, 't', 'run swift build').apple, true);
});

test('the verdict quotes the words that made it Apple work', () => {
  assert.deepEqual(appleWork('t', 'Please run swift build in mac/.'), { apple: true, evidence: 'swift build', rule: 'command' });
  assert.deepEqual(appleWork('t', 'Then a Simulator screenshot of it'), { apple: true, evidence: 'Simulator screenshot', rule: 'intent' });
  assert.deepEqual(appleWork('t', 'edit `mac/Sources/Shephrd/App.swift`'), { apple: true, evidence: 'edit mac/Sources/Shephrd/App.swift', rule: 'edit' });
  assert.deepEqual(appleWork('t', 'read mac/'), { apple: false, evidence: null, rule: null });
  assert.match(chooseWorkerRunner({ ...facts, apple: true, appleEvidence: 'xcodebuild' }).note!, /\("xcodebuild"\)|it says "xcodebuild"/);
});

// Excerpts of real Session briefs (~/.shephrd/session-prompts), as the request and prompt a Session is judged by.
const REAL_BRIEFS: { brief: string; apple: boolean; outcome?: SessionOutcome; why: string }[] = [
  { apple: false, why: 'server bug, builds Swift only if it touches mac/', brief: 'Acceptance: - Root cause identified and explained in the PR. - A test reproducing the flap that passes with the fix. - `npm run lint` passes; `swift build` in mac/ if mac is touched. - PR against main with test/log evidence (no screenshots needed).' },
  { apple: false, why: 'iPhone push bug fixed on the server', brief: 'Bug from the user: "Notifications are not working on the iPhone. Maybe it\'s related because I\'m using the TestFlight version now." Never print key material. Keep it light, since the box is shared: no full test suites locally, and build Swift on NoMac (docs/nomac.md) if you change the app.' },
  { apple: false, why: 'chat order fixed server-side; says Swift cannot be built', brief: 'In the Workspace agent chat (shephrd-dev Workspace, iPhone app talking to the dev server on :4858), the messages are out of order. Read `docs/overview/STRUCTURE_SERVER.md`, `STRUCTURE_MOBILE.md`, `STRUCTURE_MAC.md` and `STRUCTURE_SHARED.md` first. Never loosen guard.ts. This box is Linux, so Swift can\'t be built; prove the order with the server\'s event and state output before and after the fix.' },
  { apple: false, why: 'streaming investigation that cites both apps', brief: 'Bug the user reported: "I think we don\'t have text streaming enabled, at least with the mobile app." Replies in the iPhone app (`mobile/`) seem to show up all at once. 1. Work out how the Mac app (`mac/`) streams text: the Workspace agent chat, Session/Project pages and idea chats. 2. Check what the iPhone app does for the same screen.' },
  { apple: false, why: 'upload bug: try the phone and Mac client paths', brief: 'Bug from the user: "I cannot send you images here, we should fix that as well." "Here" is most likely the iPhone app (`mobile/`), and possibly the Mac app in the new client-only mode (#252); check both. Do: 1. Reproduce against the live server: check the server logs around recent upload attempts.' },
  { apple: false, outcome: 'answer', why: 'research with no builds', brief: 'Research (no code changes): check the T3 chat UI repo to see how they do agent chat UI. Compare with Shephrd: for each idea, what Shephrd does today (mac/, mobile/, server/). This box is often busy, so keep it light: shallow clones, no builds, no installs.' },
  { apple: false, outcome: 'plan', why: 'the plan for this very fix quotes the commands it means', brief: 'Evidence: `APPLE_RE` in server/src/cloud/worker-runner.ts matches bare `mac/` or `mobile/` path mentions, `.swift`, `Package.swift`, `swift`, `swift build`, `xcodebuild`, `simulator`, `simctl`. Keep it true for real Apple work ("edit mac/Sources/Shephrd/App.swift and run swift build", "xcodebuild test", "Simulator screenshot").' },
  { apple: false, outcome: 'plan', why: 'a plan that names Swift files to edit', brief: '3. Remove the composer hint. mac/Sources/Shephrd/Views/Project/ProjectView.swift:46-48 passes `hint:`. The user wants that hint gone - drop it, keeping the placeholder.' },
  { apple: true, why: 'review a Swift PR by building it', brief: 'PR #276 was written in a cloud box with no Swift toolchain. 1. Check out the PR branch in your worktree. 2. One NoMac run per docs/nomac.md: `swift build` and `swift test` in mac/, plus `xcodegen generate && xcodebuild -scheme ShephrdMobile -sdk iphonesimulator build` in mobile/.' },
  { apple: true, why: 'feature that builds and tests its Swift', brief: 'Build a "Keys & secrets" section in Settings on the Mac (and a read-only view on the iPhone). Wire types go in packages/shared with Swift mirrors, routes in docs/API.md. Build and test the Swift on NoMac (docs/nomac.md) with a screenshot of the new section.' },
  { apple: true, why: 'a Swift view fix', brief: 'Todo row: fix the SwiftUI view in mac/Sources/Shephrd/Views/Project/TodosSection.swift so a queued todo stops saying "Unassigned".' },
];

test('real briefs: server work that mentions the apps is not Apple work; Swift builds, tests and edits are', () => {
  for (const b of REAL_BRIEFS) {
    const v = appleWork('t', b.brief, b.outcome ?? 'pr');
    assert.equal(v.apple, b.apple, `${b.why}: ${JSON.stringify(v)}`);
    assert.equal(v.evidence === null, !b.apple, b.why);
  }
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
