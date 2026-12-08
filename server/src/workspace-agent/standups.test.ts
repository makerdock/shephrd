import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Orchestrator, Standup, WorkspaceAgentState } from '@shephrd/shared';
import {
  MIN_GAP_MS,
  REFRESH_MS,
  type StandupFacts,
  type StandupWords,
  type WorkspaceFacts,
  Standups,
  byPriority,
  factsOnly,
  fingerprint,
  projectFacts,
  readWords,
  reportText,
  describeFacts,
  workspaceAgentFacts,
  workspaceRequests,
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
    queuedTodos: [],
    prs: [],
    reports: [],
    activity: ['lead: Bash npm test'],
    lastReply: 'Working on the route.',
    lastActiveAt: T0,
    ...over,
  };
}

/** A Workspace's facts: its agents and (by default) no requests. */
const wsFacts = (workspaceId: string, agents: StandupFacts[], requests: WorkspaceFacts['requests'] = []): WorkspaceFacts => ({ workspaceId, agents, requests });

/** A summariser that counts its calls and answers from the facts (or fails when `fail` is set). */
function model(opts: { fail?: boolean; delayMs?: number } = {}) {
  const calls: WorkspaceFacts[] = [];
  const summarize = async (w: WorkspaceFacts): Promise<StandupWords | null> => {
    calls.push(w);
    if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
    if (opts.fail) throw new Error('model down');
    return { done: [`Shipped ${w.agents.map((f) => f.name).join(' and ')}`], doing: w.agents.map((f) => f.runningTodos[0] ?? 'nothing'), blocked: [], next: ['Review the PRs'] };
  };
  return { calls, summarize };
}

describe('standups: one summary per Workspace', () => {
  it('rolls every agent of the Workspace into one card with one model call', async () => {
    const ws = wsId();
    const m = model();
    const s = new Standups({ summarize: m.summarize });
    const agents = [
      facts(ws, '1', { lastActiveAt: T0 - MIN, prs: [{ url: 'https://github.com/o/r/pull/3', number: 3, state: 'merged', checks: 'passing' }] }),
      facts(ws, '2', { needsYou: true, prompt: 'Allow npm install?', lastActiveAt: T0, prs: [{ url: 'https://github.com/o/r/pull/3', number: 3, state: 'merged', checks: 'passing' }] }),
      { ...facts(ws, 'a'), kind: 'workspace' as const, id: `agent:${ws}`, orchestratorId: null, name: 'Workspace agent', lastActiveAt: T0 - 5 * MIN },
    ];
    const r = await s.forWorkspace(wsFacts(ws, agents));
    assert.equal(m.calls.length, 1, 'one model call for the whole Workspace');
    assert.equal(m.calls[0]!.agents.length, 3, 'the model reads every agent');
    const card = r.standup!;
    assert.equal(card.id, ws);
    assert.equal(card.source, 'model');
    assert.equal(card.agents, 3);
    assert.equal(card.needsYou, true, 'any agent waiting on you makes the project need you');
    assert.equal(card.lastActiveAt, T0, 'the most recent agent');
    assert.deepEqual(card.prs.map((p) => p.number), [3], 'PRs once each');
    assert.deepEqual(card.next, ['Review the PRs']);
  });

  it('a Workspace with no live agents and no requests in the window has no card', async () => {
    const ws = wsId();
    const m = model();
    const s = new Standups({ summarize: m.summarize });
    await s.forWorkspace(wsFacts(ws, [facts(ws, '1')]));
    const r = await s.forWorkspace(wsFacts(ws, []));
    assert.equal(r.standup, null);
    assert.equal(m.calls.length, 1);
  });

  it('a closed Session that merged still counts as done through the ledger', async () => {
    const ws = wsId();
    const s = new Standups({ summarize: async () => null });
    const requests = workspaceRequests(
      [
        { id: 'r1', workspaceId: ws, text: 'Share links', status: 'done', prs: [{ url: 'https://github.com/me/app/pull/12', number: 12, title: null }], updatedAt: T0 - MIN, sessions: [], createdAt: T0 - 60 * MIN },
        { id: 'r2', workspaceId: ws, text: 'Old work', status: 'done', prs: [], updatedAt: T0 - 3 * 24 * 60 * MIN, sessions: [], createdAt: 0 },
        { id: 'r3', workspaceId: ws, text: 'Dropped', status: 'cancelled', prs: [], updatedAt: T0, sessions: [], createdAt: 0 },
        { id: 'r4', workspaceId: ws, text: 'Foreign PR', status: 'done', prs: [{ url: 'https://github.com/other/repo/pull/9', number: 9, title: null }], updatedAt: T0, sessions: [], createdAt: 0 },
      ] as never,
      ws,
      new Set(['me/app']),
      T0,
    );
    assert.deepEqual(requests.map((r) => r.text), ['Foreign PR', 'Share links'], 'the window, no cancelled');
    assert.deepEqual(requests.map((r) => r.prs), [[], [12]], "another repo's PR is dropped");
    const r = await s.forWorkspace(wsFacts(ws, [], requests));
    assert.ok(r.standup!.done.includes('Delivered: Share links (PR #12)'), JSON.stringify(r.standup));
  });

  it('orders waiting-on-you projects first, then the most recently active', () => {
    const c = (id: string, needsYou: boolean, lastActiveAt: number) => ({ id, needsYou, lastActiveAt }) as Standup;
    assert.deepEqual([c('a', false, 3), c('b', true, 1), c('c', false, 5)].sort(byPriority).map((x) => x.id), ['b', 'c', 'a']);
  });
});

