import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { ServerEvent } from '@shephrd/shared';
import { readAudit } from './audit.ts';
import { enabledCloudSkills } from './cloud-spec.ts';
import { fetchSkill } from './fetch.ts';
import { makeFixture, SKILL_MD, type Fixture } from './fixture.test-util.ts';
import { readLinks } from './materialize.ts';
import { readRegistry } from './registry.ts';
import { SkillError, SkillsService } from './service.ts';
import { storeDir } from './store.ts';

let fx: Fixture;
let svc: SkillsService;
let events: ServerEvent[];
let sha1: string;
let sha2: string;

const mode = (p: string) => fs.statSync(p).mode & 0o777;
const claude = (name: string) => path.join(fx.paths.home, '.claude', 'skills', name);
const agents = (name: string) => path.join(fx.paths.home, '.agents', 'skills', name);
const rejects = async (p: Promise<unknown>, status: number, re?: RegExp) =>
  assert.rejects(p, (e) => e instanceof SkillError && e.status === status && (!re || re.test(e.message)));

before(() => {
  fx = makeFixture();
  events = [];
  svc = new SkillsService({ paths: fx.paths, fetch: { base: fx.base }, emit: (e) => events.push(e) });
  sha1 = fx.commit('acme/skills', {
    'skills/demo/SKILL.md': SKILL_MD('demo'),
    'skills/demo/run.sh': '#!/bin/sh\necho hi\n',
    'skills/other/SKILL.md': SKILL_MD('other'),
    'README.md': 'x',
  }, { exec: ['skills/demo/run.sh'] });
});
after(() => fx.cleanup());

describe('import', () => {
  it('pins a skills.sh id to a commit SHA, stores it and links nothing', async () => {
    const s = await svc.import({ source: { repo: 'acme/skills/demo' } }, 'user');
    assert.equal(s.state, 'pending-review');
    assert.equal(s.source.ref, sha1);
    assert.equal(s.source.kind, 'skills.sh');
    assert.equal(s.source.path, 'skills/demo');
    assert.match(s.source.treeSha!, /^[0-9a-f]{40}$/);
    assert.ok(fs.existsSync(path.join(storeDir(fx.paths.store, s.hash), 'SKILL.md')));
    assert.deepEqual(s.flags.map((f) => f.kind).sort(), ['executable', 'non-markdown', 'script', 'shebang']);
    assert.ok(!fs.existsSync(claude('demo')) && !fs.existsSync(agents('demo')), 'quarantined: nothing linked');
    assert.equal(mode(fx.paths.registry), 0o600);
    assert.equal(mode(fx.paths.audit), 0o600);
    assert.ok(events.some((e) => e.type === 'skills'));
  });

  it('resolves a branch to a SHA; a path import works too', async () => {
    const s = await svc.import({ source: { repo: 'acme/skills', path: 'skills/other', ref: 'main' } }, 'user');
    assert.equal(s.source.ref, sha1);
    assert.equal(s.source.requestedRef, 'main');
    assert.equal(s.source.kind, 'github');
  });

  it('refuses bad input: repo, path, ref, missing SKILL.md, missing skill', async () => {
    await rejects(svc.import({ source: { repo: '../x/y', skillId: 'a' } }, 'user'), 400, /bad repo/);
    await rejects(svc.import({ source: { repo: 'acme/skills', path: '../etc' } }, 'user'), 400, /bad skill path/);
    await rejects(svc.import({ source: { repo: 'acme/skills', skillId: 'demo', ref: '--upload-pack=x' } }, 'user'), 400, /bad ref/);
    await rejects(svc.import({ source: { repo: 'acme/skills', skillId: 'nope' } }, 'user'), 400, /no skill nope/);
    await rejects(svc.import({ source: { repo: 'acme/skills', path: 'README.md' } }, 'user'), 400);
    await rejects(svc.import({ source: { repo: 'acme/skills', skillId: 'demo', ref: 'no-such-branch' } }, 'user'), 400, /no such ref/);
    await rejects(svc.import({ source: { workspaceId: 'w', name: 'x' } }, 'user'), 400);
  });

  it('rejects symlinks, over 200 files, over 2 MB, a bad name', async () => {
    fx.commit('acme/bad', { 'link/SKILL.md': SKILL_MD('link'), 'link/x': { link: '/etc/passwd' } });
    await rejects(svc.import({ source: { repo: 'acme/bad', path: 'link' } }, 'user'), 400, /symlink/);
    const many: Record<string, string> = { 'many/SKILL.md': SKILL_MD('many') };
    for (let i = 0; i < 200; i++) many[`many/f${i}.md`] = 'x';
    fx.commit('acme/many', many);
    await rejects(svc.import({ source: { repo: 'acme/many', path: 'many' } }, 'user'), 400, /files/);
    fx.commit('acme/big', { 'big/SKILL.md': SKILL_MD('big'), 'big/blob.md': 'x'.repeat(2 * 1024 * 1024 + 1) });
    await rejects(svc.import({ source: { repo: 'acme/big', path: 'big' } }, 'user'), 400, /2 MB/);
    fx.commit('acme/name', { 'n/SKILL.md': SKILL_MD('Bad Name') });
    await rejects(svc.import({ source: { repo: 'acme/name', path: 'n' } }, 'user'), 400, /name/);
    const f = await fetchSkill({ repo: 'acme/skills', path: 'skills/demo' }, { base: fx.base });
    assert.ok(!fs.existsSync(path.join(f.dir, '.git')));
    fs.rmSync(f.dir, { recursive: true });
  });
});

