import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import type { ComposerSkills, Workspace } from '@shephrd/shared';
import { config } from '../config.ts';
import type { Fleet } from '../fleet.ts';
import { saveVersion } from '../taught-skills/store.ts';
import { skillGet, skillList } from '../taught-skills/tools.ts';
import { buildAgentContext } from '../workspace-agent/turn-context.ts';
import { clearInventoryCache } from './inventory.ts';
import { setPolicy } from './policy.ts';
import { capabilitiesRouter } from './routes.ts';
import { catalogSkills, composerSkills, loadCatalogSkill, parseSlash, resolveSlash } from './skill-catalog.ts';

/**
 * The one skill list behind the composer's `/` autocomplete and the eve orchestrator: folder skills (project, user,
 * plugin) from the inventory, minus the Workspace's denied ones, plus taught skills. A `/name` message to eve loads the
 * body into the turn's context. Fixtures are fake; HOME is a temp dir.
 */

assert.ok(process.env.SHEPHRD_DATA_DIR, 'run through `npm test` (SHEPHRD_DATA_DIR must be a temp dir)');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-catalog-'));
const home = path.join(tmp, 'home');
const root = path.join(tmp, 'repo');
const WS = 'ws-catalog';
const write = (p: string, text: string) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
};

write(path.join(home, '.claude', 'skills', 'release-notes', 'SKILL.md'), '---\nname: release-notes\ndescription: >\n  Draft the weekly release notes\n  from merged PRs.\n---\n\n# Release notes\n\nStep 1: list merged PRs.\n');
write(path.join(home, '.claude', 'skills', 'secret-sauce', 'SKILL.md'), '---\ndescription: "Hidden by policy"\n---\nNever shown.\n');
write(path.join(root, '.claude', 'skills', 'deploy-check', 'SKILL.md'), '---\ndescription: Check the deploy is healthy\n---\nRun the health check.\n');
write(path.join(root, '.claude', 'skills', 'no-description', 'SKILL.md'), 'Just a body, no frontmatter.\n');

const ws = { id: WS, root };
const opts = { home, dataDir: tmp };

