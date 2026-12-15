import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import express from 'express';
import type { GithubCloneJob, GithubOwners, GithubRepoPage } from '@shephrd/shared';
import { isAllowed } from '../lan/app.ts';
import { RootError, cloneRepo, ghCredentialArgs, type CloneOptions, type GitRunner } from '../workspaces/open.ts';
import { Clones, cloneError, destinationFor, originOf, readProgress } from './clone.ts';
import { GH_CLI_APP_URL, Gh, type GhRunner, accessFrom, byPushed, ghFailure, matches, parseFullName, parseInclude, toRepo } from './gh.ts';
import { githubRouter } from './routes.ts';

// ---- A stand-in for `gh` -------------------------------------------------------------------------

/** `gh api -i` output for a status and JSON body. */
function http(status: number, body: unknown, headers: Record<string, string> = {}): string {
  const head = Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join('\n');
  return `HTTP/2.0 ${status} X\nContent-Type: application/json\n${head}${head ? '\n' : ''}\n${JSON.stringify(body)}`;
}

function repo(owner: string, name: string, pushed: string | null, extra: Record<string, unknown> = {}) {
  return { name, full_name: `${owner}/${name}`, owner: { login: owner }, description: `${name} desc`, private: false, fork: false, archived: false, pushed_at: pushed, default_branch: 'main', ...extra };
}

/** A fake runner: `routes` maps an `api` path prefix to its answer; without `signedIn`, `gh` fails as it does with no login. */
function fakeGh(routes: Record<string, string | ((p: string) => string)>, signedIn = true): { run: GhRunner; calls: string[] } {
  const calls: string[] = [];
  const run: GhRunner = async (args) => {
    calls.push(args.join(' '));
    if (args[0] === 'config') return { code: 0, stdout: 'https\n', stderr: '' };
    if (!signedIn) return { code: 4, stdout: '', stderr: 'To get started with GitHub CLI, please run:  gh auth login' };
    assert.deepEqual(args.slice(0, 5), ['api', '-i', '--hostname', 'github.com', '--'], 'the path comes after --, on github.com only');
    const p = args[args.length - 1]!;
    const key = Object.keys(routes).sort((a, b) => b.length - a.length).find((k) => p.startsWith(k));
    if (!key) return { code: 1, stdout: http(404, { message: 'Not Found' }), stderr: 'gh: Not Found (HTTP 404)' };
    const v = routes[key]!;
    const out = typeof v === 'function' ? v(p) : v;
    return { code: out.startsWith('HTTP/2.0 2') ? 0 : 1, stdout: out, stderr: '' };
  };
  return { run, calls };
}

const ME = http(200, { login: 'octo', name: 'Octo Cat', avatar_url: 'https://avatars.githubusercontent.com/u/1' });

describe('gh answers', () => {
  it('parses gh api -i output, JSON or not', () => {
    const h = parseInclude(http(403, { message: 'nope' }, { 'X-GitHub-SSO': 'required; url=https://github.com/orgs/acme/sso?authorization_request=1' }))!;
    assert.equal(h.status, 403);
    assert.equal(h.headers['x-github-sso'], 'required; url=https://github.com/orgs/acme/sso?authorization_request=1');
    assert.deepEqual(h.body, { message: 'nope' });
    assert.equal(parseInclude('gh: not logged in'), null);
  });

  it('names SSO and third-party restrictions in plain English, with where to fix them', () => {
    const sso = accessFrom(parseInclude(http(403, { message: 'Resource protected by organization SAML enforcement.' }, { 'X-GitHub-SSO': 'required; url=https://github.com/orgs/acme/sso?x=1' }))!, 'acme')!;
    assert.equal(sso.access, 'sso');
    assert.equal(sso.url, 'https://github.com/orgs/acme/sso?x=1');
    assert.match(sso.hint, /single sign-on/);
    const oauth = accessFrom(parseInclude(http(403, { message: 'Although you appear to have the correct authorization credentials, the `acme` organization has enabled OAuth App access restrictions' }))!, 'acme')!;
    assert.equal(oauth.access, 'restricted');
    assert.equal(oauth.url, GH_CLI_APP_URL);
    assert.equal(accessFrom(parseInclude(http(200, []))!, 'acme'), null);
  });

  it('reads repos, sorts by push, and searches name and description', () => {
    const a = toRepo(repo('o', 'alpha', '2026-01-01T00:00:00Z', { private: true, fork: true, archived: true, description: '  ' }))!;
    assert.deepEqual([a.private, a.fork, a.archived, a.description, a.defaultBranch], [true, true, true, null, 'main']);
    const b = toRepo(repo('o', 'beta', '2026-06-01T00:00:00Z'))!;
    const c = toRepo(repo('o', 'empty', null))!;
    assert.deepEqual([c, a, b].sort(byPushed).map((r) => r.name), ['beta', 'alpha', 'empty']);
    assert.ok(matches(b, 'BETA desc'));
    assert.ok(!matches(b, 'beta zzz'));
    assert.ok(!matches(toRepo(repo('acme-labs', 'web', null))!, 'acme'), 'the owner is not searched');
    // gh's output is untrusted: a name that isn't one is dropped, whole.
    for (const bad of [1, null, 'x', '../x', 'a/..', '-o/x', 'a/b/c', 'a/b\n', 'a/b c', 'a/$(id)']) assert.equal(toRepo({ full_name: bad }), null, String(bad));
  });
});

