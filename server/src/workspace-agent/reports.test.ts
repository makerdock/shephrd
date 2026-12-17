import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { Orchestrator, SpawnedAgent } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import type { WorkspaceAgents } from './agent.ts';
import { Activity } from './activity.ts';
import type { ReportQueue } from './report-queue.ts';
import { kindOfText, routeOf, WINDOW_MS } from './report-router.ts';
import { wireReports } from './reports.ts';

// A fleet run's Workers live in their own herdr worktree workspaces (`wJ:p1`), not in their Session's (`w2`). Their facts
// were scope-checked by that pane id, read as "another Workspace" and dropped (prod: `[reports] dropped a fact about
// wJ:p1 routed to Workspace w2`), so the Workspace agent never heard its Workers were blocked, finished or gone.

const session = (id: string, workspaceId: string): Orchestrator =>
  ({ id, name: 'Fleet on Instabox', workspaceId, leadPaneId: id.replace(':t', ':p'), level: 'project', spawned: [] }) as unknown as Orchestrator;
const worker = (paneId: string, workspaceId: string): SpawnedAgent =>
  ({ paneId, workspaceId, role: 'task', harness: 'claude', status: 'working', topic: 'T3: tool images' }) as unknown as SpawnedAgent;

function setup(workspaceIds: string[]) {
  const fleet = new EventEmitter() as EventEmitter & { state: unknown; orchestrators: () => Orchestrator[] };
  const orchestrators: Orchestrator[] = [];
  fleet.state = { workspaces: workspaceIds.map((id) => ({ id, orchestrators: [] })) };
  fleet.orchestrators = () => orchestrators;
  const reports = new Map<string, string[]>();
  const agents = { get: (ws: string) => ({ report: (text: string) => reports.set(ws, [...(reports.get(ws) ?? []), text]) }) };
  const warnings: string[] = [];
  const warn = mock.method(console, 'warn', (msg: string) => void warnings.push(msg));
  const note = wireReports(fleet as unknown as Fleet, agents as unknown as WorkspaceAgents);
  return { fleet, agents, orchestrators, reports, warnings, note, done: () => warn.mock.restore() };
}

const BATCH = 46_000;

test("a Worker in its own herdr worktree workspace reaches its Session's Workspace agent", () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const t = setup(['w1', 'w2']);
    const o = session('w2:t4', 'w2');
    t.orchestrators.push(o);
    t.fleet.emit('worker-status', { orchestrator: o, worker: worker('wJ:p1', 'wJ'), from: 'working', to: 'blocked' });
    t.fleet.emit('worker-gone', { paneId: 'wK:p1', orchestratorId: 'w2:t4' });
    mock.timers.tick(BATCH);
    const said = (t.reports.get('w2') ?? []).join('\n');
    assert.match(said, /wJ:p1.*is blocked/);
    assert.match(said, /Worker wK:p1 .* is gone/);
    assert.deepEqual(t.warnings, []);
    t.done();
  } finally {
    mock.timers.reset();
  }
});

test("a fact about another Shephrd Workspace's Session is still dropped, and warned about once", () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const t = setup(['w1', 'w2', 'w3']);
    // Routed to w2, but the tab is w3's.
    for (let i = 0; i < 3; i++) t.note('w2', 'w3:t1', `"other" [w3:t1] ended a turn ${i}.`);
    // A Worker whose Session is w3's, routed to w2.
    t.fleet.emit('worker-status', { orchestrator: { ...session('w3:t1', 'w3'), workspaceId: 'w2' }, worker: worker('wJ:p1', 'wJ'), from: null, to: 'working' });
    mock.timers.tick(BATCH);
    assert.equal(t.reports.get('w2'), undefined);
    assert.equal(t.warnings.length, 1, t.warnings.join('\n'));
    assert.match(t.warnings[0]!, /w3:t1 .*Workspace w3.* routed to Workspace w2/);
    t.done();
  } finally {
    mock.timers.reset();
  }
});

test('a stale ref whose herdr workspace is gone is ignored quietly', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const t = setup(['w1', 'w2']);
    // `wZ` is no Shephrd Workspace (closed, or a worktree that's gone) and nothing ties `wZ:t9` to w2.
    t.note('w2', 'wZ:t9', '"old" [wZ:t9] was closed.');
    mock.timers.tick(BATCH);
    assert.equal(t.reports.get('w2'), undefined);
    assert.deepEqual(t.warnings, []);
    t.done();
  } finally {
    mock.timers.reset();
  }
});