before(() => {
  // Its own policy file: routes.test.ts writes the shared data dir's at the same time, and one write loses the other's.
  config.dataDir = path.join(tmp, 'data');
  clearInventoryCache();
  saveVersion({ scope: WS, name: 'standup', description: 'When the user asks for the standup summary', body: 'List what each Session did since yesterday.', createdBy: 'test' });
  setPolicy(WS, { mcp: { deny: [], optIn: [] }, skills: { deny: ['secret-sauce'] } });
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('skill catalog', () => {
  it('lists project, user and taught skills with their source and one line, denied ones left out', () => {
    const skills = catalogSkills(ws, opts);
    assert.deepEqual(
      skills.map((s) => [s.name, s.source]),
      [['deploy-check', 'project'], ['no-description', 'project'], ['release-notes', 'user'], ['standup', 'taught']],
    );
    assert.equal(skills.find((s) => s.name === 'release-notes')!.description, 'Draft the weekly release notes from merged PRs.');
    assert.equal(skills.find((s) => s.name === 'no-description')!.description, '');
  });

  it('a taught skill hides a folder skill of the same name', () => {
    saveVersion({ scope: WS, name: 'deploy-check', description: 'Taught version', body: 'Taught body.', createdBy: 'test' });
    const s = catalogSkills(ws, opts).find((x) => x.name === 'deploy-check')!;
    assert.deepEqual([s.source, s.description], ['taught', 'Taught version']);
    assert.equal(loadCatalogSkill(ws, 'deploy-check', opts)!.body, 'Taught body.');
  });

  it('the composer payload is light and its version changes with the list', () => {
    const a = composerSkills(ws, opts);
    assert.deepEqual(Object.keys(a.skills[0]!).sort(), ['description', 'name', 'source']);
    assert.deepEqual(a.commands, []);
    assert.equal(composerSkills(ws, opts).version, a.version);
    saveVersion({ scope: WS, name: 'another', description: 'x', body: 'y', createdBy: 'test' });
    assert.notEqual(composerSkills(ws, opts).version, a.version);
  });

  it('loads a body without frontmatter, and refuses a denied or unknown name', () => {
    const l = loadCatalogSkill(ws, 'release-notes', opts)!;
    assert.match(l.body, /^# Release notes/);
    assert.doesNotMatch(l.body, /description:/);
    assert.equal(loadCatalogSkill(ws, 'secret-sauce', opts), null);
    assert.equal(loadCatalogSkill(ws, '../../etc/passwd', opts), null);
    assert.equal(loadCatalogSkill(ws, 'nope', opts), null);
  });

  it('parses /name [args] and resolves only a known skill', () => {
    assert.deepEqual(parseSlash('/release-notes last week'), { name: 'release-notes', args: 'last week' });
    assert.deepEqual(parseSlash('  /standup'), { name: 'standup', args: '' });
    assert.equal(parseSlash('please /standup'), null);
    assert.equal(parseSlash('/'), null);
    assert.equal(resolveSlash(ws, '/unknown a b', opts), null);
    assert.equal(resolveSlash(ws, '/release-notes a b', opts)!.args, 'a b');
  });
});

describe('eve orchestrator skills', () => {
  const workspace = { id: WS, name: 'Catalog', root, orchestrators: [] } as unknown as Workspace;
  const prevHome = process.env.HOME;
  before(() => {
    // The turn context reads the real inventory for its Workspace root: point HOME at the fixture.
    process.env.HOME = home;
    clearInventoryCache();
  });
  after(() => {
    process.env.HOME = prevHome;
    clearInventoryCache();
  });

  it('lists the folder and taught skills in the turn context', async () => {
    const { text } = await buildAgentContext({ ws: workspace, activity: null, prompt: 'hello', playbookSeen: null, fileSkills: true });
    assert.match(text, /## Skills \(\d+\)/);
    assert.match(text, /- release-notes \(user\) — Draft the weekly release notes from merged PRs\./);
    assert.match(text, /- standup — When the user asks for the standup summary/);
    assert.doesNotMatch(text, /secret-sauce/);
    assert.doesNotMatch(text, /Step 1: list merged PRs/);
  });

  it('a /skill message loads the skill body into the turn', async () => {
    const { text } = await buildAgentContext({ ws: workspace, activity: null, prompt: '/release-notes for v2', playbookSeen: null, fileSkills: true });
    assert.match(text, /The user invoked the skill \/release-notes/);
    assert.match(text, /Step 1: list merged PRs\./);
    assert.match(text, /Arguments: for v2/);
  });

  it('a taught /skill loads for every driver, a folder skill only for eve', async () => {
    const taught = await buildAgentContext({ ws: workspace, activity: null, prompt: '/standup', playbookSeen: null });
    assert.match(taught.text, /List what each Session did since yesterday\./);
    const folder = await buildAgentContext({ ws: workspace, activity: null, prompt: '/release-notes', playbookSeen: null });
    assert.doesNotMatch(folder.text, /Step 1: list merged PRs/);
  });

  it('an unknown /command is an ordinary message', async () => {
    const { text } = await buildAgentContext({ ws: workspace, activity: null, prompt: '/unknown-thing', playbookSeen: null, fileSkills: true });
    assert.doesNotMatch(text, /invoked the skill/);
  });

  it('skill_list and skill_get cover folder skills for eve, taught-only otherwise', () => {
    process.env.HOME = home;
    const all = skillList(WS, ws).map((s) => s.name);
    assert.ok(all.includes('release-notes') && all.includes('standup') && all.includes('deploy-check'));
    assert.ok(!skillList(WS).some((s) => s.name === 'release-notes'));
    const got = skillGet(WS, 'release-notes', undefined, ws) as { body: string; source: string };
    assert.equal(got.source, 'user');
    assert.match(got.body, /Step 1/);
    assert.throws(() => skillGet(WS, 'release-notes'), /No skill/);
  });
});

describe('GET /workspaces/:id/composer-skills', () => {
  let server: http.Server;
  let port: number;
  before(async () => {
    const fleet = { state: { workspaces: [{ id: WS, name: 'Catalog', root, orchestrators: [] }] } as unknown as Fleet['state'] };
    const app = express();
    app.use('/api', capabilitiesRouter(fleet as never, { inventory: opts }));
    await new Promise<void>((r) => (server = http.createServer(app).listen(0, '127.0.0.1', r)));
    port = (server.address() as AddressInfo).port;
  });
  after(() => server.close());
  const get = async (p: string) => {
    const res = await fetch(`http://127.0.0.1:${port}${p}`);
    return { status: res.status, body: (await res.json()) as ComposerSkills & { error?: string } };
  };

  it('serves the list, 404 for an unknown Workspace', async () => {
    const ok = await get(`/api/workspaces/${WS}/composer-skills`);
    assert.equal(ok.status, 200);
    assert.ok(ok.body.skills.some((s) => s.name === 'release-notes' && s.source === 'user'));
    assert.ok(!ok.body.skills.some((s) => s.name === 'secret-sauce'));
    assert.equal((await get('/api/workspaces/nope/composer-skills')).status, 404);
  });
});
