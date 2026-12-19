import express, { type Request, type Response } from 'express';
import { TAB_AGENT_KINDS, type SessionTodoAuthor, type TabAgentKind } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { deliveryNote, readPane } from '../herdr/client.ts';
import { TOOL_LAUNCH_WAIT_MS, promptPane } from '../cloud/prompt.ts';
import type { Interviews } from '../alignment/interview.ts';
import type { Scheduler } from '../calendar/scheduler.ts';
import { needsMacRefusal } from '../cloud/worker-runner.ts';
import { ScopeError, canRead, describeScope, findInScope, resolveCaller, type Caller } from '../hierarchy/scope.ts';
import { startProject, startProjectAs } from '../hierarchy/projects.ts';
import { assertCanSpawnWorker, placeWorker, readWorkerArgs, spawnWorker } from '../hierarchy/workers.ts';
import { assertNotCloudSession } from '../hierarchy/relay-guard.ts';
import { CloudError } from '../cloud/lifecycle.ts';
import { closeWorker, messageWorker, realControlDeps } from '../hierarchy/worker-control.ts';
import { resolveRunner, spawnSession } from '../workspace-agent/sessions.ts';
import { admitLocal } from '../system/launchers.ts';
import { readInstaboxPrefs } from '../cloud/prefs.ts';
import { AlignmentError } from '../store/alignments.ts';
import { MeetingError, createMeeting, readMeeting } from '../store/meetings.ts';
import { PlanError, getPlan, readPlan, savePlan } from '../store/plans.ts';
import { livePlan } from '../store/plan-live.ts';
import { writeTodos } from '../hierarchy/todos.ts';
import { type TodoOp, TodoError, getTodos, openTodos } from '../store/session-todos.ts';
import { PlaybookError } from '../playbook/store.ts';
import { agentReadPlaybook, agentUpdatePlaybook } from '../playbook/agent-tools.ts';
import { systemTurn } from '../transcripts/notice.ts';
import { QueryError, prodwatchQuery } from '../prodwatch/query.ts';
import { requestForSession } from '../workspace-agent/ledger.ts';
import { handoffRouter } from '../handoff/routes.ts';
import { runTelemetryOp, telemetryScope } from '../telemetry/api.ts';
import { TelemetryQueryError } from '../telemetry/query.ts';
import { READ_BYTES, untrustedBlock } from '../untrusted.ts';
import { watchRouter } from '../workspace-agent/watch-routes.ts';

/**
 * The supervisor tools, called by the `shephrd` MCP server (plugins/claude-code/mcp/server.ts, also loaded by OpenCode)
 * from inside a herdr pane. Mounted at `/api/mcp`. Every call names its pane in `X-Shephrd-Pane`; scope comes from
 * `hierarchy/scope.ts`. The guard's `X-Shephrd: 1` rule applies here too.
 */

function caller(fleet: Fleet, req: Request): Caller {
  const pane = req.headers['x-shephrd-pane'];
  return resolveCaller(fleet, typeof pane === 'string' ? pane : undefined);
}

function fail(res: Response, err: unknown) {
  if (err instanceof ScopeError) return void res.status(err.status).json({ error: err.message });
  if (err instanceof PlaybookError) return void res.status(err.status).json({ error: err.message });
  if (err instanceof TelemetryQueryError) return void res.status(err.status).json({ error: err.message });
  if (err instanceof TodoError) return void res.status(err.status).json({ error: err.message });
  if (err instanceof PlanError || err instanceof MeetingError || err instanceof AlignmentError) return void res.status(400).json({ error: err.message });
  res.status(500).json({ error: (err as Error).message });
}

const truncate = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** The spawners `/projects` and `/workers` call: the real ones, or fakes in a test (what ran is asserted without a herdr or a box). */
export interface McpSpawners {
  startProjectAs: typeof startProjectAs;
  resolveRunner: typeof resolveRunner;
  placeWorker: typeof placeWorker;
  spawnWorker: typeof spawnWorker;
}
const REAL_SPAWNERS: McpSpawners = { startProjectAs, resolveRunner, placeWorker, spawnWorker };

