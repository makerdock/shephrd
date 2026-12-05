import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import express from 'express';
import type { Fleet } from '../fleet.ts';
import { localOnly } from '../http/guard.ts';
import { mcpRouter } from '../http/mcp-routes.ts';
import { LAN_ALLOWLIST } from '../lan/app.ts';
import type { GhResult } from '../github/gh.ts';
import { readAudit } from './audit.ts';
import { computedHash } from './hash.ts';
import { makeFixture, SKILL_MD, type Fixture } from './fixture.test-util.ts';
import { skillsRouter } from './routes.ts';
import { SkillsService } from './service.ts';

/** T6: project → user import and copy into another Workspace (PR or local), over two temp repos and a bare "origin". */

const GIT = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false'];
const g = (cwd: string, ...args: string[]) => execFileSync('git', [...GIT, '-C', cwd, ...args], { encoding: 'utf8' });
const X = { 'x-shephrd': '1' };
type Reply = { status: number; body: any };

let fx: Fixture;
let tmp: string;
let src: string; // Workspace "src": has a project skill
let dst: string; // Workspace "dst": the target, with a bare origin
let nogit: string;
let origin: string;
let server: http.Server;
let port: number;
let device: { id: string; scope: string } | undefined;
let ghCalls: string[][] = [];
let ghResult: GhResult = { code: 0, stdout: 'https://github.com/acme/target/pull/7\n', stderr: '' };
let repo: string | null = 'acme/target';

function repoWith(dir: string, files: Record<string, string>): void {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  for (const [p, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    fs.writeFileSync(path.join(dir, p), c);
  }
  g(dir, 'add', '-A');
  g(dir, 'commit', '-q', '-m', 'init');
}

function request(method: string, p: string, opts: { headers?: Record<string, string>; body?: unknown } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const data = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const req = http.request(
      { host: '127.0.0.1', port, method, path: p, headers: { host: `127.0.0.1:${port}`, ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}), ...opts.headers } },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode!, body: text.startsWith('{') ? JSON.parse(text) : null }));
      },
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
const post = (p: string, body: unknown, headers: Record<string, string> = X) => request('POST', p, { headers, body });
const copy = (over: Record<string, unknown> = {}) =>
  post('/api/skills/copy', { from: { kind: 'project', workspaceId: 'src', name: 'demo' }, toWorkspaceId: 'dst', dirs: ['.claude/skills'], mode: 'pr', ...over });

