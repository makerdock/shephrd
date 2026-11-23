import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import type { Artifact, ServerEvent } from '@shephrd/shared';

/**
 * Plan artifacts: the status rules, the registry over SQLite, auto-detect and content reads against real git repos
 * (a removed worktree included), Workspace scoping, and the HTTP routes with a stand-in Fleet. The stores open the
 * database on import, so `SHEPHRD_DATA_DIR` points at a temp folder first.
 */
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-artifacts-')));
process.env.SHEPHRD_DATA_DIR = path.join(tmp, 'data');
process.env.SHEPHRD_ARTIFACT_SCAN_MS = '0';
const store = await import('./store.ts');
const registry = await import('./registry.ts');
const { artifactRouter } = await import('./routes.ts');

const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' }).trim();
const write = (dir: string, rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};
function repo(name: string): string {
  const root = path.join(tmp, name);
  execFileSync('git', ['init', '-q', '-b', 'main', root]);
  write(root, 'README.md', '# hi\n');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'init');
  return root;
}

const owner = (over: Partial<import('./registry.ts').Owner> = {}) => ({ workspaceId: 'w1', orchestratorId: 'w1:t2', ownerName: 'Share links', requestId: 'rq-1', ...over });
const PLAN = '# Share links\n\nShip public share links behind a flag.\n\n## Steps\n- one\n- two\n';

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

// ---- Status rules (pure) ----------------------------------------------------------------------

