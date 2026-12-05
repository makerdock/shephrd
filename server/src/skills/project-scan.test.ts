import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { computedHash } from './hash.ts';
import { descriptionOf, scanProjectSkills } from './project-scan.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-skillscan-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const write = (root: string, rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};
const skill = (name: string, desc: string) => `---\nname: ${name}\ndescription: ${desc}\n---\nBody\n`;

describe('scanProjectSkills', () => {
  const root = path.join(tmp, 'repo');
  const outside = path.join(tmp, 'outside');
  let result: Awaited<ReturnType<typeof scanProjectSkills>>;
  const get = (n: string) => result.skills.find((s) => s.name === n)!;

  before(async () => {
    fs.mkdirSync(root);
    execFileSync('git', ['init', '-q'], { cwd: root });
    write(root, '.gitignore', '.devin/skills/hidden\n');
    write(root, '.claude/skills/tracked/SKILL.md', skill('tracked', 'A tracked one'));
    write(root, '.agents/skills/tracked/SKILL.md', skill('tracked', 'A tracked one'));
    write(root, '.claude/skills/tracked/run.sh', '#!/bin/sh\necho hi\n');
    fs.chmodSync(path.join(root, '.claude/skills/tracked/run.sh'), 0o755);
    execFileSync('git', ['add', '.claude', '.agents'], { cwd: root });
    write(root, '.agents/skills/loose/SKILL.md', skill('loose', 'Not committed'));
    write(root, '.devin/skills/hidden/SKILL.md', skill('hidden', 'Ignored'));
    write(root, '.cognition/skills/broken/SKILL.md', '---\nthis: [is: not\nclosed');
    write(root, '.claude/skills/nofm/SKILL.md', 'Just text, no frontmatter');
    write(root, '.claude/skills/not-a-skill/README.md', 'no SKILL.md');
    write(root, '.claude/skills/inner-target/SKILL.md', skill('inner', 'Inside the repo'));
    fs.symlinkSync(path.join(root, '.claude/skills/inner-target'), path.join(root, '.claude/skills/inner-link'));
    write(outside, 'evil/SKILL.md', skill('evil', 'SECRET OUTSIDE'));
    fs.symlinkSync(path.join(outside, 'evil'), path.join(root, '.claude/skills/evil'));
    write(root, '.opencode/skills/oc/SKILL.md', skill('oc', 'For OpenCode'));
    write(root, 'skills-lock.json', JSON.stringify({ version: 2, skills: { tracked: { source: 'acme/skills', commit: 'a'.repeat(40), skillPath: 'skills/tracked' }, loose: { source: 'not a repo' } } }));
    result = await scanProjectSkills(root);
  });

  it('merges the folders by name with the harnesses that read each', () => {
    const t = get('tracked');
    assert.deepEqual(t.dirs.map((d) => d.dir), ['.claude/skills', '.agents/skills']);
    assert.deepEqual(t.dirs[0]!.harnesses, ['claude']);
    assert.deepEqual(t.dirs[1]!.harnesses, ['codex', 'devin']);
    assert.equal(t.description, 'A tracked one');
    assert.equal(result.skills.filter((s) => s.name === 'tracked').length, 1);
  });

  it('scans .opencode/skills', () => {
    assert.equal(get('oc').dirs[0]!.dir, '.opencode/skills');
    assert.equal(get('oc').description, 'For OpenCode');
  });

  it('reports git state: tracked, untracked, ignored', () => {
    assert.equal(get('tracked').dirs[0]!.gitState, 'tracked');
    assert.equal(get('loose').dirs[0]!.gitState, 'untracked');
    assert.equal(get('hidden').dirs[0]!.gitState, 'ignored');
  });

  it('tolerates malformed or missing frontmatter and skips folders without SKILL.md', () => {
    assert.equal(get('broken').description, '');
    assert.equal(get('nofm').description, '');
    assert.equal(descriptionOf('---\ndescription: >\n  folded\n  text\n---\n'), 'folded text');
    assert.ok(!result.skills.some((s) => s.name === 'not-a-skill'));
  });

  it('hashes with computedHash and flags scripts', () => {
    const t = get('tracked');
    assert.equal(t.hash, computedHash(path.join(root, '.claude/skills/tracked')));
    assert.match(t.hash, /^[0-9a-f]{64}$/);
    const kinds = t.flags.map((f) => f.kind);
    for (const k of ['non-markdown', 'executable', 'script', 'shebang']) assert.ok(kinds.includes(k as never), k);
  });

  it('reads provenance from skills-lock.json and ignores bad entries', () => {
    assert.deepEqual(get('tracked').provenance, { kind: 'github', repo: 'acme/skills', skillId: 'tracked', path: 'skills/tracked', ref: 'a'.repeat(40) });
    assert.equal(get('loose').provenance?.repo, undefined);
    assert.equal(get('nofm').provenance, undefined);
  });

  it('lists symlinks, flagged, and never follows one out of the repo', () => {
    assert.ok(get('inner-link').flags.some((f) => f.note.startsWith('A symlinked folder inside')));
    assert.ok(get('inner-link').hash);
    assert.ok(get('inner-link').flags.some((f) => f.kind === 'symlink'));
    const evil = get('evil');
    assert.equal(evil.hash, '');
    assert.equal(evil.description, '');
    assert.ok(evil.flags.some((f) => /outside the repo/.test(f.note)));
    assert.ok(!JSON.stringify(result).includes('SECRET OUTSIDE'));
    assert.ok(!JSON.stringify(result).includes(tmp), 'no absolute path leaves the scan');
  });

  it('says so when a skills folder is a symlink out of the repo', async () => {
    const r2 = path.join(tmp, 'repo2');
    write(r2, 'x', '');
    fs.mkdirSync(path.join(r2, '.claude'));
    fs.symlinkSync(outside, path.join(r2, '.claude/skills'));
    const out = await scanProjectSkills(r2);
    assert.deepEqual(out.skills, []);
    assert.match(out.notes[0]!, /points outside the repo/);
  });

  it('works outside a git repo and for a missing folder', async () => {
    const r3 = path.join(tmp, 'plain');
    write(r3, '.claude/skills/a/SKILL.md', skill('a', 'x'));
    assert.equal((await scanProjectSkills(r3)).skills[0]!.dirs[0]!.gitState, 'untracked');
    const gone = await scanProjectSkills(path.join(tmp, 'nope'));
    assert.deepEqual(gone.skills, []);
    assert.equal(gone.notes.length, 1);
  });
});
