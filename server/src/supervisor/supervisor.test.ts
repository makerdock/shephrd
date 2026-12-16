import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import { SUPERVISOR_DEFAULT_SETTINGS, SUPERVISOR_ID, SUPERVISOR_PANE_ID, type ServerEvent, type SupervisorResponse, type Workspace } from '@shephrd/shared';
import { config } from '../config.ts';
import { localOnly } from '../http/guard.ts';
import { db } from '../store/db.ts';
import { assistantLine, userLine } from '../workspace-agent/acpx-backend.ts';
import type { AgentBackend, BackendEvents, BackendUserContent } from '../workspace-agent/backend.ts';
import { SupervisorAgent, supervisorCwd, supervisorGuardDecision, supervisorToolOptions } from './agent.ts';
import { buildSupervisorContext, buildSupervisorPrompt, CONTEXT_WORKSPACES } from './prompt.ts';
import { supervisorRouter } from './routes.ts';
import { readSupervisorSettings, readSupervisorState } from './store.ts';
import { TOOL_BUILDERS, supervisorTools } from './tools.ts';

assert.ok(process.env.SHEPHRD_DATA_DIR, 'run through `npm test` (SHEPHRD_DATA_DIR must be a temp dir)');

/** A harness that answers "echo: <text>" into the Claude-shaped transcript the chat reads, like the acpx driver writes. */
class FakeBackend implements AgentBackend {
  readonly kind = 'acpx' as const;
  readonly supportsImages = false;
  static made: { resume: string | undefined; systemPrompt: string; contexts: string[] }[] = [];
  private readonly sessionId: string;
  private readonly file: string;
  private readonly seen: { contexts: string[] };
  private readonly events: BackendEvents;
  private readonly ctx: { cwd: string; resume: string | undefined; systemPrompt: string; contextForTurn: (p: string) => Promise<string> };
  constructor(events: BackendEvents, ctx: { cwd: string; resume: string | undefined; systemPrompt: string; contextForTurn: (p: string) => Promise<string> }) {
    this.events = events;
    this.ctx = ctx;
    this.sessionId = ctx.resume ?? `fake-${Math.random().toString(16).slice(2, 10)}`;
    const dir = path.join(config.claudeProjectsDir, ctx.cwd.replace(/[^a-zA-Z0-9]/g, '-'));
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, `${this.sessionId}.jsonl`);
    this.seen = { contexts: [] };
    FakeBackend.made.push({ resume: ctx.resume, systemPrompt: ctx.systemPrompt, contexts: this.seen.contexts });
  }
  start() {
    queueMicrotask(() => this.events.sessionReady(this.sessionId));
  }
  pushUser(content: BackendUserContent) {
    const text = String(content);
    void this.ctx.contextForTurn(text).then((c) => {
      this.seen.contexts.push(c);
      fs.appendFileSync(this.file, `${userLine(text, Date.now())}\n${assistantLine(`echo: ${text}`, Date.now() + 1)}\n`);
      this.events.turnEnded(null);
    });
  }
  pushSystem() {}
  async interrupt() {}
  close() {
    this.events.processEnded();
  }
}

const workspace = (id: string, over: Partial<Workspace> = {}): Workspace => ({ id, name: id, root: `/r/${id}`, orchestrators: [], workspaceAgentId: null, workspaceAgent: { workspaceId: id, harness: 'claude', sessionId: null, status: 'off', approval: null, queued: 0, queue: [], error: null, lastActivityAt: 0 }, closedSessions: [], scheduled: { reminders: [], routines: [] }, unattributed: { count: 0 }, ...over }) as unknown as Workspace;

type Reply = { status: number; body: any };
function call(port: number, method: string, p: string, opts: { headers?: Record<string, string>; body?: unknown; host?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const data = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const req = http.request(
      { host: '127.0.0.1', port, method, path: p, headers: { host: opts.host ?? `127.0.0.1:${port}`, ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}), ...opts.headers } },
      (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: raw.startsWith('{') || raw.startsWith('[') ? JSON.parse(raw) : raw }));
      },
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
const WRITE = { 'X-Shephrd': '1' };
const until = async (fn: () => boolean | Promise<boolean>, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('timed out');
};

