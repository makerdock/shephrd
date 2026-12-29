import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { AGENT_LIVE_JS, agentGone, deadAgents, markAgentAlive, markAgentGone, probeAgent, readAgentLife } from './agent-live.ts';
import { FakeProvider } from './provider.ts';
import { withDeadAgents } from '../fleet.ts';
import { heuristic as classify, type SessionFacts } from '../workspace-agent/health.ts';

/** The probe script run for real, with `tmux` and `ps` replaced by what a box would print. */
function probe(ps: string, tmuxOk = true) {
  const dir = mkdtempSync(path.join(tmpdir(), 'agent-live-'));
  const stub = (name: string, body: string) => {
    writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`);
    chmodSync(path.join(dir, name), 0o755);
  };
  stub('tmux', tmuxOk ? 'echo /dev/pts/3' : 'exit 1');
  stub('ps', `cat <<'PS'\n${ps}\nPS`);
  writeFileSync(path.join(dir, 'a.cjs'), AGENT_LIVE_JS);
  const r = spawnSync(process.execPath, [path.join(dir, 'a.cjs'), 'agent'], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, encoding: 'utf8' });
  return readAgentLife({ code: r.status ?? 1, stdout: r.stdout });
}

describe('the agent liveness probe', () => {
  test('Claude Code in the terminal foreground is alive', () => {
    assert.equal(probe('Ss   -bash\nSl+  claude --dangerously-skip-permissions do the thing next-server').state, 'alive');
    assert.equal(probe('Sl+  node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js --dangerously-skip-permissions x').state, 'alive');
  });

  test('a terminal back at its login shell is gone, with what it is running as evidence', () => {
    const life = probe('Ss   -bash\nS+   bash -l');
    assert.equal(life.state, 'gone');
    assert.match(life.evidence ?? '', /not in the foreground.*bash -l/);
  });

  test('claude only in a background job or another terminal does not count (the old pgrep -f claude said alive)', () => {
    assert.equal(probe('Ss   -bash\nS    claude-plugin-mcp --serve\nS+   bash -l').state, 'gone');
  });

  test('no tmux session is gone too; a box that cannot be asked is unknown, never dead', async () => {
    assert.match(probe('', false).evidence ?? '', /tmux session is gone/);
    assert.deepEqual(readAgentLife(null), { state: 'unknown', evidence: null });
    assert.deepEqual(readAgentLife({ code: 1, stdout: 'SHEPHRD_AGENT_GONE\n' }), { state: 'unknown', evidence: null });
    const p = new FakeProvider();
    p.exec = async () => {
      throw new Error('ssh timed out');
    };
    assert.equal((await probeAgent(p, 'b1')).state, 'unknown');
  });
});

describe('a dead agent in the fleet', () => {
  afterEach(() => markAgentAlive('p1'));
  const snap = { agents: [{ pane_id: 'p1', tab_id: 't1', agent_status: 'working' }, { pane_id: 'p2', tab_id: 't2', agent_status: 'working' }], panes: [{ pane_id: 'p1', tab_id: 't1', agent_status: 'working' }, { pane_id: 'p2', tab_id: 't2', agent_status: 'working' }], tabs: [{ tab_id: 't1', agent_status: 'working' }, { tab_id: 't2', agent_status: 'working' }] } as never as Parameters<typeof withDeadAgents>[0];

  test('its pane, agent and tab show as dead until it is seen working again', () => {
    markAgentGone('p1', 'bash -l');
    assert.equal(agentGone('p1')?.evidence, 'bash -l');
    const out = withDeadAgents(snap, deadAgents());
    assert.deepEqual(out.agents.map((a) => a.agent_status), ['dead', 'working']);
    assert.deepEqual(out.panes.map((a) => a.agent_status), ['dead', 'working']);
    assert.deepEqual(out.tabs.map((a) => a.agent_status), ['dead', 'working']);
    markAgentAlive('p1');
    assert.deepEqual(withDeadAgents(snap, deadAgents()).agents.map((a) => a.agent_status), ['working', 'working']);
  });
});

describe('the health check on a dead agent', () => {
  const facts = { id: 't1', name: 'S', status: 'working', needsYou: false, prompt: null, stillRunning: null, failedTests: 0, outcome: 'pr', delivery: null, decision: null, prs: [], unsaved: [], quietMs: 124 * 60_000, lastReply: null, leadAlive: true, agentDied: 'Claude Code is not in the foreground of the box terminal; it is running: bash -l', prRoutine: false } as unknown as SessionFacts;

  test('says the agent died in the box, with the evidence and reopen or close, not "quiet 124 min"', () => {
    const c = classify(facts);
    assert.equal(c.state, 'stuck');
    assert.match(c.reason, /^agent died in box: .*bash -l/);
    assert.doesNotMatch(c.reason, /quiet/);
    assert.match(c.action, /reopen_session/);
    assert.match(c.action, /close_session/);
  });

  test('a Session whose agent runs is judged as before', () => {
    assert.notEqual(classify({ ...facts, agentDied: null }).key, classify(facts).key);
  });
});
