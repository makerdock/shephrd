import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { PendingPrompts, isProdHostCli, promptCard } from '../prompts/pending.ts';
import { CLOUD_CALLS } from '../cloud/calls.ts';
import { type AuditEntry, readAudit, writeAudit } from './audit.ts';
import { promptApprover } from './approve.ts';
import { OUTPUT_CAP_BYTES, capText, clean, keyNames, scrub, secretValues } from './output.ts';
import { decide, isProd } from './policy.ts';
import { cliEnv } from './run.ts';
import { type Approver, HostCli, type HostCliCaller } from './service.ts';

const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), `hostcli-${p}-`));

/** A repo root plus a bin dir of fake CLIs (sh scripts) that print what they were given, so the real runner is exercised. */
function fixture() {
  const root = tmp('repo');
  const bin = tmp('bin');
  const log = path.join(bin, 'calls.log');
  const script = (name: string, body: string) => {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nprintf '%s\\n' "$0 $*" >> "${log}"\n${body}\n`, { mode: 0o755 });
  };
  script(
    'railway',
    `case "$1" in
  whoami) echo "Logged in as ops@example.com" ;;
  variables) echo '{"DATABASE_URL":"postgres://u:hunter2hunter2@db/x","API_TOKEN":"tok_live_abcdef1234567890"}' ;;
  logs) echo "starting"; echo "RAILWAY_TOKEN=rw_supersecretvalue123"; sleep 30 ;;
  status) echo "no linked project found" >&2; exit 1 ;;
  redeploy) echo "redeployed" ;;
  big) head -c 600000 /dev/zero | tr '\\0' 'x' ;;
  *) echo "unknown $1" >&2; exit 2 ;;