describe('standups: fingerprint caching', () => {
  it('reuses the stored words while the facts are unchanged, even as activity and times move', async () => {
    const ws = wsId();
    let now = T0;
    const m = model();
    const s = new Standups({ summarize: m.summarize, now: () => now });
    const first = await s.forWorkspace(wsFacts(ws, [facts(ws, '1'), facts(ws, '2')]));
    assert.equal(m.calls.length, 1);
    assert.equal(first.standup!.source, 'model');
    assert.deepEqual(first.standup!.doing, ['Build the route', 'Build the route']);

    now += 10 * MIN;
    // The agents come in another order, with new activity and times: still the same facts.
    const again = await s.forWorkspace(wsFacts(ws, [facts(ws, '2', { activity: ['lead: Edit a.ts'], lastActiveAt: now }), facts(ws, '1')]));
    assert.equal(m.calls.length, 1, 'activity lines, times and order are not in the fingerprint');
    assert.equal(again.standup!.lastActiveAt, now, 'live fields come from the current facts');
    assert.equal(again.standup!.generatedAt, T0);
  });

  it("regenerates when any agent's facts change, but not more than once per MIN_GAP_MS", async () => {
    const ws = wsId();
    let now = T0;
    const m = model();
    const s = new Standups({ summarize: m.summarize, now: () => now });
    await s.forWorkspace(wsFacts(ws, [facts(ws, '1'), facts(ws, '2')]));
    now += MIN_GAP_MS / 2;
    await s.forWorkspace(wsFacts(ws, [facts(ws, '1'), facts(ws, '2', { runningTodos: ['Write the tests'] })]));
    assert.equal(m.calls.length, 1, 'too soon: the stale words stay');
    now += MIN_GAP_MS;
    const r = await s.forWorkspace(wsFacts(ws, [facts(ws, '1'), facts(ws, '2', { runningTodos: ['Write the tests'] })]));
    assert.equal(m.calls.length, 2);
    assert.deepEqual(r.standup!.doing, ['Build the route', 'Write the tests']);
  });

  it('rewrites unchanged facts after REFRESH_MS', async () => {
    const ws = wsId();
    let now = T0;
    const m = model();
    const s = new Standups({ summarize: m.summarize, now: () => now });
    await s.forWorkspace(wsFacts(ws, [facts(ws, '1')]));
    now += REFRESH_MS - MIN;
    await s.forWorkspace(wsFacts(ws, [facts(ws, '1')]));
    assert.equal(m.calls.length, 1);
    now += 2 * MIN;
    await s.forWorkspace(wsFacts(ws, [facts(ws, '1')]));
    assert.equal(m.calls.length, 2);
  });

  it('the fingerprint moves with what the words depend on', () => {
    const ws = 'wX';
    const fp = (over: Partial<StandupFacts>, requests: WorkspaceFacts['requests'] = []) => fingerprint(wsFacts(ws, [facts(ws, '1', over), facts(ws, '2')], requests));
    const base = fp({});
    assert.equal(fp({ activity: [], lastActiveAt: T0 + 5 * MIN }), base);
    assert.notEqual(fp({ needsYou: true }), base);
    assert.notEqual(fp({ doneTodos: [{ title: 'Schema', at: T0 }] }), base);
    assert.notEqual(fp({ queuedTodos: ['Docs'] }), base);
    assert.notEqual(fp({ prs: [{ url: 'https://github.com/o/r/pull/1', number: 1, state: 'open', checks: 'failing' }] }), base);
    assert.notEqual(fp({ reports: [{ text: '[pr-opened] #1', at: T0 }] }), base);
    assert.notEqual(fp({}, [{ text: 'Share links', status: 'done', prs: [12], delivered: null, at: T0 }]), base);
    assert.notEqual(fingerprint(wsFacts(ws, [facts(ws, '1')])), base, 'an agent leaving changes it');
  });
});

