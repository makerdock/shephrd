import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import type { AgentInstructions, AgentSkillContent, AgentSkillList, Workspace } from '@shephrd/shared';
import { clearInventoryCache } from '../capabilities/inventory.ts';
import { clearAgentCapabilities, setAgentCapabilities } from '../capabilities/status.ts';
import { localOnly } from '../http/guard.ts';
import { FILE_MAX, FILES_MAX, findInstructionFiles } from './read.ts';
import { agentInstructionsRouter } from './routes.ts';

assert.ok(process.env.SHEPHRD_DATA_DIR, 'run through `npm test` (SHEPHRD_DATA_DIR must be a temp dir)');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-agentinst-'));
const root = path.join(tmp, 'repo');
const outside = path.join(tmp, 'outside');
const home = path.join(tmp, 'home');
const realHome = process.env.HOME;
const put = (rel: string, text: string, base = root) => {
  fs.mkdirSync(path.dirname(path.join(base, rel)), { recursive: true });
  fs.writeFileSync(path.join(base, rel), text);
};

function get(port: number, p: string): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    http.get({ port, path: p }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b ? JSON.parse(b) : null }));
    }).on('error', reject);
  });
}

describe('agent instructions routes', () => {
  let server: http.Server;
  let port: number;
  before(async () => {
    process.env.HOME = home;
    clearInventoryCache();
    put('.claude/skills/mine/SKILL.md', '---\ndescription: Mine\n---\nuser body', home);
    put('.claude/settings.json', JSON.stringify({ enabledPlugins: { 'pl@mk': true } }), home);
    put('.claude/plugins/installed_plugins.json', JSON.stringify({ plugins: { 'pl@mk': [{ installPath: path.join(home, 'plug') }] } }), home);
    put('plug/.claude-plugin/plugin.json', JSON.stringify({ name: 'pl' }), home);
    put('plug/skills/thing/SKILL.md', '---\ndescription: Plugin thing\n---\nplug body', home);
    // As the registry installs one: a link from ~/.claude/skills to a store elsewhere.
    put('store/linked/SKILL.md', '---\ndescription: Linked\n---\nlinked body', tmp);
    fs.symlinkSync(path.join(tmp, 'store', 'linked'), path.join(home, '.claude', 'skills', 'linked'));
    // A folder of its own whose SKILL.md is a link out of it.
    fs.mkdirSync(path.join(home, '.claude', 'skills', 'leak'));
    put('CLAUDE.md', '# Root\n' + 'x'.repeat(FILE_MAX + 10));
    put('server/AGENTS.md', '# Server');
    put('node_modules/pkg/CLAUDE.md', 'skipped');
    put('secret.md', 'top secret', outside);
    put('SKILL.md', 'top secret skill', outside);
    fs.symlinkSync(path.join(outside, 'secret.md'), path.join(home, '.claude', 'skills', 'leak', 'SKILL.md'));
    // Other checkouts inside the repo: Claude Code's worktrees, and a folder with its own .git.
    put('.claude/worktrees/wt/CLAUDE.md', 'a worktree copy');
    put('sub/.git', 'gitdir: elsewhere');
    put('sub/CLAUDE.md', 'a submodule');
    fs.symlinkSync(path.join(outside, 'secret.md'), path.join(root, 'web-AGENTS.md'));
    fs.mkdirSync(path.join(root, 'linked'));
    fs.symlinkSync(path.join(outside, 'secret.md'), path.join(root, 'linked', 'AGENTS.md'));
    put('.claude/skills/one/SKILL.md', '---\ndescription: First\n---\nbody');
    fs.symlinkSync(outside, path.join(root, '.agents'));
    fs.symlinkSync(outside, path.join(root, '.claude', 'skills', 'escape'));
    put('shared-skills/inrepo/SKILL.md', '---\ndescription: In repo\n---\ninrepo body');
    fs.symlinkSync(path.join(root, 'shared-skills', 'inrepo'), path.join(root, '.claude', 'skills', 'inrepo'));
    const fleet = {
      state: { workspaces: [{ id: 'w1', root } as Workspace, { id: 'w2', root: null } as Workspace] },
    } as never;
    const app = express();
    app.use('/api', localOnly, agentInstructionsRouter(fleet));
    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    port = (server.address() as AddressInfo).port;
  });
  after(() => {
    if (realHome === undefined) delete process.env.HOME; else process.env.HOME = realHome;
    clearInventoryCache();
    clearAgentCapabilities('workspace-agent:w1');
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('lists root then nested files, caps a huge one, skips node_modules, other checkouts and symlinks out', async () => {
    const r = await get(port, '/api/workspaces/w1/agent-instructions');
    assert.equal(r.status, 200);
    const b = r.body as AgentInstructions;
    assert.deepEqual(b.files.map((f) => f.path), ['CLAUDE.md', 'server/AGENTS.md']);
    assert.equal(b.filesCapped, false);
    assert.equal(b.files[0]!.truncated, true);
    assert.equal(b.files[0]!.content.length, FILE_MAX);
    assert.equal(b.files[1]!.nested, true);
    assert.ok(!JSON.stringify(b).includes('top secret'));
    assert.ok(b.files.length <= FILES_MAX);
    assert.ok(b.playbook.effective.length > 0);
    assert.deepEqual(b.brief.map((s) => s.id), ['feature', 'bug', 'plan', 'ops', 'answer', 'footer']);
    assert.match(b.brief[0]!.text, /Type: feature/);
  });

  it('a Workspace with no folder still has the playbook and the brief; unknown is 404', async () => {
    const b = (await get(port, '/api/workspaces/w2/agent-instructions')).body as AgentInstructions;
    assert.equal(b.hasRepo, false);
    assert.deepEqual(b.files, []);
    assert.equal(b.brief.length, 6);
    assert.equal((await get(port, '/api/workspaces/nope/agent-instructions')).status, 404);
  });

  it('lists exactly the skills the chip counts, labelled by source, plus the taught ones', async () => {
    const l = (await get(port, '/api/workspaces/w1/agent-skills')).body as AgentSkillList;
    const by = Object.fromEntries(l.skills.map((s) => [s.name, s.source]));
    assert.equal(by['one'], 'project');
    assert.equal(by['mine'], 'user');
    assert.equal(by['pl:thing'], 'plugin');
    assert.equal(by['escape'], 'project'); // listed (the chip counts it), never read
    assert.equal(l.skills.find((s) => s.name === 'escape')!.description, '');
    assert.equal(by['linked'], 'user');
    assert.equal(l.skills.find((s) => s.name === 'linked')!.description, 'Linked');
    assert.equal(l.skills.find((s) => s.name === 'inrepo')!.description, 'In repo');
    assert.equal(l.skills.find((s) => s.name === 'one')!.description, 'First');
    // The chip: the live report when there is one.
    const live = (names: string[]) =>
      setAgentCapabilities({ paneId: 'workspace-agent:w1', workspaceId: 'w1', harness: 'claude', mcps: [], pluginErrors: [], observedAt: 1, source: 'live',
        skills: names.map((n, i) => ({ name: n, scope: 'user' as const, enabled: i !== 0 })) });
    live(['hidden-one', 'one', 'mine', 'init', 'pl:thing']);
    const l2 = (await get(port, '/api/workspaces/w1/agent-skills')).body as AgentSkillList;
    assert.equal(l2.chipCount, 4); // the hidden one is not counted by the chip
    assert.equal(l2.skills.filter((s) => s.source !== 'taught').length, l2.chipCount);
    assert.equal(l2.skills.find((s) => s.name === 'init')!.source, 'builtin');
    assert.equal(l2.skills.some((s) => s.name === 'hidden-one'), false);
    clearAgentCapabilities('workspace-agent:w1');
  });

  it('a limit keeps the shallow files and says there may be more', () => {
    const big = path.join(tmp, 'big');
    put('CLAUDE.md', 'root', big);
    put('zz/AGENTS.md', 'late', big);
    for (let i = 0; i < FILES_MAX + 5; i++) put(`a/${i}/CLAUDE.md`, 'nested', big);
    const many = findInstructionFiles(big);
    assert.equal(many.capped, true);
    assert.equal(many.files.length, FILES_MAX);
    assert.deepEqual(many.files.filter((f) => !f.path.startsWith('a/')).map((f) => f.path), ['CLAUDE.md', 'zz/AGENTS.md']);
    const short = findInstructionFiles(big, 2);
    assert.equal(short.capped, true);
    assert.deepEqual(short.files.map((f) => f.path), ['CLAUDE.md']);
  });

  it('serves a SKILL.md from its own folder: linked anywhere for a user skill, inside the repo for a project one', async () => {
    const c = (await get(port, '/api/workspaces/w1/agent-skills/project/one')).body as AgentSkillContent;
    assert.match(c.content, /body/);
    assert.match(((await get(port, '/api/workspaces/w1/agent-skills/user/mine')).body as AgentSkillContent).content, /user body/);
    assert.match(((await get(port, '/api/workspaces/w1/agent-skills/plugin/pl:thing')).body as AgentSkillContent).content, /plug body/);
    assert.match(((await get(port, '/api/workspaces/w1/agent-skills/user/linked')).body as AgentSkillContent).content, /linked body/);
    assert.match(((await get(port, '/api/workspaces/w1/agent-skills/project/inrepo')).body as AgentSkillContent).content, /inrepo body/);
    assert.equal((await get(port, '/api/workspaces/w1/agent-skills/project/escape')).status, 404);
    assert.equal((await get(port, '/api/workspaces/w1/agent-skills/user/leak')).status, 404);
    assert.equal((await get(port, '/api/workspaces/w1/agent-skills/project/nope')).status, 404);
    assert.equal((await get(port, '/api/workspaces/w1/agent-skills/project/..%2F..')).status, 404);
    assert.equal((await get(port, '/api/workspaces/w1/agent-skills/project/mine')).status, 404);
    assert.equal((await get(port, '/api/workspaces/w1/agent-skills/other/one')).status, 404);
  });
});
