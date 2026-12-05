import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { Orchestrator, ProjectPlan, Workspace } from '@shephrd/shared';
import { config } from '../config.ts';
import type { Fleet } from '../fleet.ts';
import { db } from '../store/db.ts';
import { assistantLine, userLine } from '../workspace-agent/acpx-backend.ts';
import { newRequest, saveAgentSession } from '../workspace-agent/ledger.ts';
import { supervisorTools } from './tools.ts';
import { makeReadTools, type ReadToolDeps } from './tools-read.ts';

assert.ok(process.env.SHEPHRD_DATA_DIR, 'run through `npm test` (SHEPHRD_DATA_DIR must be a temp dir)');

// A fixture fleet: two Workspaces, no herdr, no network.
const plan = (workspaceId: string, over: Partial<ProjectPlan> = {}): ProjectPlan =>
  ({
    orchestratorId: 'o1',
    workspaceId,
    title: 'Share links',
    status: 'running',
    waves: [{ n: 1, summary: 's', status: 'running', note: null, todos: [{ id: 't1', status: 'merged' }, { id: 't2', status: 'running' }] }],
    pullRequests: [
      { number: 7, title: 'mine', url: 'https://github.com/acme/app/pull/7', detail: null, state: 'review', additions: 1, deletions: 1 },
      { number: 9, title: 'foreign', url: 'https://github.com/other/thing/pull/9', detail: null, state: 'review', additions: 1, deletions: 1 },
    ],
    finalPr: null,
    ...over,
  }) as unknown as ProjectPlan;

const session = (workspaceId: string, over: Partial<Orchestrator> = {}): Orchestrator =>
  ({ id: 'o1', workspaceId, name: 'share-links', leadPaneId: 'p1', level: 'project', status: 'working', needsYou: false, lastActivityAt: 5000, plan: plan(workspaceId), phase: 'working', spawned: [], ...over }) as unknown as Orchestrator;

const workspace = (id: string, over: Partial<Workspace> = {}): Workspace =>
  ({ id, name: `name-${id}`, root: `/r/${id}`, orchestrators: [], workspaceAgentId: null, workspaceAgent: { workspaceId: id, harness: 'claude', sessionId: null, status: 'idle', approval: null, queued: 0, error: null, lastActivityAt: 1000 }, closedSessions: [], scheduled: { reminders: [], routines: [] }, ...over }) as unknown as Workspace;

const wA = workspace('rdA', { orchestrators: [session('rdA'), session('rdA', { id: 'o2', name: 'blocked', needsYou: true, lastActivityAt: 9000, plan: null })] });
const wB = workspace('rdB');
const fleet = { state: { workspaces: [wA, wB] } } as unknown as Fleet;

const deps: ReadToolDeps = {
  repos: async (root) => new Set(root === '/r/rdA' ? ['acme/app'] : []),
  gh: () => ({
    owners: async () => ({ status: 'signed-in' as const, viewer: 'octo', owners: [{ login: 'octo', name: null, avatarUrl: null, kind: 'user' as const, access: 'ok' as const, accessHint: null, accessUrl: null }] }),
    repos: async (owner: string) => ({
      truncated: false,
      repos: Array.from({ length: 40 }, (_, i) => ({ fullName: `${owner}/repo${i}`, owner, name: `repo${i}`, description: i === 3 ? 'the special one' : null, private: false, fork: false, archived: false, pushedAt: 1, defaultBranch: 'main', workspace: null })),
    }),
  }),
  known: () => [{ root: '/r/old', name: 'old', lastSeenAt: 42 }],
};

const tools = makeReadTools({ fleet, mode: () => 'on' }, deps);
async function run(name: string, args: Record<string, unknown> = {}) {
  const t = tools.find((x) => x.name === name);
  assert.ok(t, `tool ${name}`);
  const out = await t.run(args as never);
  return out.content[0]!.type === 'text' ? (out.content[0] as { text: string }).text : '';
}
const runJson = async (name: string, args: Record<string, unknown> = {}) => JSON.parse(await run(name, args));