describe('standups: facts-only fallback', () => {
  it('a failed model call stores the facts-only card, and does not retry on every request', async () => {
    const ws = wsId();
    let now = T0;
    const m = model({ fail: true });
    const s = new Standups({ summarize: m.summarize, now: () => now });
    const w = wsFacts(ws, [
      facts(ws, '1', {
        doneTodos: [{ title: 'Share token table', at: T0 - 60 * MIN }],
        runningTodos: ['Public preview route (3 of 5 tests)'],
        queuedTodos: ['Expiry job'],
        prs: [{ url: 'https://github.com/o/r/pull/7', number: 7, state: 'open', checks: 'failing' }],
      }),
      facts(ws, '2', { runningTodos: [], status: 'idle', prs: [{ url: 'https://github.com/o/r/pull/8', number: 8, state: 'open', checks: 'passing' }] }),
    ]);
    const r = await s.forWorkspace(w);
    const card = r.standup!;
    assert.equal(card.source, 'facts');
    assert.deepEqual(card.done, ['Finished Share token table']);
    assert.deepEqual(card.doing, ['Public preview route (3 of 5 tests)']);
    assert.deepEqual(card.blocked, ['PR #7 has failing checks']);
    assert.deepEqual(card.next, ['Review and merge PR #8', 'Expiry job']);
    now += 5 * MIN;
    await s.forWorkspace(w);
    assert.equal(m.calls.length, 1, 'same facts within REFRESH_MS: no retry');
  });

  it('answers with the facts-only card when the model is slower than the budget, then emits the model words', async () => {
    const ws = wsId();
    const emitted: (Standup | null)[] = [];
    const m = model({ delayMs: 60 });
    const s = new Standups({ summarize: m.summarize, emit: (_w, card) => emitted.push(card) });
    const r = await s.forWorkspace(wsFacts(ws, [facts(ws, '1')]), { budgetMs: 5 });
    assert.equal(r.standup!.source, 'facts');
    await new Promise((res) => setTimeout(res, 120));
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0]!.source, 'model');
  });

  it('factsOnly: a prompt wins as the blocker; a waiting agent without one names who waits', () => {
    assert.deepEqual(factsOnly(wsFacts('w', [facts('w', '1', { prompt: 'Allow npm install?', needsYou: true })])).blocked, ['Allow npm install?']);
    assert.deepEqual(factsOnly(wsFacts('w', [facts('w', '1', { needsYou: true })])).blocked, ['Session 1 is waiting on you']);
    const idle = factsOnly(wsFacts('w', [facts('w', '1', { status: 'idle', runningTodos: [] })]));
    assert.deepEqual(idle, { done: [], doing: [], blocked: [], next: [] });
  });

  it('readWords takes fenced JSON, drops "none" lines and refuses a reply without the sections', () => {
    assert.deepEqual(readWords('```json\n{"done":["Merged #3"],"doing":["Writing tests"],"blocked":["none"],"next":"Ship it"}\n```'), {
      done: ['Merged #3'],
      doing: ['Writing tests'],
      blocked: [],
      next: ['Ship it'],
    });
    assert.equal(readWords('{"summary":"x"}'), null);
    assert.equal(readWords('no json here'), null);
  });

  it('reportText strips the who-prefix of a stored report', () => {
    assert.equal(reportText('"Overview" (wH:t3) reports [pr-opened]: Opened #14 (request r-1)'), '[pr-opened] Opened #14');
  });
});

