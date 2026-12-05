import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import type { Workspace, WorkspaceSkills } from '@shephrd/shared';
import { localOnly } from '../http/guard.ts';
import { clearSkillScanCache, workspaceSkillsRouter } from './workspace-routes.ts';

assert.ok(process.env.SHEPHRD_DATA_DIR, 'run through `npm test` (SHEPHRD_DATA_DIR must be a temp dir)');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-wsskills-'));
const root = path.join(tmp, 'repo');
const put = (rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};

function call(port: number, method: string, p: string, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ port, method, path: p, headers }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b ? JSON.parse(b) : null }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('workspace skills routes', () => {
  let server: http.Server;
  let port: number;
  before(async () => {
    put('.claude/skills/one/SKILL.md', '---\ndescription: First\n---\n');
    const fleet = { state: { workspaces: [{ id: 'w1', root } as Workspace, { id: 'w2', root: null } as Workspace] } } as never;
    const app = express();
    app.use('/api', localOnly, workspaceSkillsRouter(fleet));
    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    port = (server.address() as AddressInfo).port;
  });
  after(() => {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('GET returns the project skills; a Workspace with no root is empty; unknown is 404', async () => {
    clearSkillScanCache();
    const r = await call(port, 'GET', '/api/workspaces/w1/skills');
    assert.equal(r.status, 200);
    const body = r.body as WorkspaceSkills;
    assert.deepEqual(body.project.map((s) => s.name), ['one']);
    assert.equal(body.project[0]!.description, 'First');
    assert.deepEqual(body.user, []);
    assert.deepEqual(body.collisions, []);
    assert.deepEqual((await call(port, 'GET', '/api/workspaces/w2/skills')).body.project, []);
    assert.equal((await call(port, 'GET', '/api/workspaces/nope/skills')).status, 404);
  });

  it('caches by mtime and rescan rebuilds', async () => {
    const a = (await call(port, 'GET', '/api/workspaces/w1/skills')).body as WorkspaceSkills;
    const b = (await call(port, 'GET', '/api/workspaces/w1/skills')).body as WorkspaceSkills;
    assert.equal(a.scannedAt, b.scannedAt);
    put('.agents/skills/two/SKILL.md', '---\ndescription: Second\n---\n');
    const c = (await call(port, 'GET', '/api/workspaces/w1/skills')).body as WorkspaceSkills;
    assert.deepEqual(c.project.map((s) => s.name), ['one', 'two'], 'a new folder changes the stamp');
    const d = await call(port, 'POST', '/api/workspaces/w1/skills/rescan', { 'X-Shephrd': '1' });
    assert.equal(d.status, 200);
    assert.ok(d.body.scannedAt >= c.scannedAt);
  });

  it('rescan needs the localhost guard header', async () => {
    assert.equal((await call(port, 'POST', '/api/workspaces/w1/skills/rescan')).status, 403);
  });

  it('is mounted on the API router only, never in the agents’ MCP routers', () => {
    for (const f of ['mcp-routes.ts', 'shephrd-routes.ts']) {
      const src = fs.readFileSync(new URL(`../http/${f}`, import.meta.url), 'utf8');
      assert.ok(!/workspaceSkillsRouter|skills\/workspace-routes/.test(src), f);
    }
    const routes = fs.readFileSync(new URL('../http/routes.ts', import.meta.url), 'utf8');
    assert.equal(routes.match(/workspaceSkillsRouter\(/g)?.length, 1);
  });
});
