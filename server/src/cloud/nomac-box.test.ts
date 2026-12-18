import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { CloudBoxes, CloudError } from './lifecycle.ts';
import { ensureNomacScript, nomacForBox, resetNomacSync, type NomacRunner, type NomacSpendDeps } from './nomac.ts';
import { classifyGitProbeError, ensureGitTlsScript, nomacStatusScript, preworkScript } from './prework.ts';
import { FakeProvider } from './provider.ts';

const FAKE_KEY = 'fake-key-0000-not-real';
const whoami = (credit: number): NomacRunner => async () => ({ code: 0, stdout: `Mac credit:  $${credit.toFixed(2)} (9h of Mac time)\n`, stderr: '' });
const spend = (cap: number | null, spent: number | null): NomacSpendDeps => ({ capUsd: () => cap, today: async () => spent });
const settings = () => ({ snapshot: 'snap', template: null, vcpus: 2, memMib: 4096, autoSuspendMin: 10, deleteAfterHours: 48 });

describe('nomacForBox: a box says why it has no NoMac key', () => {
  beforeEach(() => resetNomacSync());

  it('ok: the Secret is attached, no reason', async () => {
    const v = await nomacForBox(new FakeProvider(), 'NOMAC_API_KEY', whoami(8), spend(2, 0), FAKE_KEY);
    assert.deepEqual(v, { secret: 'NOMAC_API_KEY', reason: null });
  });

  it('no key on the server', async () => {
    const v = await nomacForBox(new FakeProvider(), 'NOMAC_API_KEY', whoami(8), spend(2, 0), null);
    assert.equal(v.secret, null);
    assert.match(v.reason!, /no NoMac key/);
  });

  it('credit under $1', async () => {
    const v = await nomacForBox(new FakeProvider(), 'NOMAC_API_KEY', whoami(0.5), spend(2, 0), FAKE_KEY);
    assert.equal(v.secret, null);
    assert.match(v.reason!, /only \$0\.50 of credit/);
  });

  it('daily cap reached', async () => {
    const v = await nomacForBox(new FakeProvider(), 'NOMAC_API_KEY', whoami(8), spend(2, 2.1), FAKE_KEY);
    assert.equal(v.secret, null);
    assert.match(v.reason!, /daily cap/);
  });

  it('Secret refused: the reason never holds the key', async () => {
    const p = new FakeProvider();
    p.putSecretError = new Error(`exit 3: no permission to set ${FAKE_KEY}`);
    const v = await nomacForBox(p, 'NOMAC_API_KEY', whoami(8), spend(2, 0), FAKE_KEY);
    assert.equal(v.secret, null);
    assert.match(v.reason!, /instabox login/);
    assert.ok(!v.reason!.includes(FAKE_KEY));
  });
});

