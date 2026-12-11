import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { RootError, checkDuplicateRepo } from './open.ts';
import { normalizeOrigin } from './repo-identity.ts';

describe('one Workspace per git repo', () => {
  let base: string;
  const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'ignore' });
  const repo = (name: string, origin?: string) => {
    const dir = path.join(base, name);
    fs.mkdirSync(dir, { recursive: true });
    sh(dir, 'init', '-q');
    if (origin) sh(dir, 'remote', 'add', 'origin', origin);
    return dir;
  };
  const live = (root: string) => [{ id: 'w1', name: 'Shephrd', root }];

  before(() => { base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-dup-'))); });
  after(() => fs.rmSync(base, { recursive: true, force: true }));

  const refusal = async (candidate: string, open: { id: string; name: string; root: string }[], allow = false) => {
    try { await checkDuplicateRepo(candidate, open, allow); } catch (err) { assert.ok(err instanceof RootError); return err; }
    return null;
  };

  it('normalises ssh, https and .git forms of one origin', () => {
    const forms = ['git@github.com:Makerdock/Shephrd.git', 'https://github.com/makerdock/shephrd', 'https://github.com/makerdock/shephrd.git/', 'ssh://git@github.com/makerdock/shephrd'];
    for (const f of forms) assert.equal(normalizeOrigin(f), 'github.com/makerdock/shephrd');
    assert.equal(normalizeOrigin(''), null);
  });

  it('refuses a clone of the same origin in another folder, naming the existing Workspace', async () => {
    const a = repo('a', 'git@github.com:o/r.git');
    const b = repo('b', 'https://github.com/O/r');
    const err = await refusal(b, live(a));
    assert.equal(err?.status, 409);
    assert.equal(err?.code, 'duplicate_repo');
    assert.equal(err?.workspaceId, 'w1');
    assert.match(err!.message, new RegExp(`same repo as Shephrd \\(${a}\\)`));
  });

  it('refuses a nested folder of the same repo', async () => {
    const a = repo('c', 'https://github.com/o/c');
    const sub = path.join(a, 'server');
    fs.mkdirSync(sub);
    const err = await refusal(sub, live(a));
    assert.equal(err?.code, 'duplicate_repo');
    assert.deepEqual(err?.existing, { name: 'Shephrd', root: a });
  });

  it('refuses the same root without any origin', async () => {
    const a = repo('d');
    assert.equal((await refusal(path.join(a), live(a)))?.code, 'duplicate_repo');
  });

  it('allows a different repo, a non-git folder, and a repo with no origin next to one that has it', async () => {
    const a = repo('e', 'https://github.com/o/e');
    assert.equal(await refusal(repo('f', 'https://github.com/o/f'), live(a)), null);
    assert.equal(await refusal(repo('g'), live(a)), null);
    const plain = path.join(base, 'plain');
    fs.mkdirSync(plain);
    assert.equal(await refusal(plain, live(a)), null);
  });

  it('allowDuplicateRepo overrides', async () => {
    const a = repo('h', 'https://github.com/o/h');
    const b = repo('i', 'https://github.com/o/h');
    assert.ok(await refusal(b, live(a)));
    assert.equal(await refusal(b, live(a), true), null);
  });
});
