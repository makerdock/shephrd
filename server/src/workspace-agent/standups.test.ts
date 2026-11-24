import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Orchestrator, Standup, WorkspaceAgentState } from '@shephrd/shared';
import {
  MIN_GAP_MS,
  REFRESH_MS,
  type StandupFacts,
  type StandupWords,
  Standups,
  factsOnly,
  fingerprint,
  projectFacts,
  readWords,
  reportText,
  describeFacts,
  workspaceAgentFacts,
} from './standups.ts';

// Runs under `npm test` (a temp SHEPHRD_DATA_DIR). No model, no herdr, no gh: facts and the summariser are injected.
const MIN = 60_000;
const T0 = Date.parse('2026-11-23T12:00:00Z');
const wsId = () => `w${randomUUID().slice(0, 6)}`;

function facts(workspaceId: string, n: string, over: Partial<StandupFacts> = {}): StandupFacts {
  return {
    id: `${workspaceId}:t${n}`,
    workspaceId,
    kind: 'project',
    orchestratorId: `${workspaceId}:t${n}`,
    name: `Session ${n}`,
    branch: `feat/s${n}`,
    status: 'working',
    needsYou: false,
    prompt: null,
    stillRunning: null,
    plan: null,
    doneTodos: [],
    runningTodos: ['Build the route'],
    blockedTodos: [],
    prs: [],
    reports: [],
    requests: [],
    activity: ['lead: Bash npm test'],
    lastReply: 'Working on the route.',
    lastActiveAt: T0,
    ...over,
  };
}

/** A summariser that counts its calls and answers from the facts (or fails when `fail` is set). */
function model(opts: { fail?: boolean; delayMs?: number } = {}) {
  const calls: string[] = [];
  const summarize = async (f: StandupFacts): Promise<StandupWords | null> => {
    calls.push(f.id);
    if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
    if (opts.fail) throw new Error('model down');
    return { done: [`I shipped ${f.name}`], doing: `I'm on ${f.runningTodos[0] ?? 'nothing'}`, blocked: null };
  };
  return { calls, summarize };
}

describe('standups: fingerprint caching', () => {
  it('reuses the stored words while the facts are unchanged, even as activity and times move', async () => {
    const ws = wsId();
    let now = T0;
    const m = model();
    const s = new Standups({ summarize: m.summarize, now: () => now });
    const first = await s.forWorkspace(ws, [facts(ws, '1')]);
    assert.equal(m.calls.length, 1);
    assert.equal(first.standups[0]!.source, 'model');
    assert.equal(first.standups[0]!.doing, "I'm on Build the route");

    now += 10 * MIN;
    const again = await s.forWorkspace(ws, [facts(ws, '1', { activity: ['lead: Edit a.ts', 'lead: Bash git commit'], lastActiveAt: now, status: 'working' })]);
    assert.equal(m.calls.length, 1, 'activity lines and times are not in the fingerprint');
    assert.equal(again.standups[0]!.lastActiveAt, now, 'live fields come from the current facts');
    assert.equal(again.standups[0]!.generatedAt, T0);
  });

  it('regenerates when the facts change, but not more than once per MIN_GAP_MS', async () => {
    const ws = wsId();
    let now = T0;
    const m = model();
    const s = new Standups({ summarize: m.summarize, now: () => now });
    await s.forWorkspace(ws, [facts(ws, '1')]);
    now += MIN_GAP_MS / 2;
    await s.forWorkspace(ws, [facts(ws, '1', { runningTodos: ['Write the tests'] })]);
    assert.equal(m.calls.length, 1, 'too soon: the stale words stay');
    now += MIN_GAP_MS;
    const r = await s.forWorkspace(ws, [facts(ws, '1', { runningTodos: ['Write the tests'] })]);
    assert.equal(m.calls.length, 2);
    assert.equal(r.standups[0]!.doing, "I'm on Write the tests");
  });

  it('rewrites unchanged facts after REFRESH_MS', async () => {
    const ws = wsId();
    let now = T0;
    const m = model();
    const s = new Standups({ summarize: m.summarize, now: () => now });
    await s.forWorkspace(ws, [facts(ws, '1')]);
    now += REFRESH_MS - MIN;
    await s.forWorkspace(ws, [facts(ws, '1')]);
    assert.equal(m.calls.length, 1);
    now += 2 * MIN;
    await s.forWorkspace(ws, [facts(ws, '1')]);
    assert.equal(m.calls.length, 2);
  });

  it('the fingerprint moves with what the words depend on', () => {
    const ws = 'wX';
    const base = fingerprint(facts(ws, '1'));
    assert.equal(fingerprint(facts(ws, '1', { activity: [], lastActiveAt: T0 + 5 * MIN })), base);
    assert.notEqual(fingerprint(facts(ws, '1', { needsYou: true })), base);
    assert.notEqual(fingerprint(facts(ws, '1', { doneTodos: [{ title: 'Schema', at: T0 }] })), base);
    assert.notEqual(fingerprint(facts(ws, '1', { prs: [{ url: 'https://github.com/o/r/pull/1', number: 1, state: 'open', checks: 'failing' }] })), base);
    assert.notEqual(fingerprint(facts(ws, '1', { reports: [{ text: '[pr-opened] #1', at: T0 }] })), base);
  });
});

