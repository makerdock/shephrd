import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { EveRuntime, eveEnv, needsBuild, settingsKey, staleEve } from './runtime.ts';
import type { Proc } from '../shutdown.ts';

/** The eve process's environment and secret (eve/runtime.ts): built, never inherited; the secret checks exactly. */

describe('eve runtime', () => {
  const s = { baseUrl: 'https://api.subq.ai/v1', model: 'subq-savant-1.4', apiKey: 'sk-test-key', contextTokens: null };

  it('passes only what eve needs: no server keys leak into it', () => {
    const env = eveEnv(s, 'secret', { PATH: '/bin', HOME: '/h', ANTHROPIC_API_KEY: 'sk-ant-x', OPENAI_API_KEY: 'sk-x', GH_TOKEN: 'ghp_x', COMPOSIO_API_KEY: 'c' });
    assert.equal(env.SHEPHRD_EVE_API_KEY, 'sk-test-key');
    assert.equal(env.SHEPHRD_EVE_SECRET, 'secret');
    assert.equal(env.PATH, '/bin');
    for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GH_TOKEN', 'COMPOSIO_API_KEY']) assert.equal(env[k], undefined, k);
    assert.equal(env.SHEPHRD_EVE_CONTEXT_TOKENS, undefined);
  });

  it('a settings change changes the key; the secret never matches while eve is down', () => {
    assert.notEqual(settingsKey(s), settingsKey({ ...s, model: 'other' }));
    const rt = new EveRuntime();
    assert.equal(rt.checkSecret(''), false);
    assert.equal(rt.checkSecret('anything'), false);
    assert.equal(rt.checkSecret(undefined), false);
    assert.equal(rt.running, false);
  });

  it('rebuilds when there is no build, and when source was edited, added or deleted after it', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-eve-build-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const at = (p: string, s: number) => fs.utimesSync(path.join(dir, p), s, s);
    fs.mkdirSync(path.join(dir, 'agent', 'lib'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.output', 'server'), { recursive: true });
    for (const f of ['package.json', 'agent/agent.ts', 'agent/memory.ts', 'agent/lib/a.ts', 'agent/lib/b.ts']) fs.writeFileSync(path.join(dir, f), '');
    const sources = ['package.json', 'agent/agent.ts', 'agent/memory.ts', 'agent/lib/a.ts', 'agent/lib/b.ts', 'agent/lib', 'agent'];
    /** Every source older than a build made at 2000. */
    const built = () => {
      for (const p of sources) if (fs.existsSync(path.join(dir, p))) at(p, 1000);
      at('.output/server/index.mjs', 2000);
    };
    assert.equal(needsBuild(dir), true, 'no build yet');
    fs.writeFileSync(path.join(dir, '.output', 'server', 'index.mjs'), '');
    built();
    assert.equal(needsBuild(dir), false);
    at('agent/lib/a.ts', 3000);
    assert.equal(needsBuild(dir), true, 'edited');
    built();
    fs.writeFileSync(path.join(dir, 'agent', 'lib', 'c.ts'), '');
    at('agent/lib/c.ts', 1000);
    assert.equal(needsBuild(dir), true, 'added with an old mtime');
    built();
    fs.rmSync(path.join(dir, 'agent', 'memory.ts'));
    assert.equal(needsBuild(dir), true, 'deleted at the top');
    built();
    fs.rmSync(path.join(dir, 'agent', 'lib', 'b.ts'));
    assert.equal(needsBuild(dir), true, 'deleted in a folder');
  });

  it('finds a leftover launcher and the server it started, never another checkout\'s eve or another port', () => {
    const bin = '/app/node_modules/eve/bin/eve.js';
    const procs: Proc[] = [
      { pid: 10, ppid: 1, pgid: 10, started: 0, command: `/usr/bin/node ${bin} start --host 127.0.0.1 --port 4847` },
      { pid: 11, ppid: 10, pgid: 10, started: 0, command: '/usr/bin/node /app/eve-agent/.output/server/index.mjs' },
      { pid: 20, ppid: 1, pgid: 20, started: 0, command: '/usr/bin/node /other/node_modules/eve/bin/eve.js start --host 127.0.0.1 --port 4847' },
      { pid: 21, ppid: 20, pgid: 20, started: 0, command: '/usr/bin/node /other/eve-agent/.output/server/index.mjs' },
      { pid: 30, ppid: 1, pgid: 30, started: 0, command: `/usr/bin/node ${bin} start --host 127.0.0.1 --port 48470` },
      { pid: 40, ppid: 1, pgid: 40, started: 0, command: `/usr/bin/node ${bin} build` },
      { pid: 50, ppid: 1, pgid: 50, started: 0, command: 'vim /app/eve-agent/.output/server/index.mjs.bak' },
    ];
    const table = new Map(procs.map((p) => [p.pid, p]));
    const found = (keep?: Set<number>) => staleEve(table, { eveDir: '/app/eve-agent', bin, port: 4847, keep }).map((p) => p.pid);
    assert.deepEqual(found(), [10, 11]);
    assert.deepEqual(found(new Set([10])), [11]);
  });
});
