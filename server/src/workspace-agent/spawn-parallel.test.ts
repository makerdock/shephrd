import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

/**
 * Enrichment runs beside the rest of a spawn, and only the brief waits for it. Proved by order, not by timing: the fake
 * enrichment answers only once the worktree and tab (local) or the prepared box (cloud) exist, so a spawn that waited for it
 * first would never end. Real git repos, a fake herdr socket, `FakeProvider` boxes.
 */
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir().length > 60 ? '/tmp' : os.tmpdir(), 'shr-par-')));
process.env.HERDR_SOCKET_PATH = path.join(dir, 'herdr.sock');
const { spawnSession } = await import('./sessions.ts');
const { PLAN_FIRST_NOTE } = await import('./intake.ts');
const { ENRICH_HEADING } = await import('./enrich.ts');
const { getRequest, listRequests } = await import('./ledger.ts');
const { CloudBoxes, CloudError } = await import('../cloud/lifecycle.ts');
const { CloudBridge } = await import('../cloud/bridge.ts');
const { FakeProvider } = await import('../cloud/provider.ts');
const { spawnCloud } = await import('../cloud/session.ts');
type SpawnDeps = import('./sessions.ts').SpawnDeps;
type Triage = Awaited<ReturnType<NonNullable<SpawnDeps['triage']>>>;

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const root = path.join(dir, 'app');
fs.mkdirSync(root);
git(root, 'init', '-q', '-b', 'main');
git(root, 'commit', '-q', '--allow-empty', '-m', 'init');
git(root, 'remote', 'add', 'origin', 'https://github.com/acme/app.git');
git(root, 'config', 'protocol.https.allow', 'never'); // the fetch fails at once, never the network
git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
git(root, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
const ws = { id: 'wP', name: 'app', root } as Parameters<typeof spawnSession>[0];

let calls: { method: string; params: Record<string, any> }[] = [];
let refuse: string | null = null;
const server = net.createServer((sock) => {
  sock.setEncoding('utf8');
  let buf = '';
  sock.on('error', () => {});
  sock.on('data', (chunk: string) => {
    buf += chunk;
    for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
      const req = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      calls.push({ method: req.method, params: req.params });
      const result =
        req.method === 'tab.create' ? { tab: { tab_id: 'wP:t9' }, root_pane: { pane_id: 'wP:p9' } }
        : req.method === 'session.snapshot' ? { snapshot: { workspaces: [], tabs: [], panes: [], agents: [] } }
        : req.method === 'agent.get' ? { agent: { agent: 'claude', agent_status: 'working', interactive_ready: true } }
        : req.method === 'pane.read' ? { read: { text: '' } }
        : {};
      sock.write(`${JSON.stringify(req.method === refuse ? { id: req.id, error: { code: 'no', message: `${req.method} refused` } } : { id: req.id, result })}\n`);
    }
  });
});
before(() => new Promise<void>((r) => server.listen(process.env.HERDR_SOCKET_PATH, r)));
beforeEach(() => ((calls = []), (refuse = null)));
after(() => {
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
  // Mid-run prompt scans and launch timers of the fake panes would keep the file alive.
  setImmediate(() => process.exit());
});

