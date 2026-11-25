import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import type { AgentCapabilities, CapabilitiesEvent, Orchestrator, ServerEvent, Workspace } from '@shephrd/shared';
import { config } from '../config.ts';
import type { Fleet } from '../fleet.ts';
import { localOnly } from '../http/guard.ts';
import { mcpRouter } from '../http/mcp-routes.ts';
import { sseFrame } from '../http/redact-out.ts';
import { shephrdRouter } from '../http/shephrd-routes.ts';
import { createLanApp } from '../lan/app.ts';
import { LanDevices } from '../lan/devices.ts';
import { Pairing } from '../lan/pairing.ts';
import { clearInventoryCache } from './inventory.ts';
import { auditFile, getPolicy } from './policy.ts';
import { capabilitiesRouter, forwardCapabilities, type CapabilitiesFleet } from './routes.ts';
import { clearAgentCapabilities, setAgentCapabilities } from './status.ts';

/**
 * The Agent tools routes over a fixture HOME and a stand-in Fleet: the localhost guard on writes, the LAN phone scope
 * (reads only) against the full scope, `/api/mcp` never reaching the policy write, the config fallback for an agent,
 * and the SSE `capabilities` frame. Every fixture value is fake.
 */

// The policy store writes `config.dataDir`; `npm test` points it at a temp dir. Never run these against the real one.
assert.ok(process.env.SHEPHRD_DATA_DIR, 'run through `npm test` (SHEPHRD_DATA_DIR must be a temp dir)');

type Reply = { status: number; body: any };

function request(port: number, method: string, p: string, opts: { headers?: Record<string, string>; body?: unknown } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const data = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: p,
        headers: {
          host: `127.0.0.1:${port}`,
          ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}),
          ...opts.headers,
        },
      },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          let body: any = text;
          try {
            body = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode!, body });
        });
      },
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function listen(app: express.Express): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as AddressInfo).port }));
  });
}

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-capabilities-routes-')));
const home = path.join(root, 'home');
const dataDir = path.join(root, 'data');
fs.mkdirSync(dataDir, { recursive: true });
// One plain MCP server and one sensitive one (moneta: private data), and one Claude skill.
write(
  path.join(home, '.claude.json'),
  JSON.stringify({ mcpServers: { context7: { type: 'http', url: 'https://example.invalid/mcp' }, moneta: { type: 'stdio', command: 'moneta-mcp' } } }),
);
write(path.join(home, '.claude', 'skills', 'fleet-task', 'SKILL.md'), '---\nname: fleet-task\n---\n');

const WS = 'wR1';
const LEAD = 'wR1:p2';
const workspaces = [{ id: WS, name: 'repo', root: null } as unknown as Workspace];
const orchestrators = [
  {
    id: 'wR1:t1',
    workspaceId: WS,
    level: 'project',
    leadPaneId: LEAD,
    agents: [{ paneId: LEAD, kind: 'claude' }],
    spawned: [],
  } as unknown as Orchestrator,
];
const fleet: CapabilitiesFleet = {
  state: { workspaces } as unknown as Fleet['state'],
  orchestratorOf: (paneId: string) => orchestrators.find((o) => o.agents.some((a) => a.paneId === paneId)),
};

/** The API as `http/routes.ts` mounts it: the capabilities router at `/api`, the supervisor tools at `/api/mcp`. */
function api() {
  const r = express.Router();
  r.use(express.json());
  r.use(capabilitiesRouter(fleet, { inventory: { home, dataDir }, home, dataDir }));
  // Never called on these paths; constructing them is enough to route through them.
  r.use(shephrdRouter(fleet as unknown as Fleet, {} as never, {} as never));
  r.use('/mcp', mcpRouter(fleet as unknown as Fleet, {} as never, {} as never));
  return r;
}

const POLICY = { mcp: { deny: ['context7'], optIn: ['moneta'] }, skills: { deny: [] } };
const X = { 'x-shephrd': '1' };
const auditLines = () =>
  fs.existsSync(auditFile()) ? fs.readFileSync(auditFile(), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];

