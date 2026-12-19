import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GIT_RETRY_SCRIPT, ensureGitTlsScript, pluginRefreshScript, prepareScript, skillsInstallScript } from './prework.ts';

/** The retry runs for real in bash, with a fake `git` that answers from a script and counts its calls. No sleeping, no network. */
const dirs: string[] = [];
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

function run(body: string, answers: { err: string; code: number }[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'retry-'));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(dir, 'answers.json'), JSON.stringify(answers));
  fs.writeFileSync(
    path.join(dir, 'bin/git'),
    `#!/usr/bin/env node
const fs=require('fs');const d=${JSON.stringify(dir)};
fs.appendFileSync(d+'/argv',process.argv.slice(2).join(' ')+'\\n');const n=Number(fs.existsSync(d+'/n')?fs.readFileSync(d+'/n','utf8'):0);fs.writeFileSync(d+'/n',String(n+1));
const a=JSON.parse(fs.readFileSync(d+'/answers.json','utf8'));const r=a[Math.min(n,a.length-1)];
if(r.err)process.stderr.write(r.err+'\\n');process.exit(r.code);
`,
    { mode: 0o755 },
  );
  const r = spawnSync('/bin/bash', ['-c', `set -euo pipefail\n${body}`], { encoding: 'utf8', env: { HOME: dir, PATH: `${dir}/bin:${path.dirname(process.execPath)}:/usr/bin:/bin`, SHEPHRD_GIT_RETRY_SLEEP: '0' } });
  const calls = Number(fs.existsSync(path.join(dir, 'n')) ? fs.readFileSync(path.join(dir, 'n'), 'utf8') : 0);
  return { ...r, calls };
}

const FAIL = (e: string) => ({ err: e, code: 128 });
const OK = { err: '', code: 0 };
const retry = (answers: { err: string; code: number }[]) => run(`${GIT_RETRY_SCRIPT}e=$(mktemp); rc=0; git_retry_5xx "$e" git clone x y || rc=$?; echo "rc=$rc"; cat "$e" >&2`, answers);

describe('git_retry_5xx', () => {
  it('retries once on a 502 and succeeds', () => {
    const r = retry([FAIL("fatal: unable to access 'https://github.com/a/b.git/': The requested URL returned error: 502"), OK]);
    assert.equal(r.calls, 2);
    assert.match(r.stdout, /rc=0/);
  });
  it('retries on a 503 too', () => {
    assert.equal(retry([FAIL('fatal: The requested URL returned error: 503'), OK]).calls, 2);
  });
  it('gives up after four 5xx: exactly four calls, the last failure kept', () => {
    const r = retry([FAIL('fatal: The requested URL returned error: 502'), FAIL('fatal: The requested URL returned error: 502'), FAIL('fatal: The requested URL returned error: 503'), FAIL('fatal: The requested URL returned error: 504')]);
    assert.equal(r.calls, 4);
    assert.match(r.stdout, /rc=128/);
    assert.match(r.stderr, /error: 504/);
  });
  it('does not retry a 4xx, an auth error or a missing repo', () => {
    for (const e of ['fatal: The requested URL returned error: 403', 'fatal: The requested URL returned error: 404', 'fatal: Authentication failed for x', 'fatal: could not read Username for https://github.com']) {
      const r = retry([FAIL(e), OK]);
      assert.equal(r.calls, 1, e);
      assert.match(r.stdout, /rc=128/);
    }
  });
  it('does not retry a 4xx that merely contains 5xx digits elsewhere', () => {
    assert.equal(retry([FAIL('fatal: The requested URL returned error: 429 at 14:05:02'), OK]).calls, 1);
  });
});

describe('gh_retry', () => {
  it('retries a DNS or connect error, then succeeds', () => {
    for (const e of ['fatal: unable to access x: Could not resolve host: github.com', 'fatal: unable to access x: Failed to connect to github.com port 443: Connection timed out', 'error: RPC failed; curl 56 Connection reset']) {
      assert.equal(retry([FAIL(e), OK]).calls, 2, e);
    }
  });
  it('makes one attempt on a TLS certificate error', () => {
    assert.equal(retry([FAIL('fatal: unable to access x: SSL certificate problem: self signed certificate'), OK]).calls, 1);
  });
  it('starts no new attempt past the time cap', () => {
    const r = run(`export SHEPHRD_GIT_RETRY_CAP=0\n${GIT_RETRY_SCRIPT}e=$(mktemp); rc=0; gh_retry "$e" git clone x y || rc=$?; echo "rc=$rc"`, [FAIL('fatal: The requested URL returned error: 502'), OK]);
    assert.equal(r.calls, 1);
    assert.match(r.stdout, /rc=128/);
  });
});

