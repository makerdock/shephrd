import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ownedBy, parsePs } from './shutdown.ts';

const DATE = 'Fri Dec 11 10:00:00 2026';
const table = (...rows: [pid: number, ppid: number, pgid: number, command: string, stat?: string][]) =>
  parsePs(rows.map(([pid, ppid, pgid, command, stat]) => `${pid} ${ppid} ${pgid} ${stat ?? 'S'} ${DATE} ${command}`).join('\n'));
const pids = (t: ReturnType<typeof parsePs>, roots: number[]) => ownedBy(t, roots).map((p) => p.pid).sort((a, b) => a - b);

test('parsePs: macOS and Linux rows, a padded day, no zombies', () => {
  const t = parsePs(`  254 95526   254 Ss   Fri Dec 11 15:04:00 2026     /bin/zsh -c x y\n83532  9707  9707 Sl   Tue Dec  8 12:53:52 2026 node a.js\n 12 1 12 Z Fri Dec 11 15:04:00 2026 [node] <defunct>\nnoise`);
  assert.deepEqual([...t.keys()], [254, 83532]);
  assert.deepEqual([t.get(254)!.ppid, t.get(254)!.pgid, t.get(254)!.command], [95526, 254, '/bin/zsh -c x y']);
  assert.equal(t.get(83532)!.started, Date.parse('Tue Dec 8 12:53:52 2026'));
});

test('ownedBy: a child, what is below it and the group it leads; not its siblings in the server\'s own group', () => {
  const t = table([100, 1, 100, 'node index.ts'], [200, 100, 200, 'claude'], [201, 200, 200, 'node mcp.js'], [202, 1, 200, 'node orphaned-mcp.js'], [300, 100, 100, 'node eve start'], [301, 300, 100, 'node index.mjs'], [400, 100, 100, 'git fetch']);
  assert.deepEqual(pids(t, [200, 300]), [200, 201, 202, 300, 301]);
});

test('ownedBy: herdr and its agents are left out, wherever they hang', () => {
  const t = table(
    [100, 1, 100, 'node index.ts'],
    [150, 1, 150, '/root/.local/bin/herdr server'], // the autostarted one
    [151, 150, 151, 'claude --dangerously-skip-permissions'],
    [200, 100, 200, '/bin/bash --noprofile'],
    [201, 200, 200, 'herdr server'], // typed in the app's terminal
    [202, 201, 202, 'codex'],
    [203, 201, 200, 'claude'], // under herdr and still in the child's group
    [204, 200, 200, 'node /code/herdr/tool.js'], // only mentions it
  );
  assert.deepEqual(pids(t, [200]), [200, 204]);
  assert.deepEqual(pids(t, [150, 200]), [200, 204], 'even if it had been joined');
});

test('ownedBy: a server running inside a herdr pane still owns its children', () => {
  const t = table([50, 1, 50, 'herdr server'], [60, 50, 60, 'zsh'], [200, 60, 200, 'claude'], [201, 200, 200, 'node mcp.js']);
  assert.deepEqual(pids(t, [200]), [200, 201]);
});