describe('Supervisor server core', () => {
  const fleet = Object.assign(new EventEmitter(), { state: { workspaces: [workspace('wA')] } });
  const events: ServerEvent[] = [];
  fleet.on('event', (e: ServerEvent) => events.push(e));
  let server: http.Server;
  let port = 0;
  let router: ReturnType<typeof supervisorRouter>;

  const boot = async () => {
    const agent = new SupervisorAgent(fleet as never, (ev) => fleet.emit('event', ev));
    agent.makeBackend = (e, ctx) => new FakeBackend(e, ctx);
    router = supervisorRouter(fleet as never, { agent, pollMs: 50 });
    const app = express();
    app.use(express.json());
    app.use('/api', localOnly, router);
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  };
  const shutdown = async () => {
    router.stopPolling();
    await new Promise((r) => server.close(r));
  };

  before(boot);
  after(shutdown);

  it('GET/PUT /supervisor/harness: default, PATCH, 400 on eve, guard 403 without the header', async () => {
    const got = await call(port, 'GET', '/api/supervisor/harness');
    assert.deepEqual(got.body, { driver: 'sdk', harness: 'claude', model: 'claude-fable-5-2', defaultModel: 'claude-fable-5-2' });
    assert.equal((await call(port, 'PUT', '/api/supervisor/harness', { body: { model: 'x' } })).status, 403);
    assert.equal((await call(port, 'PUT', '/api/supervisor/harness', { headers: WRITE, body: { harness: 'eve' } })).status, 400);
    const put = await call(port, 'PUT', '/api/supervisor/harness', { headers: WRITE, body: { model: 'claude-opus-5-5' } });
    assert.equal(put.body.model, 'claude-opus-5-5');
    await call(port, 'PUT', '/api/supervisor/harness', { headers: WRITE, body: { model: null } });
  });

  it('message → reply → resume across a restart', async () => {
    // Other test files share this data dir and count turns too: compare with the count before this message.
    const turnsBefore = readSupervisorState().turnsToday;
    const first = await call(port, 'POST', '/api/supervisor/messages', { headers: WRITE, body: { text: 'hello supervisor' } });
    assert.equal(first.status, 200);
    let res: SupervisorResponse | null = null;
    await until(async () => {
      res = (await call(port, 'GET', '/api/supervisor')).body;
      return res!.content.mode === 'transcript' && res!.content.messages.some((m) => m.role === 'assistant' && m.text.includes('echo: hello supervisor'));
    });
    assert.equal(res!.paneId, SUPERVISOR_PANE_ID);
    assert.equal(res!.agent.workspaceId, 'supervisor');
    assert.equal(res!.state.turnsToday, turnsBefore + 1);
    assert.deepEqual(res!.settings, SUPERVISOR_DEFAULT_SETTINGS);
    const sessionId = res!.agent.sessionId!;
    assert.ok(sessionId);
    assert.ok(events.some((e) => e.type === 'supervisor'));
    // The system prompt carries the hard rules; the turn's context lists the Workspaces.
    assert.match(FakeBackend.made[0]!.systemPrompt, /never edit files|never edit/i);
    assert.match(FakeBackend.made[0]!.contexts[0]!, /<shephrd-context[^>]*>[\s\S]*wA/);

    // A server restart: a new agent over the same database resumes the same harness session.
    await shutdown();
    await boot();
    const before = (await call(port, 'GET', '/api/supervisor')).body as SupervisorResponse;
    assert.equal(before.agent.sessionId, sessionId);
    assert.equal(before.agent.status, 'off');
    assert.ok(before.content.mode === 'transcript' && before.content.messages.some((m) => m.text.includes('echo: hello supervisor')));
    const again = await call(port, 'POST', '/api/supervisor/messages', { headers: WRITE, body: { text: 'second' } });
    assert.equal(again.status, 200);
    await until(() => FakeBackend.made.length >= 2);
    assert.equal(FakeBackend.made.at(-1)!.resume, sessionId);
    await until(async () => {
      const r = (await call(port, 'GET', '/api/supervisor')).body as SupervisorResponse;
      return r.content.mode === 'transcript' && r.content.messages.some((m) => m.text.includes('echo: second'));
    });
    assert.equal(readSupervisorState().turnsToday, turnsBefore + 2);
  });

  it('streams its chat as messages events for agent:supervisor', async () => {
    // The poll's first read of a chat is the history viewers load with GET; only later changes are news.
    await new Promise((r) => setTimeout(r, 200));
    const sent = await call(port, 'POST', '/api/supervisor/messages', { headers: WRITE, body: { text: 'stream me' } });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    await until(() => events.some((e) => e.type === 'messages' && e.paneIds.includes(SUPERVISOR_PANE_ID) && e.messages.some((m) => m.text.includes('echo: stream me'))));
  });

  it('never writes workspace_agents, so it is not in /workspaces/known', () => {
    // Only the Supervisor's own row matters: other test files share this data dir and may write Workspace rows.
    const n = (db.prepare(`SELECT COUNT(*) AS n FROM workspace_agents WHERE workspace_id = ? OR root = ?`).get(SUPERVISOR_ID, supervisorCwd()) as { n: number }).n;
    assert.equal(n, 0);
    assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM supervisor_sessions`).get() as { n: number }).n, 1);
  });

  it('settings: defaults, a PATCH, validation, off refuses messages, the daily cap refuses too', async () => {
    assert.deepEqual((await call(port, 'GET', '/api/supervisor/settings')).body, SUPERVISOR_DEFAULT_SETTINGS);
    const put = await call(port, 'PUT', '/api/supervisor/settings', { headers: WRITE, body: { mode: 'read-only', caps: { perTurn: 2 } } });
    assert.equal(put.status, 200);
    assert.equal(put.body.mode, 'read-only');
    assert.equal(put.body.caps.perTurn, 2);
    assert.equal(put.body.caps.turnsPerDay, 60);
    for (const bad of [{ mode: 'loud' }, { caps: { perTurn: -1 } }, { caps: { nope: 1 } }, [1], { caps: { perTurn: 1.5 } }]) {
      assert.equal((await call(port, 'PUT', '/api/supervisor/settings', { headers: WRITE, body: bad })).status, 400);
    }
    await call(port, 'PUT', '/api/supervisor/settings', { headers: WRITE, body: { mode: 'off' } });
    assert.equal((await call(port, 'POST', '/api/supervisor/messages', { headers: WRITE, body: { text: 'x' } })).status, 409);
    await call(port, 'PUT', '/api/supervisor/settings', { headers: WRITE, body: { mode: 'on', caps: { turnsPerDay: 1 } } });
    assert.equal((await call(port, 'POST', '/api/supervisor/messages', { headers: WRITE, body: { text: 'x' } })).status, 409);
    await call(port, 'PUT', '/api/supervisor/settings', { headers: WRITE, body: { caps: { turnsPerDay: 60 } } });
    assert.equal(readSupervisorSettings().mode, 'on');
    assert.equal((await call(port, 'POST', '/api/supervisor/messages', { headers: WRITE, body: {} })).status, 400);
  });

  it('approval and interrupt answer; an unknown approval is 409; the tools bridge lists the registry', async () => {
    assert.equal((await call(port, 'POST', '/api/supervisor/interrupt', { headers: WRITE, body: {} })).status, 200);
    assert.equal((await call(port, 'POST', '/api/supervisor/approval', { headers: WRITE, body: { approvalId: 'nope', key: 'allow' } })).status, 409);
    assert.deepEqual(((await call(port, 'GET', '/api/supervisor/tools')).body.tools as { name: string }[]).map((t) => t.name), ['list_workspaces', 'read_workspace', 'read_workspace_agent', 'standup', 'list_open_cards', 'list_known_workspaces', 'list_repos', 'create_workspace', 'message_workspace_agent', 'recall', 'read_playbook', 'update_playbook', 'ask_decision', 'answer_question', 'list_data_sources', 'list_anomalies']);
    assert.equal((await call(port, 'POST', '/api/supervisor/tools/call', { headers: WRITE, body: { name: 'nope' } })).status, 404);
    assert.equal((await call(port, 'POST', '/api/supervisor/tools/call', { headers: WRITE, body: {} })).status, 400);
  });

  it('uploads take an image or text, refuse other types', async () => {
    const text = await new Promise<Reply>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/supervisor/uploads', headers: { host: `127.0.0.1:${port}`, 'content-type': 'text/plain', 'x-shephrd': '1' } }, (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(raw) }));
      });
      req.on('error', reject);
      req.end('a long paste');
    });
    assert.equal(text.status, 200);
    assert.match(text.body.path, /uploads[\\/]supervisor[\\/]/);
    const bad = await call(port, 'POST', '/api/supervisor/uploads', { headers: WRITE, body: { x: 1 } });
    assert.equal(bad.status, 415);
  });

  describe('guard (http/guard.ts, unchanged)', () => {
    const writes: [string, string][] = [['POST', '/api/supervisor/messages'], ['POST', '/api/supervisor/uploads'], ['POST', '/api/supervisor/interrupt'], ['POST', '/api/supervisor/approval'], ['PUT', '/api/supervisor/settings'], ['POST', '/api/supervisor/tools/call']];
    for (const [method, p] of writes) {
      it(`${method} ${p}: no X-Shephrd → 403, foreign Origin → 403, non-loopback Host → 403`, async () => {
        assert.equal((await call(port, method, p, { body: { text: 'x' } })).status, 403);
        assert.equal((await call(port, method, p, { headers: { ...WRITE, Origin: 'https://evil.example' }, body: { text: 'x' } })).status, 403);
        assert.equal((await call(port, method, p, { headers: WRITE, host: 'evil.example', body: { text: 'x' } })).status, 403);
      });
    }
    for (const p of ['/api/supervisor', '/api/supervisor/settings', '/api/supervisor/tools']) {
      it(`GET ${p}: non-loopback Host → 403 (rebinding), loopback → 200`, async () => {
        assert.equal((await call(port, 'GET', p, { host: 'evil.example' })).status, 403);
        assert.equal((await call(port, 'GET', p)).status, 200);
      });
    }
  });
});

describe('Supervisor hard rules and context', () => {
  it('guard: edits denied, destructive shell refused, read-only and ordinary shell allowed, other tools fall through', () => {
    for (const t of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']) assert.equal(supervisorGuardDecision(t, {})!.decision, 'deny');
    assert.equal(supervisorGuardDecision('Bash', { command: 'git push --force origin main' })!.decision, 'deny');
    assert.equal(supervisorGuardDecision('Bash', { command: 'git status' })!.decision, 'allow');
    assert.equal(supervisorGuardDecision('Bash', { command: 'gh pr list' })!.decision, 'allow');
    assert.equal(supervisorGuardDecision('Read', {}), null);
    assert.equal(supervisorGuardDecision('mcp__shephrd__merge_pr', {})?.decision, 'allow', 'its own tools are approved by the guard, not a bare allowedTools entry');
  });

  it('no bare allowedTools entry shadows canUseTool; a gated tool still reaches a gate', () => {
    assert.deepEqual(supervisorToolOptions().allowedTools, []);
    // The SDK's shadow check: any allowedTools entry without "(" is bare.
    assert.deepEqual(supervisorToolOptions().allowedTools.filter((r) => !r.includes('(')), []);
    // Edits are still refused by the PreToolUse guard and the disallow list.
    assert.equal(supervisorGuardDecision('Edit', {})?.decision, 'deny');
    assert.ok(supervisorToolOptions().disallowedTools.includes('Edit'));
  });

  it('the prompt states the hard rules', () => {
    const p = buildSupervisorPrompt();
    assert.match(p, /Hard rules/);
    for (const rule of [/never edit files/, /Never merge, deploy to production or create a repository/, /destructive ones are refused/, /shephrd plugin/]) assert.match(p, rule);
  });

  it('the prompt carries the intake rules and the planner sequence, and keeps the hard rules', () => {
    const p = buildSupervisorPrompt();
    for (const r of [/Split:/, /feature or a bug/, /Big multi-part features/, /self-contained brief/, /acceptance criteria/, /fleet-planner/, /fleet-dispatch/, /fleet-task/, /write-swift/, /emil-design-eng/, /apple-design/, /break-ui/, /Visual proof/, /1 per Workspace/]) assert.match(p, r);
    const flow = p.slice(p.indexOf('## When you lack context'));
    const at = (s: string) => flow.indexOf(s);
    const seq = ["kind: 'plan'", 'READ-ONLY planner', '[report]', 'ask_decision', 'approval ask:', "kind: 'build'"].map(at);
    assert.ok(seq.every((i) => i >= 0), 'every step is named');
    assert.deepEqual([...seq].sort((a, b) => a - b), seq, 'in order');
    assert.ok(at('## Intake') < at('Hard rules'));
  });

  it('the context lists the top 12 active Workspaces, needs-you first, and counts the rest', () => {
    const many = Array.from({ length: 15 }, (_, i) => workspace(`w${i}`, { workspaceAgent: { workspaceId: `w${i}`, harness: 'claude', sessionId: null, status: 'off', approval: null, queued: 0, queue: [], error: null, lastActivityAt: i } }));
    many[14] = workspace('quiet-but-needy', { orchestrators: [{ id: 'o', level: 'project', needsYou: true, status: 'working', lastActivityAt: 0 } as never] });
    const ctx = buildSupervisorContext({ workspaces: many }, 1_000_000);
    assert.equal(ctx.split('\n').filter((l) => l.startsWith('- ')).length, CONTEXT_WORKSPACES);
    assert.match(ctx, /- quiet-but-needy[\s\S]*1 need the user/);
    assert.match(ctx, /\(3 more Workspaces not listed\)/);
    assert.ok(!/\bw0 "/.test(ctx), 'the least active is left out');
  });

  it('the tool registry holds the builders and appends more', () => {
    const ctx = { fleet: {} as never, mode: () => 'on' as const, agents: { get: () => { throw new Error('x'); } }, userTurn: () => null, confirm: async () => false };
    const before = supervisorTools(ctx).length;
    TOOL_BUILDERS.push(() => [{ name: 'x', description: 'd', schema: {}, run: async () => ({ content: [] }) }]);
    assert.equal(supervisorTools(ctx).length, before + 1);
    TOOL_BUILDERS.pop();
  });

  it('keeps its working directory under the data dir', () => {
    assert.equal(supervisorCwd(), path.join(config.dataDir, 'supervisor'));
  });
});
