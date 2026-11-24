import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import express from 'express';
import type { ComposioStatus } from '@shephrd/shared';

/**
 * Composio, with Composio itself mocked: a fake `fetch` stands in for its REST API and its session MCP server, so no
 * test reaches composio.dev or sends anything anywhere. Covers the gate (what asks), the settings file (0600, env wins),
 * the service (key check, one session reused), and the MCP proxy end to end through `http/guard.ts`: who gets tools,
 * that the key is added upstream and never shown, and that an outward call waits for the user's answer on a card.
 */
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-composio-')));
process.env.SHEPHRD_DATA_DIR = tmp;
delete process.env.COMPOSIO_API_KEY;
const { classify, isReadOnlySlug } = await import('./gate.ts');
const { readSettings, apiKey } = await import('./settings.ts');
const { Composio } = await import('./service.ts');
const { composioRouter, setAgentApprover } = await import('./routes.ts');
const { composioMcpServer } = await import('./agent-config.ts');
const { PendingPrompts } = await import('../prompts/pending.ts');
const { localOnly } = await import('../http/guard.ts');

const KEY = 'ak_' + 'Fake0123456789abcdefXYZ';
const MCP_URL = 'https://backend.composio.dev/tool_router/trs_fake/mcp';

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown };

/** Composio, faked: REST + the session MCP server. Records every call. */
function fakeComposio() {
  const calls: Call[] = [];
  let sessions = 0;
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ url, method: init?.method ?? 'GET', headers, body });
    if (headers['x-api-key'] !== KEY) return json(401, { error: { message: 'invalid api key' } });
    if (url === MCP_URL) {
      const m = body as { id: number; method: string; params?: { name?: string } };
      if (m.method === 'tools/list') return json(200, { jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'COMPOSIO_MULTI_EXECUTE_TOOL', inputSchema: { type: 'object' } }] } });
      if (m.method === 'tools/call') return json(200, { jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: `ran ${m.params?.name}` }] } });
      return json(200, { jsonrpc: '2.0', id: m.id, result: {} });
    }
    const u = new URL(url);
    if (u.pathname === '/api/v3.1/toolkits') return json(200, { items: [] });
    if (u.pathname === '/api/v3.1/tool_router/session' && init?.method === 'POST') {
      sessions++;
      return json(201, { session_id: 'trs_fake', mcp: { type: 'http', url: MCP_URL } });
    }
    if (u.pathname === '/api/v3.1/tool_router/session/trs_fake') return json(200, { session_id: 'trs_fake', mcp: { type: 'http', url: MCP_URL } });
    if (u.pathname === '/api/v3.1/tool_router/session/trs_fake/link') return json(201, { redirect_url: `https://connect.composio.dev/link/${(body as { toolkit: string }).toolkit}` });
    if (u.pathname === '/api/v3.1/connected_accounts') {
      return json(200, {
        items: [
          { id: 'ca_1', toolkit: { slug: 'gmail' }, status: 'ACTIVE', created_at: '2026-11-01T10:00:00Z' },
          { id: 'ca_2', toolkit: { slug: 'slack' }, status: 'INITIATED', created_at: '2026-11-02T10:00:00Z' },
        ],
      });
    }
    return json(404, { error: { message: 'not found' } });
  }) as typeof fetch;
  return { fetchImpl, calls, sessions: () => sessions };
}

const resetSettings = () => fs.rmSync(path.join(tmp, 'composio.json'), { force: true });