describe('standups: facts-only fallback', () => {
  it('a failed model call stores the facts-only card, and does not retry on every request', async () => {
    const ws = wsId();
    let now = T0;
    const m = model({ fail: true });
    const s = new Standups({ summarize: m.summarize, now: () => now });
    const f = facts(ws, '1', {
      doneTodos: [{ title: 'Share token table', at: T0 - 60 * MIN }],
      runningTodos: ['Public preview route (3 of 5 tests)'],
      prs: [{ url: 'https://github.com/o/r/pull/7', number: 7, state: 'open', checks: 'failing' }],
    });
    const r = await s.forWorkspace(ws, [f]);
    const card = r.standups[0]!;
    assert.equal(card.source, 'facts');
    assert.deepEqual(card.done, ['Finished Share token table']);
    assert.equal(card.doing, 'Public preview route (3 of 5 tests)');
    assert.equal(card.blocked, 'PR #7 has failing checks');
    now += 5 * MIN;
    await s.forWorkspace(ws, [f]);
    assert.equal(m.calls.length, 1, 'same facts within REFRESH_MS: no retry');
  });

  it('answers with the facts-only card when the model is slower than the budget, then emits the model words', async () => {
    const ws = wsId();
    const emitted: Standup[][] = [];
    const m = model({ delayMs: 60 });
    const s = new Standups({ summarize: m.summarize, emit: (_w, list) => emitted.push(list) });
    const r = await s.forWorkspace(ws, [facts(ws, '1')], { budgetMs: 5 });
    assert.equal(r.standups[0]!.source, 'facts');
    await new Promise((res) => setTimeout(res, 120));
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0]![0]!.source, 'model');
  });

  it('factsOnly: a prompt wins as the blocker; an idle agent with an open PR waits for review', () => {
    assert.equal(factsOnly(facts('w', '1', { prompt: 'Allow npm install?', needsYou: true })).blocked, 'Allow npm install?');
    const idle = factsOnly(facts('w', '1', { status: 'idle', runningTodos: [], prs: [{ url: 'u', number: 4, state: 'open', checks: 'passing' }] }));
    assert.equal(idle.doing, 'Waiting for review on PR #4');
    assert.equal(idle.blocked, null);
    assert.equal(factsOnly(facts('w', '1', { status: 'idle', runningTodos: [] })).doing, 'Idle');
  });

  it('readWords takes fenced JSON and refuses a reply without "doing"', () => {
    assert.deepEqual(readWords('```json\n{"done":["Merged #3"],"doing":"Writing tests","blocked":"none"}\n```'), { done: ['Merged #3'], doing: 'Writing tests', blocked: null });
    assert.equal(readWords('{"done":[]}'), null);
    assert.equal(readWords('no json here'), null);
  });

  it('reportText strips the who-prefix of a stored report', () => {
    assert.equal(reportText('"Overview" (wH:t3) reports [pr-opened]: Opened #14 (request r-1)'), '[pr-opened] Opened #14');
  });
});