describe('Agent tools routes (localhost)', () => {
  let server: http.Server;
  let port: number;
  before(async () => {
    clearInventoryCache();
    const app = express();
    app.use(localOnly);
    app.use('/api', api());
    ({ server, port } = await listen(app));
  });
  after(() => {
    server.closeAllConnections();
    server.close();
  });

  it('GET /api/capabilities: the inventory, names only; ?refresh=1 rebuilds', async () => {
    const r = await request(port, 'GET', '/api/capabilities');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.mcps.map((m: any) => m.name).sort(), ['context7', 'moneta']);
    assert.equal(r.body.mcps.find((m: any) => m.name === 'moneta').sensitive, true);
    assert.deepEqual(r.body.skills.map((s: any) => s.name), ['fleet-task']);
    assert.doesNotMatch(JSON.stringify(r.body), /example\.invalid/);
    write(path.join(home, '.claude', 'skills', 'grill-me', 'SKILL.md'), '---\nname: grill-me\n---\n');
    const fresh = await request(port, 'GET', '/api/capabilities?refresh=1');
    assert.deepEqual(fresh.body.skills.map((s: any) => s.name).sort(), ['fleet-task', 'grill-me']);
    assert.ok(fresh.body.builtAt >= r.body.builtAt);
  });

  it('GET /api/workspaces/:id/capabilities: the inherit policy with the inventory; 404 an unknown Workspace', async () => {
    const r = await request(port, 'GET', `/api/workspaces/${WS}/capabilities`);
    assert.equal(r.status, 200);
    assert.equal(r.body.workspaceId, WS);
    assert.deepEqual(r.body.policy, { mcp: { deny: [], optIn: [] }, skills: { deny: [] } });
    assert.ok(Array.isArray(r.body.inventory.mcps));
    assert.equal((await request(port, 'GET', '/api/workspaces/nope/capabilities')).status, 404);
  });

  it('PUT without X-Shephrd is refused by the guard and stores nothing', async () => {
    const r = await request(port, 'PUT', `/api/workspaces/${WS}/capabilities`, { body: POLICY });
    assert.equal(r.status, 403);
    assert.deepEqual(getPolicy(WS).mcp.optIn, []);
  });

  it('PUT validates: 400 a malformed policy or a bad name, 404 an unknown Workspace', async () => {
    for (const body of [[], { mcp: [] }, { mcp: { deny: [] } }, { mcp: { deny: 'x' }, skills: { deny: [] } }, { mcp: { deny: ['a b'] }, skills: { deny: [] } }]) {
      const r = await request(port, 'PUT', `/api/workspaces/${WS}/capabilities`, { headers: X, body });
      assert.equal(r.status, 400, JSON.stringify(body));
    }
    assert.equal((await request(port, 'PUT', '/api/workspaces/nope/capabilities', { headers: X, body: POLICY })).status, 404);
    assert.deepEqual(getPolicy(WS).mcp.deny, []);
  });

  it('PUT with X-Shephrd stores the policy and audits the opt-in as `user`', async () => {
    const r = await request(port, 'PUT', `/api/workspaces/${WS}/capabilities`, { headers: X, body: POLICY });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.policy, POLICY);
    assert.deepEqual(getPolicy(WS), POLICY);
    const last = auditLines().at(-1);
    assert.equal(last.mcp, 'moneta');
    assert.equal(last.action, 'opt-in');
    assert.equal(last.by, 'user');
  });

  it('GET /api/agents/:paneId/capabilities: a config entry for a Session lead (pane id with a colon, encoded or not)', async () => {
    for (const p of [LEAD, encodeURIComponent(LEAD)]) {
      const r = await request(port, 'GET', `/api/agents/${p}/capabilities`);
      assert.equal(r.status, 200);
      const a = r.body as AgentCapabilities;
      assert.equal(a.paneId, LEAD);
      assert.equal(a.source, 'config');
      assert.equal(a.harness, 'claude');
      // POLICY denies context7 outright and opts moneta in.
      assert.deepEqual(
        a.mcps.map((m) => [m.name, m.status]).sort(),
        [
          ['context7', 'denied'],
          ['moneta', 'configured'],
        ],
      );
    }
  });

  it('the Workspace agent gets its own entry; the registry wins once an agent reports; 404 an unknown pane', async () => {
    const wa = await request(port, 'GET', `/api/agents/workspace-agent:${WS}/capabilities`);
    assert.equal(wa.status, 200);
    assert.equal(wa.body.workspaceId, WS);
    assert.equal(wa.body.source, 'config');
    const live: AgentCapabilities = {
      paneId: LEAD,
      workspaceId: WS,
      harness: 'claude',
      mcps: [{ name: 'context7', status: 'connected', scope: 'user' }],
      skills: [],
      pluginErrors: [],
      observedAt: 1,
      source: 'live',
    };
    setAgentCapabilities(live);
    try {
      assert.deepEqual((await request(port, 'GET', `/api/agents/${LEAD}/capabilities`)).body, live);
    } finally {
      clearAgentCapabilities(LEAD);
    }
    assert.equal((await request(port, 'GET', '/api/agents/wZ:p9/capabilities')).status, 404);
    assert.equal((await request(port, 'GET', '/api/agents/workspace-agent:nope/capabilities')).status, 404);
  });

  it('skills-link: GET plans, POST links (guarded), DELETE unlinks, all in the fixture HOME', async () => {
    const plan = await request(port, 'GET', '/api/capabilities/skills-link');
    assert.equal(plan.status, 200);
    assert.equal(plan.body.linked, false);
    assert.ok(plan.body.toLink.some((e: any) => e.name === 'fleet-task'));
    assert.equal((await request(port, 'POST', '/api/capabilities/skills-link')).status, 403);
    const linked = await request(port, 'POST', '/api/capabilities/skills-link', { headers: X });
    assert.equal(linked.status, 200);
    assert.equal(linked.body.linked, true);
    assert.ok(fs.lstatSync(path.join(home, '.agents', 'skills', 'fleet-task')).isSymbolicLink());
    assert.equal((await request(port, 'DELETE', '/api/capabilities/skills-link')).status, 403);
    const unlinked = await request(port, 'DELETE', '/api/capabilities/skills-link', { headers: X });
    assert.equal(unlinked.status, 200);
    assert.equal(unlinked.body.linked, false);
    assert.equal(fs.existsSync(path.join(home, '.agents', 'skills', 'fleet-task')), false);
  });
});

