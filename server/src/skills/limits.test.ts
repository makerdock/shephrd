import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { FetchError, fetchSkill } from './fetch.ts';
import { stageFolder } from './copy.ts';
import { makeFixture, SKILL_MD, type Fixture } from './fixture.test-util.ts';
import { DEFAULT_LIMITS, overLimit, skillLimits } from './limits.ts';
import { REVIEW_FILES, summarizeFiles } from './review-summary.ts';
import { SkillError, SkillsService } from './service.ts';
import { scanSkill, FLAGS_PER_KIND } from './flags.ts';

const MB = 1024 * 1024;

describe('skill limits', () => {
  it('defaults are generous, env overrides them, junk is ignored and everything is clamped', () => {
    assert.deepEqual(skillLimits({}), DEFAULT_LIMITS);
    assert.deepEqual([DEFAULT_LIMITS.bytes, DEFAULT_LIMITS.files], [64 * MB, 5000]);
    assert.deepEqual(skillLimits({ SHEPHRD_SKILL_MAX_BYTES: '1000', SHEPHRD_SKILL_MAX_FILES: '7', SHEPHRD_SKILL_MAX_FILE_BYTES: '500' }), { bytes: 1000, files: 7, fileBytes: 500 });
    for (const bad of ['', '0', '-5', 'abc', '1.5', '1e9', ' ']) assert.deepEqual(skillLimits({ SHEPHRD_SKILL_MAX_FILES: bad }), DEFAULT_LIMITS, `ignores ${JSON.stringify(bad)}`);
    const huge = skillLimits({ SHEPHRD_SKILL_MAX_BYTES: '9'.repeat(15), SHEPHRD_SKILL_MAX_FILES: '9'.repeat(10) });
    assert.ok(huge.bytes <= 1024 * MB && huge.files <= 50_000, 'a typo cannot turn the check off');
  });

  it('says which limit, with the knob that changes it', () => {
    const l = { bytes: 10 * MB, files: 5, fileBytes: 2 * MB };
    assert.equal(overLimit(l, 5, 10 * MB), null);
    assert.match(overLimit(l, 6, 1)!, /6 files.*SHEPHRD_SKILL_MAX_FILES/);
    assert.match(overLimit(l, 1, 1, { path: 'a/b.json', size: 3 * MB })!, /a\/b\.json is 3 MB.*SHEPHRD_SKILL_MAX_FILE_BYTES/);
    assert.match(overLimit(l, 1, 11 * MB)!, /11 MB.*SHEPHRD_SKILL_MAX_BYTES/);
  });
});

