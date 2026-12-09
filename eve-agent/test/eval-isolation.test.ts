import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { assertScratchDataDir } from '../evals/host.ts';

const EVALS = path.resolve(import.meta.dirname, '../evals');

test('the guard refuses an unset data dir and anything inside the live one', () => {
  assert.throws(() => assertScratchDataDir({}, '/home/u'), /not set/);
  assert.throws(() => assertScratchDataDir({ SHEPHRD_DATA_DIR: '' }, '/home/u'), /not set/);
  assert.throws(() => assertScratchDataDir({ SHEPHRD_DATA_DIR: '/home/u/.shephrd' }, '/home/u'), /inside the live/);
  assert.throws(() => assertScratchDataDir({ SHEPHRD_DATA_DIR: '/home/u/.shephrd/x' }, '/home/u'), /inside the live/);
  assert.doesNotThrow(() => assertScratchDataDir({ SHEPHRD_DATA_DIR: '/tmp/x/data' }, '/home/u'));
  assert.doesNotThrow(() => assertScratchDataDir({ SHEPHRD_DATA_DIR: '/home/u/.shephrd-eval' }, '/home/u'));
});

test('no file in evals/ imports a server module at runtime (types only)', () => {
  for (const name of fs.readdirSync(EVALS).filter((f) => f.endsWith('.ts'))) {
    const source = fs.readFileSync(path.join(EVALS, name), 'utf8');
    for (const line of source.split('\n')) {
      if (!/^\s*(?:import|export)\b.*server\/src\//.test(line)) continue;
      assert.match(line, /^\s*import type\b/, `${name} imports a server module statically: ${line.trim()}`);
    }
  }
});

// The real thing, in a child whose HOME is a temp folder and which has no SHEPHRD_* set: its "live" data dir is
// <temp home>/.shephrd, so the test can see whether an eval run would have opened it. No model is called.
test('starting the eval host opens the database in the scratch dir, never in ~/.shephrd', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-eval-home-'));
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
    for (const key of Object.keys(env)) if (key.startsWith('SHEPHRD_')) delete env[key];
    const script = `
      import fs from 'node:fs';
      import os from 'node:os';
      import path from 'node:path';
      const live = path.join(os.homedir(), '.shephrd');
      const { startIsolatedEvalHost, stopIsolatedEvalHost, serverDataDir } = await import(${JSON.stringify(path.join(EVALS, 'host.ts'))});
      const { CASES } = await import(${JSON.stringify(path.join(EVALS, 'fixtures.ts'))});
      const liveAfterImport = fs.existsSync(live);
      const context = await startIsolatedEvalHost(CASES);
      const { config } = await import(${JSON.stringify(path.resolve(EVALS, '../../server/src/config.ts'))});
      const out = {
        home: os.homedir(),
        liveAfterImport,
        liveAfterStart: fs.existsSync(live),
        dataDir: config.dataDir,
        envDataDir: serverDataDir(),
        scratch: context.scratch,
        dbInScratch: fs.existsSync(path.join(context.scratch, 'data', 'shephrd.db')),
        port: context.host.port,
      };
      await stopIsolatedEvalHost(context);
      out.scratchRemoved = !fs.existsSync(context.scratch);
      console.log(JSON.stringify(out));
      process.exit(0);
    `;
    const stdout = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script], { env, encoding: 'utf8' });
    const out = JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}');
    assert.equal(fs.realpathSync(out.home), fs.realpathSync(home), 'the child ran with the temp HOME');
    assert.equal(out.liveAfterImport, false);
    assert.equal(out.liveAfterStart, false);
    assert.equal(out.dataDir, path.join(out.scratch, 'data'), 'the server config read the scratch data dir');
    assert.equal(out.envDataDir, out.dataDir);
    assert.equal(out.dbInScratch, true, 'the server modules did load and opened their database in the scratch dir');
    assert.ok(out.port > 0);
    assert.equal(out.scratchRemoved, true);
    assert.equal(fs.existsSync(path.join(home, '.shephrd')), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