describe('Gh owners', () => {
  it('lists the user then every org, with a hint for each one it cannot list', async () => {
    const { run } = fakeGh({
      user: ME,
      'user/memberships/orgs': http(200, [
        { state: 'active', organization: { login: 'zeta', avatar_url: 'z' } },
        { state: 'active', organization: { login: 'acme', avatar_url: 'a' } },
        { state: 'pending', organization: { login: 'invited', avatar_url: 'i' } },
        { state: 'active', organization: { login: 'locked', avatar_url: 'l' } },
      ]),
      'orgs/zeta/repos': http(200, [repo('zeta', 'x', null)]),
      'orgs/acme/repos': http(403, { message: 'Resource protected by organization SAML enforcement.' }, { 'X-GitHub-SSO': 'required; url=https://github.com/orgs/acme/sso?r=1' }),
      'orgs/locked/repos': http(403, { message: 'the `locked` organization has enabled OAuth App access restrictions' }),
    });
    const o = await new Gh({ run, installed: () => true }).owners();
    assert.equal(o.status, 'signed-in');
    assert.equal(o.viewer, 'octo');
    assert.deepEqual(o.owners.map((x) => [x.login, x.kind, x.access]), [
      ['octo', 'user', 'ok'],
      ['acme', 'org', 'sso'],
      ['invited', 'org', 'pending'],
      ['locked', 'org', 'restricted'],
      ['zeta', 'org', 'ok'],
    ]);
    assert.equal(o.owners[1]!.accessUrl, 'https://github.com/orgs/acme/sso?r=1');
    assert.match(o.owners[2]!.accessHint!, /pending invite/);
    assert.equal(o.owners[0]!.name, 'Octo Cat');
    assert.equal(o.owners[0]!.avatarUrl, 'https://avatars.githubusercontent.com/u/1');
    assert.equal(o.owners[1]!.avatarUrl, null, 'only GitHub’s own https avatars are passed on');
  });

  it('drops odd org names and links that leave github.com', async () => {
    const { run, calls } = fakeGh({
      user: ME,
      'user/memberships/orgs': http(200, [{ state: 'active', organization: { login: '--evil' } }, { state: 'active', organization: { login: '../x' } }, null, { state: 'active', organization: { login: 'acme' } }]),
      'orgs/acme/repos': http(403, { message: 'SAML' }, { 'X-GitHub-SSO': 'required; url=https://evil.example/sso' }),
    });
    const o = await new Gh({ run, installed: () => true }).owners();
    assert.deepEqual(o.owners.map((x) => x.login), ['octo', 'acme']);
    assert.equal(o.owners[1]!.accessUrl, 'https://github.com/orgs/acme/sso');
    assert.ok(!calls.some((c) => c.includes('evil') || c.includes('..')));
  });

  it('keeps an org it could not check, and says offline is offline', async () => {
    const { run } = fakeGh({ user: ME, 'user/memberships/orgs': http(200, [{ state: 'active', organization: { login: 'acme' } }]), 'orgs/acme/repos': 'gh crashed' });
    assert.equal((await new Gh({ run, installed: () => true }).owners()).owners[1]!.access, 'error');
    const offline: GhRunner = async () => ({ code: 1, stdout: '', stderr: 'error connecting to api.github.com\ncheck your internet connection' });
    await assert.rejects(new Gh({ run: offline, installed: () => true }).owners(), (e: Error & { status?: number }) => e.status === 503 && /internet connection/.test(e.message));
    assert.equal(ghFailure('timed out').status, 503);
  });

  it('says signed out or not installed instead of failing', async () => {
    assert.equal((await new Gh({ run: fakeGh({}, false).run, installed: () => true }).owners()).status, 'signed-out');
    assert.equal((await new Gh({ run: fakeGh({}).run, installed: () => false }).owners()).status, 'no-gh');
  });

  it('falls back to public orgs when memberships are unreadable', async () => {
    const { run } = fakeGh({ user: ME, 'user/memberships/orgs': http(403, { message: 'needs read:org' }), 'user/orgs': http(200, [{ login: 'pub', avatar_url: 'p' }]), 'orgs/pub/repos': http(200, []) });
    const o = await new Gh({ run, installed: () => true }).owners();
    assert.deepEqual(o.owners.map((x) => x.login), ['octo', 'pub']);
  });
});