describe('importing big skills', () => {
  let fx: Fixture;
  before(() => (fx = makeFixture()));
  after(() => fx.cleanup());

  it('takes what the old caps refused: 300 files and a 3 MB file, hashed and pinned as before', async () => {
    const files: Record<string, string> = { 'big/SKILL.md': SKILL_MD('big'), 'big/data/font-index.json': '{"x":"' + 'a'.repeat(3 * MB) + '"}' };
    for (let i = 0; i < 300; i++) files[`big/refs/r${i}.md`] = `ref ${i}`;
    const sha = fx.commit('acme/big', files);
    const f = await fetchSkill({ repo: 'acme/big', path: 'big' }, { base: fx.base });
    assert.equal(f.ref, sha);
    assert.equal(fs.readdirSync(path.join(f.dir, 'refs')).length, 300);
    assert.match(f.hash, /^[0-9a-f]{64}$/);
    fs.rmSync(f.dir, { recursive: true });
  });

  it('refuses over the file count, the total and the per-file cap, before anything is extracted', async () => {
    const files: Record<string, string> = { 'cap/SKILL.md': SKILL_MD('cap'), 'cap/one.bin': 'x'.repeat(2000) };
    for (let i = 0; i < 9; i++) files[`cap/f${i}.md`] = 'x';
    fx.commit('acme/cap', files);
    const go = (limits: { bytes: number; files: number; fileBytes: number }) => fetchSkill({ repo: 'acme/cap', path: 'cap' }, { base: fx.base, limits });
    await assert.rejects(go({ bytes: MB, files: 10, fileBytes: MB }), (e) => e instanceof FetchError && /11 files/.test(e.message));
    await assert.rejects(go({ bytes: 1000, files: 50, fileBytes: MB }), (e) => e instanceof FetchError && /limit is/.test(e.message) && /SHEPHRD_SKILL_MAX_BYTES/.test(e.message));
    await assert.rejects(go({ bytes: MB, files: 50, fileBytes: 1000 }), (e) => e instanceof FetchError && /one\.bin/.test(e.message));
    const ok = await go({ bytes: MB, files: 50, fileBytes: 4000 });
    fs.rmSync(ok.dir, { recursive: true });
  });

  it('the service takes the limits too, and a symlink is still refused however big the limits are', async () => {
    fx.commit('acme/link', { 'l/SKILL.md': SKILL_MD('l'), 'l/x': { link: '/etc/passwd' } });
    const roomy = new SkillsService({ paths: fx.paths, fetch: { base: fx.base, limits: { bytes: 1024 * MB, files: 50_000, fileBytes: 256 * MB } } });
    await assert.rejects(roomy.import({ source: { repo: 'acme/link', path: 'l' } }, 'user'), (e) => e instanceof SkillError && e.status === 400 && /symlink/.test(e.message));
    fx.commit('acme/tight', { 't/SKILL.md': SKILL_MD('t'), 't/a.md': 'x'.repeat(100) });
    const tight = new SkillsService({ paths: fx.paths, fetch: { base: fx.base, limits: { bytes: 50, files: 10, fileBytes: 50 } } });
    await assert.rejects(tight.import({ source: { repo: 'acme/tight', path: 't' } }, 'user'), (e) => e instanceof SkillError && e.status === 400 && /limit/.test(e.message));
  });

  it('a big skill is still reviewable: SKILL.md, a short file list, the true counts, and enable still needs the hash', async () => {
    const files: Record<string, string> = { 'rv/SKILL.md': SKILL_MD('rv'), 'rv/run.sh': '#!/bin/sh\n', 'rv/hooks.md': 'x\n```!\nls\n```\n' };
    for (let i = 0; i < 400; i++) files[`rv/assets/a${i}.json`] = `{"i":${i}}`;
    fx.commit('acme/rv', files);
    const svc = new SkillsService({ paths: fx.paths, fetch: { base: fx.base } });
    const skill = await svc.import({ source: { repo: 'acme/rv', path: 'rv' } }, 'user');
    assert.equal(skill.state, 'pending-review');
    const review = await svc.review(skill.id);
    assert.ok(review.skillMd?.includes('Do the thing'));
    assert.equal(review.summary?.fileCount, 403);
    assert.equal(review.files.length, REVIEW_FILES);
    assert.equal(review.summary?.filesShown, REVIEW_FILES);
    const shown = review.files.map((f) => f.path);
    assert.ok(shown.includes('SKILL.md') && shown.includes('run.sh') && shown.includes('hooks.md'), 'flagged files are listed before the plain ones');
    assert.ok(review.summary!.flagCounts['non-markdown']! >= 401);
    assert.ok(review.flags.filter((f) => f.kind === 'non-markdown').length <= FLAGS_PER_KIND);
    assert.ok(review.flags.some((f) => f.kind === 'inline-command'), 'a critical flag is never cut');
    await assert.rejects(svc.enable(skill.id, 'f'.repeat(64), undefined, 'user'), (e) => e instanceof SkillError && e.status === 409);
    const enabled = await svc.enable(skill.id, skill.hash, undefined, 'user');
    assert.equal(enabled.state, 'enabled');
  });

  it('a small skill is listed whole', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-sum-'));
    fs.writeFileSync(path.join(dir, 'SKILL.md'), SKILL_MD('s'));
    const s = summarizeFiles(scanSkill(dir));
    assert.deepEqual([s.files.length, s.summary?.fileCount], [1, 1]);
    fs.rmSync(dir, { recursive: true });
  });

  it('copying a project skill uses the same limits', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-stage-'));
    fs.writeFileSync(path.join(dir, 'SKILL.md'), SKILL_MD('s'));
    fs.writeFileSync(path.join(dir, 'a.md'), 'x'.repeat(100));
    assert.throws(() => stageFolder(dir, { bytes: MB, files: 1, fileBytes: MB }), /files/);
    assert.throws(() => stageFolder(dir, { bytes: MB, files: 10, fileBytes: 90 }), /a\.md/);
    const ok = stageFolder(dir, { bytes: MB, files: 10, fileBytes: MB });
    assert.deepEqual(ok.files, ['SKILL.md', 'a.md']);
    fs.rmSync(path.dirname(ok.dir), { recursive: true });
    fs.rmSync(dir, { recursive: true });
  });
});
