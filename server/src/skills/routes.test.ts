import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import type { Fleet } from '../fleet.ts';
import { localOnly } from '../http/guard.ts';
import { mcpRouter } from '../http/mcp-routes.ts';
import { shephrdRouter } from '../http/shephrd-routes.ts';
import { LAN_ALLOWLIST } from '../lan/app.ts';
import { makeFixture, SKILL_MD, type Fixture } from './fixture.test-util.ts';
import { skillsRouter } from './routes.ts';
import { SkillsService } from './service.ts';

/** The Skills routes: write guards, who may call what (D3), never under /api/mcp, not on the phone allowlist. */

type Reply = { status: number; body: any };
let fx: Fixture;
let server: http.Server;
let port: number;
let device: { id: string; scope: string } | undefined;
const X = { 'x-shephrd': '1' };

function request(method: string, p: string, opts: { headers?: Record<string, string>; body?: unknown } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const data = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const req = http.request(
      { host: '127.0.0.1', port, method, path: p, headers: { host: `127.0.0.1:${port}`, ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}), ...opts.headers } },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : null }));
      },
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

before(async () => {
  fx = makeFixture();
  fx.commit('acme/skills', { 'demo/SKILL.md': SKILL_MD('demo') });
  const service = new SkillsService({ paths: fx.paths, fetch: { base: fx.base } });
  const app = express();
  app.use(localOnly);
  // Stand-in for lan/app.ts, which sets res.locals.device for a paired device.
  app.use((_req, res, next) => {
    if (device) res.locals.device = device;
    next();
  });
  app.use('/api', skillsRouter({ state: { workspaces: [] }, orchestratorOf: () => undefined } as never, { service }));
  await new Promise<void>((r) => {
    server = app.listen(0, '127.0.0.1', () => r());
  });
  port = (server.address() as AddressInfo).port;
});
after(() => {
  server.close();
  fx.cleanup();
});

describe('skills routes', () => {
  it('import → review → enable over HTTP; writes need X-Shephrd', async () => {
    assert.equal((await request('POST', '/api/skills/import', { body: { source: { repo: 'acme/skills', skillId: 'demo' } } })).status, 403);
    const imp = await request('POST', '/api/skills/import', { headers: X, body: { source: { repo: 'acme/skills', skillId: 'demo' } } });
    assert.equal(imp.status, 200);
    assert.equal(imp.body.state, 'pending-review');
    const id = imp.body.id;
    const review = await request('GET', `/api/skills/${id}/review`);
    assert.equal(review.body.files[0].path, 'SKILL.md');
    assert.match(review.body.skillMd, /demo/);
    assert.equal((await request('POST', `/api/skills/${id}/enable`, { headers: X, body: { reviewedHash: '0'.repeat(64) } })).status, 409);
    const en = await request('POST', `/api/skills/${id}/enable`, { headers: X, body: { reviewedHash: imp.body.hash } });
    assert.equal(en.body.state, 'enabled');
    const list = await request('GET', '/api/skills');
    assert.ok(list.body.installed.some((s: any) => s.id === id && s.state === 'enabled'));
    assert.ok(list.body.installed.some((s: any) => s.source.kind === 'builtin'));
  });

  it('a full-scope device may disable and remove, but not import, enable or update; a phone nothing', async () => {
    const id = 'acme--skills--demo';
    const hash = (await request('GET', '/api/skills')).body.installed.find((s: any) => s.id === id).hash;
    device = { id: 'd1', scope: 'full' };
    for (const [m, p, body] of [
      ['POST', '/api/skills/import', { source: { repo: 'acme/skills', skillId: 'demo' } }],
      ['POST', `/api/skills/${id}/enable`, { reviewedHash: hash }],
      ['POST', `/api/skills/${id}/update`, { toRef: 'main', reviewedHash: hash }],
    ] as const) {
      assert.equal((await request(m, p, { headers: X, body })).status, 403, `${m} ${p}`);
    }
    device = { id: 'd2', scope: 'phone' };
    assert.equal((await request('POST', `/api/skills/${id}/disable`, { headers: X })).status, 403);
    assert.equal((await request('DELETE', `/api/skills/${id}`, { headers: X })).status, 403);
    device = { id: 'd1', scope: 'full' };
    const off = await request('POST', `/api/skills/${id}/disable`, { headers: X });
    assert.equal(off.body.state, 'disabled');
    assert.equal((await request('DELETE', `/api/skills/${id}`, { headers: X })).status, 200);
    device = undefined;
    assert.equal((await request('GET', '/api/skills')).body.installed.some((s: any) => s.id === id), false);
  });

  it('is on the phone allowlist only as a GET of the overview, and not mounted under /api/mcp', () => {
    // T3 opens exactly one read for the phone (`GET /api/workspaces/:id/skills` is in lan.test.ts); every write stays off.
    assert.deepEqual(LAN_ALLOWLIST.filter((r) => /^\/api\/skills/.test(r.path)).map((r) => `${r.method} ${r.path}`), ['GET /api/skills']);
    const paths = (router: any): string[] => {
      const out: string[] = [];
      for (const layer of router.stack ?? []) {
        if (layer.route) out.push(String(layer.route.path));
        else if (layer.handle?.stack) out.push(...paths(layer.handle));
      }
      return out;
    };
    const f = {} as unknown as Fleet;
    const all = [...paths(mcpRouter(f, {} as never, {} as never)), ...paths(shephrdRouter(f, {} as never, {} as never))];
    assert.ok(all.length > 10, 'walked the routers');
    assert.deepEqual(all.filter((p) => /skills/i.test(p) && !/skills-link/.test(p)), []);
    const src = fs.readFileSync(new URL('../http/routes.ts', import.meta.url), 'utf8');
    assert.deepEqual(src.split('\n').filter((l) => l.includes('skillsRouter(')).map((l) => l.trim()), ['r.use(skillsRouter(fleet, { emit, ...skills }));']);
  });
});
