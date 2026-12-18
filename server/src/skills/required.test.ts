import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ensureRequiredSkills, managedSkillDir, requiredBoxSkills, requiredSkillPresent, userSkillDir } from './required.ts';
import { computedHash } from './hash.ts';

function box() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'req-skills-'));
  const home = path.join(root, 'home');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  return { home, dataDir, opts: { home, dataDir } };
}
const put = (file: string, body: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
};
const tree = (dir: string): string[] => fs.readdirSync(dir, { recursive: true }).map(String).sort();

describe('required user skills', () => {
  it('reports a missing skill when there is no source anywhere', () => {
    const b = box();
    assert.deepEqual(ensureRequiredSkills(b.opts), [{ name: 'awwwards', state: 'missing' }]);
    assert.equal(requiredSkillPresent('awwwards', b.opts), false);
  });

  it('a present user skill is kept and copied to the managed copy and ~/.agents/skills', () => {
    const b = box();
    put(path.join(userSkillDir('awwwards', b.opts), 'SKILL.md'), 'mine');
    assert.deepEqual(ensureRequiredSkills(b.opts), [{ name: 'awwwards', state: 'present' }]);
    assert.equal(fs.readFileSync(path.join(managedSkillDir('awwwards', b.opts), 'SKILL.md'), 'utf8'), 'mine');
    assert.equal(fs.readFileSync(path.join(b.home, '.agents/skills/awwwards/SKILL.md'), 'utf8'), 'mine');
    put(path.join(userSkillDir('awwwards', b.opts), 'SKILL.md'), 'edited');
    ensureRequiredSkills(b.opts);
    assert.equal(fs.readFileSync(path.join(managedSkillDir('awwwards', b.opts), 'SKILL.md'), 'utf8'), 'edited');
  });

  it('restores from the managed copy after the skill vanishes', () => {
    const b = box();
    put(path.join(userSkillDir('awwwards', b.opts), 'SKILL.md'), 'mine');
    ensureRequiredSkills(b.opts);
    fs.rmSync(userSkillDir('awwwards', b.opts), { recursive: true });
    assert.deepEqual(ensureRequiredSkills(b.opts), [{ name: 'awwwards', state: 'restored', from: 'managed' }]);
    assert.equal(fs.readFileSync(path.join(userSkillDir('awwwards', b.opts), 'SKILL.md'), 'utf8'), 'mine');
  });

  it('restores from the newest trash copy by copying: the trash is left exactly as it was', () => {
    const b = box();
    const trash = path.join(b.home, '.claude/plugins/.trash');
    put(path.join(trash, '1-1-x-a/awwwards/skills/awwwards/SKILL.md'), 'old');
    put(path.join(trash, '1-1-x-a/awwwards/.claude-plugin/plugin.json'), '{}');
    fs.utimesSync(path.join(trash, '1-1-x-a/awwwards/skills/awwwards/SKILL.md'), new Date(1e12), new Date(1e12));
    put(path.join(trash, '2-2-x-b/awwwards/skills/awwwards/SKILL.md'), 'new');
    const before = tree(trash);
    assert.deepEqual(ensureRequiredSkills(b.opts), [{ name: 'awwwards', state: 'restored', from: 'trash' }]);
    assert.equal(fs.readFileSync(path.join(userSkillDir('awwwards', b.opts), 'SKILL.md'), 'utf8'), 'new');
    assert.deepEqual(tree(trash), before);
    assert.equal(fs.readFileSync(path.join(trash, '1-1-x-a/awwwards/skills/awwwards/SKILL.md'), 'utf8'), 'old');
    // Restored once, then it comes from the managed copy even if the trash is gone.
    fs.rmSync(userSkillDir('awwwards', b.opts), { recursive: true });
    fs.rmSync(trash, { recursive: true });
    assert.equal(ensureRequiredSkills(b.opts)[0]?.from, 'managed');
  });

  it('restores from the synced bucket when the trash has nothing', () => {
    const b = box();
    put(path.join(b.home, '.claude/plugins/synced/bucket1/awwwards/skills/awwwards/SKILL.md'), 'synced');
    assert.equal(ensureRequiredSkills(b.opts)[0]?.from, 'synced');
  });

  it('never overwrites a folder that exists', () => {
    const b = box();
    put(path.join(userSkillDir('awwwards', b.opts), 'notes.txt'), 'not a skill');
    put(path.join(managedSkillDir('awwwards', b.opts), 'SKILL.md'), 'managed');
    assert.equal(ensureRequiredSkills(b.opts)[0]?.state, 'missing');
    assert.equal(fs.readFileSync(path.join(userSkillDir('awwwards', b.opts), 'notes.txt'), 'utf8'), 'not a skill');
    assert.equal(fs.existsSync(path.join(userSkillDir('awwwards', b.opts), 'SKILL.md')), false);
  });

  it('a cloud box gets it as a hashed tarball, and nothing when it is missing', () => {
    const b = box();
    assert.deepEqual(requiredBoxSkills(b.opts), []);
    put(path.join(userSkillDir('awwwards', b.opts), 'SKILL.md'), 'mine');
    const [spec] = requiredBoxSkills(b.opts);
    assert.ok(spec && 'hash' in spec);
    assert.equal(spec.name, 'awwwards');
    assert.equal(spec.hash, computedHash(userSkillDir('awwwards', b.opts)));
    assert.ok(fs.existsSync(spec.tarPath));
  });
});