describe('gate', () => {
  it('reads pass, sends ask', () => {
    for (const s of ['GMAIL_FETCH_EMAILS', 'SLACK_LIST_CHANNELS', 'LINEAR_GET_ISSUE', 'GOOGLECALENDAR_FIND_EVENT', 'NOTION_SEARCH_NOTION_PAGE']) assert.equal(isReadOnlySlug(s), true, s);
    for (const s of ['GMAIL_SEND_EMAIL', 'SLACK_SEND_MESSAGE', 'LINEAR_CREATE_LINEAR_ISSUE', 'GMAIL_CREATE_EMAIL_DRAFT', 'NOTION_DELETE_BLOCK', 'GMAIL_LIST_AND_DELETE', 'SOMETHING_WEIRD'])
      assert.equal(isReadOnlySlug(s), false, s);
  });

  it('meta tools: discovery never asks; execute asks unless every tool reads; sandbox always asks', () => {
    assert.equal(classify('COMPOSIO_SEARCH_TOOLS', { queries: [{ use_case: 'send an email' }] }).ask, false);
    assert.equal(classify('COMPOSIO_MANAGE_CONNECTIONS', { toolkits: ['gmail'] }).ask, false);
    assert.equal(classify('COMPOSIO_MANAGE_CONNECTIONS', { toolkits: ['gmail'], action: 'remove' }).ask, true);
    const read = classify('COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_FETCH_EMAILS', arguments: { max_results: 5 } }] });
    assert.equal(read.ask, false);
    const send = classify('COMPOSIO_MULTI_EXECUTE_TOOL', {
      tools: [
        { tool_slug: 'GMAIL_FETCH_EMAILS', arguments: {} },
        { tool_slug: 'GMAIL_SEND_EMAIL', arguments: { recipient_email: 'a@example.com', body: `key ${KEY}` } },
      ],
    });
    assert.equal(send.ask, true);
    assert.deepEqual(send.slugs, ['GMAIL_FETCH_EMAILS', 'GMAIL_SEND_EMAIL']);
    assert.match(send.title, /GMAIL_SEND_EMAIL/);
    assert.match(send.detail, /a@example\.com/);
    assert.ok(!send.detail.includes(KEY), 'the card detail is redacted');
    assert.equal(classify('COMPOSIO_MULTI_EXECUTE_TOOL', {}).ask, true, 'no slug is not a read');
    assert.equal(classify('COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ arguments: {} }] }).ask, true);
    assert.equal(classify('COMPOSIO_PROXY_EXECUTE', { method: 'GET', endpoint: '/me' }).ask, false);
    assert.equal(classify('COMPOSIO_PROXY_EXECUTE', { method: 'POST', endpoint: '/messages' }).ask, true);
    assert.equal(classify('COMPOSIO_REMOTE_WORKBENCH', { code_to_execute: 'print(1)' }).ask, true);
    assert.equal(classify('COMPOSIO_REMOTE_BASH_TOOL', {}).ask, true);
    assert.equal(classify('SLACK_SEND_MESSAGE', { channel: 'x' }).ask, true, 'a direct app tool is judged by its name');
  });
});

describe('settings and service', () => {
  beforeEach(resetSettings);

  it('a bad key is refused and not saved; a good one is saved 0600 and the env key wins', async () => {
    const f = fakeComposio();
    const svc = new Composio(f.fetchImpl, {});
    await assert.rejects(svc.setKey('ak_' + 'wrongwrongwrongwrong'), /rejected the API key/);
    assert.equal(readSettings().apiKey, null);
    await svc.setKey(`  ${KEY}\n`);
    assert.equal(readSettings().apiKey, KEY);
    assert.equal(fs.statSync(path.join(tmp, 'composio.json')).mode & 0o777, 0o600);
    assert.deepEqual(apiKey(readSettings(), { COMPOSIO_API_KEY: 'ak_' + 'fromenvfromenvfromenv' }).source, 'env');
    await assert.rejects(new Composio(f.fetchImpl, { COMPOSIO_API_KEY: KEY }).setKey(KEY), /COMPOSIO_API_KEY/);
  });

  it('status: featured apps with connected flags, never the key', async () => {
    const f = fakeComposio();
    const svc = new Composio(f.fetchImpl, {});
    const off = await svc.status();
    assert.equal(off.configured, false);
    assert.equal(off.connections.length, 0);
    await svc.setKey(KEY);
    const s = await svc.status();
    assert.equal(s.configured, true);
    assert.equal(s.keySource, 'file');
    assert.equal(s.apps.find((a) => a.slug === 'gmail')?.connected, true);
    assert.equal(s.apps.find((a) => a.slug === 'slack')?.connected, false, 'INITIATED is not connected');
    assert.equal(s.connections.length, 2);
    assert.ok(!JSON.stringify(s).includes(KEY));
    const listed = f.calls.find((c) => c.url.includes('/connected_accounts'))!;
    assert.match(listed.url, new RegExp(`user_ids=${s.userId}`));
  });

  it('connect: one Composio session for the user, reused, and a hosted link per app', async () => {
    const f = fakeComposio();
    const svc = new Composio(f.fetchImpl, {});
    await svc.setKey(KEY);
    assert.equal(await svc.connect('Gmail'), 'https://connect.composio.dev/link/gmail');
    assert.equal(await svc.connect('slack'), 'https://connect.composio.dev/link/slack');
    assert.equal(f.sessions(), 1);
    const created = f.calls.find((c) => c.url.endsWith('/tool_router/session'))!;
    assert.equal((created.body as { user_id: string }).user_id, readSettings().userId);
    await assert.rejects(svc.connect('../etc'), /slug/);
  });

  it("the Workspace agent's MCP entry: the local proxy, only with a key, and no key in it", () => {
    assert.deepEqual(composioMcpServer('w1', () => false), {});
    const cfg = composioMcpServer('w1', () => true) as unknown as { composio: { url: string; headers: Record<string, string> } };
    assert.match(cfg.composio.url, /^http:\/\/127\.0\.0\.1:\d+\/api\/composio\/mcp$/);
    assert.deepEqual(cfg.composio.headers, { 'X-Shephrd': '1', 'X-Shephrd-Agent': 'w1' });
  });
});