describe('a started box', () => {
  const mk = (nomac: () => Promise<{ secret: string | null; reason: string | null }>) => {
    const p = new FakeProvider();
    p.handlers.push({ match: 'SHEPHRD_PREWORK_OK', reply: () => ({ code: 0, stdout: 'SHEPHRD_PREWORK_OK\n', stderr: '' }) });
    return { p, boxes: new CloudBoxes(p, { caps: () => ({ maxBoxes: 4, dailyUsd: 5 }), settings, nomac }) };
  };
  const input = { sessionId: 'r_1', workspaceId: 'wH', repo: 'makerdock/shephrd', branch: 'feat/x-1abc', base: 'main', brief: 'Fix a typo.' };
  const prework = (p: FakeProvider) => p.calls.find((c) => c.op === 'exec')!.args[1] as string;

  it('without a key still installs the CLI and records why', async () => {
    const { p, boxes } = mk(async () => ({ secret: null, reason: 'the daily cap was reached' }));
    await boxes.start(input);
    assert.ok(prework(p).includes('@nomac/cli'));
    assert.ok(prework(p).includes(Buffer.from('missing: the daily cap was reached').toString('base64')));
  });

  it('a Swift Session with no key is refused (409) and no box is made', async () => {
    const { p, boxes } = mk(async () => ({ secret: null, reason: 'the daily cap was reached' }));
    await assert.rejects(boxes.start({ ...input, needsMac: true }), (e) => e instanceof CloudError && e.status === 409 && /daily cap/.test(e.message));
    assert.ok(!p.calls.some((c) => c.op === 'create'));
  });

  it('the refusal quotes the words that made it Swift work', async () => {
    const { boxes } = mk(async () => ({ secret: null, reason: 'the daily cap was reached' }));
    await assert.rejects(boxes.start({ ...input, needsMac: true, macEvidence: 'swift build' }), (e) => e instanceof CloudError && e.status === 409 && /because it says "swift build"/.test(e.message) && /needsMac: false/.test(e.message));
    await assert.rejects(boxes.start({ ...input, needsMac: true, macEvidence: 'needsMac: true' }), (e) => e instanceof CloudError && /because asked for with needsMac: true/.test(e.message));
  });

  it('a Swift Session with a key starts, and records ok', async () => {
    const { p, boxes } = mk(async () => ({ secret: 'NOMAC_API_KEY', reason: null }));
    await boxes.start({ ...input, needsMac: true });
    assert.ok(prework(p).includes(Buffer.from('ok').toString('base64')));
  });
});

describe('mac/scripts/nomac-check.sh, run for real', () => {
  const script = path.resolve(import.meta.dirname, '../../../mac/scripts/nomac-check.sh');
  const run = (opts: { cli?: string; key?: boolean; status?: string }) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nomac-check-'));
    const bin = path.join(home, 'bin');
    fs.mkdirSync(bin);
    if (opts.cli) fs.writeFileSync(path.join(bin, 'nomac'), `#!/bin/sh\n${opts.cli}\n`, { mode: 0o755 });
    if (opts.status) {
      fs.mkdirSync(path.join(home, '.shephrd'));
      fs.writeFileSync(path.join(home, '.shephrd', 'nomac-status'), opts.status);
    }
    const r = spawnSync('/bin/bash', [script], { encoding: 'utf8', env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, ...(opts.key ? { NOMAC_API_KEY: FAKE_KEY } : {}) } });
    fs.rmSync(home, { recursive: true, force: true });
    return { code: r.status, out: r.stdout + r.stderr };
  };

  it('no CLI → 69', () => assert.deepEqual(run({ key: true }), { code: 69, out: 'NOMAC_NO_CLI\n' }));
  it('no key → 78, with the reason recorded at spawn', () => {
    assert.deepEqual(run({ cli: 'exit 0', status: 'missing: the daily cap was reached\n' }), { code: 78, out: 'NOMAC_NO_KEY: the daily cap was reached\n' });
    assert.match(run({ cli: 'exit 0' }).out, /^NOMAC_NO_KEY: no NoMac key was attached/);
  });
  it('whoami fails → 77', () => assert.deepEqual(run({ cli: 'exit 1', key: true }), { code: 77, out: 'NOMAC_AUTH_FAILED\n' }));
  it('ok → 0, only the credit line, never the key id', () => {
    const r = run({ cli: `echo "key: ${FAKE_KEY}"; echo "Mac credit:  \\$8.23 (9h)"`, key: true });
    assert.deepEqual(r, { code: 0, out: 'NOMAC_OK Mac credit:  $8.23 (9h)\n' });
    assert.ok(!r.out.includes(FAKE_KEY));
  });
});