describe('standups: scoping', () => {
  it("never puts another Workspace's agent in a Workspace's cards", async () => {
    const a = wsId();
    const b = wsId();
    const m = model();
    const s = new Standups({ summarize: m.summarize });
    const r = await s.forWorkspace(a, [facts(a, '1'), facts(b, '2'), facts(a, '3', { orchestratorId: `${b}:t3`, id: `${b}:t3` }), { ...facts(a, 'x'), kind: 'workspace', id: `agent:${b}`, orchestratorId: null }]);
    assert.deepEqual(r.standups.map((c) => c.id), [`${a}:t1`]);
    assert.deepEqual(m.calls, [`${a}:t1`]);
  });

  it("a cached row of another Workspace is never served", async () => {
    const a = wsId();
    const m = model();
    const s = new Standups({ summarize: m.summarize });
    await s.forWorkspace(a, [facts(a, '1')]);
    // Same id reported under another Workspace (a herdr id reused): its words are rebuilt, not borrowed.
    const b = wsId();
    const other = { ...facts(a, '1'), workspaceId: b };
    const r = await s.forWorkspace(b, [other]);
    assert.equal(r.standups.length, 0, `${a}'s tab ref is not ${b}'s`);
  });

  it('projectFacts drops PRs outside the repo and redacts their links in text', async () => {
    const o = {
      id: 'wA:t1',
      workspaceId: 'wA',
      name: 'Overview',
      leadPaneId: 'p1',
      agents: [{ paneId: 'p1', lastActivityAt: T0 }],
      status: 'idle',
      lastActivityAt: T0,
      spawned: [],
      needsYou: false,
      level: 'project',
      plan: {
        title: 'Overview',
        status: 'running',
        waves: [{ n: 1, todos: [{ id: 't1', title: 'Server', status: 'merged', completedAt: T0 - MIN, detail: null }, { id: 't2', title: 'Old', status: 'merged', completedAt: T0 - 3 * 24 * 60 * MIN, detail: null }] }],
      },
      session: { branch: 'feat/overview' },
    } as unknown as Orchestrator;
    const f = await projectFacts(
      o,
      {
        repos: new Set(['me/app']),
        ship: async () => ({
          prompt: null,
          prs: [
            { url: 'https://github.com/me/app/pull/2', number: 2, state: 'open', checks: 'passing' },
            { url: 'https://github.com/other/repo/pull/9', number: 9, state: 'open', checks: 'failing' },
          ] as never,
        }),
        reports: (id, ws) => (id === 'wA:t1' && ws === 'wA' ? [{ text: '"Overview" (wA:t1) reports [progress]: see https://github.com/other/repo/pull/9', ts: T0 }] : []),
        activity: () => [],
        lastMessage: async () => 'Opened https://github.com/me/app/pull/2 and looked at https://github.com/other/repo/pull/9',
      },
      T0,
    );
    assert.deepEqual(f.prs.map((p) => p.number), [2]);
    assert.ok(!f.reports[0]!.text.includes('other/repo'));
    assert.ok(!f.lastReply!.includes('other/repo') && f.lastReply!.includes('me/app/pull/2'));
    assert.deepEqual(f.doneTodos.map((t) => t.title), ['Server'], 'only todos merged in the last 24 h');
    assert.equal(f.branch, 'feat/overview');
  });

  it("workspaceAgentFacts reads only its own Workspace's requests", async () => {
    const a: WorkspaceAgentState = { workspaceId: 'wA', sessionId: 's', status: 'idle', approval: null, queued: 0, error: null, lastActivityAt: T0 };
    const f = await workspaceAgentFacts(
      a,
      {
        repos: new Set(['me/app']),
        requests: () =>
          [
            { id: 'r1', workspaceId: 'wA', text: 'Build the overview', status: 'in-progress', prs: [], updatedAt: T0, sessions: [] },
            { id: 'r2', workspaceId: 'wB', text: 'Secret other repo work', status: 'done', prs: [], updatedAt: T0, sessions: [] },
          ] as never,
        lastReply: async () => null,
      },
      T0,
    );
    assert.equal(f.id, 'agent:wA');
    assert.deepEqual(f.requests.map((r) => r.text), ['Build the overview']);
    assert.equal(factsOnly(f).doing, 'Supervising: Build the overview');
  });
});

// Built at runtime so the source never holds a token-shaped string (as in redact.test.ts).
const SECRET = 'gh' + 'p_' + 'Xy7'.repeat(12).slice(0, 36);
const OAUTH = 'sk-ant-' + 'oat01-' + 'Xy7'.repeat(20).slice(0, 60);

describe('standups: secret redaction (redact.ts)', () => {
  it('redacts secrets in the gathered facts, so the model never sees them', async () => {
    const o = {
      id: 'wA:t1', workspaceId: 'wA', name: 'Deploy', leadPaneId: 'p1', agents: [{ paneId: 'p1', lastActivityAt: T0 }], status: 'working',
      lastActivityAt: T0, spawned: [], needsYou: true, level: 'project', plan: null,
    } as unknown as Orchestrator;
    const f = await projectFacts(
      o,
      {
        repos: new Set(['me/app']),
        ship: async () => ({ prs: [], prompt: `Run CLAUDE_CODE_OAUTH_TOKEN=${OAUTH} claude -p hi?` }),
        reports: () => [{ text: `"Deploy" (wA:t1) reports [progress]: pushed with https://${SECRET}@github.com/me/app`, ts: T0 }],
        activity: () => [{ at: T0, who: 'lead', text: `Bash GITHUB_TOKEN=${SECRET} gh pr create` }],
        lastMessage: async () => `I used ${SECRET} to push.`,
      },
      T0,
    );
    const all = JSON.stringify(f) + describeFacts(f);
    assert.ok(!all.includes(SECRET) && !all.includes(OAUTH), all);
    assert.ok(all.includes('[redacted]'));
  });

  it('a secret the model (or an old cache row) writes never leaves in a card', async () => {
    const ws = wsId();
    const s = new Standups({ summarize: async () => ({ done: [`Rotated ${SECRET}`], doing: `export OPENAI_API_KEY=sk-${'Ab9'.repeat(16)}`, blocked: `token ${OAUTH}` }) });
    const emitted: Standup[][] = [];
    const s2 = new Standups({ summarize: async () => ({ done: [], doing: `pushing with ${SECRET}`, blocked: null }), emit: (_w, list) => emitted.push(list) });
    const r = await s.forWorkspace(ws, [facts(ws, '1')]);
    await s2.forWorkspace(wsId(), [], {});
    const ws2 = wsId();
    await s2.forWorkspace(ws2, [facts(ws2, '1')]);
    await new Promise((res) => setTimeout(res, 20));
    assert.equal(emitted.length, 1, 'the SSE event went out');
    const out = JSON.stringify(r.standups) + JSON.stringify(emitted);
    assert.ok(!out.includes(SECRET) && !out.includes(OAUTH) && !out.includes('Ab9Ab9Ab9'), out);
    assert.equal(r.standups[0]!.source, 'model');
  });
});