/** What the target's origin has on a branch. */
const onOrigin = (branch: string, p: string) => g(origin, 'show', `${branch}:${p}`);
const worktrees = () => g(dst, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree '));
const branches = () => g(dst, 'branch', '--list').split('\n').map((l) => l.replace('*', '').trim()).filter(Boolean);

before(async () => {
  fx = makeFixture();
  fx.commit('acme/skills', { 'upstream/SKILL.md': SKILL_MD('upstream') });
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-copy-'));
  src = path.join(tmp, 'src');
  dst = path.join(tmp, 'dst');
  nogit = path.join(tmp, 'nogit');
  origin = path.join(tmp, 'origin.git');
  repoWith(src, {
    '.claude/skills/demo/SKILL.md': SKILL_MD('demo'),
    '.claude/skills/demo/scripts/run.sh': '#!/bin/sh\necho hi\n',
  });
  fs.chmodSync(path.join(src, '.claude/skills/demo/scripts/run.sh'), 0o755);
  fs.writeFileSync(
    path.join(src, 'skills-lock.json'),
    JSON.stringify({ version: 2, skills: { demo: { source: 'acme/skills', sourceType: 'github', commit: 'a'.repeat(40), skillPath: 'skills/demo', computedHash: computedHash(path.join(src, '.claude/skills/demo')) } } }),
  );
  g(src, 'add', '-A');
  g(src, 'commit', '-q', '-m', 'lock');
  fs.mkdirSync(path.join(src, '.agents/skills/loose'), { recursive: true });
  fs.writeFileSync(path.join(src, '.agents/skills/loose/SKILL.md'), SKILL_MD('loose'));
  fs.mkdirSync(path.join(src, '.agents/skills/linky'), { recursive: true });
  fs.writeFileSync(path.join(src, '.agents/skills/linky/SKILL.md'), SKILL_MD('linky'));
  fs.symlinkSync('/etc/passwd', path.join(src, '.agents/skills/linky/leak'));
  fs.symlinkSync(path.join(src, '.agents/skills/loose'), path.join(src, '.devin-linked'));
  fs.mkdirSync(path.join(src, '.agents/skills'), { recursive: true });
  fs.symlinkSync(path.join(src, '.claude/skills/demo'), path.join(src, '.agents/skills/aliased'));
  fs.mkdirSync(nogit);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  repoWith(dst, { 'README.md': '# target\n' });
  g(dst, 'remote', 'add', 'origin', origin);
  g(dst, 'push', '-q', 'origin', 'main');

  const service = new SkillsService({ paths: fx.paths, fetch: { base: fx.base } });
  const workspaces = [
    { id: 'src', name: 'Source', root: src },
    { id: 'dst', name: 'Target', root: dst },
    { id: 'nogit', name: 'Plain', root: nogit },
    { id: 'none', name: 'Empty', root: null },
  ];
  const app = express();
  app.use(localOnly);
  app.use((_req, res, next) => {
    if (device) res.locals.device = device;
    next();
  });
  const gh = async (args: string[]) => {
    ghCalls.push(args);
    return ghResult;
  };
  app.use('/api', skillsRouter({ state: { workspaces }, orchestratorOf: () => undefined } as never, { service, copy: { gh, repoOf: async () => repo } }));
  await new Promise<void>((r) => {
    server = app.listen(0, '127.0.0.1', () => r());
  });
  port = (server.address() as AddressInfo).port;
});
after(() => {
  server.close();
  fx.cleanup();
  fs.rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  ghCalls = [];
  ghResult = { code: 0, stdout: 'https://github.com/acme/target/pull/7\n', stderr: '' };
  repo = 'acme/target';
  device = undefined;
});

describe('project → user import', () => {
  it('quarantines a tracked project skill as a workspace source pinned to HEAD, pending review', async () => {
    const head = g(src, 'rev-parse', 'HEAD').trim();
    const r = await post('/api/skills/import', { source: { workspaceId: 'src', name: 'demo' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.state, 'pending-review');
    assert.equal(r.body.source.kind, 'workspace');
    assert.equal(r.body.source.workspaceId, 'src');
    assert.equal(r.body.source.ref, head);
    assert.equal(r.body.hash, computedHash(path.join(src, '.claude/skills/demo')));
    assert.ok(r.body.flags.some((f: any) => f.kind === 'executable' || f.kind === 'script'));
    // Nothing is linked until a review of that hash enables it, through T2's own route.
    assert.equal(fs.existsSync(path.join(fx.paths.home, '.claude/skills/demo')), false);
    assert.equal((await post(`/api/skills/${r.body.id}/enable`, { reviewedHash: '0'.repeat(64) })).status, 409);
    const en = await post(`/api/skills/${r.body.id}/enable`, { reviewedHash: r.body.hash });
    assert.equal(en.body.state, 'enabled');
    assert.ok(readAudit(fx.paths.audit).some((l) => l.id === r.body.id && l.action === 'import'));
  });

  it('an untracked skill has no ref; a symlink anywhere in it, a symlinked folder and bad sources are refused', async () => {
    const r = await post('/api/skills/import', { source: { workspaceId: 'src', name: 'loose' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.source.ref, '');
    const link = await post('/api/skills/import', { source: { workspaceId: 'src', name: 'linky' } });
    assert.equal(link.status, 400);
    assert.match(link.body.error, /symlink/);
    assert.equal((await post('/api/skills/import', { source: { workspaceId: 'src', name: 'aliased' } })).status, 400);
    assert.equal((await post('/api/skills/import', { source: { workspaceId: 'src', name: '../x' } })).status, 400);
    assert.equal((await post('/api/skills/import', { source: { workspaceId: 'nope', name: 'demo' } })).status, 404);
    assert.equal((await post('/api/skills/import', { source: { workspaceId: 'none', name: 'demo' } })).status, 400);
    assert.equal((await post('/api/skills/import', { source: { workspaceId: 'src' } })).status, 400);
  });

  it('a repo source still goes to the registry fetcher', async () => {
    const r = await post('/api/skills/import', { source: { repo: 'acme/skills', skillId: 'upstream' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.source.kind, 'github');
  });
});

describe('copy as a PR', () => {
  it('branches from origin/<default>, writes both folders and the lock entry, pushes, opens the PR and leaves no worktree', async () => {
    const r = await copy({ dirs: ['.claude/skills', '.agents/skills'] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.state, 'pr-opened');
    assert.equal(r.body.branch, 'chore/skill-demo');
    assert.equal(r.body.prUrl, 'https://github.com/acme/target/pull/7');
    assert.ok(r.body.files.includes('.agents/skills/demo/scripts/run.sh'));
    // On origin: real files (not links) in both folders, the lock file, and the README from main.
    const tree = g(origin, 'ls-tree', '-r', '--name-only', 'chore/skill-demo').split('\n');
    assert.ok(tree.includes('.claude/skills/demo/SKILL.md') && tree.includes('.agents/skills/demo/SKILL.md') && tree.includes('README.md'));
    assert.equal(g(origin, 'ls-tree', 'chore/skill-demo', '.claude/skills/demo/SKILL.md').startsWith('100644'), true);
    assert.equal(g(origin, 'ls-tree', 'chore/skill-demo', '.claude/skills/demo/scripts/run.sh').startsWith('100755'), true);
    const lock = JSON.parse(onOrigin('chore/skill-demo', 'skills-lock.json'));
    assert.deepEqual(lock, {
      version: 2,
      skills: { demo: { source: 'acme/skills', sourceType: 'github', commit: 'a'.repeat(40), skillPath: 'skills/demo', computedHash: computedHash(path.join(src, '.claude/skills/demo')) } },
    });
    assert.equal(g(origin, 'log', '-1', '--format=%s', 'chore/skill-demo').trim(), 'chore: add the demo skill');
    // gh got the explicit args; the body carries provenance and the hash.
    assert.equal(ghCalls.length, 1);
    const a = ghCalls[0]!;
    assert.deepEqual(a.slice(0, 2), ['pr', 'create']);
    assert.equal(a[a.indexOf('--repo') + 1], 'acme/target');
    assert.equal(a[a.indexOf('--base') + 1], 'main');
    assert.equal(a[a.indexOf('--title') + 1], 'chore: add the demo skill');
    const body = a[a.indexOf('--body') + 1]!;
    assert.match(body, new RegExp(computedHash(path.join(src, '.claude/skills/demo'))));
    assert.match(body, /acme\/skills/);
    assert.match(body, /Shephrd/);
    // Nothing left: one worktree (the checkout), the target's own tree and branch untouched.
    assert.equal(worktrees().length, 1);
    assert.equal(fs.existsSync(path.join(dst, '.claude')), false);
    assert.ok(readAudit(fx.paths.audit).some((l) => l.action === 'copy-pr:dst' && l.id === 'project:src/demo'));
    assert.ok(!branches().includes('chore/skill-demo'), 'no local branch is left');
    g(origin, 'branch', '-D', 'chore/skill-demo');
  });

  it('an existing branch name gets a suffix; a second copy of the same name is refused with the existing hash', async () => {
    g(origin, 'branch', 'chore/skill-demo', 'main');
    const taken = g(origin, 'branch', '--list').trim();
    assert.match(taken, /chore\/skill-demo/);
    const r = await copy({ dirs: ['.agents/skills'] });
    assert.equal(r.body.state, 'pr-opened', JSON.stringify(r.body));
    assert.match(r.body.branch, /^chore\/skill-demo-[0-9a-f]{8}$/);
    g(origin, 'branch', '-D', 'chore/skill-demo');
    // Put the skill on main in the target, then ask again.
    g(dst, 'fetch', '-q', 'origin');
    g(dst, 'merge', '-q', '--ff-only', `origin/${r.body.branch}`);
    g(dst, 'push', '-q', 'origin', 'main');
    ghCalls = [];
    const again = await copy({ dirs: ['.agents/skills'] });
    assert.equal(again.status, 409);
    assert.match(again.body.error, new RegExp(computedHash(path.join(src, '.claude/skills/demo'))));
    assert.equal(ghCalls.length, 0);
    assert.equal(worktrees().length, 1);
    assert.ok(!branches().includes('chore/skill-demo'), 'the failed attempt left no branch');
    // Reset the target for the following tests.
    g(dst, 'reset', '-q', '--hard', 'HEAD~1');
    g(dst, 'push', '-q', '-f', 'origin', 'main');
  });

  it('a target with no GitHub origin is refused with the local option named', async () => {
    repo = null;
    const r = await copy();
    assert.equal(r.status, 400);
    assert.match(r.body.error, /Local only/);
    assert.equal(worktrees().length, 1);
  });

  it('a Workspace that is not a git repo, or has no folder, is refused', async () => {
    assert.equal((await copy({ toWorkspaceId: 'nogit' })).status, 400);
    assert.equal((await copy({ toWorkspaceId: 'none' })).status, 400);
    assert.equal((await copy({ toWorkspaceId: 'nope' })).status, 404);
    assert.equal(fs.readdirSync(nogit).length, 0);
  });

  it('a failing gh reports the pushed branch; a failing push leaves no worktree, branch or file', async () => {
    ghResult = { code: 1, stdout: '', stderr: 'GraphQL: nope' };
    const r = await copy();
    assert.equal(r.status, 200);
    assert.equal(r.body.state, 'failed');
    assert.match(r.body.error, /pushed/);
    assert.ok(r.body.branch);
    assert.equal(worktrees().length, 1);
    g(origin, 'branch', '-D', r.body.branch);
    // Break the remote: the push fails after the commit exists.
    g(dst, 'remote', 'set-url', 'origin', path.join(tmp, 'gone.git'));
    g(dst, 'update-ref', 'refs/remotes/origin/main', 'main');
    const mid = await copy();
    assert.equal(mid.body.state, 'failed', JSON.stringify(mid.body));
    g(dst, 'remote', 'set-url', 'origin', origin);
    assert.equal(worktrees().length, 1);
    assert.equal(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('shephrd-skillcopy-')).length, 0, 'no temp folder is left');
    assert.deepEqual(branches().filter((b) => b.startsWith('chore/')), []);
    assert.equal(fs.existsSync(path.join(dst, '.claude')), false);
  });

  it('refuses bad requests and symlinked sources without touching anything', async () => {
    assert.equal((await copy({ dirs: [] })).status, 400);
    assert.equal((await copy({ dirs: ['.ssh'] })).status, 400);
    assert.equal((await copy({ mode: 'sync' })).status, 400);
    assert.equal((await copy({ from: { kind: 'project', workspaceId: 'src', name: 'linky' } })).status, 400);
    assert.equal((await copy({ from: { kind: 'project', workspaceId: 'src', name: 'aliased' } })).status, 400);
    assert.equal((await copy({ from: { kind: 'user', id: 'nope' } })).status, 404);
    assert.equal((await copy({ from: { kind: 'wat' } })).status, 400);
    assert.equal(ghCalls.length, 0);
  });
});

describe('copy as local files', () => {
  it('writes real files, lists them in .git/info/exclude and changes nothing else', async () => {
    const r = await copy({ mode: 'local', dirs: ['.claude/skills', '.agents/skills'] });
    assert.equal(r.body.state, 'written-local', JSON.stringify(r.body));
    for (const d of ['.claude/skills', '.agents/skills']) {
      const st = fs.lstatSync(path.join(dst, d, 'demo'));
      assert.ok(st.isDirectory() && !st.isSymbolicLink());
      assert.equal(computedHash(path.join(dst, d, 'demo')), computedHash(path.join(src, '.claude/skills/demo')));
    }
    assert.equal(g(dst, 'status', '--porcelain').trim(), '', 'untracked and excluded: git sees nothing');
    const ex = fs.readFileSync(path.join(dst, '.git/info/exclude'), 'utf8');
    assert.ok(ex.includes('.claude/skills/demo\n') && ex.includes('.agents/skills/demo\n'));
    assert.equal(fs.existsSync(path.join(dst, 'skills-lock.json')), false);
    assert.equal(ghCalls.length, 0);
    assert.equal(worktrees().length, 1);
    // A second copy conflicts and names the hash; nothing is half-written.
    const again = await copy({ mode: 'local', dirs: ['.claude/skills'] });
    assert.equal(again.status, 409);
    assert.match(again.body.error, /hash [0-9a-f]{64}/);
    assert.equal(fs.readdirSync(path.join(dst, '.claude/skills')).join(), 'demo');
    fs.rmSync(path.join(dst, '.claude'), { recursive: true });
    fs.rmSync(path.join(dst, '.agents'), { recursive: true });
  });

  it('a conflict in the second folder rolls the first back; a tracked name is a conflict even when deleted', async () => {
    fs.mkdirSync(path.join(dst, '.agents/skills/demo'), { recursive: true });
    fs.writeFileSync(path.join(dst, '.agents/skills/demo/SKILL.md'), 'mine');
    const r = await copy({ mode: 'local', dirs: ['.claude/skills', '.agents/skills'] });
    assert.equal(r.status, 409);
    assert.equal(fs.existsSync(path.join(dst, '.claude')), false);
    assert.equal(fs.readFileSync(path.join(dst, '.agents/skills/demo/SKILL.md'), 'utf8'), 'mine');
    g(dst, 'add', '-f', '.agents');
    g(dst, 'commit', '-q', '-m', 'track it');
    fs.rmSync(path.join(dst, '.agents'), { recursive: true });
    const tracked = await copy({ mode: 'local', dirs: ['.agents/skills'] });
    assert.equal(tracked.status, 409);
    assert.match(tracked.body.error, /tracked/);
    g(dst, 'reset', '-q', '--hard', 'HEAD~1');
  });

  it('refuses a target whose skills folder is a link out of the repo', async () => {
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(outside);
    fs.mkdirSync(path.join(dst, '.claude'));
    fs.symlinkSync(outside, path.join(dst, '.claude/skills'));
    const r = await copy({ mode: 'local' });
    assert.equal(r.status, 400);
    assert.deepEqual(fs.readdirSync(outside), []);
    fs.rmSync(path.join(dst, '.claude'), { recursive: true });
  });

  it('a Workspace that is not a git repo is refused', async () => {
    assert.equal((await copy({ mode: 'local', toWorkspaceId: 'nogit' })).status, 400);
  });
});

describe('copy of a registry skill', () => {
  it('needs a reviewed skill, writes its upstream into the lock file and names who reviewed it', async () => {
    const id = 'acme--skills--upstream';
    const from = { kind: 'user', id };
    assert.equal((await copy({ from })).status, 409, 'pending review: not copied');
    const sk = (await request('GET', '/api/skills')).body.installed.find((s: any) => s.id === id);
    await post(`/api/skills/${id}/enable`, { reviewedHash: sk.hash });
    const r = await copy({ from, dirs: ['.agents/skills'] });
    assert.equal(r.body.state, 'pr-opened', JSON.stringify(r.body));
    const lock = JSON.parse(onOrigin(r.body.branch, 'skills-lock.json'));
    assert.equal(lock.skills.upstream.source, 'acme/skills');
    assert.equal(lock.skills.upstream.commit, sk.source.ref);
    assert.equal(lock.skills.upstream.computedHash, sk.hash);
    assert.match(ghCalls[0]![ghCalls[0]!.indexOf('--body') + 1]!, /Reviewed by user in Shephrd/);
    // Tampering with the store is caught before anything is written.
    fs.writeFileSync(path.join(fx.paths.store, sk.hash, 'SKILL.md'), 'tampered');
    ghCalls = [];
    assert.equal((await copy({ from, dirs: ['.claude/skills'] })).status, 409);
    assert.equal(ghCalls.length, 0);
  });
});

describe('who may call it', () => {
  it('needs X-Shephrd and is closed to every device; not on the phone allowlist; not under /api/mcp', async () => {
    assert.equal((await post('/api/skills/copy', {}, {})).status, 403);
    assert.equal((await post('/api/skills/import', { source: { workspaceId: 'src', name: 'demo' } }, {})).status, 403);
    for (const scope of ['full', 'phone']) {
      device = { id: 'd', scope };
      assert.equal((await copy()).status, 403, scope);
      assert.equal((await post('/api/skills/import', { source: { workspaceId: 'src', name: 'demo' } })).status, 403, scope);
    }
    device = undefined;
    assert.deepEqual(LAN_ALLOWLIST.filter((r) => /skills\/(copy|import)/.test(r.path)), []);
    assert.equal((await post('/api/mcp/skills/copy', { from: { kind: 'project', workspaceId: 'src', name: 'demo' }, toWorkspaceId: 'dst', dirs: ['.claude/skills'], mode: 'local' }, { ...X, 'x-shephrd-pane': 'p' })).status, 404);
    assert.equal(fs.existsSync(path.join(dst, '.claude')), false);
    const paths = (router: any): string[] => {
      const out: string[] = [];
      for (const layer of router.stack ?? []) {
        if (layer.route) out.push(String(layer.route.path));
        else if (layer.handle?.stack) out.push(...paths(layer.handle));
      }
      return out;
    };
    assert.deepEqual(paths(mcpRouter({} as unknown as Fleet, {} as never, {} as never)).filter((p) => /skills|copy/i.test(p) && !/skills-link/.test(p)), []);
  });
});
