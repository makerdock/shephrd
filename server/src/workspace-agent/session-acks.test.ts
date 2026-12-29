import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { Orchestrator } from '@shephrd/shared';

/**
 * The Workspace agent's Session tools answer before the work is done (background-work.ts, session-sends.ts): over a fake
 * herdr socket, real git repos and the fake box provider. No real herdr, box or agent.
 */
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'acks-')));
process.env.SHEPHRD_DATA_DIR = path.join(tmp, 'data');
process.env.HERDR_SOCKET_PATH = path.join(tmp, 'h.sock');
Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' });

const { orchestratorTools } = await import('./orchestrator-tools.ts');
type Ops = NonNullable<Parameters<typeof orchestratorTools>[1]>;
const { closeInBackground, closeSession, sendInBackground, spawnSession, worktreeDir } = await import('./sessions.ts');
const { reopenSession } = await import('./archive.ts');
const { openWork, reportInterrupted, workCount } = await import('./background-work.ts');
const { pendingSends } = await import('./session-sends.ts');
const { closedTab, getClosed, recordClosed } = await import('./archive.ts');
const { getRequest, newRequest } = await import('./ledger.ts');
const { getRecord } = await import('../store/session-records.ts');
const { HerdrError } = await import('../herdr/client.ts');
const { cloud } = await import('../cloud/session.ts');
const { markAgentAlive } = await import('../cloud/agent-live.ts');
const { FakeProvider } = await import('../cloud/provider.ts');
const { instanceId } = await import('../cloud/instance-id.ts');
const { config } = await import('../config.ts');
const { db } = await import('../store/db.ts');
const { oneWorktreeAdd } = await import('../worktrees/git.ts');

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const until = async (ok: () => boolean, what: string) => {
  for (let i = 0; i < 1000; i++) {
    if (ok()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail(`timed out: ${what}`);
};
const never = () => new Promise<never>(() => {});

// herdr as far as these paths go. `hold` keeps a method's answers back until it resolves.
const calls: string[] = [];
let hold: Record<string, Promise<unknown>> = {};
let refuse: Record<string, string> = {};
let paneStatus = 'idle';
let tabs: string[] = [];
let names: string[] = [];
let made = 0;
/** Starting a Session: an agent takes 60 ms to come up, its name shows after that, and a name already used is refused. */
async function launching(method: string, params: Record<string, string>): Promise<Record<string, unknown> | null> {
  if (method === 'session.snapshot') return { result: { snapshot: { agents: names.map((name) => ({ name })), panes: [], tabs: [], workspaces: [] } } };
  if (method === 'tab.create') return { result: { tab: { tab_id: `w1:new${++made}` }, root_pane: { pane_id: `w1:np${made}` } } };
  if (method === 'agent.get' && params.target?.startsWith('w1:np')) return { result: { agent: { agent: 'claude', agent_status: 'working' } } };
  if (method !== 'agent.start') return null;
  await new Promise((r) => setTimeout(r, 60));
  if (names.includes(params.name!)) return { error: { code: 'agent_name_taken', message: `${params.name} is taken` } };
  names.push(params.name!);
  return { result: {} };
}
const herdr = net.createServer((s) => {
  s.setEncoding('utf8');
  s.on('error', () => {});
  s.on('data', (d: string) => {
    void (async () => {
      const { id, method, params } = JSON.parse(d) as { id: string; method: string; params: Record<string, string> };
      calls.push(method === 'agent.prompt' ? `prompt ${params.text}` : method);
      await hold[method];
      const answer = (await launching(method, params)) ?? (refuse[method]
        ? { error: { code: refuse[method], message: 'no' } }
        : { result: method === 'pane.get' ? { pane: { tokens: {}, agent_status: paneStatus } } : method.startsWith('agent.') ? { agent: { agent_status: 'working' } } : {} });
      if (method === 'tab.close' && !refuse[method]) tabs = tabs.filter((t) => t !== params.tab_id);
      if (!s.destroyed) s.write(`${JSON.stringify({ id, ...answer })}\n`);
    })();
  });
});
await new Promise<void>((r) => herdr.listen(process.env.HERDR_SOCKET_PATH!, r));
// Never what keeps the process up; test-setup.ts removes `tmp`.
herdr.unref();

const root = path.join(tmp, 'app');
fs.mkdirSync(root);
git(root, 'init', '-qb', 'main');
git(root, 'commit', '-qm', 'one', '--allow-empty');
git(root, 'remote', 'add', 'origin', 'https://github.com/acme/app.git');
git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
git(root, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');

let n = 0;
let sessions: Orchestrator[] = [];
let reports: string[] = [];
const report = (m: string) => void reports.push(m);

function session(over: { path?: string; box?: string; status?: string } = {}): Orchestrator {
  const id = `w1:t${++n}`;
  tabs.push(id);
  const pane = `w1:p${n}`;
  const o = {
    id, workspaceId: 'w1', name: `S${n}`, level: 'project', status: over.status ?? 'idle', needsYou: false, leadPaneId: pane, spawned: [], plan: null,
    agents: [{ paneId: pane, cwd: over.path ?? root, kind: 'claude', status: over.status ?? 'idle', sessionId: `sess-${n}` }],
    session: { inTab: true, herdrWorkspaceId: 'w1', branch: over.path ? `feat/s${n}` : over.box ? 'feat/box' : null, path: over.path ?? root, requestId: null, ...(over.box ? { cloud: { box: over.box } } : {}) },
  } as unknown as Orchestrator;
  sessions.push(o);
  return o;
}
const worktree = () => {
  const dir = worktreeDir('app', `feat/s${n + 1}`);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  git(root, 'worktree', 'add', '-qb', `feat/s${n + 1}`, dir, 'main');
  return fs.realpathSync(dir);
};
const fleet = { state: { workspaces: [{ id: 'w1', root, name: 'app' }], herdrConnected: true }, snapshot: { panes: [], agents: [] }, transcriptSessionOf: () => null, orchestrators: () => sessions, content: async () => null, refreshNow: () => {} } as never;
const tools = (ops: Partial<Ops> = {}) => {
  const ctx = { workspaceId: 'w1', fleet, ws: () => ({ id: 'w1', name: 'app', root, orchestrators: sessions }) as never, findSession: (ref: string) => sessions.find((o) => o.id === ref), activity: () => null, report };
  const real: Ops = {
    resolveRunner: async () => ({ runner: 'local', reason: 'test', chosenBy: 'orchestrator' }) as never,
    spawn: never as never,
    admit: (async (_w: unknown, start: () => Promise<unknown>) => ({ queued: false, result: await start() })) as never,
    send: sendInBackground,
    close: closeInBackground,
    reopen: reopenSession,
  };
  const defs = orchestratorTools(ctx, { ...real, ...ops });
  return async (name: string, args: Record<string, unknown>) => {
    const out = (await defs.find((d) => d.name === name)!.run(args)).content[0] as { text: string };
    try {
      return JSON.parse(out.text) as Record<string, unknown>;
    } catch {
      return { text: out.text };
    }
  };
};
const rows = () => (db.prepare(`SELECT COUNT(*) AS n FROM background_work`).get() as { n: number }).n;

beforeEach(() => {
  calls.length = 0;
  hold = {};
  refuse = {};
  paneStatus = 'idle';
  reports = [];
  sessions = [];
});

describe('send_to_session', () => {
  it('answers with the request id before a delivery that never ends', async () => {
    const o = session();
    const call = tools({ send: (s, p, r, d) => sendInBackground(s, p, r, { ...d, deliver: never, limitMs: 50 }) });
    const out = await call('send_to_session', { session: o.id, prompt: 'please rebase', request: 'Rebase it' });
    assert.equal(out.sent, o.id);
    assert.equal(out.accepted, true);
    assert.equal(getRequest(out.requestId as string)?.status, 'open', 'the ledger has it, not yet with the Session');
    assert.equal(pendingSends(o.id), 1);
    // The backstop: a delivery that hangs is reported as unknown, and doesn't hold the Session's messages for good.
    await until(() => reports.length === 1, 'the limit');
    assert.match(reports[0]!, new RegExp(`Your message to "${o.name}" \\[${o.id}\\], "please rebase" may not have arrived`));
    assert.equal(pendingSends(o.id), 0);
  });

  it('over herdr: typed in order, one at a time, silent, and linked on the ledger', async () => {
    const o = session();
    const other = session();
    let go!: (v?: unknown) => void;
    hold = { 'agent.prompt': new Promise((r) => (go = r)) };
    const call = tools();
    const first = await call('send_to_session', { session: o.id, prompt: 'one', request: 'The ask' });
    const second = await call('send_to_session', { session: o.id, prompt: 'two' });
    assert.equal(second.ahead, 1);
    await call('send_to_session', { session: other.id, prompt: 'elsewhere' });
    const typed = () => calls.filter((c) => c.startsWith('prompt '));
    await until(() => typed().length === 2, 'the first of each Session');
    assert.ok(!typed().some((c) => c.includes('two')), 'the second waits for the first; another Session does not');
    go();
    await until(() => pendingSends(o.id) + pendingSends(other.id) === 0, 'delivered');
    assert.deepEqual(typed().filter((c) => !c.includes('elsewhere')), ['prompt [from the Workspace agent] one', 'prompt [from the Workspace agent] two']);
    assert.deepEqual(reports, []);
    assert.equal(rows(), 0);
    const req = getRequest(first.requestId as string)!;
    assert.equal(req.status, 'in-progress');
    assert.deepEqual(req.sessions.map((s) => s.orchestratorId), [o.id]);
  });

  it('the same message while it is still waiting is not sent twice', async () => {
    const o = session();
    let go!: (v?: unknown) => void;
    hold = { 'agent.prompt': new Promise((r) => (go = r)) };
    const call = tools();
    const a = await call('send_to_session', { session: o.id, prompt: 'same', request: 'r' });
    const b = await call('send_to_session', { session: o.id, prompt: 'same', request: 'r' });
    assert.equal(b.duplicate, true);
    assert.equal(b.requestId, a.requestId);
    go();
    await until(() => pendingSends(o.id) === 0, 'delivered');
    assert.equal(calls.filter((c) => c.startsWith('prompt ')).length, 1);
  });

  it('a failure is one report that quotes it, and what was behind it is not sent', async () => {
    const o = session();
    refuse = { 'agent.prompt': 'agent_blocked' };
    const call = tools();
    const a = await call('send_to_session', { session: o.id, prompt: 'first thing', request: 'A' });
    await call('send_to_session', { session: o.id, prompt: 'then this' });
    await until(() => pendingSends(o.id) === 0, 'failed');
    assert.equal(reports.length, 1);
    assert.match(reports[0]!, /"first thing" was not delivered: no\. The message after it was not sent either: "then this"\. Nothing retries it/);
    assert.equal(calls.filter((c) => c.startsWith('prompt ')).length, 1);
    assert.equal(getRequest(a.requestId as string)?.status, 'cancelled', 'a request no Session ever had');
    assert.equal(rows(), 0);
    // Sent again under the same request: it is open again.
    refuse = {};
    await call('send_to_session', { session: o.id, prompt: 'first thing', requestId: a.requestId });
    await until(() => pendingSends(o.id) === 0, 'delivered');
    assert.equal(getRequest(a.requestId as string)?.status, 'in-progress');
  });

  it('typed but not seen picked up is reported once, and the next message still goes', async () => {
    const o = session();
    const sent: string[] = [];
    const call = tools({ send: (s, p, r, d) => sendInBackground(s, p, r, { ...d, deliver: async (_o, t) => (sent.push(t), t === 'a' ? 'unconfirmed' : 'picked_up') }) });
    await call('send_to_session', { session: o.id, prompt: 'a' });
    await call('send_to_session', { session: o.id, prompt: 'b' });
    await until(() => pendingSends(o.id) === 0, 'delivered');
    assert.deepEqual(sent, ['a', 'b']);
    assert.equal(reports.length, 1);
    assert.match(reports[0]!, /"a" was typed, but its agent hasn't been seen picking it up/);
  });

  it('a box that may have the message is said to, and an existing request keeps its state', async () => {
    const o = session();
    const req = newRequest('w1', 'old', null);
    const call = tools({ send: (s, p, r, d) => sendInBackground(s, p, r, { ...d, deliver: async () => Promise.reject(new HerdrError('box_unconfirmed', "its agent hasn't taken it.")) }) });
    await call('send_to_session', { session: o.id, prompt: 'x', requestId: req.id });
    await until(() => reports.length === 1, 'reported');
    assert.match(reports[0]!, /may not have arrived: its agent hasn't taken it\. Check with read_session/);
    assert.equal(getRequest(req.id)?.status, 'in-progress');
  });

  it('a delivery given up on never types later, and nothing overtakes one that is still typing', async () => {
    // Held by a close from the app that takes longer than the limit and is then refused.
    const dir = worktree();
    fs.writeFileSync(path.join(dir, 'new.txt'), 'x');
    const o = session({ path: dir });
    const typed: string[] = [];
    let end!: (v: 'picked_up') => void;
    const call = tools({ send: (s, p, r, d) => sendInBackground(s, p, r, { ...d, limitMs: 40, deliver: (_o, t) => (typed.push(t), t === 'slow' ? new Promise((res) => (end = res)) : Promise.resolve('picked_up')) }) });
    let release!: (v?: unknown) => void;
    const slow = { ...(fleet as object), content: () => new Promise((r) => (release = r)) } as never;
    fs.rmSync(path.join(dir, 'new.txt'));
    refuse = { 'tab.close': 'error' };
    await call('send_to_session', { session: o.id, prompt: 'stale' });
    const closing = closeSession(slow, o, { reason: 'closed from the app', stop: true });
    await until(() => reports.length === 1, 'the limit');
    assert.match(reports[0]!, /"stale" was not delivered: /);
    release(null);
    await assert.rejects(closing);
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(typed, [], 'reported as not sent, so it must not be');

    // One that began typing and outlives the limit: the next message waits for it.
    await call('send_to_session', { session: o.id, prompt: 'slow' });
    await until(() => reports.length === 2, 'the limit');
    assert.match(reports[1]!, /"slow" may not have arrived/);
    await call('send_to_session', { session: o.id, prompt: 'next' });
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(typed, ['slow']);
    end('picked_up');
    await until(() => pendingSends(o.id) === 0, 'sent');
    assert.deepEqual(typed, ['slow', 'next']);
    assert.equal(reports.length, 2);
  });

  it('a connection to herdr lost mid-request may have delivered; one never made did not', async () => {
    const errors = [new HerdrError('socket', 'read ECONNRESET', 'ECONNRESET'), new HerdrError('socket', 'connect ENOENT', 'ENOENT')];
    const call = tools({ send: (s, p, r, d) => sendInBackground(s, p, r, { ...d, deliver: async () => Promise.reject(errors.shift()) }) });
    await call('send_to_session', { session: session().id, prompt: 'x' });
    await until(() => reports.length === 1, 'reset');
    await call('send_to_session', { session: session().id, prompt: 'x' });
    await until(() => reports.length === 2, 'no socket');
    assert.match(reports[0]!, /may not have arrived/);
    assert.match(reports[1]!, /was not delivered/);
  });

  it('refuses at once: unknown, empty, blocked (asking herdr when the fleet says so), a start still running', async () => {
    const call = tools();
    assert.match((await call('send_to_session', { session: 'nope', prompt: 'x' })).text as string, /No Session "nope"/);
    const o = session({ status: 'blocked' });
    assert.match((await call('send_to_session', { session: o.id, prompt: '  ' })).text as string, /empty/);
    paneStatus = 'blocked';
    assert.match((await call('send_to_session', { session: o.id, prompt: 'x' })).text as string, /is blocked, waiting on a prompt/);
    assert.equal(pendingSends(o.id), 0);
    paneStatus = 'idle'; // the fleet state is behind: herdr knows better
    assert.equal((await call('send_to_session', { session: o.id, prompt: 'x' })).accepted, true);
    const spawn = await call('spawn_session', { title: 'Hanging', kind: 'feature', outcome: 'pr', prompt: 'p', request: 'r' });
    assert.match((await call('send_to_session', { session: spawn.id, prompt: 'x' })).text as string, /Session "Hanging" .* is still being worked on/);
    await until(() => pendingSends(o.id) === 0, 'delivered');
  });
});

describe('close_session', () => {
  it('refuses while a message is on its way; a close from the app goes ahead and the rest is reported', async () => {
    const o = session();
    let go!: (v: 'picked_up') => void;
    const sent: string[] = [];
    const call = tools({ send: (s, p, r, d) => sendInBackground(s, p, r, { ...d, deliver: (_o, t) => (sent.push(t), new Promise((res) => (go = res))) }) });
    await call('send_to_session', { session: o.id, prompt: 'one' });
    await call('send_to_session', { session: o.id, prompt: 'two' });
    const no = await call('close_session', { session: o.id, reason: 'done' });
    assert.equal(no.closed, false);
    assert.match(no.reason as string, /2 messages from you still being delivered/);
    assert.equal((await closeSession(fleet, o, { reason: 'merged', auto: true })).closed, false, 'auto-close too');
    await until(() => sent.length === 1, 'the first started');
    assert.equal((await closeSession(fleet, o, { reason: 'closed from the app', stop: true })).closed, true);
    go('picked_up');
    await until(() => pendingSends(o.id) === 0, 'accounted for');
    assert.deepEqual(sent, ['one']);
    assert.equal(reports.length, 1);
    assert.match(reports[0]!, /"two" was not delivered: the Session was closed first/);
  });

  it('a message or a second close during a close is refused', async () => {
    const o = session();
    let go!: (v?: unknown) => void;
    hold = { 'tab.close': new Promise((r) => (go = r)) };
    const call = tools();
    assert.equal((await call('close_session', { session: o.id, reason: 'done' })).closed, true);
    assert.match((await call('send_to_session', { session: o.id, prompt: 'x' })).text as string, /is being closed/);
    assert.match((await call('close_session', { session: o.id, reason: 'again' })).reason as string, /already being closed/);
    go();
    await until(() => workCount() <= 1, 'torn down'); // (the hanging spawn above stays)
    assert.deepEqual(reports, []);
  });

  it('a message waiting while a close is tried and refused still goes', async () => {
    const dir = worktree();
    fs.writeFileSync(path.join(dir, 'new.txt'), 'x');
    const o = session({ path: dir });
    const sent: string[] = [];
    const call = tools({ send: (s, p, r, d) => sendInBackground(s, p, r, { ...d, deliver: async (_o, t) => (sent.push(t), 'picked_up') }) });
    const closing = closeSession(fleet, o, { reason: 'closed from the app', stop: true });
    assert.match((await call('send_to_session', { session: o.id, prompt: 'late' })).text as string, /is being closed/);
    assert.equal((await closing).closed, false);
    await call('send_to_session', { session: o.id, prompt: 'waiting' });
    assert.equal((await closeSession(fleet, o, { reason: 'closed from the app', stop: true })).closed, false);
    await until(() => pendingSends(o.id) === 0, 'sent');
    assert.deepEqual([sent, reports], [['waiting'], []]);
  });

  it('answers with the record before the teardown, then the tab and the worktree go', async () => {
    const dir = worktree();
    const o = session({ path: dir });
    let go!: (v?: unknown) => void;
    hold = { 'tab.close': new Promise((r) => (go = r)) };
    const out = await tools()('close_session', { session: o.id, reason: 'done' });
    assert.equal(out.closed, true);
    assert.equal(out.teardown, 'background');
    assert.ok(getClosed(out.closedId as string)?.isWorktree);
    assert.ok(fs.existsSync(dir));
    go();
    await until(() => !fs.existsSync(dir), 'worktree removed');
    await until(() => rows() <= 1, 'done');
    assert.deepEqual(reports, []);
  });

  it('unsaved or unpushed work and a working agent are refused in the answer, with nothing recorded', async () => {
    const dir = worktree();
    const o = session({ path: dir });
    fs.writeFileSync(path.join(dir, 'new.txt'), 'x');
    const call = tools();
    assert.match((await call('close_session', { session: o.id, reason: 'done' })).reason as string, /1 uncommitted/);
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'two');
    assert.match((await call('close_session', { session: o.id, reason: 'done' })).reason as string, /1 unpushed|1 commit/);
    assert.match((await call('close_session', { session: session({ status: 'working' }).id, reason: 'done' })).reason as string, /working right now/);
    assert.equal(closedTab(o.id), null);
    assert.ok(fs.existsSync(dir) && !calls.includes('tab.close'));
  });

  it('work that shows up after the answer keeps its worktree, and that is reported', async () => {
    const dir = worktree();
    const o = session({ path: dir });
    let go!: (v?: unknown) => void;
    hold = { 'tab.close': new Promise((r) => (go = r)) };
    const out = await tools()('close_session', { session: o.id, reason: 'done' });
    assert.equal(out.closed, true);
    fs.writeFileSync(path.join(dir, 'late.txt'), 'x');
    go();
    await until(() => reports.length === 1, 'reported');
    assert.match(reports[0]!, /is closed \(cs_\w+\), but its worktree stays on disk: 1 uncommitted/);
    assert.ok(fs.existsSync(path.join(dir, 'late.txt')));
    assert.equal(getClosed(out.closedId as string)?.worktreeKept, true);
  });

  it('a tab herdr would not close is reported, and can be closed again', async () => {
    const o = session();
    refuse = { 'tab.close': 'error' };
    const call = tools();
    assert.equal((await call('close_session', { session: o.id, reason: 'done' })).closed, true);
    await until(() => reports.length === 1, 'reported');
    assert.match(reports[0]!, /did not finish: no\. If list_sessions still shows it, close_session it again/);
    refuse = {};
    assert.equal((await call('close_session', { session: o.id, reason: 'done' })).closed, true);
    await until(() => !tabs.includes(o.id), 'closed');
  });

  it('a reopen right after waits for the teardown', async () => {
    const dir = worktree();
    const o = session({ path: dir });
    let go!: (v?: unknown) => void;
    hold = { 'tab.close': new Promise((r) => (go = r)) };
    const { closedId } = (await tools()('close_session', { session: o.id, reason: 'done' })) as { closedId: string };
    let opened = 0;
    const deps = { createTab: async () => (opened++, { tabId: 'w1:t900', paneId: 'w1:p900' }), stampPane: async () => {}, agentName: async () => 'a', startAgent: async () => {}, trustOwnWorktree: () => {}, startBox: never, cloudEnabled: () => false, originRepo: async () => null, originDefault: async () => 'main' };
    const reopened = reopenSession(fleet, closedId, deps as never);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(opened, 0, 'its worktree is on its way out');
    go();
    assert.equal((await reopened).cwd, dir);
    assert.ok(fs.existsSync(dir), 'put back from its branch');
  });
});

describe('close_session of a cloud Session', () => {
  const provider = new FakeProvider();
  cloud(provider);
  const clean = '{"readable":true,"uncommitted":0,"unpushed":0,"upstream":1,"branch":"feat/box"}';
  const dirty = '{"readable":true,"uncommitted":0,"unpushed":2,"upstream":1,"branch":"feat/box"}';
  let facts: string[] = [];
  const looks = () => provider.calls.filter((c) => c.op === 'exec').length;
  beforeEach(() => {
    provider.calls = [];
    provider.handlers = [{ match: 'rev-list --count', reply: () => ({ code: 0, stdout: `${facts.length > 1 ? facts.shift() : facts[0]}\n`, stderr: '' }) }];
  });
  afterEach(() => {
    provider.remove = FakeProvider.prototype.remove;
  });
  const box = () => {
    const id = `b${n + 1}`;
    provider.boxes.set(id, { id, name: id, state: 'running', meta: { shephrd: '1', shephrd_instance: instanceId(config.dataDir) } });
    return session({ box: id });
  };

  it('unpushed work is refused in the answer; the box and tab stay', async () => {
    facts = [dirty];
    const o = box();
    const out = await tools()('close_session', { session: o.id, reason: 'done' });
    assert.equal(out.closed, false);
    assert.match(out.reason as string, /2 unpushed commits/);
    assert.equal(closedTab(o.id), null);
    assert.ok(provider.boxes.has(o.session!.cloud!.box) && tabs.includes(o.id));
  });

  describe('whose agent process is gone', () => {
    // herdr last heard `working`, as it does for an agent killed mid-turn (`pkill -f next-server` took it out with the shell).
    const goneBox = (alive = false) => {
      const o = box();
      o.status = 'working';
      o.agents[0]!.status = 'working';
      provider.handlers.push({ match: 'SHEPHRD_AGENT_', reply: () => ({ code: 0, stdout: alive ? 'SHEPHRD_AGENT_ALIVE\n' : 'SHEPHRD_AGENT_GONE\nSHEPHRD_AGENT_EVIDENCE Claude Code is not in the foreground of the box terminal; it is running: bash -l\n', stderr: '' }) });
      return o;
    };
    afterEach(() => markAgentAlive('w1:p' + n));

    it('is closed, not refused as "working right now"', async () => {
      facts = [clean];
      const o = goneBox();
      const out = await tools()('close_session', { session: o.id, reason: 'agent died' });
      assert.equal(out.closed, true, JSON.stringify(out));
      await until(() => !tabs.includes(o.id), 'closed');
      assert.ok(!provider.boxes.has(o.session!.cloud!.box));
    });

    it('with discard: true closes even with unpushed work', async () => {
      facts = [dirty];
      const o = goneBox();
      const out = await tools()('close_session', { session: o.id, reason: 'abandoned', discard: true });
      assert.equal(out.closed, true, JSON.stringify(out));
      await until(() => !tabs.includes(o.id), 'closed');
    });

    it('without discard still refuses unpushed work, and says so (not "working", and not "have it push")', async () => {
      facts = [dirty];
      const o = goneBox();
      const out = await tools()('close_session', { session: o.id, reason: 'done' });
      assert.equal(out.closed, false);
      assert.match(out.reason as string, /2 unpushed commits/);
      assert.match(out.reason as string, /agent has exited/);
      assert.match(out.reason as string, /reopen the Session/);
      assert.doesNotMatch(out.reason as string, /working right now/);
      assert.ok(provider.boxes.has(o.session!.cloud!.box) && tabs.includes(o.id));
    });

    it('a live agent mid-turn is still refused', async () => {
      facts = [clean];
      const o = goneBox(true);
      const out = await tools()('close_session', { session: o.id, reason: 'done' });
      assert.equal(out.closed, false);
      assert.match(out.reason as string, /working right now/);
    });
  });

  it('answers before the box is deleted, looks again first, then deletes it before the tab goes', async () => {
    facts = [clean];
    const o = box();
    let go!: (v?: unknown) => void;
    const held = new Promise((r) => (go = r));
    provider.remove = async (id) => {
      await held;
      assert.ok(tabs.includes(o.id), 'the tab goes last');
      return FakeProvider.prototype.remove.call(provider, id);
    };
    const out = await tools()('close_session', { session: o.id, reason: 'done' });
    assert.equal(out.closed, true);
    assert.equal(looks(), 1);
    assert.ok(provider.boxes.has(o.session!.cloud!.box));
    go();
    await until(() => !tabs.includes(o.id), 'closed');
    assert.equal(looks(), 2);
    assert.ok(!provider.boxes.has(o.session!.cloud!.box));
    assert.deepEqual(reports, []);
  });

  it('work pushed into the box after the answer stops the deletion: nothing is gone and the record is taken back', async () => {
    facts = [clean, dirty];
    const o = box();
    const out = await tools()('close_session', { session: o.id, reason: 'done' });
    assert.equal(out.closed, true);
    await until(() => reports.length === 1, 'reported');
    assert.match(reports[0]!, /was not closed after all, and its tab and box are still there .*2 unpushed commits/);
    assert.ok(provider.boxes.has(o.session!.cloud!.box) && tabs.includes(o.id));
    assert.equal(getClosed(out.closedId as string), null);
    assert.equal(getRecord(o.id)?.closedId, null);
    // And it can be messaged and closed again.
    assert.equal((await tools()('send_to_session', { session: o.id, prompt: 'push it' })).accepted, true);
    await until(() => pendingSends(o.id) === 0, 'sent');
  });

  it('a record that cannot be taken back leaves the Session usable, and is reported', async () => {
    facts = [clean, dirty];
    const o = box();
    db.exec(`CREATE TEMP TRIGGER no_delete BEFORE DELETE ON main.closed_sessions BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);
    try {
      await tools()('close_session', { session: o.id, reason: 'done' });
      await until(() => reports.length === 1, 'reported');
    } finally {
      db.exec(`DROP TRIGGER no_delete`);
    }
    assert.match(reports[0]!, /was not closed after all/);
    assert.equal((await tools()('send_to_session', { session: o.id, prompt: 'push it' })).accepted, true);
    await until(() => pendingSends(o.id) === 0, 'sent');
  });

  it('a box that cannot be deleted is reported the same way', async () => {
    facts = [clean];
    const o = box();
    provider.remove = async () => {
      throw new Error('502 from the provider');
    };
    await tools()('close_session', { session: o.id, reason: 'done' });
    await until(() => reports.length === 1, 'reported');
    assert.match(reports[0]!, /could not be deleted: 502/);
    assert.ok(tabs.includes(o.id));
  });

  it('a box of another instance is never looked into, nor deleted', async () => {
    const o = box();
    provider.boxes.get(o.session!.cloud!.box)!.meta.shephrd_instance = 'other';
    const out = await tools()('close_session', { session: o.id, reason: 'x', discard: false });
    assert.match(out.reason as string, /not made by this Shephrd instance/);
    assert.equal(looks(), 0);
    assert.ok(provider.boxes.has(o.session!.cloud!.box));
  });
});

describe('reopen_session', () => {
  const closed = () => recordClosed({ workspaceId: 'w1', name: 'Old', orchestratorId: `w1:old${++n}`, agentKind: 'claude', agentSessionId: null, cwd: root, branch: null, isWorktree: false, worktreeKept: false, kept: [], requestId: null, kind: null, prs: [], reason: 'x', auto: false } as never);

  it('accepts before a reopen that never ends; asked again, it is the same one', async () => {
    const id = closed();
    let starts = 0;
    const call = tools({ reopen: () => (starts++, never()) });
    const a = await call('reopen_session', { id });
    const b = await call('reopen_session', { id });
    assert.equal(a.accepted, true);
    assert.equal(b.id, a.id);
    assert.equal(b.duplicate, true);
    assert.equal(starts, 1);
    await assert.rejects(call('reopen_session', { id: 'cs_nope' }), /No closed session/);
  });

  it('reports the new tab, or why not, once', async () => {
    const ok = tools({ reopen: async () => ({ tabId: 'w1:t77', paneId: 'p', resumed: true, where: 'folder', cwd: root, branch: null, warning: null }) });
    const no = tools({ reopen: async () => Promise.reject(new Error('no folder')) });
    await ok('reopen_session', { id: closed() });
    await no('reopen_session', { id: closed() });
    await until(() => reports.length === 2, 'reported');
    assert.match(reports[0]!, /"Old" \(cs_\w+\) is reopened as w1:t77/);
    assert.match(reports[1]!, /could not be reopened: no folder/);
  });
});

describe('spawn_session', () => {
  const args = { kind: 'feature', outcome: 'pr', prompt: 'p', request: 'r' };
  it('a local start is accepted before it is done and reported after; queued is still the answer', async () => {
    let done!: (v: unknown) => void;
    const out = await tools({ spawn: (() => new Promise((r) => (done = r))) as never })('spawn_session', { ...args, title: 'Local one' });
    assert.equal(out.accepted, true);
    assert.equal(out.runner, 'local');
    done({ orchestratorId: 'w1:t5' });
    await until(() => reports.length === 1, 'reported');
    const queued = await tools({ admit: (async () => ({ queued: true, id: 'sq_1', position: 1, reason: 'full' })) as never })('spawn_session', { ...args, title: 'Queued one' });
    assert.deepEqual(queued, { queued: true, id: 'sq_1', position: 1, reason: 'full' });
    assert.equal(reports.length, 1);
  });
});

describe('starts side by side', () => {
  it('worktrees are added one at a time: two at once lose the race for the repo config', async () => {
    let now = 0;
    let most = 0;
    const add = (fail = false) => oneWorktreeAdd(async () => {
      most = Math.max(most, ++now);
      await new Promise((r) => setTimeout(r, 5));
      now--;
      if (fail) throw new Error('no such ref');
      return 'added';
    });
    const out = await Promise.allSettled([add(), add(true), add()]);
    assert.deepEqual(out.map((o) => o.status), ['fulfilled', 'rejected', 'fulfilled']);
    assert.equal(most, 1);
  });

  it('four local Sessions accepted in a row all come up: own worktree, own agent name', async () => {
    // The real start, over the fake herdr. `answer` and no enrichment: no model is asked.
    const call = tools({ spawn: spawnSession });
    const began = Date.now();
    for (const t of ['One', 'Two', 'Three', 'Four']) {
      assert.equal((await call('spawn_session', { title: t, kind: 'feature', outcome: 'answer', prompt: 'p', request: t, enrich: false, harness: 'claude' })).accepted, true);
    }
    assert.ok(Date.now() - began < 1000);
    await until(() => reports.length === 4, 'all four reported');
    assert.deepEqual(reports.filter((r) => !/ started: /.test(r)), []);
    assert.deepEqual([...names].sort(), ['claude', 'claude-2', 'claude-3', 'claude-4']);
    const paths = reports.map((r) => (JSON.parse(r.slice(r.indexOf('{'))) as { path: string }).path);
    assert.equal(new Set(paths).size, 4);
    for (const p of paths) assert.equal(git(p, 'rev-parse', '--abbrev-ref', 'HEAD').startsWith('feat/'), true);
  });
});

describe('a restart in between', () => {
  it('is reported once on the next start, each thing by what is known of it', () => {
    db.exec(`DELETE FROM background_work`);
    const open = (kind: 'send' | 'spawn' | 'reopen' | 'close', what: string, ref: string | null = null, running = true) => openWork({ workspaceId: 'w1', kind, key: `${what}${n++}`, what, ref, running, report: () => { throw new Error('agent is gone'); } });
    const cs = (tab: string) => recordClosed({ workspaceId: 'w1', name: 'C', orchestratorId: tab, agentKind: 'claude', agentSessionId: null, cwd: root, branch: null, isWorktree: false, worktreeKept: false, kept: [], requestId: null, kind: null, prs: [], reason: 'x', auto: false } as never);
    open('send', 'Your message to "A", "waiting"', 'req_1', false);
    open('send', 'Your message to "A", "going"');
    open('spawn', 'Session "B"');
    const [still, gone] = [cs('w1:open'), cs('w1:gone')];
    open('close', '"C"', still);
    open('close', '"D"', gone);
    open('reopen', '"E"').end('"E" is reopened as w1:t8'); // its report could not be delivered: kept with its outcome
    const told: string[] = [];
    const deps = { workspaces: () => [] as string[], tabOpen: (t: string) => t === 'w1:open', report: (_w: string, m: string) => void told.push(m) };
    assert.equal(reportInterrupted(deps), 0, 'this run’s own work is not cut off');
    const next = { ...deps, boot: 'the next run' };
    assert.equal(reportInterrupted(next), 6, 'its Workspace is not open yet');
    assert.equal(reportInterrupted({ ...next, workspaces: () => ['w1'] }), 0);
    assert.equal(reportInterrupted({ ...next, workspaces: () => ['w1'] }), 0);
    assert.equal(told.length, 1);
    const lines = told[0]!.split('\n');
    assert.match(lines[1]!, /"waiting": it was never sent\..*requestId req_1/);
    assert.match(lines[2]!, /"going": .*may or may not have arrived/);
    assert.match(lines[3]!, /start of Session "B" .* was cut off/);
    assert.match(lines[4]!, /its tab is still open: close_session it again/);
    assert.match(lines[5]!, /cut off after its tab closed/);
    assert.equal(lines[6], '- "E" is reopened as w1:t8');
    assert.equal(getClosed(still), null);
    assert.ok(getClosed(gone));
  });
});