describe('ensureGitTlsScript, run for real with a fake git', () => {
  /** `lsRemote`: shell that decides whether `git ls-remote` succeeds (it sees $GIT_SSL_CAINFO); the fake `git config` logs to $HOME/config.log. */
  const run = (lsRemote: string) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'git-tls-'));
    const bin = path.join(home, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\ncase "$1" in\n config) echo "$@" >> "$HOME/config.log" ;;\n ls-remote) ${lsRemote} ;;\nesac\n`, { mode: 0o755 });
    const r = spawnSync('/bin/bash', ['-c', `set -euo pipefail\n${ensureGitTlsScript('makerdock/shephrd')}echo DONE`], { encoding: 'utf8', env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` } });
    const config = fs.existsSync(path.join(home, 'config.log')) ? fs.readFileSync(path.join(home, 'config.log'), 'utf8') : '';
    fs.rmSync(home, { recursive: true, force: true });
    return { code: r.status, out: r.stdout, err: r.stderr, config };
  };
  const bundle = ['/etc/ssl/certs/ca-certificates.crt', '/etc/pki/tls/certs/ca-bundle.crt', '/etc/ssl/cert.pem'].find((f) => fs.existsSync(f));

  it('git already trusts GitHub: nothing changes', () => {
    const r = run('exit 0');
    assert.equal(r.code, 0);
    assert.equal(r.config, '');
  });

  it('a signer git does not trust, no bundle that helps: exit 5 with the reason, verification stays on', () => {
    const r = run('echo "fatal: server verification failed: certificate signer not trusted" >&2; exit 128');
    assert.equal(r.code, 5);
    assert.ok(!r.out.includes('DONE'));
    assert.match(r.err, /certificate signer not trusted/);
    assert.match(r.err, /Verification is not turned off/);
    assert.equal(r.config, '');
  });

  it('git works once pointed at the system bundle: that is kept for later pushes', { skip: !bundle }, () => {
    const r = run(`[ -n "\${GIT_SSL_CAINFO:-}" ] || { echo "fatal: certificate signer not trusted" >&2; exit 128; }`);
    assert.equal(r.code, 0);
    assert.match(r.out, /DONE/);
    assert.match(r.config, /--global http\.sslCAInfo \//);
  });

  it('missing credentials: exit 5 with the auth message, never the CA text, no CA refresh', () => {
    for (const msg of ["fatal: could not read Username for 'https://github.com': terminal prompts disabled", 'fatal: Authentication failed for x', 'remote: Permission denied', 'fatal: unable to access x: The requested URL returned error: 403', 'HTTP 401']) {
      const r = run(`echo ${JSON.stringify(msg)} >&2; exit 128`);
      assert.equal(r.code, 5, msg);
      assert.match(r.err, /no GitHub credentials/, msg);
      assert.match(r.err, /Secret GH_TOKEN/, msg);
      assert.doesNotMatch(r.err, /CA store|add that CA|certificate store/, msg);
      assert.equal(r.config, '');
    }
  });

  it('a network failure that is neither: exit 5, no CA advice', () => {
    const r = run('echo "fatal: unable to access x: Could not resolve host: github.com" >&2; exit 128');
    assert.equal(r.code, 5);
    assert.match(r.err, /check the box's network/);
    assert.doesNotMatch(r.err, /add that CA|no GitHub credentials/);
  });

  it('classifies git stderr; auth wins, certificate errors stay certificate errors', () => {
    for (const m of ["could not read Username for 'https://github.com'", 'Authentication failed', 'Permission denied (publickey)', 'returned error: 401', 'error: 403 Forbidden']) assert.equal(classifyGitProbeError(m), 'auth', m);
    for (const m of ['SSL certificate problem: unable to get local issuer certificate', 'unable to get issuer certificate', 'certificate verify failed', 'server verification failed: certificate signer not trusted']) assert.equal(classifyGitProbeError(m), 'tls', m);
    for (const m of ['Could not resolve host', 'Connection timed out after 5000 ms', 'abc4012def', '']) assert.equal(classifyGitProbeError(m), 'other', m);
  });

  it('a bad secret name is refused', () => {
    assert.throws(() => ensureGitTlsScript('a/b', "X'; rm -rf ~"));
  });

  it('is in the prework script before the clone, and rejects a bad repo', () => {
    const s = preworkScript({ repo: 'makerdock/shephrd', branch: 'feat/x-1abc', base: 'main', brief: 'x' });
    assert.ok(s.indexOf('ensure_git_tls || exit 5') < s.indexOf('git clone --quiet'));
    assert.ok(s.indexOf('gh auth setup-git') < s.indexOf('ensure_git_tls || exit 5'));
    assert.throws(() => ensureGitTlsScript("a/b'; rm -rf ~"));
  });
});