describe('Gh repos', () => {
  it('pages through an org, sorts by push and caches for a minute', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => repo('acme', `r${i}`, `2025-01-${String((i % 28) + 1).padStart(2, '0')}T00:00:00Z`));
    const { run, calls } = fakeGh({
      user: ME,
      'user/memberships/orgs': http(200, [{ state: 'active', organization: { login: 'acme' } }]),
      'orgs/acme/repos?per_page=1': http(200, []),
      'orgs/acme/repos?type=all&sort=pushed&per_page=100&page=1': http(200, page1),
      'orgs/acme/repos?type=all&sort=pushed&per_page=100&page=2': http(200, [repo('acme', 'newest', '2026-11-01T00:00:00Z')]),
    });
    let now = 0;
    const gh = new Gh({ run, installed: () => true, now: () => now });
    const { repos, truncated } = await gh.repos('acme');
    assert.equal(truncated, false);
    assert.equal(repos.length, 101);
    assert.equal(repos[0]!.name, 'newest');
    const before = calls.length;
    await gh.repos('acme');
    assert.equal(calls.length, before, 'cached');
    now = 61_000;
    await gh.repos('acme');
    assert.ok(calls.length > before, 'refetched after a minute');
  });

  it("lists the user's own repos and refuses a bad owner name", async () => {
    const { run, calls } = fakeGh({ user: ME, 'user/memberships/orgs': http(200, []), 'user/repos?affiliation=owner': http(200, [repo('octo', 'mine', null)]) });
    const gh = new Gh({ run, installed: () => true });
    assert.deepEqual((await gh.repos('octo')).repos.map((r) => r.name), ['mine']);
    assert.ok(calls.some((c) => c.includes('user/repos?affiliation=owner&sort=pushed')));
    for (const bad of ['../etc', '-x', 'a/b', '']) await assert.rejects(gh.repos(bad), /GitHub account name/);
  });

  it('says when an owner has more repos than it reads', async () => {
    const full = http(200, Array.from({ length: 100 }, (_, i) => repo('octo', `r${i}`, null)));
    const { run } = fakeGh({ user: ME, 'user/memberships/orgs': http(200, []), 'user/repos?affiliation=owner': full });
    const all = await new Gh({ run, installed: () => true }).repos('octo');
    assert.deepEqual([all.repos.length, all.truncated], [1000, true]);
  });

  it('clones over the protocol gh is set to', async () => {
    const { run } = fakeGh({});
    assert.equal(await new Gh({ run }).cloneUrl('acme/web'), 'https://github.com/acme/web.git');
    assert.equal(await new Gh({ run: async () => ({ code: 0, stdout: 'ssh\n', stderr: '' }) }).cloneUrl('acme/web'), 'git@github.com:acme/web.git');
  });

  it('turns an SSO refusal into a 403 with the hint', async () => {
    const { run } = fakeGh({
      user: ME,
      'user/memberships/orgs': http(200, [{ state: 'active', organization: { login: 'acme' } }]),
      'orgs/acme/repos': http(403, { message: 'Resource protected by organization SAML enforcement.' }),
    });
    await assert.rejects(new Gh({ run, installed: () => true }).repos('acme'), (e: Error & { status?: number }) => e.status === 403 && /single sign-on/.test(e.message));
  });
});