describe('MCP proxy, end to end through the guard', () => {
  const on = { id: 'w1:t2', name: 'Mail', level: 'project', workspaceId: 'w1', agents: [{ paneId: 'w1:p2' }], spawned: [] };
  const off = { id: 'w2:t2', name: 'Other', level: 'project', workspaceId: 'w2', agents: [{ paneId: 'w2:p2' }], spawned: [] };
  const workspaces = [
    { id: 'w1', name: 'Mail repo', orchestrators: [on] },
    { id: 'w2', name: 'Other repo', orchestrators: [off] },
  ];
  const fleet = Object.assign(new EventEmitter(), {
    state: { workspaces },
    orchestratorOf: (pane: string) => workspaces.flatMap((w) => w.orchestrators).find((o) => o.agents.some((a) => a.paneId === pane)),
    refreshNow: () => {},
  });
  const f = fakeComposio();
  const svc = new Composio(f.fetchImpl, {});
  const pending = new PendingPrompts();
  let server: http.Server;
  let port = 0;

  before(async () => {
    resetSettings();
    const app = express();
    app.use(localOnly);
    const api = express.Router();
    api.use(express.json());
    api.use(composioRouter(fleet as never, pending, svc, f.fetchImpl));
    app.use('/api', api);
    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    port = (server.address() as AddressInfo).port;
  });
  after(() => server.close());

  let nextId = 1;
  async function rpc(method: string, params: unknown, headers: Record<string, string>) {
    const res = await fetch(`http://127.0.0.1:${port}/api/composio/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'X-Shephrd': '1', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
    });
    const text = await res.text();
    assert.ok(!text.includes(KEY), 'no response carries the key');
    return { status: res.status, body: JSON.parse(text) as { result?: { tools?: unknown[]; content?: { text: string }[]; isError?: boolean }; error?: unknown } };
  }
  const upstreamCalls = () => f.calls.filter((c) => c.url === MCP_URL);
  const send = { name: 'COMPOSIO_MULTI_EXECUTE_TOOL', arguments: { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL', arguments: { recipient_email: 'a@example.com' } }] } };

  it('without the guard header the proxy is refused', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/composio/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 403);
  });

  it('no key: an empty MCP server, Composio never called', async () => {
    const init = await rpc('initialize', { protocolVersion: '2025-06-18' }, { 'X-Shephrd-Pane': 'w1:p2' });
    assert.equal((init.body.result as unknown as { serverInfo: { name: string } }).serverInfo.name, 'shephrd-composio');
    assert.deepEqual((await rpc('tools/list', {}, { 'X-Shephrd-Pane': 'w1:p2' })).body.result?.tools, []);
    assert.equal(f.calls.length, 0);
  });

  it('a Session gets tools only when its Workspace turned them on; strangers never do', async () => {
    await svc.setKey(KEY);
    svc.setSessions('w1', true);
    assert.deepEqual((await rpc('tools/list', {}, { 'X-Shephrd-Pane': 'w2:p2' })).body.result?.tools, []);
    assert.deepEqual((await rpc('tools/list', {}, { 'X-Shephrd-Pane': 'stranger' })).body.result?.tools, []);
    assert.deepEqual((await rpc('tools/list', {}, {})).body.result?.tools, []);
    assert.equal(upstreamCalls().length, 0);
    const listed = await rpc('tools/list', {}, { 'X-Shephrd-Pane': 'w1:p2' });
    assert.equal(listed.body.result?.tools?.length, 1);
    assert.equal(upstreamCalls()[0]!.headers['x-api-key'], KEY, 'the key is added upstream');
  });

  it('a read runs at once', async () => {
    const before = upstreamCalls().length;
    const r = await rpc('tools/call', { name: 'COMPOSIO_MULTI_EXECUTE_TOOL', arguments: { tools: [{ tool_slug: 'GMAIL_FETCH_EMAILS', arguments: {} }] } }, { 'X-Shephrd-Pane': 'w1:p2' });
    assert.equal(r.body.result?.content?.[0]?.text, 'ran COMPOSIO_MULTI_EXECUTE_TOOL');
    assert.equal(upstreamCalls().length, before + 1);
    assert.equal(pending.all().length, 0, 'no card for a read');
  });

  async function cardFor(pane: string) {
    for (let i = 0; i < 100; i++) {
      const p = pending.forPanes([pane]);
      if (p) return p;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('no card');
  }

  it("a Session's send waits on a Needs-you card: No → nothing reaches Composio", async () => {
    const before = upstreamCalls().length;
    const call = rpc('tools/call', send, { 'X-Shephrd-Pane': 'w1:p2' });
    const card = await cardFor('w1:p2');
    assert.equal(card.kind, 'permission');
    assert.match(card.title, /GMAIL_SEND_EMAIL/);
    assert.match(card.command ?? '', /a@example\.com/);
    const no = card.options.find((o) => o.effect === 'deny')!;
    await pending.answer(card.id, { answers: [{ choices: [no.n] }] });
    const r = await call;
    assert.equal(r.body.result?.isError, true);
    assert.match(r.body.result?.content?.[0]?.text ?? '', /^Not sent/);
    assert.equal(upstreamCalls().length, before, 'Composio never saw the send');
  });

  it("a Session's send: Yes → forwarded once", async () => {
    const before = upstreamCalls().length;
    const call = rpc('tools/call', send, { 'X-Shephrd-Pane': 'w1:p2' });
    const card = await cardFor('w1:p2');
    await pending.answer(card.id, { answers: [{ choices: [1] }] });
    const r = await call;
    assert.equal(r.body.result?.isError, undefined);
    assert.equal(upstreamCalls().length, before + 1);
    assert.deepEqual((upstreamCalls().at(-1)!.body as { params: unknown }).params, send);
  });

  it("the Workspace agent's send goes to its own approver; no agent running → empty server", async () => {
    setAgentApprover(() => null);
    assert.deepEqual((await rpc('tools/list', {}, { 'X-Shephrd-Agent': 'w1' })).body.result?.tools, []);
    const seen: string[] = [];
    setAgentApprover((ws) => async (v) => {
      seen.push(`${ws}:${v.slugs.join(',')}`);
      return { ok: false, message: 'The user said no.' };
    });
    const before = upstreamCalls().length;
    const r = await rpc('tools/call', send, { 'X-Shephrd-Agent': 'w1' });
    assert.deepEqual(seen, ['w1:GMAIL_SEND_EMAIL']);
    assert.equal(r.body.result?.isError, true);
    assert.equal(upstreamCalls().length, before);
    assert.deepEqual((await rpc('tools/list', {}, { 'X-Shephrd-Agent': 'nope' })).body.result?.tools, []);
  });

  it('the status route never carries the key', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/composio`);
    const text = await res.text();
    assert.ok(!text.includes(KEY));
    const s = JSON.parse(text) as ComposioStatus;
    assert.deepEqual(s.workspaces, [
      { id: 'w1', name: 'Mail repo', sessions: true },
      { id: 'w2', name: 'Other repo', sessions: false },
    ]);
    const bad = await fetch(`http://127.0.0.1:${port}/api/composio/workspaces/zz`, { method: 'PUT', headers: { 'content-type': 'application/json', 'X-Shephrd': '1' }, body: '{"sessions":true}' });
    assert.equal(bad.status, 404);
  });
});