describe('retry lines', () => {
  it('name the step and the code or class, never the URL or a token', () => {
    const tok = 'x-access-token:ghp_SECRET123';
    for (const e of [`fatal: unable to access 'https://${tok}@github.com/a/b.git/': The requested URL returned error: 502`, `fatal: unable to access 'https://${tok}@github.com/a/b.git/': Could not resolve host: github.com`]) {
      const r = run(`${GIT_RETRY_SCRIPT}e=$(mktemp); gh_retry "$e" git clone --quiet https://${tok}@github.com/a/b.git y || true`, [FAIL(e), OK]);
      assert.match(r.stderr, /prework: git clone: GitHub unreachable \((HTTP 502|Could not resolve host)\); retry 1 of 3/);
      assert.doesNotMatch(r.stderr, /ghp_|x-access-token|github\.com/);
    }
  });
});

describe('net_diag', () => {
  it('prints one line with names only and no credential', () => {
    const r = run(`${GIT_RETRY_SCRIPT}export HTTPS_PROXY=http://user:hunter2@proxy.example:3128 NO_PROXY=localhost\nnet_diag`, [OK]);
    const line = r.stderr.split('\n').filter((l) => l.startsWith('prework-net:'));
    assert.equal(line.length, 1, r.stderr);
    assert.match(line[0]!, /proxy=.*HTTPS_PROXY/);
    assert.match(line[0]!, /github\.com->/);
    assert.doesNotMatch(r.stderr, /hunter2|user:/);
  });
});

describe('every GitHub call in setup retries a 502', () => {
  const FIVE = FAIL('fatal: unable to access x: The requested URL returned error: 502');
  const count = (verb: string) => fs.readFileSync(path.join(dirs.at(-1)!, 'argv'), 'utf8').split('\n').filter((l) => l.includes(verb)).length;
  it('plugin clone: 502 then success', () => {
    // No `origin/<base>` plugin files, so the script clones PLUGIN_REPO; the fake git answers every call.
    const r = run(`${GIT_RETRY_SCRIPT}claude() { :; }\nrefresh_plugin_probe=1\n${pluginRefreshScript('main')}`, [FAIL('fatal: Needed a single revision'), FIVE, OK]);
    assert.ok(count('clone --quiet --depth 1') >= 2, 'cloned again after the 502');
    void r;
  });
  it('skill fetch: 502 then success', () => {
    const sha = 'a'.repeat(40);
    const script = skillsInstallScript([{ name: 'sk', repo: 'acme/skills', ref: sha, path: 'skills/sk' } as never]);
    run(`${GIT_RETRY_SCRIPT}${script}`, [OK, FIVE, OK]);
    assert.equal(count('fetch --quiet --depth 1'), 2);
  });
  it('clone and fetch: a 502 then success, from the generated script', () => {
    const s = prepareScript({ repo: 'acme/app', branch: 'feat/x-1a2b', base: 'main', skills: [], sessionId: 's', workspaceId: 'w', requestId: 'r', needsMac: false } as never);
    assert.match(s, /gh_retry\b/);
    assert.match(s, /git_retry_5xx "\$ce" git clone --quiet/);
    assert.ok(s.indexOf('gh_retry() {') < s.indexOf('refresh_plugin() {'), 'the helper is defined before the backgrounded plugin and skill steps');
  });
  it('the clone step: repeated 502 fails with the network line, exit code kept', () => {
    const r = run(`${GIT_RETRY_SCRIPT}ce=$(mktemp); rc=0; gh_retry "$ce" git clone x y || rc=$?; cat "$ce" >&2; [ "$rc" = 0 ] || { net_diag; echo "rc=$rc"; }`, [FIVE]);
    assert.equal(r.calls, 4);
    assert.match(r.stdout, /rc=128/);
    assert.match(r.stderr, /prework-net: /);
  });
});

describe('where the retry is used', () => {
  it('the probe retries a 502 before it calls GitHub unreachable', () => {
    const r = run(`${ensureGitTlsScript('acme/app')}echo PROBE_OK`, [FAIL('fatal: The requested URL returned error: 502'), OK]);
    const argv = fs.readFileSync(path.join(dirs.at(-1)!, 'argv'), 'utf8');
    assert.equal(argv.split('\n').filter((l) => l.startsWith('ls-remote')).length, 2);
    assert.match(r.stdout, /PROBE_OK/);
  });
  it('the setup script clones and fetches through it', () => {
    const s = prepareScript({ repo: 'acme/app', branch: 'feat/x-1a2b', base: 'main', skills: [], sessionId: 's', workspaceId: 'w', requestId: 'r', needsMac: false } as never);
    assert.match(s, /git_retry_5xx "\$ce" git clone --quiet/);
    assert.match(s, /git_retry_5xx "\$ce" git fetch --quiet origin/);
  });
});
