import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BOX_ENV, BOX_NPM_CACHE, BOX_TMPDIR, CLOUD_SKILLS, boxEnvScript, depsScript, PLUGIN_DIR, PLUGIN_REPO, PreworkInputError, contextJson, describeUnpushed, ensureToolsScript, isDeniedSkill, outboxReadScript, parseOutboxRead, parseUnpushed, pluginRefreshScript, preworkScript, skillsInstallScript, unpushedScript } from './prework.ts';
import { CLOUD_FOOTER, cloudWorkerFooter, shellLine } from './session.ts';

const ok = { repo: 'makerdock/shephrd', branch: 'feat/docs-tweak-1a2b', base: 'main', brief: "Fix it'; rm -rf / #\n$(curl evil)" };

test('the brief is base64 in the script, never raw shell', () => {
  const s = preworkScript(ok);
  assert.ok(!s.includes('rm -rf /'));
  assert.ok(!s.includes('$(curl evil)'));
  assert.ok(s.includes(Buffer.from(ok.brief).toString('base64')));
  assert.match(s, /git switch --quiet -c 'feat\/docs-tweak-1a2b' 'origin\/main'/);
  assert.match(s, /SHEPHRD_PREWORK_OK/);
});

test('branch, repo and base are validated before they reach the script', () => {
  assert.throws(() => preworkScript({ ...ok, branch: "feat/x'; rm -rf ~" }), PreworkInputError);
  assert.throws(() => preworkScript({ ...ok, branch: 'main' }), PreworkInputError);
  assert.throws(() => preworkScript({ ...ok, repo: 'a/b/c' }), PreworkInputError);
  assert.throws(() => preworkScript({ ...ok, repo: "a/b'c" }), PreworkInputError);
  assert.throws(() => preworkScript({ ...ok, base: '--upload-pack=x' }), PreworkInputError);
  assert.throws(() => unpushedScript('../etc'), PreworkInputError);
});

test('the outbox read script and its parse', () => {
  assert.match(outboxReadScript(10), /tail -c \+11/);
  assert.deepEqual(parseOutboxRead('42\n{"a":1}\n'), { size: 42, chunk: '{"a":1}\n' });
  assert.deepEqual(parseOutboxRead('0\n'), { size: 0, chunk: '' });
  assert.equal(parseOutboxRead('nope\n'), null);
  assert.equal(parseOutboxRead(''), null);
});

test('unpushed facts: parsed, and anything unreadable is never "safe"', () => {
  assert.deepEqual(describeUnpushed(parseUnpushed('{"readable":true,"uncommitted":0,"unpushed":0,"upstream":1,"branch":"feat/x"}')), []);
  assert.deepEqual(describeUnpushed(parseUnpushed('{"readable":true,"uncommitted":1,"unpushed":1,"upstream":0}')), ['1 uncommitted file', '1 unpushed commit (branch never pushed)']);
  assert.equal(describeUnpushed(parseUnpushed('')).length, 1);
  assert.equal(describeUnpushed(parseUnpushed('garbage')).length, 1);
  assert.equal(describeUnpushed(parseUnpushed('{"readable":false}')).length, 1);
  // A missing or negative count counts as one, not zero.
  assert.deepEqual(describeUnpushed(parseUnpushed('{"readable":true,"uncommitted":-1,"upstream":1}')), ['1 uncommitted file', '1 unpushed commit']);
});

test('shellLine quotes anything a shell would interpret', () => {
  assert.equal(shellLine(['instabox', 'ssh', 'm_1', '--', '-t', 'tmux']), 'instabox ssh m_1 -- -t tmux');
  assert.equal(shellLine(['echo', "it's $(x)"]), `echo 'it'\\''s $(x)'`);
});

// ---- #191: context.json, plugin refresh, pinned skills, and safe deletes -----------------------------------------

const decoded = (s: string) => [...s.matchAll(/echo '([A-Za-z0-9+/=]+)' \| base64 -d/g)].map((m) => Buffer.from(m[1]!, 'base64').toString('utf8'));

