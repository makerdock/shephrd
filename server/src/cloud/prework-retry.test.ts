import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GIT_RETRY_SCRIPT, ensureGitTlsScript, prepareScript } from './prework.ts';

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
  it('gives up after the second 5xx: exactly two calls, the failure kept', () => {
    const r = retry([FAIL('fatal: The requested URL returned error: 502'), FAIL('fatal: The requested URL returned error: 504')]);
    assert.equal(r.calls, 2);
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
