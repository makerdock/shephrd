import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import { SUPERVISOR_DEFAULT_SETTINGS, SUPERVISOR_ID, type AttentionItem, type ServerEvent, type Workspace } from '@shephrd/shared';
import { config } from '../config.ts';
import { localOnly } from '../http/guard.ts';
import { noticeOf } from '../transcripts/notice.ts';
import { assistantLine, userLine } from '../workspace-agent/acpx-backend.ts';
import { WorkspaceAgent } from '../workspace-agent/agent.ts';
import { attentionFeedId } from '../workspace-agent/routes.ts';
import { parseCardReply, relayTypedReply, supervisorLink } from '../workspace-agent/card-reply.ts';
import type { AgentBackend, BackendEvents } from '../workspace-agent/backend.ts';
import { SupervisorAgent } from './agent.ts';
import { supervisorReplyReport } from './reply.ts';
import { supervisorRouter } from './routes.ts';
import { readSupervisorState, writeSupervisorSettings } from './store.ts';

assert.ok(process.env.SHEPHRD_DATA_DIR, 'run through `npm test` (SHEPHRD_DATA_DIR must be a temp dir)');

/**
 * The Supervisor end to end, over its real routes on an ephemeral port: the user asks in chat, the Supervisor's harness
 * (a scripted fake) calls its tools the way the acpx stdio bridge does (`POST /supervisor/tools/call`), a real
 * `WorkspaceAgent` receives the instruction tagged `[from the Supervisor]`, and its reply comes back to the Supervisor as
 * `[report] <Workspace> replied: …` through the same wiring as http/routes.ts. Only the harnesses and the git clone are fake.
 */