test('ownedBy: in the server\'s own group (systemd), what a dead shell left under init is ours; herdr there is not', () => {
  const t = table([100, 1, 100, 'node index.ts'], [201, 1, 100, 'node stubborn.js'], [210, 1, 100, 'herdr server'], [211, 210, 100, 'claude'], [300, 1, 300, 'nginx']);
  assert.deepEqual(ownedBy(t, [], 100).map((p) => p.pid).sort(), [100, 201]); // 100 is process.pid for real: skipped
  assert.deepEqual(pids(t, []), []);
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const gone = async (pid: number) => {
  for (let i = 0; i < 40 && alive(pid); i++) await new Promise((r) => setTimeout(r, 25));
  return !alive(pid);
};

/** Runs `body` as a server of its own (`shutdown` exits the process): it prints `name pid` lines, then calls `shutdown`. */
async function server(body: string, detached = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-shutdown-'));
  const src = (f: string) => JSON.stringify(path.join(import.meta.dirname, f));
  const file = path.join(dir, 'server.ts');
  fs.writeFileSync(
    file,
    `import { spawn } from 'node:child_process';
import { ownChild, shutdown } from ${src('shutdown.ts')};
import { spawnDetached } from ${src('herdr/autostart.ts')};
// Ignores SIGTERM; says so once the trap is set.
const STUBBORN = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); console.log('up')";
const up = (c: any) => new Promise<void>((r) => c.stdout.once('data', () => r()));
const say = (name: string, pid: unknown) => console.log(name, pid);
${body}`,
  );
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', file], { stdio: ['ignore', 'pipe', 'inherit'], detached });
  let out = '';
  let leftAt = 0;
  child.stdout.setEncoding('utf8').on('data', (d: string) => {
    out += d;
    if (!leftAt && out.includes(': stopping')) leftAt = Date.now();
  });
  // 'exit', not 'close': a process that outlives the server may hold its stdout.
  const code = await new Promise((r) => child.once('exit', r));
  const took = Date.now() - leftAt;
  await new Promise((r) => setTimeout(r, 50));
  child.stdout.destroy();
  const pid = (name: string) => Number(out.match(new RegExp(`^${name} (\\d+)$`, 'm'))?.[1]);
  return { out, code, took, pid };
}

test('shutdown: a child that ignores SIGTERM is killed, with what is below it, in under 3 s; herdr is not signalled', async () => {
  const s = await server(`
const stubborn = ownChild(spawn(process.execPath, ['-e', STUBBORN], { stdio: ['ignore', 'pipe', 'ignore'] }));
// Ends on SIGTERM; the one below it doesn't, and is in no group of ours.
const parent = ownChild(spawn(process.execPath, ['-e', \`const c = require('child_process').spawn(process.execPath, ['-e', \${JSON.stringify(STUBBORN)}], { stdio: ['ignore', 'pipe', 'ignore'] }); c.stdout.once('data', () => console.log(c.pid))\`], { stdio: ['ignore', 'pipe', 'ignore'] }));
const below = await new Promise((r) => parent.stdout.once('data', (d) => r(Number(d))));
// Records any signal it gets. One the way Shephrd starts herdr, one named herdr below a child.
const HERDR = "for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, () => process.exit(9)); setInterval(() => {}, 1000);";
say('herdr', await spawnDetached(process.execPath, { args: ['-e', HERDR], env: {} }));
const shell = ownChild(spawn(process.execPath, ['-e', \`const c = require('child_process').spawn(process.execPath, ['-e', \${JSON.stringify(HERDR + "console.log('up')")}], { argv0: 'herdr', stdio: ['ignore', 'pipe', 'ignore'] }); c.stdout.once('data', () => console.log(c.pid))\`], { stdio: ['ignore', 'pipe', 'ignore'] }));
say('typed', await new Promise((r) => shell.stdout.once('data', (d) => r(Number(d)))));
await up(stubborn);
say('stubborn', stubborn.pid); say('below', below); say('parent', parent.pid);
stubborn.once('exit', () => console.log('a handler saw the child end'));
shutdown('test', () => console.log('announced'));
shutdown('again', () => console.log('announced twice'));
`);
  try {
    assert.equal(s.code, 0);
    assert.ok(s.took < 3000, `took ${s.took} ms`);
    assert.ok(s.took >= 2000, `the grace was given (${s.took} ms)`);
    for (const name of ['stubborn', 'below', 'parent']) assert.ok(s.pid(name) > 1 && (await gone(s.pid(name))), `${name} is gone`);
    for (const name of ['herdr', 'typed']) assert.ok(s.pid(name) > 1 && alive(s.pid(name)), `${name} still runs`);
    assert.ok(s.out.indexOf('announced') < s.out.indexOf('killed after 2 s'), s.out);
    assert.match(s.out, new RegExp(`killed after 2 s: .*\\b${s.pid('stubborn')} \\(`));
    assert.doesNotMatch(s.out, /announced twice|a handler saw/);
  } finally {
    for (const name of ['herdr', 'typed']) if (s.pid(name) > 1) process.kill(s.pid(name), 'SIGKILL');
  }
});

test('shutdown: children that end on SIGTERM are not waited for', async () => {
  const s = await server(`
const c = ownChild(spawn(process.execPath, ['-e', "setInterval(() => {}, 1000); console.log('up')"], { stdio: ['ignore', 'pipe', 'ignore'], detached: true }));
await up(c);
say('child', c.pid);
shutdown('test');
`);
  assert.equal(s.code, 0);
  assert.ok(s.took < 1800, `took ${s.took} ms`);
  assert.ok(await gone(s.pid('child')));
  assert.doesNotMatch(s.out, /killed after/);
});

test('shutdown: what a child left running behind it is stopped too (acpx\'s queue owner, an MCP server without its Claude)', async () => {
  // Each prints its stubborn process's pid, stays a moment as its parent, then exits.
  const leaver = (detached: boolean) =>
    `const c = require('child_process').spawn(process.execPath, ['-e', \${JSON.stringify(STUBBORN)}], { detached: ${detached}, stdio: ['ignore', 'pipe', 'ignore'] }); c.stdout.once('data', () => { console.log(c.pid); setTimeout(() => process.exit(0), 1500); })`;
  const s = await server(`
const acpx = ownChild(spawn(process.execPath, ['-e', \`${leaver(true)}\`], { stdio: ['ignore', 'pipe', 'ignore'] }), { leaves: true });
const claude = ownChild(spawn(process.execPath, ['-e', \`${leaver(false)}\`], { stdio: ['ignore', 'pipe', 'ignore'], detached: true }));
for (const [name, c] of [['owner', acpx], ['mcp', claude]] as const) say(name, await new Promise((r) => c.stdout!.once('data', (d) => r(Number(d)))));
await Promise.all([acpx, claude].map((c) => c.exitCode === null && new Promise((r) => c.once('exit', r))));
await new Promise((r) => setTimeout(r, 1000)); // the note after the exit
shutdown('test');
`);
  assert.equal(s.code, 0);
  assert.ok(s.took < 3000, `took ${s.took} ms`);
  for (const name of ['owner', 'mcp']) assert.ok(s.pid(name) > 1 && (await gone(s.pid(name))), `${name} is gone`);
});

test('shutdown under systemd: every process got SIGTERM at once, so the stubborn one has already lost its parent', async () => {
  const s = await server(
    `
process.env.SYSTEMD_EXEC_PID = String(process.pid);
const start = (detached: boolean) => ownChild(spawn(process.execPath, ['-e', \`const c = require('child_process').spawn(process.execPath, ['-e', \${JSON.stringify(STUBBORN)}], { stdio: ['ignore', 'pipe', 'ignore'] }); c.stdout.once('data', () => console.log(c.pid))\`], { stdio: ['ignore', 'pipe', 'ignore'], detached }));
for (const [name, c] of [['shell', start(false)], ['claude', start(true)]] as const) {
  say(name, await new Promise((r) => c.stdout!.once('data', (d) => r(Number(d)))));
  process.kill(c.pid!, 'SIGTERM');
}
shutdown('test');
`,
    true,
  );
  assert.equal(s.code, 0);
  assert.ok(s.took >= 2000 && s.took < 3000, `took ${s.took} ms`);
  for (const name of ['shell', 'claude']) assert.ok(s.pid(name) > 1 && (await gone(s.pid(name))), `what ${name} started is gone`);
});