describe('status transitions', () => {
  const base = (status: Artifact['status']): Artifact => ({
    ...store.newArtifact({ ...owner(), path: 'docs/plans/x.md', source: 'published', title: 'x', kind: 'plan', summary: null, branch: 'feat/x', commit: 'abc', contentHash: 'h' }, { by: 'agent', now: 1, id: 'art-00000001' }),
    status,
  });

  it('follows draft → awaiting-approval → approved / changes-requested / rejected, and superseded', () => {
    assert.equal(store.nextStatus('draft', 'submit'), 'awaiting-approval');
    assert.equal(store.nextStatus('awaiting-approval', 'approve'), 'approved');
    assert.equal(store.nextStatus('awaiting-approval', 'request-changes'), 'changes-requested');
    assert.equal(store.nextStatus('changes-requested', 'submit'), 'awaiting-approval');
    assert.equal(store.nextStatus('awaiting-approval', 'reject'), 'rejected');
    assert.equal(store.nextStatus('approved', 'supersede'), 'superseded');
    assert.equal(store.nextStatus('superseded', 'reopen'), 'draft');
    assert.equal(store.nextStatus('rejected', 'archive'), 'rejected');
  });

  it('refuses moves that make no sense', () => {
    assert.throws(() => store.nextStatus('rejected', 'approve'), /can't approve an artifact that is rejected/);
    assert.throws(() => store.nextStatus('superseded', 'request-changes'));
    assert.throws(() => store.nextStatus('superseded', 'supersede'));
    assert.throws(() => store.nextStatus('approved', 'submit'));
    assert.throws(() => store.nextStatus('draft', 'reopen'));
  });

  it('request-changes needs a comment; every action lands in the history', () => {
    assert.throws(() => store.applyAction(base('awaiting-approval'), 'request-changes', { by: 'user', comment: '  ' }), /comment/);
    const a = store.applyAction(base('awaiting-approval'), 'request-changes', { by: 'user', comment: 'Split wave 2', now: 5 });
    assert.equal(a.status, 'changes-requested');
    assert.deepEqual(a.history.at(-1), { at: 5, action: 'request-changes', by: 'user', status: 'changes-requested', comment: 'Split wave 2', commit: 'abc' });
    const archived = store.applyAction(a, 'archive', { by: 'user', now: 6 });
    assert.equal(archived.archivedAt, 6);
    assert.equal(store.applyAction(archived, 'unarchive', { by: 'user' }).archivedAt, null);
  });

  it('new text of an approved artifact goes back for approval; ready submits a draft', () => {
    const v = { title: 'x', kind: 'plan' as const, summary: null, branch: 'feat/x', commit: 'def', contentHash: 'h2' };
    assert.equal(store.applyVersion(base('approved'), 'h', v, { by: 'agent', source: 'published' }).artifact.status, 'awaiting-approval');
    assert.equal(store.applyVersion(base('approved'), 'h2', v, { by: 'agent', source: 'published' }).artifact.status, 'approved', 'same text: still approved');
    assert.equal(store.applyVersion(base('rejected'), 'h', v, { by: 'agent', source: 'published' }).artifact.status, 'rejected');
    assert.equal(store.applyVersion(base('draft'), 'h2', { ...v, ready: true }, { by: 'agent', source: 'published' }).artifact.status, 'awaiting-approval');
    const same = base('draft');
    assert.equal(store.applyVersion({ ...same, commit: 'def' }, 'h2', v, { by: 'shephrd', source: 'detected' }).changed, false);
  });

  it('reads a title and summary from the markdown', () => {
    assert.equal(store.titleOf(PLAN, 'docs/plans/x.md'), 'Share links');
    assert.equal(store.titleOf('no heading', 'docs/plans/cloud-agents.md'), 'cloud agents');
    assert.equal(store.summaryOf(PLAN), 'Ship public share links behind a flag.');
    assert.equal(store.summaryOf('# T\n\n```\ncode\n```\n- list'), null);
  });
});

// ---- Registry against real git ------------------------------------------------------------------

describe('registry and auto-detect', () => {
  let root: string;
  let wt: string;
  before(() => {
    root = repo('repo');
    wt = path.join(tmp, 'wt', 'share');
    git(root, 'worktree', 'add', '-q', '-b', 'feat/share', wt);
  });

  it('detects a new docs/plans markdown file as a draft, and ignores other files', async () => {
    write(wt, 'docs/plans/share-links.md', PLAN);
    write(wt, 'docs/notes.md', '# not a plan\n');
    write(wt, 'docs/plans/diagram.png', 'x');
    const found = await registry.scanCheckout(wt, owner());
    assert.equal(found.length, 1);
    const a = found[0]!.artifact;
    assert.equal(a.path, 'docs/plans/share-links.md');
    assert.equal(a.branch, 'feat/share');
    assert.equal(a.commit, null, 'uncommitted yet');
    assert.equal(a.status, 'draft');
    assert.equal(a.source, 'detected');
    assert.equal(a.title, 'Share links');
    assert.match(a.id, /^art-[0-9a-f]{8}$/);
    assert.deepEqual(await registry.scanCheckout(wt, owner()), [], 'nothing moved: nothing reported');
  });

  it('a commit updates the same artifact with its commit; a change after approval goes back for approval', async () => {
    git(wt, 'add', '.');
    git(wt, 'commit', '-qm', 'plan');
    const [rec] = await registry.scanCheckout(wt, owner());
    assert.ok(rec);
    assert.equal(rec.created, false);
    assert.equal(rec.artifact.commit, git(wt, 'rev-parse', 'HEAD'));
    assert.equal(store.listArtifacts('w1').length, 1);

    store.saveArtifact(store.applyAction(rec.artifact, 'approve', { by: 'user' }));
    write(wt, 'docs/plans/share-links.md', `${PLAN}- three\n`);
    git(wt, 'commit', '-qam', 'plan v2');
    const [v2] = await registry.scanCheckout(wt, owner());
    assert.equal(v2!.artifact.status, 'awaiting-approval');
    assert.equal(v2!.artifact.id, rec.artifact.id);
  });

  it('publish keeps the agent’s title and kind; detect never overwrites them', async () => {
    const [a] = store.listArtifacts('w1');
    const pub = registry.recordVersion({ ...owner(), path: a!.path, branch: 'feat/share', commit: a!.commit, text: `${PLAN}- three\n`, source: 'published', by: 'agent', kind: 'prd', title: 'Share links PRD', ready: true });
    assert.equal(pub.artifact.kind, 'prd');
    assert.equal(pub.artifact.title, 'Share links PRD');
    await registry.scanCheckout(wt, owner());
    assert.equal(store.getArtifact('w1', a!.id)!.title, 'Share links PRD');
  });

  it('reads content from git after the worktree is removed', async () => {
    const a = store.listArtifacts('w1')[0]!;
    const live = await registry.readContent(a, { root, checkout: wt });
    assert.equal(live.from, 'commit');
    git(root, 'worktree', 'remove', '--force', wt);
    const gone = await registry.readContent(a, { root, checkout: wt });
    assert.equal(gone.from, 'commit');
    assert.match(gone.markdown, /- three/);
    assert.ok(gone.rich?.length, 'rendered like a chat message');
    // Without the repo either, the kept copy still answers.
    const snap = await registry.readContent(a, { root: null });
    assert.equal(snap.from, 'snapshot');
  });

  it('an uncommitted file is read from the working copy, then the snapshot', async () => {
    const wt2 = path.join(tmp, 'wt', 'draft');
    git(root, 'worktree', 'add', '-q', '-b', 'feat/draft', wt2);
    write(wt2, 'docs/plans/draft.md', '# Draft\n\nv1\n');
    const [rec] = await registry.scanCheckout(wt2, owner({ orchestratorId: 'w1:t3' }));
    write(wt2, 'docs/plans/draft.md', '# Draft\n\nv2\n');
    assert.equal((await registry.readContent(rec!.artifact, { root, checkout: wt2 })).markdown, '# Draft\n\nv2\n');
    fs.rmSync(wt2, { recursive: true, force: true });
    const c = await registry.readContent(rec!.artifact, { root, checkout: wt2 });
    assert.equal(c.from, 'snapshot');
    assert.equal(c.markdown, '# Draft\n\nv1\n');
  });
});

// ---- Scoping and review ---------------------------------------------------------------------------

describe('Workspace scoping and review', () => {
  it('never returns another Workspace’s artifact', () => {
    const a = registry.recordVersion({ ...owner({ workspaceId: 'w2', orchestratorId: 'w2:t1' }), path: 'docs/plans/other.md', branch: 'feat/o', commit: null, text: '# Other\n', source: 'published', by: 'agent' }).artifact;
    assert.equal(store.getArtifact('w1', a.id), null);
    assert.ok(store.getArtifact('w2', a.id));
    assert.ok(store.listArtifacts('w1').every((x) => x.workspaceId === 'w1'));
    assert.throws(() => registry.review('w1', a.id, 'approve', {}), /no artifact/);
  });

  it('filters by status, owner and archive', () => {
    const f = store.readFilter({ status: 'awaiting-approval,bogus', archived: 'only', orchestrator: 'w1:t2' });
    assert.deepEqual(f, { status: ['awaiting-approval'], kind: undefined, archived: 'only', orchestratorId: 'w1:t2' });
    assert.ok(store.listArtifacts('w1', { status: ['awaiting-approval'] }).every((a) => a.status === 'awaiting-approval'));
    assert.ok(store.listArtifacts('w1', { orchestratorId: 'w1:t3' }).every((a) => a.orchestratorId === 'w1:t3'));
  });

  it('approving a plan tells its Session to build it; requesting changes carries the comment', () => {
    const a = store.listArtifacts('w1', { orchestratorId: 'w1:t2' })[0]!;
    const changes = registry.review('w1', a.id, 'request-changes', { comment: 'Drop wave 3' });
    assert.equal(changes.artifact.status, 'changes-requested');
    assert.match(changes.message!, /requested changes .*Drop wave 3.*publish_artifact/s);
    const approved = registry.review('w1', a.id, 'approve', {});
    assert.match(approved.message!, /approved .*Go ahead and build it/);
    assert.equal(registry.review('w1', a.id, 'archive', {}).message, null);
  });
});

// ---- HTTP routes with a stand-in Fleet ------------------------------------------------------------

describe('routes', () => {
  let server: http.Server;
  let port: number;
  const events: ServerEvent[] = [];
  const reports: string[] = [];
  let root: string;
  let otherRoot: string;
  let wt: string;

  before(async () => {
    root = repo('repo-http');
    otherRoot = repo('repo-other');
    wt = path.join(tmp, 'wt', 'http');
    git(root, 'worktree', 'add', '-q', '-b', 'feat/http', wt);
    write(wt, 'docs/plans/http.md', '# HTTP plan\n\nRoutes first.\n');
    git(wt, 'add', '.');
    git(wt, 'commit', '-qm', 'plan');
    const project = { id: 'w9:t2', workspaceId: 'w9', name: 'HTTP', leadPaneId: 'p2', level: 'project', agents: [{ paneId: 'p2' }], spawned: [], session: { path: wt, branch: 'feat/http', requestId: null } };
    const wa = { id: 'w9:t1', workspaceId: 'w9', name: 'Workspace agent', leadPaneId: 'p1', level: 'workspace', agents: [{ paneId: 'p1' }], spawned: [] };
    const other = { id: 'w8:t2', workspaceId: 'w8', name: 'Elsewhere', leadPaneId: 'p8', level: 'project', agents: [{ paneId: 'p8' }], spawned: [] };
    const workspaces = [
      { id: 'w9', name: 'repo-http', root, orchestrators: [wa, project] },
      { id: 'w8', name: 'repo-other', root: otherRoot, orchestrators: [other] },
    ];
    const byPane = new Map([['p1', wa], ['p2', project], ['p8', other]]);
    const fleet = {
      state: { workspaces },
      emit: (_: string, ev: ServerEvent) => events.push(ev),
      orchestratorOf: (pane: string) => byPane.get(pane),
      workspaceOf: (o: { workspaceId: string }) => workspaces.find((w) => w.id === o.workspaceId),
    };
    const agents = { get: () => ({ report: (m: string) => reports.push(m) }) };
    const app = express();
    app.use(express.json());
    app.use('/api', artifactRouter(fleet as never, agents as never));
    server = await new Promise((resolve) => {
      const s = http.createServer(app).listen(0, '127.0.0.1', () => resolve(s));
    });
    port = (server.address() as AddressInfo).port;
  });
  after(() => server.close());

  const call = async (method: string, url: string, body?: unknown, pane?: string) => {
    const res = await fetch(`http://127.0.0.1:${port}/api${url}`, {
      method,
      headers: { 'content-type': 'application/json', ...(pane ? { 'x-shephrd-pane': pane } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  };

  it('publish_artifact registers a file from the caller’s checkout, scoped to its Workspace', async () => {
    const r = await call('POST', '/mcp/artifacts', { path: 'docs/plans/http.md', cwd: wt, ready: true }, 'p2');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.status, 'awaiting-approval');
    assert.equal(r.body.branch, 'feat/http');
    assert.equal(r.body.session, 'w9:t2');
    assert.equal(events.at(-1)?.type, 'artifact');

    const foreign = await call('POST', '/mcp/artifacts', { path: 'README.md', cwd: otherRoot }, 'p2');
    assert.equal(foreign.status, 403, 'a checkout of another Workspace’s repo is refused');
    const escape = await call('POST', '/mcp/artifacts', { path: '../../etc/hosts', cwd: wt }, 'p2');
    assert.equal(escape.status, 400);
    const code = await call('POST', '/mcp/artifacts', { path: 'README.md', cwd: wt, kind: 'nope' }, 'p2');
    assert.equal(code.status, 400);
  });

  it('agents list and read within scope only', async () => {
    const mine = await call('GET', '/mcp/artifacts', undefined, 'p2');
    assert.equal(mine.body.length, 1);
    const id = mine.body[0].id;
    const read = await call('GET', `/mcp/artifacts/${id}`, undefined, 'p1');
    assert.equal(read.status, 200);
    assert.match(read.body.text, /# HTTP plan/);
    const elsewhere = await call('GET', `/mcp/artifacts/${id}`, undefined, 'p8');
    assert.equal(elsewhere.status, 404, 'another Workspace’s agent can’t read it');
    assert.deepEqual((await call('GET', '/mcp/artifacts', undefined, 'p8')).body, []);
  });

  it('the app lists, reads, validates review bodies, and archives', async () => {
    const list = await call('GET', '/workspaces/w9/artifacts?status=awaiting-approval');
    assert.equal(list.body.length, 1);
    const id = list.body[0].id as string;
    assert.deepEqual((await call('GET', '/workspaces/w8/artifacts')).body, []);
    assert.equal((await call('GET', '/workspaces/nope/artifacts')).status, 404);
    const content = await call('GET', `/artifacts/${id}`);
    assert.equal(content.body.from, 'commit');
    assert.match(content.body.markdown, /Routes first/);

    assert.equal((await call('POST', `/artifacts/${id}/request-changes`, {})).status, 400, 'a comment is required');
    assert.equal((await call('POST', `/artifacts/${id}/action`, { action: 'explode' })).status, 400);
    assert.equal((await call('POST', `/artifacts/nope/approve`)).status, 404);

    const archived = await call('POST', `/artifacts/${id}/action`, { action: 'archive' });
    assert.equal(archived.body.delivered, null);
    assert.ok(archived.body.artifact.archivedAt);
    assert.deepEqual((await call('GET', '/workspaces/w9/artifacts')).body, [], 'archived ones are hidden by default');
    assert.equal((await call('GET', '/workspaces/w9/artifacts?archived=only')).body.length, 1);
  });

  it('reject with the owner closed reports to the Workspace agent', async () => {
    const id = (await call('GET', '/workspaces/w9/artifacts?archived=1')).body[0].id as string;
    // Re-own it to a tab that no longer exists.
    const a = store.getArtifact('w9', id)!;
    store.saveArtifact({ ...a, orchestratorId: 'w9:gone' });
    const r = await call('POST', `/artifacts/${id}/action`, { action: 'reject', comment: 'Not now' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.delivered, 'workspace-agent');
    assert.match(reports.at(-1)!, /rejected .*Not now/s);
  });
});
