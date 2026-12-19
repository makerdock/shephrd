import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { requiredSkillPresent } from './required.ts';

const REPO = path.resolve(import.meta.dirname, '../../..');
const SKILL = path.join(REPO, 'plugins/claude-code/skills/awwwards/SKILL.md');
const home = () => fs.mkdtempSync(path.join(os.tmpdir(), 'req-skills-'));

describe('the awwwards skill is committed in the repo', () => {
  it('has the user\'s exact text: name "awwwards", the Source line last, pinned hash', () => {
    const text = fs.readFileSync(SKILL, 'utf8');
    assert.match(text, /^---\nname: "awwwards"\ndescription: "Apply Awwwards-winning design principles/);
    assert.ok(text.endsWith('that are not included here.\n'));
    assert.ok(text.split('\n').at(-2)!.startsWith('Source: github.com/tponscr-debug/claude-skill-awwwards (MIT).'));
    assert.equal(createHash('sha256').update(text).digest('hex'), 'e53aec26a5990c2b56be0a159080c72bca3a44c28eed737815dfe421148f1b02');
  });

  it('the checkout\'s .claude/skills/awwwards is a symlink to the same file', () => {
    const link = path.join(REPO, '.claude/skills/awwwards');
    assert.ok(fs.lstatSync(link).isSymbolicLink());
    assert.equal(fs.realpathSync(path.join(link, 'SKILL.md')), SKILL);
  });
});

describe('requiredSkillPresent', () => {
  it('links the repo copy into a home that has none, so /awwwards resolves with no install', () => {
    const h = home();
    assert.equal(requiredSkillPresent('awwwards', { home: h, repoRoot: REPO }), true);
    assert.equal(fs.realpathSync(path.join(h, '.claude/skills/awwwards/SKILL.md')), SKILL);
  });

  it('is false (the landing step fails loudly) when the repo has no copy and none is installed', () => {
    const empty = home();
    assert.equal(requiredSkillPresent('awwwards', { home: home(), repoRoot: empty }), false);
  });

  it('keeps a different local copy; replaces one identical to the repo\'s', () => {
    const h = home();
    const dir = path.join(h, '.claude/skills/awwwards');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), 'mine');
    assert.equal(requiredSkillPresent('awwwards', { home: h, repoRoot: REPO }), true);
    assert.equal(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'), 'mine');
    assert.ok(!fs.lstatSync(dir).isSymbolicLink());
    const h2 = home();
    const dir2 = path.join(h2, '.claude/skills/awwwards');
    fs.mkdirSync(dir2, { recursive: true });
    fs.copyFileSync(SKILL, path.join(dir2, 'SKILL.md'));
    assert.equal(requiredSkillPresent('awwwards', { home: h2, repoRoot: REPO }), true);
    assert.ok(fs.lstatSync(dir2).isSymbolicLink());
  });
});