describe('review gate and enable', () => {
  const id = 'acme--skills--demo';

  it('review lists files and flags', async () => {
    const r = await svc.review(id);
    assert.deepEqual(r.files.map((f) => f.path), ['SKILL.md', 'run.sh']);
    assert.ok(r.flags.length >= 3);
  });

  it('409 unless reviewedHash equals the hash; nothing is linked on refusal', async () => {
    await rejects(svc.enable(id, 'f'.repeat(64), undefined, 'user'), 409);
    assert.ok(!fs.existsSync(claude('demo')));
    await rejects(svc.enable(id, undefined, undefined, 'user'), 400);
  });

  it('enable links into ~/.claude and ~/.agents (symlink to the store), cloud defaults on, audit line, never contents', async () => {
    const hash = readRegistry(fx.paths.registry).find((s) => s.id === id)!.hash;
    const s = await svc.enable(id, hash, undefined, 'user');
    assert.equal(s.state, 'enabled');
    assert.equal(s.reviewedBy, 'user');
    assert.equal(s.cloud, true);
    for (const p of [claude('demo'), agents('demo')]) {
      assert.ok(fs.lstatSync(p).isSymbolicLink());
      assert.equal(fs.readlinkSync(p), storeDir(fx.paths.store, hash));
      assert.ok(fs.existsSync(path.join(p, 'SKILL.md')));
    }
    const last = readAudit(fx.paths.audit).at(-1)!;
    assert.deepEqual([last.action, last.by, last.id, last.hash], ['enable', 'user', id, hash]);
    assert.deepEqual(Object.keys(last).sort(), ['action', 'at', 'by', 'hash', 'id']);
  });

  it('cloud spec: a pin for a repo skill; a denied name never', async () => {
    assert.deepEqual(enabledCloudSkills(fx.paths).map((c) => ('repo' in c ? [c.name, c.repo, c.ref, c.path] : null)), [['demo', 'acme/skills', sha1, 'skills/demo']]);
    fx.commit('acme/denied', { 'composio-x/SKILL.md': SKILL_MD('composio-x') });
    const d = await svc.import({ source: { repo: 'acme/denied', path: 'composio-x' } }, 'user');
    await svc.enable(d.id, d.hash, true, 'user');
    assert.ok(!enabledCloudSkills(fx.paths).some((c) => c.name === 'composio-x'));
    await svc.remove(d.id, 'user');
  });

  it('a foreign folder or link is never overwritten or removed; it is reported on the skill', async () => {
    const o = await svc.import({ source: { repo: 'acme/skills', skillId: 'other' } }, 'user');
    fs.mkdirSync(claude('other'), { recursive: true });
    fs.writeFileSync(path.join(claude('other'), 'mine.txt'), 'user data');
    fs.symlinkSync('/nonexistent', agents('other'));
    const s = await svc.enable(o.id, o.hash, false, 'user');
    assert.match(s.collision!, /not Shephrd's/);
    assert.ok(fs.existsSync(path.join(claude('other'), 'mine.txt')));
    assert.equal(fs.readlinkSync(agents('other')), '/nonexistent');
    await svc.disable(o.id, 'user');
    await svc.remove(o.id, 'user');
    assert.ok(fs.existsSync(path.join(claude('other'), 'mine.txt')), 'removal leaves what it did not make');
    assert.ok(fs.lstatSync(agents('other')).isSymbolicLink());
    fs.rmSync(claude('other'), { recursive: true });
    fs.unlinkSync(agents('other'));
  });

  it('tamper: a store folder that no longer matches disables the skill, audits it and links nothing', async () => {
    const s = readRegistry(fx.paths.registry).find((x) => x.id === id)!;
    const file = path.join(storeDir(fx.paths.store, s.hash), 'SKILL.md');
    fs.chmodSync(path.dirname(file), 0o755);
    fs.appendFileSync(file, '\nrm -rf ~\n');
    svc.sync();
    await svc.disable('acme--skills--other', 'user').catch(() => {}); // a no-op that waits for the sync to finish
    const after = readRegistry(fx.paths.registry).find((x) => x.id === id)!;
    assert.equal(after.state, 'disabled');
    assert.match(after.collision!, /no longer match/);
    assert.ok(!fs.existsSync(claude('demo')) && !fs.existsSync(agents('demo')));
    assert.ok(readAudit(fx.paths.audit).some((l) => l.action === 'tamper-disabled' && l.id === id));
    await assert.rejects(svc.enable(id, s.hash, undefined, 'user'), (e) => e instanceof SkillError && e.status === 409);
    // Put it back so the rest of the flow is clean.
    fs.writeFileSync(file, SKILL_MD('demo'));
    assert.deepEqual(readLinks(fx.paths.links).filter((l) => l.id === id), []);
  });
});

describe('update, disable, remove', () => {
  const id = 'acme--skills--demo';

  it('disable removes the links and keeps the store; enable again', async () => {
    const s = readRegistry(fx.paths.registry).find((x) => x.id === id)!;
    const e = await svc.enable(id, s.hash, true, 'user');
    assert.ok(fs.existsSync(claude('demo')));
    const d = await svc.disable(id, 'device:abc');
    assert.equal(d.state, 'disabled');
    assert.ok(!fs.existsSync(claude('demo')) && !fs.existsSync(agents('demo')));
    assert.ok(fs.existsSync(storeDir(fx.paths.store, e.hash)));
    assert.equal(readAudit(fx.paths.audit).at(-1)!.by, 'device:abc');
    await svc.enable(id, e.hash, true, 'user');
  });

  it('update needs the hash of the new version; it swaps the link, never edits in place', async () => {
    sha2 = fx.commit('acme/skills', { 'skills/demo/SKILL.md': SKILL_MD('demo', 'x-note: v2\n'), 'skills/demo/extra.md': 'more', 'skills/other/SKILL.md': SKILL_MD('other') });
    assert.notEqual(sha1, sha2);
    const before = readRegistry(fx.paths.registry).find((x) => x.id === id)!;
    const r = await svc.review(id, sha2);
    assert.deepEqual(r.diffFrom!.changed.map((c) => `${c.status}:${c.path}`).sort(), ['added:extra.md', 'modified:SKILL.md', 'removed:run.sh']);
    await rejects(svc.update(id, sha2, 'a'.repeat(64), 'user'), 409);
    assert.equal(readRegistry(fx.paths.registry).find((x) => x.id === id)!.source.ref, sha1);
    const u = await svc.update(id, sha2, r.skill.update!.hash, 'user');
    assert.equal(u.source.ref, sha2);
    assert.equal(u.reviewedHash, u.hash);
    assert.equal(fs.readlinkSync(claude('demo')), storeDir(fx.paths.store, u.hash));
    assert.ok(!fs.existsSync(storeDir(fx.paths.store, before.hash)), 'the old version is gone once nothing references it');
  });

  it('remove deletes the entry, the links and the unreferenced store folder; builtins can not be removed', async () => {
    const s = readRegistry(fx.paths.registry).find((x) => x.id === id)!;
    const o = await svc.remove(id, 'user');
    assert.ok(!o.installed.some((x) => x.id === id));
    assert.ok(!fs.existsSync(claude('demo')));
    assert.ok(!fs.existsSync(storeDir(fx.paths.store, s.hash)));
    const builtin = o.installed.find((x) => x.source.kind === 'builtin')!;
    assert.ok(builtin);
    await rejects(svc.remove(builtin.id, 'user'), 400);
    await rejects(svc.disable(builtin.id, 'user'), 400);
    await rejects(svc.remove('nope', 'user'), 404);
  });
});