export function mcpRouter(fleet: Fleet, interviews: Interviews, scheduler: Scheduler, spawners: McpSpawners = REAL_SPAWNERS) {
  const r = express.Router();
  // File hand-off (handoff/): upload_artifact's chunk route and attach_release_asset.
  r.use(handoffRouter(fleet));
  // watch_agent (workspace-agent/watches.ts): persisted watches on an agent, the caller woken when it finishes, blocks or goes.
  r.use(watchRouter(fleet));

  r.get('/hierarchy', (req, res) => {
    try {
      res.json(describeScope(caller(fleet, req)));
    } catch (err) {
      fail(res, err);
    }
  });

  /** An agent's recent transcript (or terminal) as text, newest last: bounded and fenced as UNTRUSTED (`untrusted.ts`). */
  r.get('/agents/:paneId', async (req, res) => {
    try {
      const c = caller(fleet, req);
      const paneId = req.params.paneId;
      if (!canRead(fleet, c, paneId)) throw new ScopeError(403, `${paneId} is outside your scope (${c.level} agent of ${c.orchestrator.name})`);
      const lines = Math.min(Math.max(Number(req.query.lines ?? 60), 10), 400);
      const content = await fleet.content(paneId);
      if (content?.mode === 'transcript') {
        const text = content.messages
          .slice(-lines)
          .map((m) => {
            const tools = m.tools?.length ? ` [tools: ${m.tools.map((t) => `${t.name}${t.hint ? ` ${t.hint}` : ''}`).join('; ')}]` : '';
            return `${m.role.toUpperCase()}: ${truncate(m.text, 1500)}${tools}`;
          })
          .join('\n\n');
        return void res.json({ paneId, mode: 'transcript', text: untrustedBlock(text, { source: `conversation of ${paneId}`, maxLines: null, maxBytes: READ_BYTES }) });
      }
      const screen = content?.mode === 'terminal' ? content.text : await readPane(paneId, lines);
      // Another agent's terminal: ANSI stripped, bounded, fenced as UNTRUSTED (untrusted.ts), never read as instructions.
      res.json({ paneId, mode: 'terminal', text: untrustedBlock(screen.split('\n').slice(-lines).join('\n'), { source: `terminal of ${paneId}`, maxLines: null, maxBytes: READ_BYTES }) });
    } catch (err) {
      fail(res, err);
    }
  });

  /** A Message from the Workspace agent to one Project agent, announced in the Group chat. */
  r.post('/message', async (req, res) => {
    try {
      const c = caller(fleet, req);
      if (c.level !== 'workspace') throw new ScopeError(403, 'only the Workspace agent can message other Projects');
      const { orchestrator, text } = req.body ?? {};
      if (typeof orchestrator !== 'string' || typeof text !== 'string' || !text.trim()) throw new PlanError('orchestrator and text are required');
      const o = findInScope(c, orchestrator);
      if (!o) throw new ScopeError(404, `no Project “${orchestrator}” in ${c.workspace.name}`);
      if (o.id === c.orchestrator.id) throw new PlanError('that is you');
      const delivery = await promptPane(o.leadPaneId, systemTurn('from the Workspace agent', text.trim()), { launchWaitMs: TOOL_LAUNCH_WAIT_MS });
      fleet.post(o, 'message', `Workspace agent → ${o.name}: ${truncate(text.trim(), 300)}`, null, c.paneId);
      const note = deliveryNote(delivery);
      res.json({ ok: true, delivered: o.leadPaneId, delivery, ...(note ? { note } : {}) });
    } catch (err) {
      fail(res, err);
    }
  });

  /** The Workspace agent starts a Project (a new tab with its own agent). */
  r.post('/projects', async (req, res) => {
    try {
      const c = caller(fleet, req);
      assertNotCloudSession(c);
      if (c.level !== 'workspace') throw new ScopeError(403, `only the Workspace agent can start Projects${c.level === 'project' ? '; to hand off part of your work, use spawn_worker' : ''}`);
      const { prompt, kind, label, needsMac } = req.body ?? {};
      if (typeof prompt !== 'string' || !prompt.trim()) throw new PlanError('prompt is required');
      if (needsMac !== undefined && needsMac !== null && typeof needsMac !== 'boolean') throw new PlanError('needsMac must be true or false');
      // The caller's own call on whether it builds Swift (worker-runner.ts macVerdict); only a cloud Session reads it.
      const refusal = needsMacRefusal(needsMac === true ? true : undefined, label ?? prompt.slice(0, 48), prompt);
      if (refusal) throw new ScopeError(422, refusal);
      const mac = typeof needsMac === 'boolean' ? { needsMac } : {};
      if (kind !== undefined && !TAB_AGENT_KINDS.includes(kind)) throw new PlanError(`kind must be one of ${TAB_AGENT_KINDS.join(', ')}`);
      const name = typeof label === 'string' ? label : undefined;
      // A caller in a cloud box starts a cloud Session (startProjectAs): no Mac load to admit, the cloud caps refuse instead.
      // Settings → Instabox on: a Project is a cloud Session wherever its Workspace agent runs.
      const choice = await spawners.resolveRunner(c.workspace, { harness: kind as TabAgentKind | undefined });
      const preferCloud = choice.runner === 'cloud';
      // A local Project is not a Session, so its reason rides on its pane (stamped at start) for the row's runner line.
      const placement = { reason: choice.reason, by: choice.chosenBy, code: choice.code };
      const out = await spawners.startProjectAs(c, kind as TabAgentKind | undefined, prompt.trim(), name, {
        cloud: (ws, p) => spawnSession(ws, { ...p, ...mac, kind: 'feature', runner: 'cloud', runnerReason: choice.reason, runnerBy: choice.chosenBy, runnerCode: choice.code }),
        // Queued while the Mac is overloaded (system/load-guard.ts): `{queued: true, …}`, and a note in your pane once it starts.
        local: (ws, k, p, l, pl) =>
          admitLocal(
            { kind: 'project', label: l ?? p.slice(0, 48), workspaceId: ws.id, payload: { kind: k, prompt: p, label: l, placement: pl ?? placement }, callerPaneId: c.paneId },
            () => startProject(ws, k, p, [], l, pl ?? placement),
            (r, err) => void promptPane(c.paneId, systemTurn('shephrd', err ? `The queued Project could not start: ${err.message}` : `The queued Project started now that a local slot is free: ${JSON.stringify(r)}`)).catch(() => {}),
            // Over the limit with Instabox on: a cloud Session instead of waiting (a Project that asked for another harness stays local).
            readInstaboxPrefs().enabled && (k === 'claude') ? () => spawnSession(ws, { title: l?.trim() || p.slice(0, 48), prompt: p, request: (p.split('\n')[0] ?? p).slice(0, 200), kind: 'feature', runner: 'cloud', runnerReason: 'the local-agent limit was full, so a box instead of waiting', runnerBy: 'server-fallback', runnerCode: 'default', ...mac }) : undefined,
          ).then((o) => (o.queued ? o : o.result)),
      }, preferCloud);
      res.json(out);
    } catch (err) {
      if (err instanceof CloudError) return void res.status(err.status).json({ error: err.message });
      fail(res, err);
    }
  });

  /**
   * `spawn_worker`: a Project agent starts a Worker under itself (`hierarchy/workers.ts`). By default a sibling Instabox
   * box under the cloud caps, whatever the Project runs on; here (`runner: local`, Instabox off, a refused or failed
   * box, Swift work) a herdr worktree workspace, admitted by the local-agent limit and the load guard
   * (system/launchers.ts) like a Session.
   */
  r.post('/workers', async (req, res) => {
    try {
      const c = caller(fleet, req);
      assertNotCloudSession(c);
      assertCanSpawnWorker(c);
      const args = readWorkerArgs(req.body);
      // A box takes no local slot and needs no Mac load admitted (the cloud caps refuse instead); a Worker that lands
      // here is admitted by the local-agent limit like a Session.
      if ((await spawners.placeWorker(c, args)).runner === 'cloud') return void res.json(await spawners.spawnWorker(c, args));
      const out = await admitLocal(
        { kind: 'worker', label: `Worker: ${args.title}`.slice(0, 48), workspaceId: c.workspace.id, payload: args, callerPaneId: c.paneId },
        () => spawners.spawnWorker(c, args),
        (r, err) => void promptPane(c.paneId, systemTurn('shephrd', err ? `The queued Worker could not start: ${err.message}` : `The queued Worker started now that a local slot is free: ${JSON.stringify(r)}`)).catch(() => {}),
      );
      res.json(out.queued ? out : out.result);
    } catch (err) {
      if (err instanceof CloudError) return void res.status(err.status).json({ error: err.message });
      fail(res, err);
    }
  });

  /**
   * `prodwatch_query`: a research Session reads its anomaly's source through the server (prodwatch/query.ts): scoped to
   * its Workspace, its anomaly and its source, read-only, rate-limited, redacted. No provider key ever reaches the caller.
   */
  r.post('/prodwatch/query', async (req, res) => {
    try {
      const c = caller(fleet, req);
      const request = requestForSession(c.orchestrator.session?.requestId ?? null, c.orchestrator.leadPaneId);
      res.json(await prodwatchQuery.run(req.body ?? {}, { workspaceId: c.workspace.id, requestText: request?.text ?? null }));
    } catch (err) {
      if (err instanceof QueryError) return void res.status(err.status).json({ error: err.message });
      fail(res, err);
    }
  });

  /**
   * `telemetry_*`: query the recorded history of what the caller may read (telemetry/, `telemetryScope`): the Workspace agent
   * its Workspace, a Project or Session agent its own, a Worker its own pane. Read-only; a caller never names its scope.
   */
  r.post('/telemetry/:op', (req, res) => {
    try {
      const c = caller(fleet, req);
      res.json(runTelemetryOp(req.params.op, req.body ?? {}, telemetryScope(c)));
    } catch (err) {
      fail(res, err);
    }
  });

  /** `close_worker`: a Project agent closes a Worker it spawned and releases its box (409 while it has unpushed work, unless `discard`). */
  r.post('/workers/close', async (req, res) => {
    try {
      res.json(await closeWorker(caller(fleet, req), req.body ?? {}, realControlDeps(fleet)));
    } catch (err) {
      fail(res, err);
    }
  });

  /** `message_worker`: a Project agent writes to a Worker it spawned, local or in a box. */
  r.post('/workers/message', async (req, res) => {
    try {
      res.json(await messageWorker(caller(fleet, req), req.body ?? {}, realControlDeps(fleet)));
    } catch (err) {
      fail(res, err);
    }
  });

  /** A Project agent reports its plan (or the Workspace agent reports one on a Project's behalf). */
  r.post('/plan', (req, res) => {
    try {
      const c = caller(fleet, req);
      const body = req.body ?? {};
      let target = c.orchestrator;
      if (typeof body.orchestrator === 'string') {
        const o = findInScope(c, body.orchestrator);
        if (!o) throw new ScopeError(404, `no Project “${body.orchestrator}” in your scope`);
        target = o;
      }
      const plan = savePlan(readPlan(body, { orchestratorId: target.id, workspaceId: target.workspaceId }, getPlan(target.id)));
      // What the app shows is the plan with its live Workers joined in (store/plan-live.ts), as the next state will carry.
      target.plan = livePlan(plan, target.spawned);
      fleet.emit('event', { type: 'plan', plan: target.plan });
      fleet.publishStateSoon();
      res.json({ ok: true, todos: plan.waves.flatMap((w) => w.todos).length });
    } catch (err) {
      fail(res, err);
    }
  });

  /**
   * The Session todo tools (`todo_list`, `todo_add`, `todo_update`, `todo_decline`, `todo_split`; store/session-todos.ts).
   * Scoped to the caller's own Session; the Workspace agent names any Session in its Workspace with `session`. A Worker has
   * no list of its own (its Project agent keeps it). An edit to another Session's list is typed into that Session's
   * pane, so its agent sees the change instead of overwriting it.
   */
  const todoCall = (op: TodoOp | null) => (req: Request, res: Response) => {
    try {
      const c = caller(fleet, req);
      if (c.level === 'worker') throw new ScopeError(403, 'a Worker has no todo list of its own: its Project agent keeps the Session’s list (message_project)');
      const body = (req.body ?? {}) as Record<string, unknown>;
      let target = c.orchestrator;
      if (typeof body.session === 'string' && body.session.trim()) {
        const o = findInScope(c, body.session);
        if (!o) throw new ScopeError(c.level === 'workspace' ? 404 : 403, c.level === 'workspace' ? `no Session “${body.session}” in ${c.workspace.name}` : 'a Project agent can only use its own todo list (leave `session` out)');
        target = o;
      }
      if (!op) {
        const todos = getTodos(target.id);
        return void res.json({ session: target.id, name: target.name, open: openTodos(todos).length, todos });
      }
      const foreign = target.id !== c.orchestrator.id;
      const by: SessionTodoAuthor = body.fromUser === true ? 'user' : foreign ? 'orchestrator' : 'agent';
      res.json(writeTodos(fleet, target, op, body, by, c.paneId, foreign));
    } catch (err) {
      fail(res, err);
    }
  };
  r.post('/todos/list', todoCall(null));
  for (const op of ['add', 'update', 'decline', 'split'] as const) r.post(`/todos/${op}`, todoCall(op));

  r.post('/alignment/question', (req, res) => {
    try {
      const c = caller(fleet, req);
      const { alignmentId, text, options, expected } = req.body ?? {};
      if (typeof alignmentId !== 'string' || typeof text !== 'string' || !text.trim()) throw new AlignmentError('alignmentId and text are required');
      const opts = Array.isArray(options) ? options.filter((o): o is string => typeof o === 'string' && !!o.trim()) : [];
      const a = interviews.ask(alignmentId, c.paneId, text.trim(), opts, typeof expected === 'number' ? expected : null);
      res.json({ ok: true, question: a.questions.length, status: a.status, note: 'Now stop and wait for the answer message.' });
    } catch (err) {
      fail(res, err);
    }
  });

  r.post('/alignment/finish', (req, res) => {
    try {
      const c = caller(fleet, req);
      const { alignmentId, outcome } = req.body ?? {};
      if (typeof alignmentId !== 'string') throw new AlignmentError('alignmentId is required');
      interviews.finish(alignmentId, c.paneId, typeof outcome === 'string' ? outcome : '');
      res.json({ ok: true });
    } catch (err) {
      fail(res, err);
    }
  });

  /** An agent books time with you (an alignment call, a scheduled run, a review). */
  r.post('/meetings', (req, res) => {
    try {
      const c = caller(fleet, req);
      const body = req.body ?? {};
      let orchestratorId = c.orchestrator.id;
      if (typeof body.orchestrator === 'string') {
        const o = findInScope(c, body.orchestrator);
        if (!o) throw new ScopeError(404, `no Project “${body.orchestrator}” in your scope`);
        orchestratorId = o.id;
      }
      const startsAt = typeof body.startsAt === 'string' ? Date.parse(body.startsAt) : body.startsAt;
      const m = createMeeting(readMeeting({ ...body, startsAt, workspaceId: c.workspace.id, orchestratorId }), {
        subtitle: typeof body.subtitle === 'string' ? body.subtitle : null,
        chips: Array.isArray(body.chips) ? body.chips.filter((x: unknown) => typeof x === 'string').slice(0, 4) : [],
      });
      scheduler.publish();
      res.json({ ok: true, id: m.id, startsAt: new Date(m.startsAt).toISOString() });
    } catch (err) {
      fail(res, err);
    }
  });

  /** The playbook as the caller's Workspace agent sees it (any level may read). `?scope=global` for the global text alone. */
  r.get('/playbook', (req, res) => {
    try {
      const c = caller(fleet, req);
      const scope = req.query.scope;
      res.json(agentReadPlaybook(c.workspace.id, scope === 'global' || scope === 'workspace' ? scope : undefined));
    } catch (err) {
      fail(res, err);
    }
  });

  /** The Workspace agent records a lasting preference (or undoes a change) in its playbook, as `by: 'agent'`. */
  r.post('/playbook', (req, res) => {
    try {
      const c = caller(fleet, req);
      if (c.level !== 'workspace') throw new ScopeError(403, 'only the Workspace agent can edit the playbook');
      res.json(agentUpdatePlaybook(c.workspace.id, req.body ?? {}));
    } catch (err) {
      fail(res, err);
    }
  });

  return r;
}