// ---- Clone ------------------------------------------------------------------------------------

function tmpDir(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-gh-')));
}

const PROGRESS = "Cloning into 'x'...\nremote: Counting objects:  50% (1/2)\rReceiving objects:  50% (5/10)\r";

/** `cloneRepo` itself, with `git` stood in for: writes progress, then makes `.git` or fails with `stderr`. */
function fakeClone(home: string, stderr = '', calls: { args: string[]; env: NodeJS.ProcessEnv }[] = []) {
  const git: GitRunner = async (args, options, onStderr) => {
    calls.push({ args, env: options.env ?? {} });
    onStderr?.(PROGRESS);
    const dest = args.at(-1)!;
    if (stderr) {
      fs.writeFileSync(path.join(dest, 'partial'), 'x');
      throw Object.assign(new Error('Command failed'), { stderr });
    }
    fs.mkdirSync(path.join(dest, '.git'));
    onStderr?.('Resolving deltas: 100% (3/3), done.\n');
  };
  return (url: string, parent: string, opts: CloneOptions) => cloneRepo(url, parent, home, git, opts);
}

const base = (dir: string) => ({ codeDir: () => dir, url: async (n: string) => `https://github.com/${n}.git`, gh: () => '/opt/bin/gh', origin: async () => null });

async function settle(clones: Clones, id: string): Promise<GithubCloneJob> {
  for (let i = 0; i < 200; i++) {
    const j = clones.get(id)!;
    if (j.state === 'done' || j.state === 'failed') return j;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('clone never settled');
}

describe('clone', () => {
  it('accepts only owner/repo', () => {
    assert.deepEqual(parseFullName('acme/web.app'), { owner: 'acme', name: 'web.app' });
    for (const bad of ['acme', 'acme/..', '../x/y', 'acme/x/y', 'acme/x.git', 'acme/ x', '-acme/x', '/x', 'acme/', 'acme/x\n', 42]) assert.equal(parseFullName(bad), null, String(bad));
  });

  it('reuses a folder holding the same repo and suffixes past a different one', async () => {
    const dir = tmpDir();
    const origins: Record<string, string> = {};
    const origin = async (d: string) => origins[d] ?? null;
    assert.deepEqual(await destinationFor(dir, 'acme/web', origin), { dest: path.join(dir, 'web'), reuse: false });
    fs.mkdirSync(path.join(dir, 'web'));
    origins[path.join(dir, 'web')] = 'acme/web';
    assert.deepEqual(await destinationFor(dir, 'ACME/web', origin), { dest: path.join(dir, 'web'), reuse: true });
    origins[path.join(dir, 'web')] = 'other/web';
    assert.deepEqual(await destinationFor(dir, 'acme/web', origin), { dest: path.join(dir, 'web-2'), reuse: false });
    fs.mkdirSync(path.join(dir, 'web-2'));
    origins[path.join(dir, 'web-2')] = 'acme/web';
    assert.deepEqual(await destinationFor(dir, 'acme/web', origin), { dest: path.join(dir, 'web-2'), reuse: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("reads git's progress into one percent", () => {
    assert.deepEqual(readProgress('remote: Counting objects:  10% (1/10)'), { phase: 'Preparing', percent: 0 });
    assert.deepEqual(readProgress('Receiving objects:  50% (5/10)\rReceiving objects: 100% (10/10)'), { phase: 'Downloading', percent: 80 });
    assert.deepEqual(readProgress('Receiving objects: 100%\nResolving deltas:  40% (2/5)'), { phase: 'Unpacking', percent: 86 });
    assert.equal(readProgress("Cloning into 'x'..."), null);
  });

  it('says why a clone failed in plain English', () => {
    assert.match(cloneError("fatal: unable to access 'https://github.com/a/b/': Could not resolve host: github.com", 'a/b'), /internet connection/);
    assert.match(cloneError('fatal: write error: No space left on device', 'a/b'), /disk is full/i);
    assert.match(cloneError('remote: Repository not found.\nfatal: repository not found', 'a/b'), /wouldn’t let this login clone a\/b/);
    assert.match(cloneError('fatal: could not create work tree dir', 'a/b'), /couldn’t write to the code folder/);
    assert.match(cloneError("remote: Write access to repository not granted.\nfatal: unable to access 'https://github.com/a/b.git/': The requested URL returned error: 403", 'a/b'), /wouldn’t let this login clone a\/b/);
    assert.match(cloneError("fatal: could not read Username for 'https://github.com': terminal prompts disabled", 'a/b'), /wouldn’t let this login/);
    assert.match(cloneError("remote: The 'a' organization has enabled or enforced SAML SSO.\nfatal: unable to access …: The requested URL returned error: 403", 'a/b'), /single sign-on/);
    assert.match(cloneError('git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.', 'a/b'), /SSH key/);
    assert.match(cloneError('Host key verification failed.', 'a/b'), /ssh -T/);
    assert.match(cloneError('timed out', 'a/b'), /took too long/);
    // Names in git's text are not reasons.
    const notFound = (n: string) => `Cloning into '/Users/o/sso code/${n.split('/')[1]}'...\nremote: Repository not found.\nfatal: repository 'https://github.com/${n}.git/' not found`;
    for (const n of ['sso/web', 'acme/saml', 'saml-sso/single-sign-on']) assert.match(cloneError(notFound(n), n), /wouldn’t let this login clone/, n);
    assert.match(cloneError("Cloning into '/o/access-denied'...\nfatal: unable to access 'https://github.com/a/access-denied.git/': Could not resolve host: github.com", 'a/access-denied'), /internet connection/);
    assert.match(cloneError("remote: The 'sso-org' organization has enabled or enforced SAML SSO.", 'sso-org/b'), /^sso-org uses single sign-on/);
    assert.equal(cloneError('fatal: something odd 0xdeadbeef', 'a/b'), 'Couldn’t clone a/b. Try again in a moment.');
  });

  it('clones through cloneRepo with gh as the only credential, reads progress, and opens it', async () => {
    const dir = tmpDir();
    const opened: string[] = [];
    const calls: { args: string[]; env: NodeJS.ProcessEnv }[] = [];
    const clones = new Clones({ ...base(dir), open: async (root) => (opened.push(root), 'ws-1'), clone: fakeClone(path.dirname(dir), '', calls) });
    const job = clones.start('acme/web');
    assert.equal(job.state, 'cloning');
    assert.equal(clones.start('ACME/web').id, job.id, 'one clone per repo at a time');
    const done = await settle(clones, job.id);
    assert.deepEqual([done.state, done.workspaceId, done.percent, done.error], ['done', 'ws-1', 100, null]);
    assert.deepEqual(opened, [path.join(dir, 'web')]);
    const { args, env } = calls[0]!;
    assert.deepEqual(args.slice(-7), ['clone', '--progress', '--template=', '--no-recurse-submodules', '--', 'https://github.com/acme/web.git', path.join(dir, 'web')]);
    // #212's isolation is still all there.
    for (const flag of ['core.hooksPath=/dev/null', 'protocol.allow=never', 'http.followRedirects=false']) assert.ok(args.includes(flag), flag);
    assert.deepEqual([env.GIT_CONFIG_GLOBAL, env.GIT_CONFIG_NOSYSTEM, env.GIT_TERMINAL_PROMPT], ['/dev/null', '1', '0']);
    assert.ok(args.includes("credential.https://github.com.helper=!'/opt/bin/gh' auth git-credential"));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a clone by URL gets no credential helper', async () => {
    const dir = tmpDir();
    await cloneRepo('https://github.com/acme/web.git', dir, path.dirname(dir), async (args) => {
      assert.ok(!args.some((a) => a.includes('credential')), args.join(' '));
      assert.ok(!args.includes('--progress'));
      fs.mkdirSync(path.join(args.at(-1)!, '.git'));
    });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('real git asks gh for github.com over HTTPS and for no other host, inside the isolated config', () => {
    const dir = path.join(tmpDir(), "o'dd dir");
    fs.mkdirSync(dir);
    const gh = path.join(dir, 'gh');
    fs.writeFileSync(gh, `#!/bin/sh\necho "$@" >> '${dir.replaceAll("'", `'\\''`)}/calls'\necho username=octo\necho password=stub-token\n`, { mode: 0o755 });
    const fill = (url: string) => {
      try {
        return execFileSync('git', [...ghCredentialArgs(gh), 'credential', 'fill'], {
          input: `url=${url}\n\n`, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'],
          env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/usr/bin/false' },
        });
      } catch {
        return 'refused';
      }
    };
    assert.match(fill('https://github.com/acme/private.git'), /password=stub-token/);
    assert.equal(fs.readFileSync(path.join(dir, 'calls'), 'utf8'), 'auth git-credential get\n');
    for (const other of ['https://github.com.evil.example/a/b', 'https://evil.example/a/b', 'http://github.com/a/b']) assert.equal(fill(other), 'refused', other);
    assert.ok(!ghCredentialArgs(gh).join(' ').includes('stub-token'));
    assert.throws(() => ghCredentialArgs('gh'), RootError);
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  });

  it('reuses a same-repo folder without cloning', async () => {
    const dir = tmpDir();
    fs.mkdirSync(path.join(dir, 'web'));
    const clones = new Clones({ ...base(dir), open: async () => 'ws-2', clone: async () => assert.fail('no clone'), origin: async (d) => (d === path.join(dir, 'web') ? 'acme/web' : null) });
    const done = await settle(clones, clones.start('acme/web').id);
    assert.deepEqual([done.state, done.reused, done.workspaceId], ['done', true, 'ws-2']);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('opens the Workspace that has the repo on another folder, without cloning', async () => {
    const dir = tmpDir();
    const clones = new Clones({ ...base(dir), open: async () => assert.fail('no open'), clone: async () => assert.fail('no clone'), openRepo: async () => ({ workspaceId: 'ws-sub', root: '/code/web/app' }) });
    const done = await settle(clones, clones.start('acme/web').id);
    assert.deepEqual([done.state, done.reused, done.workspaceId, done.dest], ['done', true, 'ws-sub', '/code/web/app']);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('clones next to a folder that holds something else, never into it', async () => {
    const dir = tmpDir();
    fs.mkdirSync(path.join(dir, 'web'));
    const clones = new Clones({ ...base(dir), open: async () => 'ws-3', clone: fakeClone(path.dirname(dir)) });
    const done = await settle(clones, clones.start('acme/web').id);
    assert.deepEqual([done.state, done.dest], ['done', path.join(dir, 'web-2')]);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'web')), []);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reads a folder’s origin, and only of a finished clone', async () => {
    const dir = tmpDir();
    const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });
    git('init');
    const index = path.join(dir, '.git', 'index');
    git('remote', 'add', 'origin', 'https://github.com/Acme/Web.git');
    assert.equal(await originOf(dir), null, 'a half clone has no index');
    fs.writeFileSync(index, '');
    assert.equal(await originOf(dir), 'acme/web');
    for (const [url, want] of [['git@github.com:acme/web.git', 'acme/web'], ['ssh://git@github.com/acme/web', 'acme/web'], ['https://evilgithub.com/acme/web', null], ['https://evil.example/github.com/acme/web', null]] as const) {
      git('remote', 'set-url', 'origin', url);
      assert.equal(await originOf(dir), want, url);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reuses a finished clone of an empty repo, and never a half clone', async () => {
    const dir = tmpDir();
    const run = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
    const asGithub = (d: string) => run('-C', d, 'remote', 'set-url', 'origin', 'https://github.com/acme/web.git');
    run('init', '--bare', 'empty.git');
    run('clone', 'empty.git', 'web');
    asGithub('web');
    assert.ok(!fs.existsSync(path.join(dir, 'web', '.git', 'index')));
    assert.equal(await originOf(path.join(dir, 'web')), 'acme/web');
    assert.deepEqual(await destinationFor(dir, 'acme/web'), { dest: path.join(dir, 'web'), reuse: true });

    run('init', 'full');
    run('-C', 'full', '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'x');
    // Stopped before the checkout: refs and the branch's upstream, no index.
    run('clone', '--no-checkout', 'full', 'stopped');
    asGithub('stopped');
    assert.equal(await originOf(path.join(dir, 'stopped')), null);
    // Killed while it waited for the first byte.
    fs.writeFileSync(path.join(dir, 'hang'), '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
    const child = spawn('git', ['clone', '--no-local', '-u', path.join(dir, 'hang'), 'full', 'killed'], { cwd: dir, stdio: 'ignore', detached: true });
    const exited = new Promise((r) => child.once('exit', r));
    const config = path.join(dir, 'killed', '.git', 'config');
    for (let i = 0; i < 400 && !(fs.existsSync(config) && fs.readFileSync(config, 'utf8').includes('fetch =')); i++) await new Promise((r) => setTimeout(r, 10));
    process.kill(-child.pid!, 'SIGKILL');
    await exited;
    asGithub('killed');
    assert.equal(await originOf(path.join(dir, 'killed')), null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('gives two same-named repos started together a folder each', async () => {
    const dir = tmpDir();
    const clones = new Clones({ ...base(dir), open: async (root) => root, clone: fakeClone(path.dirname(dir)) });
    const jobs = [clones.start('acme/web'), clones.start('octo/web')];
    const done = await Promise.all(jobs.map((j) => settle(clones, j.id)));
    assert.deepEqual(done.map((j) => [j.state, j.error]), [['done', null], ['done', null]]);
    assert.deepEqual(done.map((j) => path.basename(j.dest)).sort(), ['web', 'web-2']);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('fails cleanly, removes the partial clone and can be retried', async () => {
    const dir = tmpDir();
    const logs: string[] = [];
    const token = 'ghp_' + 'a1B2c3D4e5'.repeat(4).slice(0, 36);
    const clones = new Clones({ ...base(dir), open: async () => 'never', log: (l) => logs.push(l), clone: fakeClone(path.dirname(dir), `fatal: unable to access 'https://github.com/acme/web/': Could not resolve host: github.com ${token}\n`) });
    const done = await settle(clones, clones.start('acme/web').id);
    assert.deepEqual([done.state, done.error], ['failed', 'Couldn’t reach GitHub. Check your internet connection and try again.']);
    assert.deepEqual(fs.readdirSync(dir), []);
    assert.ok(logs.length && !logs.join().includes(token), 'git’s text is logged redacted');
    assert.notEqual(clones.start('acme/web').id, done.id);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('keeps a finished clone when the Workspace does not open, and says where it is', async () => {
    const dir = tmpDir();
    const clones = new Clones({ ...base(dir), open: async () => Promise.reject(new Error('herdr socket')), clone: fakeClone(path.dirname(dir)) });
    const done = await settle(clones, clones.start('acme/web').id);
    assert.equal(done.state, 'failed');
    assert.ok(done.error!.includes(path.join(dir, 'web')) && !done.error!.includes('herdr socket'));
    assert.ok(fs.existsSync(path.join(dir, 'web', '.git')));
    assert.throws(() => clones.start('acme/.github'), /starts with a dot/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// ---- Routes ------------------------------------------------------------------------------------

async function serve(router: express.Router): Promise<{ base: string; close: () => void }> {
  const app = express();
  app.use(express.json());
  app.use('/api', router);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`, close: () => server.close() };
}

describe('github routes', () => {
  it('pages and searches repos and marks the ones already added', async () => {
    const { run } = fakeGh({
      user: ME,
      'user/memberships/orgs': http(200, []),
      'user/repos?affiliation=owner': http(200, [repo('octo', 'web', '2026-03-01T00:00:00Z'), repo('octo', 'api', '2026-02-01T00:00:00Z'), repo('octo', 'old', '2020-01-01T00:00:00Z'), repo('octo', 'gone', '2026-01-01T00:00:00Z')]),
    });
    const dir = tmpDir();
    fs.mkdirSync(path.join(dir, 'web'));
    fs.mkdirSync(path.join(dir, 'gone'));
    const router = githubRouter(
      { open: () => [{ id: 'ws-web', root: path.join(dir, 'web') }], known: () => [{ root: path.join(dir, 'gone') }], openWorkspace: async () => 'x', codeDir: () => dir, codeDirSetting: () => dir },
      { gh: new Gh({ run, installed: () => true }), remote: async (root) => `octo/${path.basename(root)}` },
    );
    const { base, close } = await serve(router);
    try {
      const owners = (await (await fetch(`${base}/github/owners`)).json()) as GithubOwners;
      assert.deepEqual(owners.owners.map((o) => o.login), ['octo']);
      const p1 = (await (await fetch(`${base}/github/owners/octo/repos?perPage=2`)).json()) as GithubRepoPage;
      assert.deepEqual(p1.repos.map((r) => r.name), ['web', 'api']);
      assert.deepEqual([p1.total, p1.hasMore], [4, true]);
      assert.deepEqual(p1.repos[0]!.workspace, { state: 'open', workspaceId: 'ws-web', root: path.join(dir, 'web') });
      assert.equal(p1.repos[1]!.workspace, null);
      const p2 = (await (await fetch(`${base}/github/owners/octo/repos?perPage=2&page=2`)).json()) as GithubRepoPage;
      assert.deepEqual(p2.repos.map((r) => [r.name, r.workspace?.state ?? null]), [['gone', 'known'], ['old', null]]);
      const q = (await (await fetch(`${base}/github/owners/octo/repos?q=AP`)).json()) as GithubRepoPage;
      assert.deepEqual(q.repos.map((r) => r.name), ['api']);
      const bad = await fetch(`${base}/github/clone`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ fullName: '../x' }) });
      assert.equal(bad.status, 400);
      assert.deepEqual(await bad.json(), { error: 'That isn’t a GitHub repo name.' });
      // A repo this login doesn't list is refused, whatever its owner (a stranger's, an org the login isn't in, an unlisted repo of yours).
      for (const fullName of ['stranger/tool', 'octo/not-listed', 'https://github.com/octo/web', 'octo/web/../../x']) {
        const refused = await fetch(`${base}/github/clone`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ fullName }) });
        assert.ok([400, 403].includes(refused.status), `${fullName}: ${refused.status}`);
      }
      assert.equal((await fetch(`${base}/github/clone`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ fullName: 'stranger/tool' }) })).status, 403);
      assert.equal((await fetch(`${base}/github/clone/nope`)).status, 404);
    } finally {
      close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('clones through the route and is polled to done', async () => {
    const dir = tmpDir();
    const router = githubRouter(
      { open: () => [], known: () => [], openWorkspace: async () => 'ws-new', codeDir: () => dir, codeDirSetting: () => dir },
      { gh: new Gh({ run: fakeGh({ user: ME, 'user/memberships/orgs': http(200, []), 'user/repos?affiliation=owner': http(200, [repo('octo', 'tiny', '2026-03-01T00:00:00Z')]) }).run, installed: () => true }), remote: async () => null, cloneDeps: { clone: fakeClone(path.dirname(dir)), origin: async () => null, gh: () => null } },
    );
    const { base, close } = await serve(router);
    try {
      const res = await fetch(`${base}/github/clone`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ fullName: 'octo/tiny' }) });
      assert.equal(res.status, 202);
      let job = (await res.json()) as GithubCloneJob;
      for (let i = 0; i < 100 && job.state !== 'done'; i++) {
        await new Promise((r) => setTimeout(r, 10));
        job = (await (await fetch(`${base}/github/clone/${job.id}`)).json()) as GithubCloneJob;
      }
      assert.deepEqual([job.state, job.workspaceId, job.dest], ['done', 'ws-new', path.join(dir, 'tiny')]);
    } finally {
      close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is on the phone allowlist, as exactly these four routes', () => {
    for (const [m, p] of [['GET', '/api/github/owners'], ['GET', '/api/github/owners/octo/repos'], ['POST', '/api/github/clone'], ['GET', '/api/github/clone/x']] as const) assert.equal(isAllowed(m, p), true, p);
    for (const [m, p] of [['POST', '/api/github/owners'], ['PUT', '/api/github/clone'], ['DELETE', '/api/github/clone/x']] as const) assert.equal(isAllowed(m, p), false, p);
  });
});