describe('Agent tools: /api/mcp cannot reach the policy write', () => {
  /** Every route path a router registers, sub-routers included. */
  function paths(router: any): string[] {
    const out: string[] = [];
    for (const layer of router.stack ?? []) {
      if (layer.route) out.push(String(layer.route.path));
      else if (layer.handle?.stack) out.push(...paths(layer.handle));
    }
    return out;
  }

  it('neither the supervisor tools nor the shephrd routes register a capabilities path', () => {
    const f = fleet as unknown as Fleet;
    const all = [...paths(mcpRouter(f, {} as never, {} as never)), ...paths(shephrdRouter(f, {} as never, {} as never))];
    assert.ok(all.length > 10, 'walked the routers');
    assert.deepEqual(all.filter((p) => /capabilit|skills-link/i.test(p)), []);
  });

  it('http/routes.ts mounts the capabilities router at the API root, not under /mcp', () => {
    const src = fs.readFileSync(new URL('../http/routes.ts', import.meta.url), 'utf8');
    const mounts = src.split('\n').filter((l) => l.includes('capabilitiesRouter('));
    assert.deepEqual(mounts.map((l) => l.trim()), ['r.use(capabilitiesRouter(fleet));']);
  });

  it('a write under /api/mcp/… never stores a policy or links skills', async () => {
    const app = express();
    app.use(localOnly);
    app.use('/api', api());
    const { server, port } = await listen(app);
    try {
      const before = JSON.stringify(getPolicy(WS));
      const headers = { ...X, 'x-shephrd-pane': LEAD };
      for (const p of [`/api/mcp/workspaces/${WS}/capabilities`, '/api/mcp/capabilities/skills-link']) {
        for (const method of ['PUT', 'POST', 'DELETE']) {
          const r = await request(port, method, p, { headers, body: { mcp: { deny: [], optIn: [] }, skills: { deny: ['fleet-task'] } } });
          assert.equal(r.status, 404, `${method} ${p}`);
        }
      }
      assert.equal(JSON.stringify(getPolicy(WS)), before);
      assert.equal(fs.existsSync(path.join(home, '.agents', 'skills', 'fleet-task')), false);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe('Agent tools on the LAN', () => {
  const db = new DatabaseSync(':memory:');
  const devices = new LanDevices(db);
  const pairing = new Pairing();
  const lan = createLanApp({ api: api(), devices, pairing, auditFile: path.join(dataDir, 'remote-audit.jsonl'), host: () => '127.0.0.1' });
  const phone = devices.issue('iPhone', 'phone');
  const full = devices.issue('MacBook', 'full');
  const as = (token: string, extra: Record<string, string> = {}) => ({ authorization: `Bearer ${token}`, ...extra });
  let server: http.Server;
  let port: number;
  before(async () => {
    ({ server, port } = await listen(lan.app));
  });
  after(() => {
    server.closeAllConnections();
    server.close();
  });

  it('a phone reads every Agent tools GET', async () => {
    for (const p of ['/api/capabilities', `/api/workspaces/${WS}/capabilities`, `/api/agents/${LEAD}/capabilities`, '/api/capabilities/skills-link']) {
      assert.equal((await request(port, 'GET', p, { headers: as(phone.token) })).status, 200, p);
    }
  });

  it('a phone cannot PUT the policy or link/unlink skills', async () => {
    const before = JSON.stringify(getPolicy(WS));
    const body = { mcp: { deny: [], optIn: [] }, skills: { deny: [] } };
    assert.equal((await request(port, 'PUT', `/api/workspaces/${WS}/capabilities`, { headers: as(phone.token), body })).status, 404);
    assert.equal((await request(port, 'POST', '/api/capabilities/skills-link', { headers: as(phone.token) })).status, 404);
    assert.equal((await request(port, 'DELETE', '/api/capabilities/skills-link', { headers: as(phone.token) })).status, 404);
    assert.equal(JSON.stringify(getPolicy(WS)), before);
    assert.equal(fs.existsSync(path.join(home, '.agents', 'skills', 'fleet-task')), false);
  });

  it('a full-scope device can PUT, and the audit names the device', async () => {
    const body = { mcp: { deny: [], optIn: [] }, skills: { deny: [] } };
    const r = await request(port, 'PUT', `/api/workspaces/${WS}/capabilities`, { headers: as(full.token), body });
    assert.equal(r.status, 200);
    assert.deepEqual(getPolicy(WS), body);
    const last = auditLines().at(-1);
    assert.equal(last.action, 'opt-out');
    assert.equal(last.mcp, 'moneta');
    assert.equal(last.by, `device:${full.device.id}`);
  });
});

describe('Agent tools over SSE', () => {
  it('a registry change goes out as one `capabilities` frame, and stops after unsubscribe', () => {
    const got: ServerEvent[] = [];
    const stop = forwardCapabilities((ev) => got.push(ev));
    const agent: AgentCapabilities = {
      paneId: 'workspace-agent:wR1',
      workspaceId: 'wR1',
      harness: 'claude',
      mcps: [{ name: 'moneta', status: 'needs-auth', scope: 'user' }],
      skills: [{ name: 'fleet-task', scope: 'user', enabled: true }],
      pluginErrors: [],
      observedAt: 42,
      source: 'live',
    };
    try {
      setAgentCapabilities(agent);
    } finally {
      stop();
    }
    setAgentCapabilities({ ...agent, observedAt: 43 });
    clearAgentCapabilities(agent.paneId);
    assert.equal(got.length, 1);
    const frame = sseFrame(got[0]!);
    assert.match(frame, /^data: .*\n\n$/s);
    const ev = JSON.parse(frame.slice('data: '.length)) as CapabilitiesEvent;
    assert.deepEqual(ev, { type: 'capabilities', agent });
  });
});

after(() => {
  // Leave the shared temp data dir as other suites expect it.
  fs.rmSync(path.join(config.dataDir, 'capabilities.json'), { force: true });
  fs.rmSync(root, { recursive: true, force: true });
});