const until = async (what: string, ok: () => boolean) => {
  for (let i = 0; !ok(); i++) {
    if (i > 1000) throw new Error(`never happened: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};
const triage = (cls: 'direct' | 'planned') => async (i: { requestId: string }) => ({ class: cls, reason: 'test', source: 'heuristic', requestId: i.requestId, at: 1 }) as Triage;
const PROMPT = 'Fix the pager.\n  Keep   this spacing!\n';
const opts = (title: string) => ({ title, prompt: PROMPT, request: 'fix the pager', kind: 'bug' as const });
const worktrees = () => git(root, 'worktree', 'list').split('\n').length;
const branches = () => git(root, 'branch', '--list', 'fix/*');

function cloudRig(maxBoxes = 4) {
  const p = new FakeProvider();
  p.handlers.push({ match: 'SHEPHRD_PREWORK_OK', reply: () => ({ code: 0, stdout: 'SHEPHRD_STAGE git 12\nSHEPHRD_PREWORK_OK\n', stderr: '' }) });
  const boxes = new CloudBoxes(p, { caps: () => ({ maxBoxes, dailyUsd: 5 }), settings: () => ({ snapshot: 's', template: null, vcpus: 2, memMib: 4096, autoSuspendMin: 10, deleteAfterHours: 48 }), nomac: async () => null, skills: () => [] });
  const bridge = new CloudBridge(p, { loopback: async () => ({ status: 200, body: {} }), reportState: async () => {} });
  const herdr = { createTab: async () => ({ tabId: 'wP:t5', paneId: 'wP:p5' }), stampPane: async () => {}, closeTab: async () => {}, waitForShell: async () => {}, sendText: async () => {}, sendKeys: async () => {}, reportWorking: async () => {} };
  const execs = () => p.calls.filter((c) => c.op === 'exec').map((c) => String(c.args[1]));
  return { p, bridge, execs, cloud: ((i) => spawnCloud(i, { boxes, bridge }, herdr)) as typeof spawnCloud };
}
const briefIn = (script: string) => Buffer.from(/echo '([A-Za-z0-9+/=]+)' \| base64 -d > "\$HOME\/\.shephrd\/brief\.md"/.exec(script)![1]!, 'base64').toString('utf8');

test('local: the worktree and the tab come up while enrichment runs; the agent starts with the prompt first, then the addendum', async () => {
  const lines: string[] = [];
  const enrich: SpawnDeps['enrich'] = async (i) => {
    assert.equal(i.prompt, PROMPT);
    await until('the tab', () => calls.some((c) => c.method === 'tab.create'));
    assert.equal(worktrees(), 2);
    assert.ok(!calls.some((c) => c.method === 'agent.start'), 'the agent waits for the brief');
    return 'ADDENDUM';
  };
  const out = await spawnSession(ws, opts('Local one'), { enrich, triage: triage('direct'), log: (l) => lines.push(l) });
  assert.equal(out.runner, 'local');
  const start = calls.find((c) => c.method === 'agent.start')!;
  const file = /(\/[^\s"'`]+\.md)/.exec(JSON.stringify(start.params.args))![1]!;
  const first = fs.readFileSync(file, 'utf8');
  assert.ok(first.includes(`${PROMPT}\n\n${ENRICH_HEADING}`), 'verbatim, then the addendum');
  assert.equal(getRequest(out.requestId)?.enrichment, 'ADDENDUM');
  assert.equal(getRequest(out.requestId)?.status, 'in-progress');
  assert.equal(lines.length, 1);
  for (const s of ['enrich', 'intake', 'fetch', 'worktree', 'tab', 'memory', 'launch']) assert.match(lines[0]!, new RegExp(` ${s}=\\d+@\\d+`));
  assert.match(lines[0]!, new RegExp(`^\\[spawn\\] local ok request=${out.requestId} total=\\d+ms `));
});

test('cloud: the box is made and prepared while enrichment (and triage before it) runs; the original prompt is untouched', async () => {
  const r = cloudRig();
  const lines: string[] = [];
  let triaged = false;
  const enrich: SpawnDeps['enrich'] = async () => {
    assert.equal(triaged, false, 'enrichment does not wait for triage');
    await until('a prepared box', () => r.execs().length === 1);
    assert.ok(!r.execs()[0]!.includes('tmux new-session'));
    return 'ADDENDUM';
  };
  const slow = async (i: { requestId: string }) => (await new Promise((x) => setTimeout(x, 20)), (triaged = true), triage('planned')(i));
  const out = await spawnSession(ws, { ...opts('Cloud one'), runner: 'cloud' }, { enrich, triage: slow, cloud: r.cloud, log: (l) => lines.push(l) });
  assert.equal(out.planFirst, true);
  assert.equal(out.outcome, 'pr', 'triage adds a plan step; the declared outcome is kept');
  assert.equal(getRequest(out.requestId)?.outcome, 'pr');
  assert.equal(r.execs().length, 2);
  assert.ok(briefIn(r.execs()[1]!).includes(`${PLAN_FIRST_NOTE}${PROMPT}\n\n${ENRICH_HEADING}`));
  assert.equal(getRequest(out.requestId)?.enrichment, 'ADDENDUM');
  assert.match(lines[0]!, /^\[spawn\] cloud ok .* enrich=\d+@\d+ .*create=\d+@\d+ .*setup=\d+@\d+ .*box\.git=12 .*launch=\d+@\d+ .*mirror=\d+@\d+/);
  r.bridge.stop();
});

