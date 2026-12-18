import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { RunResult } from '../setup/exec.ts';
import { type CleanCtx, DEFAULT_AUTO, cleanup, disposable, readAutoSettings, updateHerdr } from './housekeeping.ts';

const DAY = 86_400_000;
const old = (p: string, days: number) => {
  const t = new Date(Date.now() - days * DAY);
  fs.lstatSync(p).isSymbolicLink() ? fs.lutimesSync(p, t, t) : fs.utimesSync(p, t, t);
};

function world() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hk-test-')));
  const checkout = path.join(dir, 'checkout');
  execFileSync('git', ['init', '--quiet', '-b', 'main', checkout]);
  execFileSync('git', ['-C', checkout, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '--allow-empty', '-m', 'x']);
  const ctx: CleanCtx = {
    checkout,
    dataDir: path.join(dir, 'data'),
    tmpDir: path.join(dir, 'tmp'),
    logDir: path.join(dir, 'data', 'logs'),
    now: Date.now(),
    settings: { tmpKeepDays: 3, logKeepDays: 14, logMaxMb: 1 },
  };
  fs.mkdirSync(ctx.tmpDir, { recursive: true });
  fs.mkdirSync(ctx.logDir, { recursive: true });
  return { dir, ctx };
}

test('settings: defaults, the file over them, bad values ignored, SHEPHRD_AUTO_UPDATE=0 wins', () => {
  assert.deepEqual(readAutoSettings(null, {}), DEFAULT_AUTO);
  assert.equal(DEFAULT_AUTO.enabled, false); // a deploy of prod: the user turns it on
  assert.equal(readAutoSettings('{"enabled":true}', {}).enabled, true);
  const s = readAutoSettings('{"enabled":false,"intervalMin":30,"logMaxMb":"big","tmpKeepDays":0,"herdr":false}', {});
  assert.deepEqual([s.enabled, s.intervalMin, s.logMaxMb, s.tmpKeepDays, s.herdr, s.cleanup], [false, 30, DEFAULT_AUTO.logMaxMb, DEFAULT_AUTO.tmpKeepDays, false, true]);
  assert.deepEqual(readAutoSettings('{ half', {}), DEFAULT_AUTO);
  assert.equal(readAutoSettings('{"enabled":true}', { SHEPHRD_AUTO_UPDATE: '0' }).enabled, false);
});

test('the allowlist: only shephrd-* temp entries, rotated logs and the update worktree', () => {
  const { dir, ctx } = world();
  const mk = (p: string) => (fs.mkdirSync(path.dirname(p), { recursive: true }), fs.writeFileSync(p, 'x'), p);
  assert.equal(disposable(mk(path.join(ctx.tmpDir, 'shephrd-skill-1')), ctx), 'tmp');
  assert.equal(disposable(mk(path.join(ctx.tmpDir, 'notes.txt')), ctx), null);
  assert.equal(disposable(mk(path.join(ctx.tmpDir, 'shephrd-')), ctx), null);
  assert.equal(disposable(mk(path.join(ctx.tmpDir, 'sub', 'shephrd-deep')), ctx), null);
  assert.equal(disposable(mk(path.join(ctx.logDir, 'server.log.1')), ctx), 'log');
  assert.equal(disposable(mk(path.join(ctx.logDir, 'server.log')), ctx), null, 'the live log is never deleted');
  assert.equal(disposable(mk(path.join(ctx.logDir, 'other.log.1')), ctx), null);
  fs.mkdirSync(path.join(ctx.dataDir, 'update', 'app'), { recursive: true });
  assert.equal(disposable(path.join(ctx.dataDir, 'update', 'app'), ctx), 'worktree');
  assert.equal(disposable(path.join(ctx.dataDir, 'shephrd.db'), ctx), null);
  assert.equal(disposable(ctx.checkout, ctx), null);
  assert.equal(disposable(path.join(ctx.tmpDir, '..', 'checkout'), ctx), null);
  assert.equal(disposable('relative/shephrd-x', ctx), null);
  const link = path.join(ctx.tmpDir, 'shephrd-link');
  fs.symlinkSync(ctx.checkout, link);
  assert.equal(disposable(link, ctx), null, 'a symlink is never followed');
  fs.rmSync(dir, { recursive: true });
});