type Reply = { status: number; body: any };
function call(port: number, method: string, p: string, body?: unknown): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      { host: '127.0.0.1', port, method, path: p, headers: { host: `127.0.0.1:${port}`, 'X-Shephrd': '1', ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}) } },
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
const until = async (fn: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
};
const toolText = (r: Reply) => (r.body.result as { content: { text: string }[] }).content[0]!.text;
const transcriptFile = (cwd: string, sessionId: string) => {
  const dir = path.join(config.claudeProjectsDir, cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${sessionId}.jsonl`);
};

describe('Supervisor end to end', () => {
  const scratch = fs.mkdtempSync(path.join(os.homedir(), 'sup-e2e-'));
  const wsRoot = path.join(scratch, 'billing');
  fs.mkdirSync(wsRoot);
  const workspace = { id: 'wE2E', name: 'billing', root: wsRoot, orchestrators: [], workspaceAgentId: null, workspaceAgent: { workspaceId: 'wE2E', harness: 'claude', sessionId: null, status: 'idle', approval: null, queued: 0, error: null, lastActivityAt: 0 }, closedSessions: [], scheduled: { reminders: [], routines: [] }, unattributed: { count: 0 } } as unknown as Workspace;
  const fleet = Object.assign(new EventEmitter(), { state: { workspaces: [workspace] } });
  const events: ServerEvent[] = [];
  fleet.on('event', (e: ServerEvent) => events.push(e));

  // The Workspace agent: real, with a harness that answers every turn into its transcript.
  const wsSeen: string[] = [];
  const wsAgent = new WorkspaceAgent(workspace.id, fleet as never, () => {});
  const wsInternal = wsAgent as unknown as { backend: AgentBackend | null; cwd: string; idleTimer: NodeJS.Timeout | null; scopedBackendEvents(): BackendEvents; start(): void };
  wsInternal.cwd = wsRoot;
  wsAgent.state.sessionId = 'sess-e2e-ws';
  wsAgent.replyRetryMs = 20;
  wsInternal.start = () => {
    if (wsInternal.backend) return;
    const ev = wsInternal.scopedBackendEvents();
    const file = transcriptFile(wsRoot, 'sess-e2e-ws');
    const turn = (text: string) => {
      wsSeen.push(text);
      setTimeout(() => {
        fs.appendFileSync(file, `${userLine(text, Date.now())}\n${assistantLine('Briefed a Session on the flaky invoice test; PR to follow.', Date.now() + 1)}\n`);
        ev.turnEnded(null);
      }, 20);
    };
    wsInternal.backend = { kind: 'acpx', supportsImages: false, start() {}, pushUser: (c: unknown) => turn(String(c)), pushSystem: turn, interrupt: async () => {}, close() {} } as AgentBackend;
  };

  // The Supervisor's harness: on the user's message it calls its tools through the bridge route, like a model would.
  let port = 0;
  const toolCalls: { name: string; status: number; text: string }[] = [];
  const reports: string[] = [];
  const cloned: string[] = [];
  const sup = new SupervisorAgent(fleet as never, (ev) => fleet.emit('event', ev), { get: (id) => { assert.equal(id, workspace.id); return wsAgent; } });
  sup.cloneDeps = {
    codeDir: () => path.join(scratch, 'code'),
    url: async (n) => `https://github.com/${n}.git`,
    clone: async (_url, parent, opts) => {
      const d = path.join(parent, opts.folder ?? 'repo');
      fs.mkdirSync(path.join(d, '.git'), { recursive: true });
      cloned.push(d);
      return d;
    },
    origin: async () => null,
    open: async () => 'w-hello',
  };
  sup.makeBackend = (ev, ctx) => {
    const file = transcriptFile(ctx.cwd, 'sess-e2e-sup');
    const tool = async (name: string, args: Record<string, unknown> = {}) => {
      const r = await call(port, 'POST', '/api/supervisor/tools/call', { name, arguments: args });
      toolCalls.push({ name, status: r.status, text: r.status === 200 ? toolText(r) : JSON.stringify(r.body) });
      return toolCalls.at(-1)!.text;
    };
    return {
      kind: 'acpx', supportsImages: false,
      start: () => queueMicrotask(() => ev.sessionReady('sess-e2e-sup')),
      pushUser: (content: unknown) => {
        const text = String(content);
        void (async () => {
          await tool('list_workspaces');
          await tool('create_workspace', { fullName: 'octocat/Hello-World' });
          await tool('message_workspace_agent', { id: workspace.id, text: 'Fix the flaky invoice test and open a PR.', requestId: 'sup-e2e1' });
          fs.appendFileSync(file, `${userLine(text, Date.now())}\n${assistantLine('Cloned Hello-World and asked billing to fix the flaky test.', Date.now() + 1)}\n`);
          ev.turnEnded(null);
        })();
      },
      pushSystem: (text: string) => {
        reports.push(text);
        ev.turnEnded(null);
      },
      interrupt: async () => {}, close() {},
    } as AgentBackend;
  };
  wsAgent.onSupervisorReply = (r) => sup.replied(r, supervisorReplyReport(fleet as never, r)); // as http/routes.ts wires it

  let server: http.Server;
  let router: ReturnType<typeof supervisorRouter>;
  before(async () => {
    writeSupervisorSettings({ mode: 'on', phoneWrites: true, caps: SUPERVISOR_DEFAULT_SETTINGS.caps });
    router = supervisorRouter(fleet as never, { agent: sup, pollMs: 50 });
    const app = express();
    app.use(express.json());
    app.use('/api', localOnly, router);
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  after(async () => {
    router.stopPolling();
    sup.stop();
    if (wsInternal.idleTimer) clearTimeout(wsInternal.idleTimer);
    await new Promise((r) => server.close(r));
    writeSupervisorSettings({ mode: 'on', phoneWrites: true, caps: SUPERVISOR_DEFAULT_SETTINGS.caps });
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  it('lists Workspaces, clones a repo the user named, instructs a Workspace agent and gets its reply back', async () => {
    const sent = await call(port, 'POST', '/api/supervisor/messages', { text: 'What is open? Clone octocat/Hello-World, and have billing fix the flaky invoice test.' });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    await until(() => reports.length >= 1);

    const [list, create, message] = toolCalls;
    assert.deepEqual(toolCalls.map((t) => [t.name, t.status]), [['list_workspaces', 200], ['create_workspace', 200], ['message_workspace_agent', 200]]);
    assert.match(list!.text, /wE2E/);
    assert.match(list!.text, /billing/);
    // Named in the user's message, so no consent card: cloned into the code folder and opened.
    assert.equal(JSON.parse(create!.text).workspaceId, 'w-hello');
    assert.deepEqual(cloned, [path.join(scratch, 'code', 'Hello-World')]);
    assert.equal(sup.state.approval, null);
    assert.equal(JSON.parse(message!.text).requestId, 'sup-e2e1');

    // The Workspace agent received the instruction tagged, and its chat shows it as a Supervisor chip.
    assert.equal(wsSeen.length, 1);
    assert.match(wsSeen[0]!, /^\[from the Supervisor\] Fix the flaky invoice test and open a PR\.\n\n\(request sup-e2e1\)$/);
    assert.equal(noticeOf(wsSeen[0]!)?.kind, 'supervisor');

    // Its reply came back to the Supervisor as a report, never as an instruction.
    assert.match(reports[0]!, /^\[report\] billing replied: Briefed a Session on the flaky invoice test; PR to follow\. \(request sup-e2e1\)\nSubject: Fix the flaky invoice test and open a PR\.(\n⚠.*)?$/);
    assert.equal(noticeOf(reports[0]!)?.kind, 'report');
    // The reply answered the instruction: nothing is left unanswered for that Workspace (the 1-unanswered cap).
    assert.equal(readSupervisorState().unanswered[workspace.id] ?? 0, 0);

    // Both writes are audited.
    const audit = (await call(port, 'GET', '/api/supervisor/audit')).body as { who: string; what: string; outcome: string; target: string }[];
    for (const what of ['create_workspace', 'message_workspace_agent']) assert.ok(audit.some((a) => a.who === 'supervisor' && a.what === what && a.outcome === 'ok'), `${what} audited: ${JSON.stringify(audit.slice(0, 4))}`);
    assert.ok(events.some((e) => e.type === 'supervisor'));
  });

  it('read-only refuses a write through the same bridge, and the Supervisor’s Needs-you feeds answer for `supervisor`', async () => {
    assert.equal((await call(port, 'PUT', '/api/supervisor/settings', { mode: 'read-only' })).status, 200);
    const r = await call(port, 'POST', '/api/supervisor/tools/call', { name: 'message_workspace_agent', arguments: { id: workspace.id, text: 'again' } });
    assert.equal(r.status, 200);
    assert.match(toolText(r), /read-only/);
    assert.equal(wsSeen.length, 1, 'nothing more reached the Workspace agent');
    // The Supervisor's Needs-you feeds (list, snoozed, cleared, recovering) are read for `supervisor`, not a 404.
    assert.equal(attentionFeedId(fleet as never, SUPERVISOR_ID), SUPERVISOR_ID);
    assert.equal(attentionFeedId(fleet as never, workspace.id), workspace.id);
    assert.equal(attentionFeedId(fleet as never, 'nope'), null);
  });
});

/**
 * The restructured Supervisor (T1–T8) end to end: one batched thought with two asks becomes two instructions with subjects,
 * one of them a plan request to a read-only planner; the planner's reply returns and the user's pick leads to a build
 * instruction; a reply whose turn was shared with a user message is flagged with the instruction's subject; and a typed
 * card reply reaches the Supervisor chat. Two Workspaces (the 1-unanswered cap is per Workspace), real Workspace agents.
 */
describe('Supervisor restructure end to end', () => {
  const scratch = fs.mkdtempSync(path.join(os.homedir(), 'sup-e2e2-'));
  const mkWorkspace = (id: string, name: string) => {
    const root = path.join(scratch, name);
    fs.mkdirSync(root);
    return { id, name, root, orchestrators: [], workspaceAgentId: null, workspaceAgent: { workspaceId: id, harness: 'claude', sessionId: null, status: 'idle', approval: null, queued: 0, error: null, lastActivityAt: 0 }, closedSessions: [], scheduled: { reminders: [], routines: [] }, unattributed: { count: 0 } } as unknown as Workspace;
  };
  const billing = mkWorkspace('wR1', 'billing');
  const web = mkWorkspace('wR2', 'web');
  const fleet = Object.assign(new EventEmitter(), { state: { workspaces: [billing, web] } });

  // Real Workspace agents; each answers per `answers` unless `manual` (the test ends the turn itself).
  const seen: Record<string, string[]> = { wR1: [], wR2: [] };
  const answers: Record<string, string> = { wR1: 'Approach A: CSS variables. Approach B: a theme provider. I recommend A.', wR2: 'Redirect fixed in a Session; PR to follow.' };
  const manual = new Set<string>();
  const agents = new Map<string, WorkspaceAgent>();
  const internals = new Map<string, { backend: AgentBackend | null; cwd: string; idleTimer: NodeJS.Timeout | null; scopedBackendEvents(): BackendEvents; start(): void }>();
  for (const ws of [billing, web]) {
    const agent = new WorkspaceAgent(ws.id, fleet as never, () => {});
    const internal = agent as unknown as ReturnType<typeof internals.get> & object;
    internal.cwd = ws.root!;
    agent.state.sessionId = `sess-e2e2-${ws.id}`;
    agent.replyRetryMs = 20;
    internal.start = () => {
      if (internal.backend) return;
      const ev = internal.scopedBackendEvents();
      const file = transcriptFile(ws.root!, `sess-e2e2-${ws.id}`);
      const turn = (text: string) => {
        seen[ws.id]!.push(text);
        if (manual.has(ws.id)) return;
        setTimeout(() => {
          fs.appendFileSync(file, `${userLine(text, Date.now())}\n${assistantLine(answers[ws.id]!, Date.now() + 1)}\n`);
          ev.turnEnded(null);
        }, 20);
      };
      internal.backend = { kind: 'acpx', supportsImages: false, start() {}, pushUser: (c: unknown) => turn(String(c)), pushSystem: turn, interrupt: async () => {}, close() {} } as AgentBackend;
    };
    agents.set(ws.id, agent);
    internals.set(ws.id, internal);
  }

  // The Supervisor's scripted harness: what it does on each message it receives.
  let port = 0;
  const calls: { name: string; text: string }[] = [];
  const inbox: string[] = [];
  let script: (text: string, tool: (name: string, args?: Record<string, unknown>) => Promise<string>) => Promise<void> = async () => {};
  const sup = new SupervisorAgent(fleet as never, (ev) => fleet.emit('event', ev), { get: (id) => agents.get(id)! });
  sup.makeBackend = (ev, ctx) => {
    const file = transcriptFile(ctx.cwd, 'sess-e2e2-sup');
    const tool = async (name: string, args: Record<string, unknown> = {}) => {
      const r = await call(port, 'POST', '/api/supervisor/tools/call', { name, arguments: args });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      calls.push({ name, text: toolText(r) });
      return calls.at(-1)!.text;
    };
    const handle = (text: string) => {
      inbox.push(text);
      void (async () => {
        await script(text, tool);
        fs.appendFileSync(file, `${userLine(text, Date.now())}\n${assistantLine('ok', Date.now() + 1)}\n`);
        ev.turnEnded(null);
      })();
    };
    return { kind: 'acpx', supportsImages: false, start: () => queueMicrotask(() => ev.sessionReady('sess-e2e2-sup')), pushUser: (c: unknown) => handle(String(c)), pushSystem: (t: string) => handle(t), interrupt: async () => {}, close() {} } as AgentBackend;
  };
  for (const a of agents.values()) a.onSupervisorReply = (r) => sup.replied(r, supervisorReplyReport(fleet as never, r));

  let server: http.Server;
  let router: ReturnType<typeof supervisorRouter>;
  const savedLink = { ...supervisorLink };
  before(async () => {
    writeSupervisorSettings({ mode: 'on', phoneWrites: true, caps: SUPERVISOR_DEFAULT_SETTINGS.caps });
    router = supervisorRouter(fleet as never, { agent: sup, pollMs: 50 });
    const app = express();
    app.use(express.json());
    app.use('/api', localOnly, router);
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
    supervisorLink.deliver = (m) => sup.send(m);
  });
  after(async () => {
    Object.assign(supervisorLink, savedLink);
    router.stopPolling();
    sup.stop();
    for (const i of internals.values()) if (i.idleTimer) clearTimeout(i.idleTimer);
    await new Promise((r) => server.close(r));
    writeSupervisorSettings({ mode: 'on', phoneWrites: true, caps: SUPERVISOR_DEFAULT_SETTINGS.caps });
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  const reportsFor = (re: RegExp) => inbox.filter((m) => m.startsWith('[report]') && re.test(m));

  it('a batched thought with two asks becomes two instructions with subjects; one asks for a plan and its reply returns', async () => {
    script = async (text, tool) => {
      if (!text.startsWith('Add dark mode')) return;
      await tool('message_workspace_agent', { id: billing.id, kind: 'plan', subject: 'Dark mode for billing', requestId: 'sup-plan1', text: 'Dark mode for the billing screens: list the approaches and recommend one.' });
      await tool('message_workspace_agent', { id: web.id, subject: 'Fix login redirect', requestId: 'sup-web1', text: 'Fix the login redirect loop and open a PR.' });
    };
    assert.equal((await call(port, 'POST', '/api/supervisor/messages', { text: 'Add dark mode to billing and fix the login redirect on web.' })).status, 200);
    await until(() => reportsFor(/billing replied/).length >= 1 && reportsFor(/web replied/).length >= 1);

    assert.deepEqual(calls.map((c) => c.name), ['message_workspace_agent', 'message_workspace_agent']);
    // Two instructions, each with its subject; the plan one is headed as a READ-ONLY planner request.
    assert.equal(seen.wR1!.length, 1);
    assert.match(seen.wR1![0]!, /^\[from the Supervisor\] \[kind: plan\] Start a READ-ONLY planner Session/);
    assert.match(seen.wR1![0]!, /\[subject: Dark mode for billing\]/);
    assert.match(seen.wR2![0]!, /^\[from the Supervisor\] \[subject: Fix login redirect\]\n\nFix the login redirect loop and open a PR\./);
    // The planner's reply returns to the Supervisor with the subject, unflagged.
    const [plan] = reportsFor(/billing replied/);
    assert.match(plan!, /^\[report\] billing replied: Approach A: CSS variables\. Approach B: a theme provider\. I recommend A\. \(request sup-plan1\)\nSubject: Dark mode for billing$/);
    assert.match(reportsFor(/web replied/)[0]!, /\nSubject: Fix login redirect$/);
  });

  it('a pick on the approaches leads to a build instruction', async () => {
    script = async (text, tool) => {
      if (text.startsWith('Re: Which dark mode approach?')) {
        await tool('message_workspace_agent', { id: billing.id, subject: 'Dark mode (CSS variables)', requestId: 'sup-build1', text: 'Build dark mode for billing with CSS variables (approach A) and open a PR.' });
      }
    };
    assert.equal((await call(port, 'POST', '/api/supervisor/messages', { text: 'Re: Which dark mode approach? (approval ask:req_pick) — A: CSS variables' })).status, 200);
    await until(() => reportsFor(/\(request sup-build1\)/).length >= 1);
    assert.equal(seen.wR1!.length, 2);
    assert.ok(!/\[kind:/.test(seen.wR1![1]!), 'a plain build carries no kind header');
    assert.match(seen.wR1![1]!, /\[subject: Dark mode \(CSS variables\)\]/);
    assert.match(reportsFor(/sup-build1/)[0]!, /Subject: Dark mode \(CSS variables\)$/);
  });

  it('a reply from a turn shared with a user message is flagged with the instruction\'s subject', async () => {
    manual.add(web.id);
    script = async (text, tool) => {
      if (text.startsWith('Also add tests')) await tool('message_workspace_agent', { id: web.id, subject: 'Tests for the redirect fix', requestId: 'sup-mixed1', text: 'Add tests for the redirect fix.' });
    };
    assert.equal((await call(port, 'POST', '/api/supervisor/messages', { text: 'Also add tests for the web redirect.' })).status, 200);
    await until(() => seen.wR2!.length >= 2);
    // The user types into the same Workspace agent before the turn ends, so the one turn answers both.
    agents.get(web.id)!.send('quick question: which branch is this on?');
    await until(() => seen.wR2!.length >= 3);
    const file = transcriptFile(web.root!, `sess-e2e2-${web.id}`);
    fs.appendFileSync(file, `${assistantLine('Branch fix/redirect; tests added.', Date.now())}\n`);
    internals.get(web.id)!.scopedBackendEvents().turnEnded(null);
    await until(() => reportsFor(/sup-mixed1/).length >= 1);
    const [mixed] = reportsFor(/sup-mixed1/);
    assert.match(mixed!, /\nSubject: Tests for the redirect fix\n⚠ This reply may not answer request sup-mixed1 \(its turn also handled other messages\); do not treat it as the answer, ask again\.$/);
    manual.delete(web.id);
  });

  it('a typed card reply reaches the Supervisor chat with the card\'s context and a card-scoped request id', async () => {
    const before = inbox.length;
    const item = { id: 'blocked:t9', workspaceId: billing.id, kind: 'blocked', title: 'Dark mode: which palette?', summary: 'The Session needs a palette choice.', orchestratorId: 'tab9', requestId: 'req_card', options: [], actions: ['answer', 'dismiss'] } as unknown as AttentionItem;
    const tag = parseCardReply(`Re: ${item.title} (blocked ${item.id}) — Use the brand palette`);
    assert.ok(tag);
    script = async () => {};
    assert.equal(relayTypedReply(fleet as never, item, tag, 'c-e2e'), 'supervisor');
    await until(() => inbox.length > before);
    const m = inbox.at(-1)!;
    assert.match(m, /^Re: Dark mode: which palette\? \(blocked blocked:t9\) — Use the brand palette\n/);
    assert.ok(m.includes('Workspace: billing (wR1)') && m.includes('Summary: The Session needs a palette choice.'));
    assert.match(m, /requestId "card-[0-9a-f]{10}"/);
    assert.ok(!m.includes('requestId "req_card"'));
    // The same submit again is a duplicate and messages nothing.
    assert.equal(relayTypedReply(fleet as never, item, tag, 'c-e2e'), 'duplicate');
  });
});
