import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { link, planLink, skillLinkPaths, unlink } from './skills-link.ts';

/**
 * The skills link, in a temp HOME and dataDir: never the real `~/.claude/skills` or `~/.agents/skills`. Covers that it
 * links what is missing, skips every kind of name already there, is a no-op the second time, records its links 0600,
 * and that unlinking removes only its own links, leaving one the user replaced.
 */
let home: string;
let dataDir: string;

function skill(name: string): void {
  const dir = path.join(home, '.claude', 'skills', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\n---\n`);
}

const agents = (name = '') => path.join(home, '.agents', 'skills', name);
const source = (name: string) => path.join(home, '.claude', 'skills', name);

beforeEach(() => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-skills-link-')));
  home = path.join(tmp, 'home');
  dataDir = path.join(tmp, 'data');
  fs.mkdirSync(home);
});

describe('skills link', () => {
  it('plans and links every Claude skill into a missing ~/.agents/skills', () => {
    skill('alpha');
    skill('beta');
    fs.writeFileSync(path.join(home, '.claude', 'skills', 'README.md'), 'not a skill');
    fs.mkdirSync(path.join(home, '.claude', 'skills', '.hidden'));

    const plan = planLink(home, dataDir);
    assert.deepEqual(plan.toLink.map((e) => e.name), ['alpha', 'beta']);
    assert.deepEqual(plan.toLink[0], { name: 'alpha', target: agents('alpha'), source: source('alpha') });
    assert.equal(plan.linked, false);
    assert.equal(fs.existsSync(agents()), false, 'planning writes nothing');
    assert.equal(fs.existsSync(skillLinkPaths(home, dataDir).manifest), false);

    const after = link(home, dataDir);
    assert.equal(after.linked, true);
    assert.deepEqual(after.toLink, []);
    assert.deepEqual(after.made.map((e) => e.name), ['alpha', 'beta']);
    for (const name of ['alpha', 'beta']) {
      assert.ok(fs.lstatSync(agents(name)).isSymbolicLink());
      assert.equal(fs.readlinkSync(agents(name)), source(name));
      assert.ok(fs.existsSync(path.join(agents(name), 'SKILL.md')), 'the link resolves');
    }
    const manifest = skillLinkPaths(home, dataDir).manifest;
    assert.equal(fs.statSync(manifest).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(fs.readFileSync(manifest, 'utf8')).links.map((e: { name: string }) => e.name), ['alpha', 'beta']);
  });

  it('skips a folder, a file, a foreign link and a broken link already in ~/.agents/skills', () => {
    for (const name of ['dir', 'file', 'foreign', 'broken', 'fresh']) skill(name);
    fs.mkdirSync(agents('dir'), { recursive: true });
    fs.writeFileSync(path.join(agents('dir'), 'SKILL.md'), 'mine');
    fs.writeFileSync(agents('file'), 'a file');
    fs.symlinkSync(path.join(home, 'elsewhere'), agents('foreign'));
    fs.symlinkSync(path.join(home, 'gone'), agents('broken'));

    const plan = planLink(home, dataDir);
    assert.deepEqual(plan.skipped, ['broken', 'dir', 'file', 'foreign']);
    assert.deepEqual(plan.toLink.map((e) => e.name), ['fresh']);

    const after = link(home, dataDir);
    assert.deepEqual(after.made.map((e) => e.name), ['fresh']);
    assert.deepEqual(after.skipped, ['broken', 'dir', 'file', 'foreign']);
    assert.equal(fs.readFileSync(path.join(agents('dir'), 'SKILL.md'), 'utf8'), 'mine', 'a folder is untouched');
    assert.equal(fs.readFileSync(agents('file'), 'utf8'), 'a file', 'a file is untouched');
    assert.equal(fs.readlinkSync(agents('foreign')), path.join(home, 'elsewhere'), 'a link is untouched');
    assert.equal(fs.readlinkSync(agents('broken')), path.join(home, 'gone'), 'a broken link is untouched');
  });

  it('makes nothing new the second time', () => {
    skill('alpha');
    const first = link(home, dataDir);
    const manifest = skillLinkPaths(home, dataDir).manifest;
    const before = fs.readFileSync(manifest, 'utf8');
    const mtime = fs.statSync(manifest).mtimeMs;

    const second = link(home, dataDir);
    assert.deepEqual(second, first);
    assert.deepEqual(second.toLink, []);
    assert.equal(fs.readFileSync(manifest, 'utf8'), before);
    assert.equal(fs.statSync(manifest).mtimeMs, mtime, 'the manifest is not rewritten');
    assert.deepEqual(fs.readdirSync(agents()), ['alpha']);
  });

  it('adds a skill added later without forgetting the first links', () => {
    skill('alpha');
    link(home, dataDir);
    skill('beta');
    assert.deepEqual(planLink(home, dataDir).toLink.map((e) => e.name), ['beta']);
    assert.deepEqual(link(home, dataDir).made.map((e) => e.name), ['alpha', 'beta']);
  });

  it('unlinks only its own links and leaves one the user replaced', () => {
    for (const name of ['alpha', 'beta', 'gamma']) skill(name);
    fs.mkdirSync(agents(), { recursive: true });
    fs.mkdirSync(agents('theirs'));
    link(home, dataDir);

    // The user swaps two of Shephrd's links for their own: a folder, and a link pointing elsewhere.
    fs.unlinkSync(agents('beta'));
    fs.mkdirSync(agents('beta'));
    fs.writeFileSync(path.join(agents('beta'), 'SKILL.md'), 'replaced');
    fs.unlinkSync(agents('gamma'));
    fs.symlinkSync(path.join(home, 'their-gamma'), agents('gamma'));

    const status = planLink(home, dataDir);
    assert.deepEqual(status.made.map((e) => e.name), ['alpha'], 'only links still pointing at the source count');

    const after = unlink(home, dataDir);
    assert.equal(after.linked, false);
    assert.deepEqual(after.made, []);
    assert.equal(fs.existsSync(agents('alpha')), false, 'its own link is removed');
    assert.equal(fs.existsSync(source('alpha')), true, 'the Claude skill itself stays');
    assert.equal(fs.readFileSync(path.join(agents('beta'), 'SKILL.md'), 'utf8'), 'replaced');
    assert.equal(fs.readlinkSync(agents('gamma')), path.join(home, 'their-gamma'));
    assert.ok(fs.statSync(agents('theirs')).isDirectory(), 'something that was there before stays');
    assert.equal(fs.existsSync(skillLinkPaths(home, dataDir).manifest), false, 'the manifest is cleared');

    // A second unlink has nothing to do.
    assert.deepEqual(unlink(home, dataDir), after);
  });

  it('copes with no ~/.claude/skills at all', () => {
    assert.deepEqual(planLink(home, dataDir), { linked: false, toLink: [], skipped: [], made: [] });
    assert.deepEqual(link(home, dataDir), { linked: false, toLink: [], skipped: [], made: [] });
    assert.equal(fs.existsSync(agents()), false);
  });
});