describe('prework pieces', () => {
  it('the status line is base64 and cannot break quoting', () => {
    assert.ok(!nomacStatusScript(`it's "bad" $(rm -rf /)`).includes('rm -rf'));
  });
  it('the CLI install does not depend on the key', () => {
    const s = preworkScript({ repo: 'makerdock/shephrd', branch: 'feat/x-1abc', base: 'main', brief: 'x' });
    assert.ok(s.includes(ensureNomacScript()));
  });
});

describe('mac/scripts/nomac-check.sh asks Shephrd for the key (nomac-grant.sh), run for real', () => {
  const dir = path.resolve(import.meta.dirname, '../../../mac/scripts');
  /** A cloud box's home with a fake `nomac` and a responder standing in for the bridge: answers the `nomac_key` call with `reply` (a CloudReply minus id / v). */
  const run = async (reply: Record<string, unknown>, opts: { status?: string; granted?: boolean } = {}) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nomac-grant-'));
    const bin = path.join(home, 'bin');
    fs.mkdirSync(bin);
    fs.mkdirSync(path.join(home, '.shephrd/inbox'), { recursive: true });
    fs.mkdirSync(path.join(home, '.config/shephrd'), { recursive: true });
    fs.writeFileSync(path.join(bin, 'nomac'), `#!/bin/sh\n[ -n "$NOMAC_API_KEY" ] || exit 1\necho "Mac credit:  \\$8.00"\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(home, '.shephrd/nomac-status'), opts.status ?? 'missing: stale reason from spawn\n');
    const outbox = path.join(home, '.shephrd/outbox.jsonl');
    fs.writeFileSync(outbox, '');
    const seen: string[] = [];
    const timer = setInterval(() => {
      for (const line of fs.readFileSync(outbox, 'utf8').split('\n').filter(Boolean)) {
        const e = JSON.parse(line) as { id: string; tool: string };
        if (seen.includes(e.id)) continue;
        seen.push(e.id);
        if (opts.granted) fs.writeFileSync(path.join(home, '.config/shephrd/env'), `NOMAC_API_KEY=${FAKE_KEY}\n`);
        fs.writeFileSync(path.join(home, '.shephrd/inbox', `${e.id}.json`), JSON.stringify({ id: e.id, v: 1, ...reply }));
      }
    }, 50);
    const r = await new Promise<{ code: number | null; out: string }>((resolve) => {
      const c = spawn('/bin/bash', [path.join(dir, 'nomac-check.sh')], { env: { HOME: home, PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin` } });
      let out = '';
      c.stdout.on('data', (d) => (out += d));
      c.stderr.on('data', (d) => (out += d));
      c.on('close', (code) => resolve({ code, out }));
    });
    clearInterval(timer);
    fs.rmSync(home, { recursive: true, force: true });
    return { ...r, calls: seen.length };
  };

  it('granted after the reset → NOMAC_OK, key never printed', async () => {
    const r = await run({ ok: true, status: 200, result: { granted: true, path: '~/.config/shephrd/env' } }, { granted: true });
    assert.deepEqual({ code: r.code, out: r.out }, { code: 0, out: 'NOMAC_OK Mac credit:  $8.00\n' });
    assert.equal(r.calls, 1);
    assert.ok(!r.out.includes(FAKE_KEY));
  });

  it('still over the cap → 78 with Shephrd\'s reason and the reset time, not the stale spawn text', async () => {
    const reason = 'Today\'s NoMac spend is about $2.50, at the $2.00 daily cap. The cap resets at 00:00 UTC (2026-12-19T00:00:00.000Z, in 0h 10m).';
    const r = await run({ ok: true, status: 200, result: { granted: false, reason } });
    assert.deepEqual({ code: r.code, out: r.out }, { code: 78, out: `NOMAC_NO_KEY: ${reason}\n` });
  });
});