test('prework writes context.json (base64), defaulting to a Project agent', () => {
  const withCtx = preworkScript({ ...ok, context: { level: 'project', workspace: 'shephrd', parent: 'w13P', skill: 'shephrd-project' } });
  assert.match(withCtx, /base64 -d > "\$HOME\/\.shephrd\/context\.json"/);
  assert.ok(decoded(withCtx).includes(JSON.stringify({ v: 1, level: 'project', workspace: 'shephrd', parent: 'w13P', skill: 'shephrd-project' })));
  assert.ok(decoded(preworkScript(ok)).includes(JSON.stringify({ v: 1, level: 'project', workspace: '' })));
  assert.equal(JSON.parse(contextJson({ level: 'worker', workspace: `a\nb${'x'.repeat(200)}` })).workspace.length, 80);
  assert.throws(() => contextJson({ level: 'root' as 'project', workspace: '' }), PreworkInputError);
  assert.throws(() => contextJson({ level: 'project', workspace: '', parent: "w'; rm" }), PreworkInputError);
  assert.throws(() => contextJson({ level: 'project', workspace: '', skill: '../x' }), PreworkInputError);
  // Late-note markers from an earlier Session in this box are cleared with the inbox.
  assert.match(preworkScript(ok), /rm -rf "\$HOME\/\.shephrd\/inbox" "\$HOME\/\.shephrd\/pending"/);
});

