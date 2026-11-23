import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// store/db.ts and config.ts read SHEPHRD_DATA_DIR at import: point them at a fresh dir before importing anything.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-playbook-agent-test-'));
process.env.SHEPHRD_DATA_DIR = dataDir;

const store = await import('./store.ts');
const { agentReadPlaybook, agentUpdatePlaybook } = await import('./agent-tools.ts');
const { buildSystemPrompt, HARD_RULES_HEADING } = await import('../workspace-agent/agent.ts');

const pbDir = path.join(dataDir, 'playbook');

after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

/** Each test starts from a fresh, unseeded playbook directory. */
function fresh() {
  fs.rmSync(pbDir, { recursive: true, force: true });
}

/** The PlaybookError (status, message) a call throws. */
function throws(fn: () => unknown, status: number, match: RegExp) {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof store.PlaybookError, `expected PlaybookError, got ${String(err)}`);
    assert.equal(err.status, status);
    assert.match(err.message, match);
    return true;
  });
}

test('append-rule by the agent defaults to global and records history with the reason', () => {
  fresh();
  const out = agentUpdatePlaybook('w1', { op: 'append-rule', section: 'User rules', rule: 'Always run lint before a PR', reason: 'user: "from now on always lint"' });
  assert.equal(out.scope, 'global');
  assert.equal(out.op, 'append-rule');
  assert.equal(out.section, 'User rules');
  assert.equal(out.rule, 'Always run lint before a PR');
  assert.deepEqual(out.removed, []);
  assert.ok(out.changeId?.startsWith('pbc_'));

  const read = agentReadPlaybook('w1');
  assert.ok(read.global.includes('- Always run lint before a PR'));
  assert.ok(read.effective.includes('- Always run lint before a PR'));
  assert.equal(read.workspace, null);
  const c = read.recentChanges[0]!;
  assert.equal(c.id, out.changeId);
  assert.equal(c.by, 'agent');
  assert.equal(c.reason, 'user: "from now on always lint"');
  assert.equal(c.undone, false);
  assert.equal(typeof c.at, 'string');
  assert.equal((c as unknown as { before?: unknown }).before, undefined, 'no full texts in the agent view');

  // The same rule again changes nothing and records nothing.
  const again = agentUpdatePlaybook('w1', { op: 'append-rule', section: 'User rules', rule: 'always run lint before a PR', reason: 'repeat' });
  assert.equal(again.changeId, null);
  assert.equal(agentReadPlaybook('w1').recentChanges.length, 1);
});

test('workspace scope writes this Workspace\'s override only', () => {
  fresh();
  agentUpdatePlaybook('w1', { op: 'append-rule', scope: 'workspace', section: 'Repo', rule: 'Use pnpm here', reason: 'about this repo' });
  assert.ok(agentReadPlaybook('w1').workspace?.includes('- Use pnpm here'));
  assert.equal(agentReadPlaybook('w2').workspace, null);
  assert.ok(!agentReadPlaybook('w1', 'global').effective.includes('Use pnpm here'));
  throws(() => agentUpdatePlaybook(null, { op: 'append-rule', scope: 'workspace', section: 'Repo', rule: 'x', reason: 'r' }), 400, /global/);
});

test('remove-rule returns the removed bullet', () => {
  fresh();
  agentUpdatePlaybook('w1', { op: 'append-rule', section: 'User rules', rule: 'Never open draft PRs', reason: 'user said' });
  const out = agentUpdatePlaybook('w1', { op: 'remove-rule', section: 'User rules', rule: 'draft PRs', reason: 'user: "drop the draft PR rule"' });
  assert.deepEqual(out.removed, ['Never open draft PRs']);
  assert.ok(!agentReadPlaybook('w1').global.includes('Never open draft PRs'));
  throws(() => agentUpdatePlaybook('w1', { op: 'remove-rule', section: 'User rules', rule: 'no such rule at all', reason: 'r' }), 400, /No rule matching/);
});

test('set-section by the agent reports the bullets it dropped', () => {
  fresh();
  agentUpdatePlaybook('w1', { op: 'append-rule', section: 'Style', rule: 'Short replies', reason: 'r' });
  agentUpdatePlaybook('w1', { op: 'append-rule', section: 'Style', rule: 'No emoji', reason: 'r' });
  const out = agentUpdatePlaybook('w1', { op: 'set-section', section: 'Style', body: '- Short replies', reason: 'user: "emoji are fine now"' });
  assert.ok(out.removed.includes('No emoji'));
  assert.ok(!out.removed.includes('Short replies'));
});

test('undo through the tool reverts the change and reports what disappeared', () => {
  fresh();
  const add = agentUpdatePlaybook('w1', { op: 'append-rule', scope: 'workspace', section: 'Repo', rule: 'Deploy on Fridays', reason: 'r' });
  const undo = agentUpdatePlaybook('w1', { op: 'undo', changeId: add.changeId! });
  assert.equal(undo.op, 'undo');
  assert.equal(undo.scope, 'workspace');
  assert.deepEqual(undo.removed, ['Deploy on Fridays']);
  const read = agentReadPlaybook('w1');
  assert.equal(read.workspace, null);
  assert.equal(read.recentChanges[0]!.op, 'undo');
  assert.equal(read.recentChanges[0]!.by, 'agent');
  assert.equal(read.recentChanges.find((c) => c.id === add.changeId)!.undone, true);
  throws(() => agentUpdatePlaybook('w1', { op: 'undo', changeId: add.changeId! }), 409, /already undone/);
  throws(() => agentUpdatePlaybook('w1', { op: 'undo' }), 400, /changeId/);
});

test("undo can't reach another Workspace's change", () => {
  fresh();
  const other = agentUpdatePlaybook('w2', { op: 'append-rule', scope: 'workspace', section: 'Repo', rule: 'w2 only', reason: 'r' });
  throws(() => agentUpdatePlaybook('w1', { op: 'undo', changeId: other.changeId! }), 404, /No change/);
  assert.ok(agentReadPlaybook('w2').workspace?.includes('w2 only'));
});

test('replace and reset are rejected for the agent, and reason is required', () => {
  fresh();
  const before = agentReadPlaybook('w1').global;
  throws(() => agentUpdatePlaybook('w1', { op: 'replace', reason: 'r' }), 400, /user's/);
  throws(() => agentUpdatePlaybook('w1', { op: 'reset', reason: 'r' }), 400, /user's/);
  throws(() => agentUpdatePlaybook('w1', { op: 'bogus', reason: 'r' }), 400, /op must be/);
  throws(() => agentUpdatePlaybook('w1', { op: 'append-rule', section: 'User rules', rule: 'x' }), 400, /reason is required/);
  assert.equal(agentReadPlaybook('w1').global, before);
  assert.equal(agentReadPlaybook('w1').recentChanges.length, 0);
});

test('read_playbook shows at most 10 recent changes, newest first', () => {
  fresh();
  for (let i = 0; i < 12; i++) agentUpdatePlaybook('w1', { op: 'append-rule', section: 'User rules', rule: `rule ${i}`, reason: `r${i}` });
  const read = agentReadPlaybook('w1');
  assert.equal(read.recentChanges.length, 10);
  assert.equal(read.recentChanges[0]!.rule, 'rule 11');
});

test('the system prompt tells the agent to record lasting preferences, before the hard rules', () => {
  const prompt = buildSystemPrompt({ name: 'demo', root: '/tmp/demo' }, 'playbook text');
  const guidance = prompt.indexOf('`update_playbook`');
  assert.ok(guidance > 0 && guidance < prompt.indexOf(HARD_RULES_HEADING));
  assert.match(prompt, /lasting preference/);
});