test('cloud: a failed start stops the enrichment, cancels the request and leaves no box; a late answer is not saved', async () => {
  for (const why of ['cap', 'setup'] as const) {
    const r = cloudRig(why === 'cap' ? 0 : 4);
    if (why === 'setup') r.p.handlers.unshift({ match: 'ensure_tmux', reply: () => ({ code: 4, stdout: '', stderr: 'no tmux' }) });
    let aborted = false;
    let answer = (_: string) => {};
    const enrich: SpawnDeps['enrich'] = (_i, o) => (o!.signal!.addEventListener('abort', () => (aborted = true)), new Promise((x) => (answer = x)));
    const lines: string[] = [];
    await assert.rejects(spawnSession(ws, { ...opts(`Cloud ${why}`), runner: 'cloud' }, { enrich, triage: triage('direct'), cloud: r.cloud, log: (l) => lines.push(l) }), CloudError);
    assert.equal(aborted, true);
    assert.equal(r.p.boxes.size, 0);
    answer('LATE');
    await new Promise((x) => setTimeout(x, 10));
    const req = listRequests('wP', 1)[0]!;
    assert.deepEqual([req.status, req.enrichment ?? null], ['cancelled', null], why);
    assert.match(lines[0]!, /^\[spawn\] cloud failed .* enrich=…@/);
  }
});

test('local: a failed launch closes the tab, removes the worktree and branch, and cancels the request', async () => {
  const [wt, br] = [worktrees(), branches()];
  for (const method of ['tab.create', 'agent.start']) {
    refuse = method;
    calls = [];
    await assert.rejects(spawnSession(ws, opts(`Fails at ${method}`), { enrich: async () => null, triage: triage('direct'), log: () => {} }), new RegExp(`${method} refused`));
    assert.equal(calls.some((c) => c.method === 'tab.close'), method === 'agent.start');
    assert.deepEqual([worktrees(), branches()], [wt, br]);
    assert.equal(listRequests('wP', 1)[0]!.status, 'cancelled');
  }
});

test('an enrichment that throws, at once or late, leaves the prompt alone', async () => {
  const r = cloudRig();
  const out = await spawnSession(ws, { ...opts('Throws'), runner: 'cloud' }, { enrich: () => { throw new Error('no sdk'); }, triage: triage('direct'), cloud: r.cloud, log: () => {} });
  const brief = briefIn(r.execs().at(-1)!);
  assert.ok(brief.includes(PROMPT) && !brief.includes(ENRICH_HEADING));
  assert.equal(out.runner, 'cloud');
  r.bridge.stop();
});

test('cloud: a create refused by Instabox is on the [spawn] failed line and in the requester’s [report], redacted and on one line', async () => {
  const { spawnInBackground } = await import('./background-spawn.ts');
  const r = cloudRig();
  r.p.failCreate = new Error('instabox create failed (exit 1): 429 machine quota reached\nAuthorization: Bearer abcdefghijklmnop0123456789 ghp_abcdefghijklmnopqrstuvwxyz0123456789');
  const lines: string[] = [];
  const reports: string[] = [];
  const o = { ...opts('Cloud quota'), runner: 'cloud' as const };
  spawnInBackground({ workspaceId: 'wP', title: o.title, report: (m) => reports.push(m), run: () => spawnSession(ws, o, { enrich: async () => null, triage: triage('direct'), cloud: r.cloud, log: (l) => lines.push(l) }) });
  await until('the report', () => reports.length > 0);
  const line = lines.find((l) => l.startsWith('[spawn] cloud failed'))!;
  assert.match(line, / create=\d+!@\d+ .*err="instabox create failed \(exit 1\): 429 machine quota reached /);
  assert.ok(!line.includes('\n') && !line.includes('ghp_abcdefghij') && !line.includes('abcdefghijklmnop0123456789'), line);
  assert.match(reports[0]!, /could not start in a cloud box: instabox create failed \(exit 1\): 429 machine quota reached/);
  assert.ok(!reports[0]!.includes('ghp_abcdefghij') && !reports[0]!.includes('abcdefghijklmnop0123456789'), reports[0]);
});