test('prework reinstalls the shephrd plugin from the fetched base branch, before Claude Code starts', () => {
  const s = preworkScript(ok);
  const at = (needle: string) => {
    const i = s.indexOf(needle);
    assert.ok(i >= 0, `missing: ${needle}`);
    return i;
  };
  const fetched = at('git fetch --quiet origin');
  const archive = at("git archive 'origin/main' .claude-plugin plugins/claude-code");
  const add = at(`claude plugin marketplace add '${PLUGIN_DIR}'`);
  const install = at('claude plugin install shephrd@shephrd');
  const tmux = at('tmux new-session');
  assert.ok(fetched < archive && archive < add && add < install && install < tmux);
  // Not Shephrd's repo: the plugin comes from Shephrd's default branch instead.
  assert.ok(s.includes(`git clone --quiet --depth 1 'https://github.com/${PLUGIN_REPO}.git'`));
  // A failed refresh warns; it never fails prework.
  assert.match(s, /if refresh_plugin; then .* else echo 'warning: /);
  assert.throws(() => pluginRefreshScript("main'; x"), PreworkInputError);
});

test('prework installs exactly the pinned skill allowlist, and no denied skill', () => {
  const s = preworkScript(ok);
  assert.deepEqual(CLOUD_SKILLS.map((x) => x.name).sort(), ['fleet-dispatch', 'fleet-task', 'to-issues']);
  for (const sk of CLOUD_SKILLS) {
    assert.match(sk.ref, /^[0-9a-f]{40}$/, `${sk.name} is pinned to a full SHA`);
    assert.ok(s.includes(`install_skill '${sk.name}' '${sk.repo}' '${sk.ref}' '${sk.path}'`), sk.name);
  }
  const installed = [...s.matchAll(/^install_skill '([^']+)'/gm)].map((m) => m[1]);
  assert.deepEqual(installed, CLOUD_SKILLS.map((x) => x.name));
  for (const denied of ['composio', 'swift-lsp', 'simfleet', 'asc-', 'gui-automation']) assert.ok(!s.includes(denied), `${denied} appears in prework`);
  for (const name of ['composio', 'composio-cli', 'swift-lsp', 'simfleet', 'asc-cli-usage', 'asc-release-flow', 'gui-automation']) {
    assert.ok(isDeniedSkill(name), name);
    // Refused with a warning, never an exception: one bad skill must not block a Session (prework-skills.test.ts runs it).
    const refused = skillsInstallScript([{ name, repo: 'a/b', ref: 'f'.repeat(40), path: name }]);
    assert.ok(!refused.includes(`install_skill '${name}'`), name);
    assert.match(refused, new RegExp(`warning: skill ${name} not installed`), name);
  }
  assert.match(skillsInstallScript([{ name: 'x', repo: 'a/b', ref: 'main', path: 'x' }]), /not installed: ref is not a full commit SHA/);
  assert.match(skillsInstallScript([{ name: 'x', repo: 'a/b', ref: 'f'.repeat(40), path: '../x' }]), /not installed: bad path/);
  assert.match(skillsInstallScript([{ name: 'x', repo: "a/b'", ref: 'f'.repeat(40), path: 'x' }]), /not installed: bad repo/);
});

/**
 * Every `rm` with `-r` in a script whose target could expand to nothing, to `$HOME`, `~` or `/`: a variable that isn't
 * `${var:?}` (which aborts when empty), or a bare home or root. `$HOME/<literal>` is fine.
 */
function unsafeRemovals(script: string): string[] {
  const bad: string[] = [];
  for (const m of script.matchAll(/(?:^|[\s;&|{(])(?:\/bin\/)?rm\s+((?:-[A-Za-z]+\s+)+)([^;&|\n)]*)/g)) {
    if (!/r/i.test(m[1]!)) continue;
    for (const raw of m[2]!.trim().split(/\s+/).filter(Boolean)) {
      const a = raw.replace(/^['"]|['"]$/g, '');
      const flat = a.replace(/\$\{\w+:\?\}/g, 'X').replace(/^(\$HOME|\$\{HOME\}|~)\/(?=[^\s/$])/, '/H/');
      if (/^(\/|~|~\/|\$HOME\/?|\$\{HOME\}\/?|\/+\*?)$/.test(a) || flat.includes('$') || flat === '~' || flat.startsWith('~')) bad.push(raw);
    }
  }
  return bad;
}

test('the removal scanner catches what it must', () => {
  for (const s of ['rm -rf "$d"', 'rm -rf "$HOME/$x"', 'rm -rf ~', 'rm -rf "$HOME"', 'rm -rf /', 'x && rm -fr "$HOME/"', '/bin/rm -r "${t}"', 'rm -rf ~/']) assert.ok(unsafeRemovals(s).length, s);
  for (const s of ['rm -rf "$HOME/.shephrd/inbox"', "rm -rf '/data/x.tmp'", 'rm -rf "${t:?}"', 'rm -rf "$HOME/.claude/skills/${name:?}"', 'rm -f "$t"']) assert.deepEqual(unsafeRemovals(s), [], s);
});

test('no box script ever rm -rf an empty variable, $HOME, ~ or /', async () => {
  const { readdirSync, readFileSync } = await import('node:fs');
  const dir = new URL('.', import.meta.url);
  const samples: Record<string, unknown[]> = {
    preworkScript: [ok],
    outboxReadScript: [10],
    transcriptReadScript: [null, 0, 524288, 262144],
    inboxWriteScript: [[{ id: 'a-1', json: '{}' }]],
    unpushedScript: ['makerdock/shephrd'],
    pluginRefreshScript: ['main'],
    pluginSkillsInstallScript: [['plan-lens', 'awwwards']],
    skillsInstallScript: [],
    ensureToolsScript: [],
    ensureNomacScript: [],
    ensureGitTlsScript: ['makerdock/shephrd'],
    ensureGitAuthScript: [],
    boxUploadScript: ['wC', 'a1b2c3d4e5f60718.png', Buffer.from('x')],
    nomacStatusScript: ['the daily cap was reached'],
    boxEnvScript: [],
    depsScript: [],
    prepareScript: [ok],
    launchScript: ['makerdock/shephrd', 'brief'],
    envWriteScript: ['SOME_KEY', 'value'],
    manifestScript: ['/data/work/shephrd/out.png', '/data/work/shephrd', 200],
    boxPromptScript: ['hello'],
    agentLiveScript: [],
    boxTerminalScript: [{ mode: 'read', lines: 60 }],
    readScript: [[{ file: '/data/work/shephrd/out.png', offset: 0, length: 10 }]],
    hashScript: ['/data/work/shephrd/out.zip'],
    hashManyScript: [['/data/work/shephrd/out.zip', '/data/work/shephrd/out.png']],
  };
  const seen: string[] = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.ts') && !x.endsWith('.test.ts'))) {
    const src = readFileSync(new URL(f, dir), 'utf8');
    const names = [...src.matchAll(/^export function (\w+Script)\(/gm)].map((m) => m[1]!);
    if (!names.length) continue;
    const mod = (await import(new URL(f, dir).href)) as Record<string, (...a: unknown[]) => string>;
    for (const name of names) {
      assert.ok(Object.hasOwn(samples, name), `${f} ${name}: add sample args to this test so its script is checked`);
      const script = mod[name]!(...samples[name]!);
      assert.deepEqual(unsafeRemovals(script), [], `${f} ${name}`);
      seen.push(name);
    }
  }
  assert.ok(seen.includes('preworkScript') && seen.includes('skillsInstallScript') && seen.includes('pluginRefreshScript'));
});

/**
 * Runs `ensureToolsScript` in a real bash with a PATH of fakes only, so the real tmux/claude on this Mac can't leak in:
 * `apt-get install` "installs" tmux by writing a fake binary, `sudo -n` just runs its command, and every call is logged.
 */
function runEnsure(fakes: { tmux?: boolean; claude?: boolean; aptGet?: boolean; noPython?: boolean }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'shephrd-ensure-'));
  const bin = path.join(dir, 'bin');
  mkdirSync(bin);
  const log = path.join(dir, 'calls.log');
  const script = (name: string, body: string) => {
    writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`);
    chmodSync(path.join(bin, name), 0o755);
  };
  script('id', 'echo 1000');
  script('env', 'while [[ "$1" == *=* ]]; do export "$1"; shift; done; exec "$@"');
  script('sudo', `echo "sudo $*" >> '${log}'; [ "$1" = -n ] && shift; exec "$@"`);
  if (!fakes.noPython) script('python3', 'exit 0');
  if (fakes.tmux) script('tmux', 'exit 0');
  if (fakes.claude) script('claude', 'exit 0');
  if (fakes.aptGet) script('apt-get', `echo "apt-get $*" >> '${log}'; if [ "$1" = install ]; then printf '#!/bin/bash\\nexit 0\\n' > "${bin}/\${!#}"; /bin/chmod +x "${bin}/\${!#}"; fi`);
  const run = spawnSync('/bin/bash', ['-c', `set -euo pipefail\n${ensureToolsScript()}echo TOOLS_OK`], { env: { PATH: bin, HOME: dir }, encoding: 'utf8' });
  const code = run.status ?? 1;
  const stderr = run.stderr;
  let calls = '';
  try {
    calls = readFileSync(log, 'utf8');
  } catch {}
  return { code, stderr, calls };
}

test('prework installs tmux with apt-get (through sudo -n) when the box has none', () => {
  const r = runEnsure({ claude: true, aptGet: true });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.calls, /apt-get update -qq/);
  assert.match(r.calls, /apt-get install -y -qq tmux/);
  assert.match(r.calls, /sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install/);
});

test('prework leaves tmux alone when the box already has it (the snapshot case)', () => {
  const r = runEnsure({ tmux: true, claude: true, aptGet: true });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.calls, '');
});

test('prework installs python3 (plan-lens needs it) when the box has none, and only warns when it cannot', () => {
  const r = runEnsure({ tmux: true, claude: true, aptGet: true, noPython: true });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.calls, /apt-get install -y -qq python3/);
  const bare = runEnsure({ tmux: true, claude: true, noPython: true });
  assert.equal(bare.code, 0, 'a missing python3 never fails prework');
  assert.match(bare.stderr, /warning: python3 is missing/);
});

test('prework fails clearly (exit 4) when tmux is missing and nothing can install it', () => {
  const r = runEnsure({ claude: true });
  assert.equal(r.code, 4);
  assert.match(r.stderr, /tmux is not installed and could not be installed/);
});

test('prework fails clearly when Claude Code is missing and npm is absent', () => {
  const r = runEnsure({ tmux: true });
  assert.equal(r.code, 4);
  assert.match(r.stderr, /Claude Code is not installed/);
});

test('prework accepts the bypass-permissions screen before Claude Code starts (a bare template has no snapshot settings)', () => {
  const s = preworkScript(ok);
  assert.ok(s.includes('t.skipDangerousModePermissionPrompt = true'));
  assert.ok(s.indexOf('skipDangerousModePermissionPrompt') < s.indexOf('tmux new-session'));
});

test('the tool check runs before anything in prework uses tmux or claude', () => {
  const s = preworkScript(ok);
  const ensure = s.indexOf('ensure_tmux ||');
  assert.ok(ensure > 0);
  assert.ok(ensure < s.indexOf('tmux has-session'));
  assert.ok(ensure < s.indexOf('claude plugin'));
  assert.ok(ensure < s.indexOf('git clone'));
});

test('prework installs the NoMac CLI in every box, with or without the key, and never holds a key', () => {
  for (const script of [preworkScript(ok), preworkScript({ ...ok, nomacReason: 'the daily cap was reached' })]) {
    assert.match(script, /command -v nomac/);
    assert.ok(!/NOMAC_API_KEY/.test(script));
  }
});

test('the box env keeps TMPDIR and the npm cache off the small /tmp tmpfs', () => {
  assert.deepEqual(BOX_ENV, { TMPDIR: '/data/tmp', npm_config_cache: '/data/npm-cache', SHEPHRD_PROMPT_WAIT_S: '420' });
  const s = boxEnvScript();
  assert.match(s, /mkdir -p '\/data\/tmp' '\/data\/npm-cache'/);
  assert.match(s, /export TMPDIR='\/data\/tmp'/);
  assert.match(s, /export npm_config_cache='\/data\/npm-cache'/);
  assert.match(s, /\.bashrc/);
  assert.match(s, /export SHEPHRD_PROMPT_WAIT_S='420'/, 'hook-held cards outlast a short mirror drop');
});

test('prework sets the env, then starts npm ci with it on the checked-out branch, before the agent starts', () => {
  const s = preworkScript(ok);
  const env = s.indexOf('box-env.sh');
  const ci = s.indexOf('npm ci');
  const tmux = s.indexOf('tmux new-session');
  assert.ok(env > 0 && env < s.indexOf('git clone'), 'env is exported before any clone or install');
  assert.ok(ci > s.indexOf("git switch --quiet -c") && ci < tmux, 'npm ci runs on the checked-out branch, before the agent');
  assert.match(s, new RegExp(`-e TMPDIR=${BOX_TMPDIR} -e npm_config_cache=${BOX_NPM_CACHE} -e SHEPHRD_PROMPT_WAIT_S=420`));
  assert.match(depsScript(), /package-lock\.json/);
  assert.match(s, /JSON\.parse\(process\.argv\[2\]\)/);
});

test('the env and npm ci script parts are valid bash and export the env', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'boxenv-'));
  const script = boxEnvScript().replaceAll(BOX_TMPDIR, path.join(home, 'tmp')).replaceAll(BOX_NPM_CACHE, path.join(home, 'npm'));
  const out = execFileSync('bash', ['-c', `${script}echo "$TMPDIR $npm_config_cache"`], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
  assert.equal(out.trim(), `${path.join(home, 'tmp')} ${path.join(home, 'npm')}`);
  for (const bg of [true, false]) execFileSync('bash', ['-n'], { input: depsScript(bg) });
  // a second run adds nothing to .bashrc
  execFileSync('bash', ['-c', script], { env: { ...process.env, HOME: home } });
  assert.equal(readFileSync(path.join(home, '.bashrc'), 'utf8').match(/box-env\.sh/g)?.length, 2);
});

test('both briefs tell the agent to check df /tmp when lint shows missing tsc or 0-byte files', () => {
  for (const f of [CLOUD_FOOTER, cloudWorkerFooter('p', 'main')]) assert.match(f, /missing tsc or 0-byte package files, check `df \/tmp` first/);
});

test('the Session handover names the shell tool and the shephrd MCP prefix; the Worker footer does not', () => {
  assert.match(CLOUD_FOOTER, /shell work is `Bash` \(capital B; there is no lowercase `bash`\)/);
  assert.match(CLOUD_FOOTER, /`mcp__plugin_shephrd_shephrd__\*`/);
  assert.doesNotMatch(cloudWorkerFooter('p', 'main'), /mcp__plugin_shephrd_shephrd__/);
});