// Every fact's route, at its source: what comes as a `[report]` and when, and what waits for the next turn. The text reads
// back as a kind of the same route, so the backtest (scripts/backtest-report-router.ts) judges what the server does.
test('urgent, normal and late facts are reported in their time; bookkeeping is held', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const t = setup(['w2']);
  try {
    const o = { ...session('w2:t4', 'w2'), session: { branch: 'feat/x', requestId: null }, agents: [{ paneId: 'w2:p4', status: 'idle' }] } as unknown as Orchestrator;
    t.orchestrators.push(o);
    const fleet = t.fleet as unknown as { lastMessage: () => Promise<string>; orchestratorOf: () => Orchestrator; refreshNow: () => void; emit: (e: string, x: unknown) => void };
    let said = 'All done.';
    fleet.lastMessage = async () => said;
    fleet.orchestratorOf = () => o;
    fleet.refreshNow = () => {};
    const activity = new Activity(t.fleet as unknown as Fleet, t.note);
    const digest = (t.agents as unknown as { digest: ReportQueue }).digest;
    const lead = { paneId: 'w2:p4' };
    const turn = (to: string) => fleet.emit('agent-status', { orchestrator: o, agent: lead, from: 'working', to });
    const bash = (input: string, output = '') => activity.record({ event: 'PostToolUse', paneId: 'w2:p4', tool: 'Bash', input, output });
    const cases: [string, () => void, 'urgent' | 'normal' | 'late' | 'routine'][] = [
      ['blocked', () => turn('blocked'), 'urgent'],
      ['question', () => { said = 'Which one do you want?'; turn('idle'); }, 'urgent'],
      ['turn end', () => { said = 'All done.'; turn('idle'); }, 'normal'],
      ['turn end, still running', () => { (o.spawned as unknown[]).push(worker('w2:p9', 'w2')); turn('idle'); }, 'routine'],
      ['question, still running', () => { said = 'Which one do you want?'; turn('idle'); }, 'urgent'],
      ['turn end, plan open but nobody working', () => { said = 'Wave 1 is in.'; o.spawned.length = 0; Object.assign(o, { plan: { status: 'running', waves: [] } }); turn('idle'); }, 'normal'],
      ['worker gone, others left', () => { Object.assign(o, { plan: null }); o.spawned.push(worker('w2:p9', 'w2')); fleet.emit('worker-gone', { paneId: 'w2:p8', orchestratorId: o.id }); }, 'routine'],
      ['last worker gone', () => { o.spawned.length = 0; fleet.emit('worker-gone', { paneId: 'w2:p9', orchestratorId: o.id }); }, 'normal'],
      ['worker started', () => fleet.emit('worker-status', { orchestrator: o, worker: worker('w2:p9', 'w2'), from: null, to: 'working' }), 'routine'],
      ['worker turn', () => fleet.emit('worker-status', { orchestrator: o, worker: worker('w2:p9', 'w2'), from: 'working', to: 'idle' }), 'routine'],
      ['worker blocked', () => fleet.emit('worker-status', { orchestrator: o, worker: worker('w2:p9', 'w2'), from: 'working', to: 'blocked' }), 'urgent'],
      ['opened', () => fleet.emit('orchestrator-added', { orchestrator: o }), 'routine'],
      ['stuck tab', () => fleet.emit('cloud-link-escalated', { paneId: o.leadPaneId, kind: 'stuck', detail: 'Lost.' }), 'urgent'],
      ['box deleted', () => fleet.emit('cloud-link-escalated', { paneId: o.leadPaneId, kind: 'deleted', detail: '' }), 'late'],
      ['closed', () => fleet.emit('orchestrator-removed', { id: o.id, name: o.name, workspaceId: 'w2' }), 'routine'],
      ['commit', () => bash('git commit -m "fix: x"'), 'routine'],
      ['push', () => bash('git push'), 'routine'],
      ['tests fail', () => bash('npm test', 'fail 2'), 'late'],
      ['permission', () => activity.record({ event: 'Notification', paneId: 'w2:p4', message: 'Claude needs your permission' }), 'urgent'],
      ['waiting', () => activity.record({ event: 'Notification', paneId: 'w2:p4', message: 'Claude is waiting for your input' }), 'normal'],
    ];
    for (const [name, emit, route] of cases) {
      t.reports.clear();
      emit();
      await new Promise((r) => setImmediate(r));
      const seen = () => t.reports.get('w2')?.length ?? 0;
      if (route !== 'routine') {
        const ms = WINDOW_MS[route];
        mock.timers.tick(ms - 1);
        assert.equal(seen(), 0, `${name}: not before its window`);
        mock.timers.tick(1);
        assert.equal(seen(), 1, `${name}: reported`);
        assert.equal(digest.takeDigest('w2'), '', name);
        // The last Worker gone reads like any other: only the server knows it was the last (the backtest counts them).
        if (name !== 'last worker gone') assert.equal(routeOf(kindOfText(t.reports.get('w2')![0]!)!), route, name);
      } else {
        mock.timers.tick(60_000);
        assert.equal(seen(), 0, `${name}: wakes nobody`);
        const held = digest.takeDigest('w2').split('\n').at(-1)!.replace(/^- \d+m ago: /, '');
        assert.equal(routeOf(kindOfText(held)!), 'routine', `${name}: ${held}`);
        digest.settle('w2', true);
      }
    }
    // The box goes while its Session is being closed: the echo of that close, not news.
    t.reports.clear();
    fleet.emit('cloud-link-escalated', { paneId: o.leadPaneId, kind: 'deleted', detail: '' });
    mock.timers.tick(9_000);
    fleet.emit('orchestrator-removed', { id: o.id, name: o.name, workspaceId: 'w2' });
    mock.timers.tick(60_000);
    assert.equal(t.reports.get('w2'), undefined);
    assert.match(digest.takeDigest('w2'), /was deleted[\s\S]*was closed/);
  } finally {
    t.done();
    mock.timers.reset();
  }
});