describe('Supervisor read tools', () => {
  it('registers exactly the seven read tools in the Supervisor registry', () => {
    const names = ['list_workspaces', 'read_workspace', 'read_workspace_agent', 'standup', 'list_open_cards', 'list_known_workspaces', 'list_repos'];
    assert.deepEqual(tools.map((t) => t.name), names);
    const registered = supervisorTools({ fleet, mode: () => 'on' }).map((t) => t.name);
    for (const n of names) assert.ok(registered.includes(n), n);
  });

  it('list_workspaces: name, root, repo, agent state, Sessions, cards, last activity', async () => {
    const list = await runJson('list_workspaces');
    assert.equal(list.length, 2);
    const a = list.find((w: any) => w.id === 'rdA');
    assert.deepEqual(
      { name: a.name, root: a.root, repos: a.repos, workspaceAgent: a.workspaceAgent, sessions: a.sessions, sessionsNeedingYou: a.sessionsNeedingYou, openCards: a.openCards, lastActivityAt: a.lastActivityAt },
      { name: 'name-rdA', root: '/r/rdA', repos: ['acme/app'], workspaceAgent: 'idle', sessions: 2, sessionsNeedingYou: 1, openCards: 0, lastActivityAt: 9000 },
    );
    const b = list.find((w: any) => w.id === 'rdB');
    assert.deepEqual([b.sessions, b.repos, b.lastActivityAt], [0, [], 1000]);
  });

  it('read_workspace: Sessions with plan progress, PRs only from its own repo, open requests', async () => {
    const r = newRequest('rdA', 'Add share links', null);
    r.prs = [{ url: 'https://github.com/acme/app/pull/7', number: 7, title: null }, { url: 'https://github.com/other/thing/pull/9', number: 9, title: null }];
    (await import('../workspace-agent/ledger.ts')).saveRequest(r);
    const w = await runJson('read_workspace', { id: 'rdA' });
    assert.equal(w.sessions.length, 2);
    assert.deepEqual(w.sessions[0].plan, { title: 'Share links', status: 'running', todosMerged: 1, todos: 2 });
    assert.equal(w.sessions[1].plan, null);
    assert.deepEqual(w.prs.map((p: any) => p.number), [7], 'the other repo\'s PR is left out');
    assert.equal(w.openRequests.length, 1);
    assert.deepEqual(w.openRequests[0].prs, ['https://github.com/acme/app/pull/7']);
    assert.equal(w.standup, null);
    assert.deepEqual(await runJson('read_workspace', { id: 'name-rdA' }).then((x) => x.id), 'rdA', 'by name too');
  });

  it('read_workspace: a Workspace with no known repo shows no PRs with URLs from elsewhere', async () => {
    const fb = { state: { workspaces: [workspace('rdC', { root: '/r/rdC', orchestrators: [session('rdC')] })] } } as unknown as Fleet;
    const t = makeReadTools({ fleet: fb, mode: () => 'on' }, deps).find((x) => x.name === 'read_workspace')!;
    const out = JSON.parse(((await t.run({ id: 'rdC' } as never)).content[0] as { text: string }).text);
    assert.deepEqual(out.prs, []);
  });

  it('read_workspace and friends answer an unknown id with the open ones', async () => {
    for (const n of ['read_workspace', 'read_workspace_agent', 'standup']) assert.match(await run(n, { id: 'nope' }), /No Workspace "nope"\. Open ones: rdA/);
  });

  it('standup: reads the cache only (no model), one or all', async () => {
    db.prepare(`INSERT OR REPLACE INTO workspace_standups (workspace_id, fingerprint, generated_at, json) VALUES (?, ?, ?, ?)`).run(
      'rdA',
      'fp',
      777,
      JSON.stringify({ workspaceId: 'rdA', fingerprint: 'fp', generatedAt: 777, source: 'model', words: { done: ['Merged https://github.com/acme/app/pull/7', 'Merged https://github.com/other/thing/pull/9'], doing: [], blocked: ['token sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789'], next: [] } }),
    );
    const one = await runJson('standup', { id: 'rdA' });
    assert.equal(one.standup.generatedAt, 777);
    assert.equal(one.standup.source, 'model');
    assert.match(one.standup.done[0], /acme\/app\/pull\/7/);
    assert.doesNotMatch(JSON.stringify(one), /other\/thing\/pull\/9|abcdefghijklmnopqrstuvwxyz0123456789/, 'foreign PR links and secrets are redacted');
    const all = await runJson('standup');
    assert.deepEqual(all.map((s: any) => [s.workspaceId, s.standup !== null]), [['rdA', true], ['rdB', false]]);
  });

  it('list_open_cards: open decisions across Workspaces, read-only', async () => {
    const { saveRequest } = await import('../workspace-agent/ledger.ts');
    const r = newRequest('rdB', 'Merge #24?', null);
    r.chat = { kind: 'decision', question: 'Merge #24?', refs: [], choices: [{ key: 'merge', label: 'Merge' }], anchor: { paneId: 'agent:rdB' } } as never;
    r.status = 'review';
    saveRequest(r);
    const cards = await runJson('list_open_cards');
    assert.deepEqual(cards.map((c: any) => c.workspaceId), ['rdB']);
    assert.equal(cards[0].cards[0].title, 'Merge #24?');
    assert.ok(!tools.some((t) => /resolve|answer|decide/.test(t.name)), 'no write tool is registered');
  });

  it('list_known_workspaces and list_repos', async () => {
    assert.deepEqual(await runJson('list_known_workspaces'), [{ root: '/r/old', name: 'old', lastSeenAt: 42 }]);
    const owners = await runJson('list_repos');
    assert.deepEqual([owners.status, owners.viewer, owners.owners[0].login], ['signed-in', 'octo', 'octo']);
    const repos = await runJson('list_repos', { owner: 'octo' });
    assert.equal(repos.total, 40);
    assert.equal(repos.repos.length, 30, 'bounded');
    assert.equal(repos.truncated, true);
    const hit = await runJson('list_repos', { owner: 'octo', query: 'special' });
    assert.deepEqual(hit.repos.map((r: any) => r.fullName), ['octo/repo3']);
  });

  it('list_repos reports a gh failure as text, not a throw', async () => {
    const bad = makeReadTools({ fleet, mode: () => 'on' }, { ...deps, gh: () => ({ owners: async () => { throw new Error('gh is signed out'); }, repos: async () => { throw new Error('x'); } }) });
    const out = await bad.find((t) => t.name === 'list_repos')!.run({} as never);
    assert.match((out.content[0] as { text: string }).text, /signed out/);
  });

  it('read_workspace_agent: last turns, redacted and capped', async () => {
    const root = '/r/rdA';
    const sid = 'sup-t4-redact';
    const dir = path.join(config.claudeProjectsDir, root.replace(/[^a-zA-Z0-9]/g, '-'));
    fs.mkdirSync(dir, { recursive: true });
    const secret = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEF';
    const lines: string[] = [];
    for (let i = 0; i < 6; i++) lines.push(userLine(i === 4 ? `use key ${secret} please` : `question ${i}`, 1000 + i * 10), assistantLine(i === 5 ? `done ${'x'.repeat(5000)} DB_PASSWORD=hunter2hunter2` : `answer ${i}`, 1001 + i * 10));
    fs.writeFileSync(path.join(dir, `${sid}.jsonl`), `${lines.join('\n')}\n`);
    saveAgentSession('rdA', sid, root);

    const out = await runJson('read_workspace_agent', { id: 'rdA', limit: 4 });
    assert.equal(out.turns.length, 4);
    assert.deepEqual(out.turns.map((t: any) => t.role), ['user', 'assistant', 'user', 'assistant']);
    const raw = JSON.stringify(out);
    assert.doesNotMatch(raw, /sk-ant-api03-abcdefghijklmnopqrstuvwxyz/, 'API key redacted');
    assert.doesNotMatch(raw, /hunter2hunter2/, 'env-style secret redacted');
    assert.match(raw, /\[redacted\]/);
    assert.ok(out.turns.every((t: any) => t.text.length <= 1201), 'each turn is capped');
    assert.ok(out.turns[3].text.endsWith('…'));

    const none = await runJson('read_workspace_agent', { id: 'rdB' });
    assert.deepEqual(none.turns, []);
  });
});