esac`,
  );
  script('vercel', `echo "pwd=$(pwd)"; echo "args=$*"; echo "leaked $VERCEL_TOKEN"; echo "\\033[31mred\\033[0m"`);
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: root, VERCEL_TOKEN: 'vcp_thisIsTheServersOwnToken99', UNRELATED_SECRET: 'must-not-reach-the-cli' } as NodeJS.ProcessEnv;
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);
  return { root, bin, env, calls };
}

const caller = (root: string | null, over: Partial<HostCliCaller> = {}): HostCliCaller => ({ session: 'Boxes borrow CLI', sessionId: 'w1:t6', paneId: 'w1:p9', workspaceId: 'ws1', workspaceName: 'shephrd', root, cloud: true, ...over });
const yes: Approver = async () => ({ ok: true, by: 'user' });
const no: Approver = async () => ({ ok: false, message: 'the user said no.' });
const never: Approver = async () => assert.fail('must not ask');

describe('policy.decide', () => {
  const ok = (tool: string, args: string[]) => {
    const d = decide(tool, args);
    assert.notEqual(d.verdict, 'deny', `${tool} ${args.join(' ')}: ${d.verdict === 'deny' ? d.reason : ''}`);
    return d as Exclude<typeof d, { verdict: 'deny' }>;
  };
  const refused = (tool: string, args: unknown, re?: RegExp) => {
    const d = decide(tool, args);
    assert.equal(d.verdict, 'deny', `${tool} ${JSON.stringify(args)} should be refused`);
    if (re && d.verdict === 'deny') assert.match(d.reason, re);
  };

  test('read-only commands run at once', () => {
    for (const [t, a] of [
      ['railway', ['whoami']],
      ['railway', ['status']],
      ['railway', ['logs', '--service', 'api', '--lines', '200']],
      ['railway', ['logs', '-s', 'api', '-e', 'staging']],
      ['railway', ['deployment', 'list']],
      ['railway', ['deployments']],
      ['vercel', ['whoami']],
      ['vercel', ['ls']],
      ['vercel', ['inspect', 'my-app-abc123.vercel.app']],
      ['vercel', ['logs', 'my-app-abc123.vercel.app', '--json']],
      ['vercel', ['env', 'ls']],
      ['vercel', ['env', 'ls', 'production']],
      ['gh', ['run', 'list', '--limit', '5']],
      ['gh', ['pr', 'view', '12', '--json', 'title,state']],
      ['gh', ['run', 'view', '123456', '--log-failed']],
    ] as const) assert.equal(ok(t, [...a]).verdict, 'allow', `${t} ${a.join(' ')}`);
  });

  test('railway variables is always run as --json and returns names only', () => {
    for (const a of [['variables'], ['variables', 'list'], ['variables', '-s', 'api']]) {
      const d = ok('railway', a);
      assert.equal(d.keysOnly, true);
      assert.ok(d.argv.includes('--json'));
      assert.equal(d.argv[0], 'variables');
    }
    refused('railway', ['variables', '--json'], /names only/);
    refused('railway', ['variables', '--kv'], /never returned/);
    refused('railway', ['variables', '--set', 'A=b']);
  });

  test('mutations need approval; production ones are marked', () => {
    const redeploy = ok('railway', ['redeploy', '--service', 'api', '-y']);
    assert.equal(redeploy.verdict, 'approve');
    assert.equal(redeploy.prod, true, 'no -e: the default environment may be production');
    assert.equal(ok('railway', ['redeploy', '-e', 'staging', '-y']).prod, false);
    assert.equal(ok('railway', ['redeploy', '-e', 'production']).prod, true);
    assert.equal(ok('railway', ['variables', 'set', 'FEATURE_X=on', '-e', 'staging']).prod, false);
    assert.equal(ok('vercel', ['deploy']).prod, false);
    assert.equal(ok('vercel', ['deploy', '--prod']).prod, true);
    assert.equal(ok('vercel', ['deploy', '--target=production']).prod, true);
    assert.equal(ok('vercel', ['env', 'add', 'FOO', 'preview', '--value', 'bar']).prod, false);
    assert.equal(ok('vercel', ['env', 'add', 'FOO', 'production', '--value', 'bar']).prod, true);
    assert.equal(ok('vercel', ['env', 'rm', 'FOO']).prod, true, 'no environment: removes it everywhere');
    for (const a of [['rollback'], ['promote', 'dpl_abc'], ['domains', 'add', 'x.example.com'], ['alias', 'set', 'a.vercel.app', 'x.example.com']]) {
      const d = ok('vercel', a);
      assert.equal(d.verdict, 'approve');
      assert.equal(isProd(d), true);
    }
    assert.equal(ok('gh', ['run', 'rerun', '99', '--failed']).verdict, 'approve');
    assert.equal(ok('gh', ['run', 'rerun', '99']).prod, false);
  });

  test('commands that print or take secrets are never available', () => {
    refused('vercel', ['env', 'pull'], /env pull/);
    refused('vercel', ['env', 'pull', '.env.local']);
    refused('vercel', ['pull']);
    refused('vercel', ['login']);
    refused('vercel', ['logout']);
    refused('vercel', ['tokens', 'ls']);
    refused('railway', ['run', 'env'], /secrets/);
    refused('railway', ['shell']);
    refused('railway', ['login']);
    refused('railway', ['logout']);
    refused('railway', ['ssh']);
    refused('railway', ['up'], /upload/);
    refused('gh', ['auth', 'token']);
    refused('gh', ['auth', 'login']);
    refused('gh', ['auth', 'status', '--show-token']);
    refused('gh', ['api', 'repos/x/y/actions/secrets']);
    refused('gh', ['secret', 'list']);
  });

  test('flags: only the ones a command lists, in no other shape', () => {
    refused('vercel', ['logs', 'x.vercel.app', '--follow'], /following/);
    refused('railway', ['logs', '--follow']);
    refused('railway', ['logs', '-f']);
    refused('vercel', ['ls', '--token', 'abc12345678']);
    refused('vercel', ['ls', '-t', 'abc12345678']);
    refused('vercel', ['ls', '--cwd', '/etc']);
    refused('vercel', ['ls', '--scope', 'other-team']);
    refused('railway', ['status', '--json', '--json'], /twice/);
    refused('railway', ['logs', '-e']);
    refused('railway', ['logs', '--lines', 'abc']);
    refused('railway', ['logs', '-sn', 'api']);
    refused('railway', ['--json', 'logs'], /start with a command/);
    refused('railway', ['logs', '--']);
    refused('railway', ['whoami', '--json=1']);
    refused('gh', ['pr', 'list', '--repo', 'other/private-repo']);
    refused('gh', ['pr', 'list', '--jq', '.[] | .title']);
    // `-e` takes a value where it is railway's environment; elsewhere it is not a flag at all.
    refused('vercel', ['env', 'ls', '-e', 'production']);
  });

  test('shell metacharacters are inert and refused: never joined into a shell line', () => {
    refused('railway', ['logs; touch /tmp/pwned']);
    refused('railway', ['logs', '--service', 'api; rm -rf /']);
    refused('railway', ['logs', '--service', '$(id)']);
    refused('railway', ['logs', '--service', '`id`']);
    refused('railway', ['logs', '--service', 'a && b']);
    refused('railway', ['logs', '--service', 'a|b']);
    refused('railway', ['logs', '--service', 'a\nb']);
    refused('railway', ['logs', '--service', '--token']);
    refused('railway', ['logs', '--service=api;id']);
    refused('vercel', ['inspect', '$(cat /etc/passwd)']);
    refused('vercel', ['inspect', 'a', 'b'], /unexpected argument/);
    refused('vercel', ['env', 'ls', 'x\u0000y']);
    refused('railway', ['status', '& echo hi']);
    refused('railway', ['variables', 'set', 'A=1\nB=2']);
    // `;` inside a value that is free text (variables set) is data, not a command, and reaches the CLI as one argv entry.
    assert.deepEqual(ok('railway', ['variables', 'set', 'MSG=a;b && $(c)']).argv, ['variables', 'set', 'MSG=a;b && $(c)']);
  });

  test('malformed input', () => {
    refused('curl', ['x'], /tool must be one of/);
    refused('railway', 'logs');
    refused('railway', []);
    refused('railway', [1, 2]);
    refused('railway', Array.from({ length: 41 }, () => 'x'));
    refused('railway', ['logs', 'x'.repeat(501)]);
    refused('railway', ['nope'], /Available:/);
    refused('vercel', ['env', 'wat']);
    refused(undefined as unknown as string, ['x']);
  });

  test('the argv is rebuilt from parsed parts, and the card text keeps what was typed', () => {
    const d = ok('railway', ['logs', '--service=api', '-n', '50']);
    assert.deepEqual(d.argv, ['logs', '--service', 'api', '-n', '50']);
    assert.equal(d.display, 'railway logs --service=api -n 50');
    assert.equal(d.timeoutMs, 20_000);
    assert.equal(d.stream, true);
  });
});

describe('output', () => {
  test('clean strips escapes and control bytes', () => {
    assert.equal(clean('\u001b[31mred\u001b[0m\r\nok\u0007\u0000'), 'red\nok');
  });

  test('scrub redacts token shapes and the server\'s own secret values wherever they appear', () => {
    const env = { VERCEL_TOKEN: 'abcDEF1234567890xyz', PATH: '/bin', SHORT_TOKEN: 'abc' } as NodeJS.ProcessEnv;
    const lits = secretValues(env);
    assert.deepEqual(lits, ['abcDEF1234567890xyz']);
    const out = scrub('token abcDEF1234567890xyz here\nAuthorization: Bearer sk-ant-api03-abcdefghijklmnop\nGITHUB_TOKEN=ghp_abcdefghijklmnopqrstuv', lits);
    assert.doesNotMatch(out, /abcDEF1234567890xyz|sk-ant-api03-abcdefghijklmnop|ghp_abcdefghijklmnopqrstuv/);
    assert.match(out, /\[redacted\]/);
  });

  test('keyNames returns names, never values; anything else is nothing', () => {
    assert.equal(keyNames('{"B":"secret1","A":"secret2"}'), 'A\nB');
    assert.equal(keyNames('A=secret'), null);
    assert.equal(keyNames('["x"]'), null);
  });

  test('capText keeps the head and tail and says how much was cut', () => {
    const c = capText(`${'a'.repeat(1000)}${'b'.repeat(1000)}`, 500);
    assert.equal(c.truncated, true);
    assert.ok(Buffer.byteLength(c.text) < 560);
    assert.match(c.text, /\[… 1500 bytes cut …\]/);
    assert.equal(capText('short', 500).truncated, false);
  });

  test('cliEnv passes the login, not the whole environment', () => {
    const e = cliEnv({ PATH: '/bin', HOME: '/h', VERCEL_TOKEN: 'v', RAILWAY_TOKEN: 'r', GH_TOKEN: 'g', ANTHROPIC_API_KEY: 'sk-ant-x', UNRELATED_SECRET: 'z' });
    assert.equal(e.VERCEL_TOKEN, 'v');
    assert.equal(e.ANTHROPIC_API_KEY, undefined);
    assert.equal(e.UNRELATED_SECRET, undefined);
    assert.equal(e.CI, '1');
  });
});

describe('HostCli with fake railway / vercel binaries on PATH', () => {
  const make = (f: ReturnType<typeof fixture>, approve: Approver, extra: Partial<ConstructorParameters<typeof HostCli>[0]> = {}) => {
    const audit: AuditEntry[] = [];
    return { audit, svc: new HostCli({ approve, env: f.env, audit: (e) => audit.push(e), ...extra }) };
  };

  test('a read-only call runs in the repo checkout and returns {exitCode, stdout, stderr}', async () => {
    const f = fixture();
    const { svc, audit } = make(f, never);
    const r = await svc.call(caller(f.root), { tool: 'railway', args: ['whoami'] });
    assert.equal(r.status, 200);
    assert.equal(r.body.exitCode, 0);
    assert.equal(r.body.stdout, 'Logged in as ops@example.com\n');
    assert.equal(r.body.stderr, '');
    assert.equal(audit.length, 1);
    assert.equal(audit[0]!.verdict, 'allow');
    assert.equal(audit[0]!.approvedBy, null);
    assert.equal(audit[0]!.exitCode, 0);
  });

  test('variables come back as names only; the values never leave the process', async () => {
    const f = fixture();
    const { svc } = make(f, never);
    const r = await svc.call(caller(f.root), { tool: 'railway', args: ['variables'] });
    assert.equal(r.body.stdout, 'API_TOKEN\nDATABASE_URL');
    assert.doesNotMatch(JSON.stringify(r.body), /hunter2|tok_live/);
    assert.ok(f.calls().some((c) => c.endsWith('variables --json')), 'the CLI was run with --json');
  });

  test("the server's own secrets are scrubbed from output, escapes stripped, and the CLI gets no unrelated env", async () => {
    const f = fixture();
    fs.mkdirSync(path.join(f.root, '.vercel'));
    fs.writeFileSync(path.join(f.root, '.vercel/project.json'), JSON.stringify({ projectId: 'prj_1', projectName: 'web' }));
    const { svc } = make(f, never);
    const r = await svc.call(caller(f.root), { tool: 'vercel', args: ['env', 'ls'] });
    assert.equal(r.status, 200);
    const out = String(r.body.stdout);
    assert.match(out, new RegExp(`pwd=${fs.realpathSync(f.root)}`));
    assert.match(out, /args=env ls/);
    assert.doesNotMatch(out, /vcp_thisIsTheServersOwnToken99/);
    assert.match(out, /leaked \[redacted\]/);
    assert.match(out, /\nred\n/);
  });

  test('a stream (logs) is stopped at its time limit and says so; secrets in it are redacted', async () => {
    const f = fixture();
    const { svc } = make(f, never);
    // The table's own limit is 20 s; shrink it for the test through a fake runner wrapper.
    const { runCommand } = await import('./run.ts');
    const short = new HostCli({ approve: never, env: f.env, audit: () => {}, run: (i) => runCommand({ ...i, timeoutMs: 700 }) });
    const r = await short.call(caller(f.root), { tool: 'railway', args: ['logs', '--lines', '10'] });
    assert.equal(r.status, 200);
    assert.equal(r.body.timedOut, true);
    assert.equal(r.body.exitCode, 0, 'a log stream ending at its limit is a normal end');
    assert.match(String(r.body.note), /Stopped after/);
    assert.match(String(r.body.stdout), /starting/);
    assert.doesNotMatch(String(r.body.stdout), /rw_supersecretvalue123/);
    void svc;
  });

  test('output over the cap is cut with a note', async () => {
    const f = fixture();
    const { svc } = make(f, yes);
    // `railway big` is not on the allowlist, so drive the runner directly through a fake that returns a lot of text.
    const big = new HostCli({
      approve: never,
      env: f.env,
      audit: () => {},
      run: async () => ({ exitCode: 0, stdout: 'line "quoted" \\ back\n'.repeat(40_000), stderr: 'e'.repeat(100_000), timedOut: false, spawnError: null, lost: 0 }),
    });
    const r = await big.call(caller(f.root), { tool: 'railway', args: ['status'] });
    assert.equal(r.status, 200);
    assert.equal(r.body.truncated, true);
    assert.ok(Buffer.byteLength(String(r.body.stdout)) + Buffer.byteLength(String(r.body.stderr)) <= OUTPUT_CAP_BYTES + 400);
    assert.match(String(r.body.note), /Output was cut/);
    assert.ok(Buffer.byteLength(JSON.stringify(r.body)) <= 240 * 1024, 'fits the 256 KB a box can receive even with JSON escaping');
    void svc;
  });

  test('a missing link says which link is missing', async () => {
    const f = fixture();
    const { svc } = make(f, never);
    const v = await svc.call(caller(f.root), { tool: 'vercel', args: ['ls'] });
    assert.equal(v.status, 409);
    assert.match(String(v.body.error), /project\.json is missing/);
    assert.match(String(v.body.error), /vercel link/);
    const r = await svc.call(caller(f.root), { tool: 'railway', args: ['status'] });
    assert.equal(r.body.exitCode, 1);
    assert.match(String(r.body.note), /railway link/);
    const none = await svc.call(caller(null), { tool: 'railway', args: ['whoami'] });
    assert.equal(none.status, 409);
    assert.match(String(none.body.error), /no repo checkout/);
  });

  test('a mutation runs only after approval; no / timeout never runs it', async () => {
    const f = fixture();
    let asked = 0;
    const seen: string[] = [];
    const ask: Approver = async (req) => {
      asked++;
      seen.push(`${req.caller.session} | ${req.decision.display} | ${req.project} | prod=${req.decision.prod}`);
      return asked === 1 ? { ok: false, message: 'the user said no.' } : { ok: true, by: 'workspace-agent' };
    };
    const { svc, audit } = make(f, ask);
    const declined = await svc.call(caller(f.root), { tool: 'railway', args: ['redeploy', '--service', 'api', '-e', 'staging', '-y'] });
    assert.equal(declined.status, 403);
    assert.match(String(declined.body.error), /Not run: the user said no/);
    assert.deepEqual(f.calls(), [], 'nothing ran');
    const approved = await svc.call(caller(f.root), { tool: 'railway', args: ['redeploy', '--service', 'api', '-e', 'staging', '-y'] });
    assert.equal(approved.status, 200);
    assert.equal(approved.body.stdout, 'redeployed\n');
    assert.equal(f.calls().length, 1);
    assert.match(seen[0]!, /^Boxes borrow CLI \| railway redeploy --service api -e staging -y \| shephrd \(.*\) \| prod=false$/);
    assert.deepEqual(audit.map((a) => [a.verdict, a.approvedBy, a.declined ? 'declined' : 'ran']), [['approve', null, 'declined'], ['approve', 'workspace-agent', 'ran']]);
  });

  test('a read never asks; a refusal never runs anything and is audited with its reason', async () => {
    const f = fixture();
    const { svc, audit } = make(f, never);
    const r = await svc.call(caller(f.root), { tool: 'vercel', args: ['env', 'pull'] });
    assert.equal(r.status, 400);
    assert.match(String(r.body.error), /env pull/);
    assert.deepEqual(f.calls(), []);
    assert.equal(audit[0]!.verdict, 'deny');
    assert.match(audit[0]!.reason!, /env pull/);
    assert.deepEqual(audit[0]!.args, ['env', 'pull']);
  });

  test('only a cloud Session, only cwd repo', async () => {
    const f = fixture();
    const { svc } = make(f, never);
    const local = await svc.call(caller(f.root, { cloud: false }), { tool: 'railway', args: ['whoami'] });
    assert.equal(local.status, 400);
    assert.match(String(local.body.error), /cloud Sessions/);
    const cwd = await svc.call(caller(f.root), { tool: 'railway', args: ['whoami'], cwd: '/etc' });
    assert.equal(cwd.status, 400);
    assert.equal((await svc.call(caller(f.root), { tool: 'railway', args: ['whoami'], cwd: 'repo' })).status, 200);
  });

  test('a CLI that is not installed says so', async () => {
    const f = fixture();
    const svc = new HostCli({ approve: never, env: { PATH: tmp('empty'), HOME: f.root }, audit: () => {} });
    const r = await svc.call(caller(f.root), { tool: 'railway', args: ['whoami'] });
    assert.equal(r.status, 502);
    assert.match(String(r.body.error), /railway CLI isn't installed on the Shephrd server; ask the Workspace agent to set it up/);
    assert.match(String(r.body.error), /don't retry/);
  });

  test("token auth: RAILWAY_TOKEN from ~/.shephrd/.env reaches only that child, and is scrubbed from its output", async () => {
    const f = fixture();
    const envFile = path.join(f.root, 'shephrd.env');
    fs.writeFileSync(envFile, 'RAILWAY_TOKEN=rw_filetoken_9876543210\nOTHER_SECRET_KEY=not-for-the-cli\n');
    fs.writeFileSync(path.join(f.bin, 'railway'), '#!/bin/sh\necho "token=$RAILWAY_TOKEN other=$OTHER_SECRET_KEY"\n', { mode: 0o755 });
    const { svc } = make(f, never, { env: { ...f.env, SHEPHRD_ENV_FILE: envFile } });
    const r = await svc.call(caller(f.root), { tool: 'railway', args: ['whoami'] });
    assert.equal(r.status, 200);
    assert.equal(r.body.stdout, 'token=[redacted] other=\n');
    assert.doesNotMatch(JSON.stringify(r.body), /rw_filetoken/);
  });

  test('VERCEL_ORG_ID + VERCEL_PROJECT_ID stand in for a project link', async () => {
    const f = fixture();
    const envFile = path.join(f.root, 'shephrd.env');
    fs.writeFileSync(envFile, 'VERCEL_ORG_ID=team_1\nVERCEL_PROJECT_ID=prj_1\n');
    const { svc } = make(f, never, { env: { ...f.env, SHEPHRD_ENV_FILE: envFile } });
    assert.equal((await svc.call(caller(f.root), { tool: 'vercel', args: ['ls'] })).status, 200);
  });

  test('npx fallback (opt in): a missing CLI runs through npx --yes with a pinned major', async () => {
    const f = fixture();
    const empty = tmp('nobin');
    const npxBin = tmp('npx');
    fs.writeFileSync(path.join(npxBin, 'npx'), '#!/bin/sh\necho "npx $*"\n', { mode: 0o755 });
    const env = { PATH: `${npxBin}:${empty}`, HOME: f.root } as NodeJS.ProcessEnv;
    const off = new HostCli({ approve: never, env, audit: () => {} });
    assert.equal((await off.call(caller(f.root), { tool: 'railway', args: ['whoami'] })).status, 502, 'off by default');
    const on = new HostCli({ approve: never, env: { ...env, SHEPHRD_HOST_CLI_NPX: '1' }, audit: () => {} });
    const r = await on.call(caller(f.root), { tool: 'railway', args: ['whoami'] });
    assert.equal(r.status, 200);
    assert.equal(r.body.stdout, 'npx --yes @railway/cli@5 whoami\n');
  });

  test('rate limit: per Session, sliding window, refused calls count', async () => {
    const f = fixture();
    let t = 1_000_000;
    const { svc, audit } = make(f, never, { rateMax: 3, rateWindowMs: 600_000, now: () => t });
    assert.equal((await svc.call(caller(f.root), { tool: 'railway', args: ['whoami'] })).status, 200);
    assert.equal((await svc.call(caller(f.root), { tool: 'railway', args: ['login'] })).status, 400);
    assert.equal((await svc.call(caller(f.root), { tool: 'railway', args: ['whoami'] })).status, 200);
    const limited = await svc.call(caller(f.root), { tool: 'railway', args: ['whoami'] });
    assert.equal(limited.status, 429);
    assert.match(String(limited.body.error), /Rate limit/);
    assert.equal(audit.at(-1)!.verdict, 'limit');
    assert.equal((await svc.call(caller(f.root, { sessionId: 'w1:t7', paneId: 'w1:p10' }), { tool: 'railway', args: ['whoami'] })).status, 200, 'another Session is unaffected');
    t += 600_001;
    assert.equal((await svc.call(caller(f.root), { tool: 'railway', args: ['whoami'] })).status, 200, 'the window slid');
  });

  test('the real default is 30 calls per 10 minutes', async () => {
    const { RATE_MAX, RATE_WINDOW_MS } = await import('./service.ts');
    assert.equal(RATE_MAX, 30);
    assert.equal(RATE_WINDOW_MS, 600_000);
  });
});

describe('audit file', () => {
  test('one redacted JSON line per call, newest first on read, mode 600', () => {
    const file = path.join(tmp('audit'), 'sub', 'host-cli-audit.jsonl');
    const base = { ts: 1, session: 'S', sessionId: 't', paneId: 'p', workspaceId: 'w', tool: 'railway', verdict: 'approve', approvedBy: 'user', exitCode: 0, durationMs: 5 } as const;
    writeAudit({ ...base, args: ['variables', 'set', 'API_TOKEN=sk-ant-api03-abcdefghijklmnop'] }, file);
    writeAudit({ ...base, ts: 2, args: ['redeploy'] }, file);
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    assert.equal(lines.length, 2);
    assert.doesNotMatch(lines[0]!, /abcdefghijklmnop/);
    assert.equal(JSON.parse(lines[1]!).approvedBy, 'user');
    assert.equal(readAudit(10, file)[0]!.ts, 2);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(readAudit(10, `${file}.missing`), []);
  });
});

describe('approval card (permission prompt reuse)', () => {
  const decisionFor = (tool: string, args: string[]) => {
    const d = decide(tool, args);
    assert.equal(d.verdict, 'approve');
    return d as Exclude<typeof d, { verdict: 'deny' }>;
  };

  test('the card names the Session, the exact command and the project; yes releases the call and records who answered', async () => {
    const pending = new PendingPrompts();
    const approve = promptApprover(pending, 5000);
    const decision = decisionFor('railway', ['redeploy', '--service', 'api', '-e', 'staging', '-y']);
    const waiting = approve({ caller: caller('/repo'), decision, project: 'shephrd (/repo)' });
    await new Promise((r) => setTimeout(r, 20));
    const [p] = pending.all();
    assert.ok(p);
    assert.equal(p.kind, 'permission');
    assert.equal(p.tool, 'HostCli');
    assert.equal(p.paneId, 'w1:p9');
    assert.equal(p.command, 'railway redeploy --service api -e staging -y');
    assert.match(p.body, /Project: shephrd \(\/repo\)/);
    assert.match(p.title, /railway redeploy on the Shephrd server\?/);
    assert.equal(isProdHostCli(p), false);
    const card = promptCard('ws1', { id: 't6', name: 'Boxes borrow CLI', agents: [{ paneId: 'w1:p9' }], pendingPrompt: p, session: null } as never);
    assert.equal(card?.title.startsWith('Boxes borrow CLI: '), true);
    assert.match(card!.summary, /railway redeploy --service api/);
    assert.deepEqual(card!.options.map((o) => o.label), ['Yes', 'No']);
    await pending.answer(p.id, { answers: [{ choices: [1] }] }, undefined, 'workspace-agent');
    assert.deepEqual(await waiting, { ok: true, by: 'workspace-agent' });
  });

  test('no, a withdrawn card and silence all mean not run', async () => {
    const pending = new PendingPrompts();
    const decision = decisionFor('vercel', ['deploy']);
    const a = promptApprover(pending, 5000)({ caller: caller('/repo'), decision, project: 'p' });
    await new Promise((r) => setTimeout(r, 20));
    await pending.answer(pending.all()[0]!.id, { answers: [{ choices: [2] }] });
    const denied = await a;
    assert.equal(denied.ok, false);
    const b = promptApprover(pending, 5000)({ caller: caller('/repo'), decision, project: 'p' });
    await new Promise((r) => setTimeout(r, 20));
    pending.clearPane('w1:p9');
    assert.match((await b as { message: string }).message, /withdrawn/);
    const quiet = await promptApprover(pending, 60)({ caller: caller('/repo'), decision, project: 'p' });
    assert.match((quiet as { message: string }).message, /nobody approved/);
    assert.equal(pending.all().length, 0, 'the card is gone afterwards');
  });

  test('a production change is marked, so the Workspace agent may not approve it', async () => {
    const pending = new PendingPrompts();
    const decision = decisionFor('vercel', ['deploy', '--prod']);
    void promptApprover(pending, 400)({ caller: caller('/repo'), decision, project: 'p' });
    await new Promise((r) => setTimeout(r, 20));
    const p = pending.all()[0]!;
    assert.match(p.title, /^PRODUCTION: vercel deploy/);
    assert.equal(isProdHostCli(p), true);
    assert.match(p.body, /only you can approve/);
    await new Promise((r) => setTimeout(r, 500));
  });
});

describe('the box call', () => {
  test('host_cli is on the cloud allowlist: a fixed route, args picked and capped', () => {
    const spec = CLOUD_CALLS.host_cli!;
    assert.ok(spec?.handler, 'a detached handler: an approval may take minutes');
    assert.equal(spec.route({}), '/api/mcp/host-cli');
    const body = spec.body!({ tool: 'railway', args: ['logs'], cwd: 'repo', route: '/api/anything', extra: 1 });
    assert.deepEqual(body, { tool: 'railway', cwd: 'repo', args: ['logs'] });
    assert.ok(((spec.body!({ tool: 'x', args: Array.from({ length: 100 }, () => 'a') })?.args ?? []) as string[]).length <= 41);
  });
});
