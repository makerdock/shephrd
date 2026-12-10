import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import type { AgentInstructions, AgentSkillContent, AgentSkillList, Workspace } from '@shephrd/shared';
import { localOnly } from '../http/guard.ts';
import { FILE_MAX, FILES_MAX } from './read.ts';
import { agentInstructionsRouter } from './routes.ts';

assert.ok(process.env.SHEPHRD_DATA_DIR, 'run through `npm test` (SHEPHRD_DATA_DIR must be a temp dir)');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-agentinst-'));
const root = path.join(tmp, 'repo');
const outside = path.join(tmp, 'outside');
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
    put('CLAUDE.md', '# Root\n' + 'x'.repeat(FILE_MAX + 10));
    put('server/AGENTS.md', '# Server');
    put('node_modules/pkg/CLAUDE.md', 'skipped');
    put('secret.md', 'top secret', outside);
    fs.symlinkSync(path.join(outside, 'secret.md'), path.join(root, 'web-AGENTS.md'));
    fs.mkdirSync(path.join(root, 'linked'));
    fs.symlinkSync(path.join(outside, 'secret.md'), path.join(root, 'linked', 'AGENTS.md'));
    put('.claude/skills/one/SKILL.md', '---\ndescription: First\n---\nbody');
    fs.symlinkSync(outside, path.join(root, '.agents'));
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
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('lists root then nested files, caps a huge one, skips node_modules and symlinks out', async () => {
    const r = await get(port, '/api/workspaces/w1/agent-instructions');
    assert.equal(r.status, 200);
    const b = r.body as AgentInstructions;
    assert.deepEqual(b.files.map((f) => f.path), ['CLAUDE.md', 'server/AGENTS.md']);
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

  it('lists project skills and serves a SKILL.md; no skill is 404', async () => {
    const l = (await get(port, '/api/workspaces/w1/agent-skills')).body as AgentSkillList;
    assert.deepEqual(l.skills.map((s) => [s.name, s.source, s.description]), [['one', 'project', 'First']]);
    const c = (await get(port, '/api/workspaces/w1/agent-skills/project/one')).body as AgentSkillContent;
    assert.match(c.content, /body/);
    assert.equal((await get(port, '/api/workspaces/w1/agent-skills/project/nope')).status, 404);
    assert.equal((await get(port, '/api/workspaces/w1/agent-skills/project/..%2F..')).status, 404);
    assert.equal((await get(port, '/api/workspaces/w1/agent-skills/other/one')).status, 404);
    assert.deepEqual(((await get(port, '/api/workspaces/w2/agent-skills')).body as AgentSkillList).skills, []);
  });
});
