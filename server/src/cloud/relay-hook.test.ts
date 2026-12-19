import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { RELAY_REFUSAL } from '../hierarchy/relay-guard.ts';
import { RELAY_DENY, RELAY_HOOK_JS, relayVerdict } from './relay-hook.ts';

const file = path.join(mkdtempSync(path.join(tmpdir(), 'relay-hook-')), 'relay-guard');
writeFileSync(file, RELAY_HOOK_JS, { mode: 0o755 });
/** What the box's hook prints for a tool call, run as Claude Code runs it: the JSON on stdin. */
const hook = (tool_name: string, tool_input: object) => {
  const r = spawnSync('node', [file], { input: JSON.stringify({ tool_name, tool_input }), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout ? (JSON.parse(r.stdout) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } }).hookSpecificOutput : null;
};

describe('relay hook (box PreToolUse)', () => {
  test('the deny floor names the spawn tools and the fleet skills', () => {
    for (const t of ['Agent', 'Task', 'Workflow', 'Skill(fleet-dispatch)', 'Skill(fleet-review)']) assert.ok(RELAY_DENY.includes(t), t);
  });

  for (const tool of ['Agent', 'Task', 'Workflow']) {
    test(`${tool} is denied with the relay text`, () => {
      const o = hook(tool, { subagent_type: 'general-purpose', prompt: 'x' });
      assert.equal(o?.permissionDecision, 'deny');
      assert.equal(o?.permissionDecisionReason, RELAY_REFUSAL);
    });
  }

  test('fleet-dispatch and fleet-review skills are denied; fleet-task, fleet-planner and others pass', () => {
    assert.equal(hook('Skill', { skill: 'fleet-dispatch' })?.permissionDecision, 'deny');
    assert.equal(hook('Skill', { skill: 'x:fleet-review' })?.permissionDecision, 'deny');
    assert.equal(hook('Skill', { skill: 'fleet-task' }), null);
    assert.equal(hook('Skill', { skill: 'fleet-planner' }), null);
    assert.equal(hook('Skill', { skill: 'simplify' }), null);
  });

  test('Bash commands that start another agent are denied', () => {
    for (const command of [
      'herdr pane split --direction right',
      'herdr tab create',
      'herdr worktree create x',
      'cd /x && claude -p "do it"',
      'codex exec "do it"',
      'tmux new-session -d -s x claude',
      'sudo env A=1 herdr workspace create',
      'echo hi; claude --print hi',
    ]) assert.equal(hook('Bash', { command })?.permissionDecisionReason, RELAY_REFUSAL, command);
  });

  test('ordinary Bash passes, including text that only mentions the words', () => {
    for (const command of ['git commit -m "no more herdr pane or claude -p"', 'npm test', 'tmux ls', 'claude --version', 'grep codex exec README.md', 'echo herdr pane']) assert.equal(hook('Bash', { command }), null, command);
  });

  test('other tools and bad input pass', () => {
    assert.equal(hook('Read', { file_path: '/x' }), null);
    assert.equal(relayVerdict('Bash', undefined), null);
    const r = spawnSync('node', [file], { input: 'not json', encoding: 'utf8' });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  });
});