describe('standups: scoping', () => {
  it("never puts another Workspace's agent in a Workspace's card", async () => {
    const a = wsId();
    const b = wsId();
    const m = model();
    const s = new Standups({ summarize: m.summarize });
    const r = await s.forWorkspace(
      wsFacts(a, [facts(a, '1'), facts(b, '2'), facts(a, '3', { orchestratorId: `${b}:t3`, id: `${b}:t3` }), { ...facts(a, 'x'), kind: 'workspace', id: `agent:${b}`, orchestratorId: null }]),
    );
    assert.equal(r.standup!.agents, 1);
    assert.deepEqual(m.calls[0]!.agents.map((f) => f.id), [`${a}:t1`]);
  });

  it("a Workspace whose only agents are another Workspace's has no card", async () => {
    const a = wsId();
    const b = wsId();
    const m = model();
    const s = new Standups({ summarize: m.summarize });
    const r = await s.forWorkspace(wsFacts(b, [{ ...facts(a, '1'), workspaceId: b }]));
    assert.equal(r.standup, null, `${a}'s tab ref is not ${b}'s`);
    assert.equal(m.calls.length, 0);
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

  it('workspaceAgentFacts reports its approval and what it is running', async () => {
    const a: WorkspaceAgentState = { workspaceId: 'wA', harness: 'claude', sessionId: 's', status: 'working', approval: null, queued: 0, queue: [], error: null, lastActivityAt: T0 };
    const f = await workspaceAgentFacts(a, { repos: new Set(['me/app']), lastReply: async () => 'Spawned a Session for share links.' });
    assert.equal(f.id, 'agent:wA');
    assert.equal(f.stillRunning, 'working on a turn');
    assert.equal(f.lastReply, 'Spawned a Session for share links.');
  });

  it("workspaceRequests reads only its own Workspace's requests", () => {
    const reqs = workspaceRequests(
      [
        { id: 'r1', workspaceId: 'wA', text: 'Build the overview', status: 'in-progress', prs: [], updatedAt: T0, sessions: [] },
        { id: 'r2', workspaceId: 'wB', text: 'Secret other repo work', status: 'done', prs: [], updatedAt: T0, sessions: [] },
      ] as never,
      'wA',
      new Set(['me/app']),
      T0,
    );
    assert.deepEqual(reqs.map((r) => r.text), ['Build the overview']);
    assert.deepEqual(factsOnly(wsFacts('wA', [], reqs)).doing, ['Build the overview']);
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
    const all = JSON.stringify(f) + describeFacts(wsFacts('wA', [f]));
    assert.ok(!all.includes(SECRET) && !all.includes(OAUTH), all);
    assert.ok(all.includes('[redacted]'));
  });

  it('a secret the model (or an old cache row) writes never leaves in a card', async () => {
    const ws = wsId();
    const s = new Standups({ summarize: async () => ({ done: [`Rotated ${SECRET}`], doing: [`export OPENAI_API_KEY=sk-${'Ab9'.repeat(16)}`], blocked: [`token ${OAUTH}`], next: [] }) });
    const emitted: (Standup | null)[] = [];
    const s2 = new Standups({ summarize: async () => ({ done: [], doing: [`pushing with ${SECRET}`], blocked: [], next: [] }), emit: (_w, card) => emitted.push(card) });
    const r = await s.forWorkspace(wsFacts(ws, [facts(ws, '1')]));
    const ws2 = wsId();
    await s2.forWorkspace(wsFacts(ws2, [facts(ws2, '1')]));
    await new Promise((res) => setTimeout(res, 20));
    assert.equal(emitted.length, 1, 'the SSE event went out');
    const out = JSON.stringify(r.standup) + JSON.stringify(emitted);
    assert.ok(!out.includes(SECRET) && !out.includes(OAUTH) && !out.includes('Ab9Ab9Ab9'), out);
    assert.equal(r.standup!.source, 'model');
  });
});