test('cleanup removes only old disposable things and leaves everything else', async () => {
  const { dir, ctx } = world();
  const put = (p: string, text = 'x') => (fs.mkdirSync(path.dirname(p), { recursive: true }), fs.writeFileSync(p, text), p);
  const oldTmp = put(path.join(ctx.tmpDir, 'shephrd-old', 'f'));
  old(path.dirname(oldTmp), 5);
  const freshTmp = put(path.join(ctx.tmpDir, 'shephrd-fresh', 'f'));
  const foreign = put(path.join(ctx.tmpDir, 'foreign-old'));
  old(foreign, 30);
  const link = path.join(ctx.tmpDir, 'shephrd-link');
  fs.symlinkSync(ctx.checkout, link);
  old(link, 30);
  const oldLog = put(path.join(ctx.logDir, 'server.log.2'));
  old(oldLog, 30);
  const newLog = put(path.join(ctx.logDir, 'server.log.3'));
  const big = put(path.join(ctx.logDir, 'server.log'), 'a'.repeat(2 * 1024 * 1024));
  const user = put(path.join(ctx.dataDir, 'shephrd.db'));
  const file = put(path.join(ctx.checkout, 'work.ts'));
  const branchesBefore = execFileSync('git', ['-C', ctx.checkout, 'branch', '--list']).toString();

  const r = await cleanup(ctx);
  assert.deepEqual(r.cleaned.map((c) => c.path).sort(), [path.dirname(oldTmp), oldLog, big].sort());
  for (const p of [freshTmp, foreign, link, newLog, user, file]) assert.ok(fs.existsSync(p) || fs.lstatSync(p), p);
  assert.equal(fs.existsSync(path.dirname(oldTmp)), false);
  assert.equal(fs.existsSync(oldLog), false);
  assert.equal(fs.statSync(big).size, 0, 'the live log is truncated');
  assert.equal(fs.statSync(path.join(ctx.logDir, 'server.log.1')).size, 2 * 1024 * 1024, 'its tail is kept');
  assert.equal(execFileSync('git', ['-C', ctx.checkout, 'branch', '--list']).toString(), branchesBefore);
  fs.rmSync(dir, { recursive: true });
});

test('cleanup stops the moment the server is busy', async () => {
  const { dir, ctx } = world();
  const p = path.join(ctx.tmpDir, 'shephrd-old');
  fs.mkdirSync(p);
  old(p, 5);
  const r = await cleanup(ctx, () => false);
  assert.deepEqual(r.cleaned, []);
  assert.ok(fs.existsSync(p));
  fs.rmSync(dir, { recursive: true });
});

test('the update worktree goes through git without force: unsaved work in it stays', async () => {
  const { dir, ctx } = world();
  const wt = path.join(ctx.dataDir, 'update', 'app');
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  execFileSync('git', ['-C', ctx.checkout, 'worktree', 'add', '--quiet', '--detach', wt]);
  fs.writeFileSync(path.join(wt, 'unsaved.txt'), 'mine');
  execFileSync('git', ['-C', wt, 'add', 'unsaved.txt']);
  const kept = await cleanup(ctx);
  assert.deepEqual(kept.cleaned, []);
  assert.match(kept.kept.join(), /kept/);
  assert.ok(fs.existsSync(path.join(wt, 'unsaved.txt')));
  execFileSync('git', ['-C', wt, 'reset', '--quiet']);
  fs.rmSync(path.join(wt, 'unsaved.txt'));
  const gone = await cleanup(ctx);
  assert.deepEqual(gone.cleaned.map((c) => c.path), [wt]);
  assert.equal(fs.existsSync(wt), false);
  fs.rmSync(dir, { recursive: true });
});

test('herdr updates through `herdr update`, never forced, and is skipped when not installed', async () => {
  assert.equal((await updateHerdr('definitely-not-herdr-xyz')).ran, false);
  const seen: string[][] = [];
  let v = 'herdr 0.5.0';
  const exec = async (_c: string, args: string[]): Promise<RunResult> => {
    seen.push(args);
    if (args[0] === 'update') v = 'herdr 0.6.0';
    return { code: 0, stdout: args[0] === '--version' ? v : 'ok', stderr: '', timedOut: false };
  };
  const r = await updateHerdr('/bin/herdr', exec);
  assert.deepEqual(seen, [['--version'], ['update'], ['--version']]);
  assert.match(r.detail, /0\.5\.0 → herdr 0\.6\.0|herdr 0\.5\.0 → herdr 0\.6\.0/);
  const fail = await updateHerdr('/bin/herdr', async (_c, a) => ({ code: a[0] === 'update' ? 1 : 0, stdout: '', stderr: 'no network', timedOut: false }));
  assert.match(fail.detail, /failed: no network/);
});
