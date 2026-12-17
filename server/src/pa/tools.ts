import express, { type Response } from 'express';
import { REVIVE_REQUEST, type Agent, type FeedKind, type Orchestrator, type PaOrigin, type Workspace } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { HerdrError, readPane } from '../herdr/client.ts';
import { promptPane } from '../cloud/prompt.ts';
import { READ_BYTES, untrustedBlock } from '../untrusted.ts';

/**
 * Shephrd's tool set for the PA, as HTTP endpoints under `/api/pa/tools`. The PA reaches them through the stdio
 * MCP server in `mcp.ts`, which acpx loads into its session; they sit behind `http/guard.ts` like every other
 * route. The PA uses these first and falls back to its raw shell and the herdr CLI only when they can't do the job.
 *
 * Sends are announced in the Group chat as `pa-action` posts, tagged with the turn's origin, so the Standing
 * instructions can be checked there. Nothing here enforces them (docs/adr/0003).
 */

/** The kinds `post_update` may write. `pr` stays with the transcript poll, which knows the PR's URL. */
const UPDATE_KINDS: readonly FeedKind[] = ['progress', 'needs-you', 'run-done'];
const MAX_LINES = 500;

/** Keep the end of a long text, as the Group chat does for what an agent is asking. */
const tail = (s: string, n: number) => (s.length > n ? `…${s.slice(-(n - 1))}` : s);

class ToolError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

function fail(res: Response, err: unknown) {
  const status = err instanceof ToolError ? err.status : err instanceof HerdrError && err.code === 'socket' ? 503 : 500;
  res.status(status).json({ error: (err as Error).message });
}

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/** An Orchestrator by tab id, Lead pane id, or channel name (case-insensitive). */
function findOrchestrator(fleet: Fleet, ref: string): { ws: Workspace; o: Orchestrator } {
  const want = ref.replace(/^#/, '').toLowerCase();
  for (const pass of ['id', 'name'] as const) {
    for (const ws of fleet.state.workspaces) {
      for (const o of ws.orchestrators) {
        const hit = pass === 'id' ? o.id === ref || o.leadPaneId === ref : o.name.toLowerCase() === want;
        if (hit) return { ws, o };
      }
    }
  }
  throw new ToolError(`No Orchestrator matches "${ref}". Call list_agents for the ids and names.`, 404);
}

/** The Lead agent, or the member whose `@handle` is `handle`. */
function member(o: Orchestrator, handle: string): Agent {
  if (!handle) return o.agents[0]!;
  const h = handle.replace(/^@/, '');
  const a = o.agents.find((x) => x.handle === h);
  if (!a) throw new ToolError(`${o.name} has no agent @${h}. Its members: ${o.agents.map((x) => `@${x.handle}`).join(', ')}.`, 404);
  return a;
}

function agentView(a: Agent, lead: boolean) {
  return {
    paneId: a.paneId,
    handle: a.handle,
    kind: a.kind,
    status: a.status,
    topic: a.topic,
    // Members of the channel: the Lead agent gets Messages; Co-located agents are reached by @handle.
    role: lead ? 'lead' : 'co-located',
    lastActivityAt: a.lastActivityAt ? new Date(a.lastActivityAt).toISOString() : null,
  };
}

function orchestratorView(o: Orchestrator) {
  return {
    id: o.id,
    name: o.name,
    status: o.status,
    needsYou: o.needsYou,
    verdict: o.verdict ? { verdict: o.verdict.correction ?? o.verdict.verdict, confidence: o.verdict.confidence, fact: o.verdict.fact } : null,
    spawnCount: o.spawnCount,
    agents: o.agents.map((a, i) => agentView(a, i === 0)),
    // Spawned agents (planners, task agents) carry a Parent stamp naming this Orchestrator. They are not
    // channel members; reach one with read_pane on its paneId. In-process planners have no pane.
    spawned: o.spawned.map((s) => ({ paneId: s.paneId, workspaceId: s.workspaceId, kind: s.kind, role: s.role, status: s.status, topic: s.topic })),
  };
}

/**
 * @param origin the in-flight PA turn's origin. With no turn in flight the call didn't come from a prompt of
 *   yours, so it counts as unprompted.
 */
export function paToolsRouter(fleet: Fleet, origin: () => PaOrigin) {
  const r = express.Router();

  const announce = (ws: Workspace, o: Orchestrator, text: string, detail: string) => {
    const tag = origin();
    fleet.postPa(ws.id, 'pa-action', text, tail(detail, 1200), tag, o);
  };

  /** `?workspaceId=` narrows to one Workspace. */
  r.get('/agents', (req, res) => {
    const only = str(req.query.workspaceId);
    const workspaces = fleet.state.workspaces.filter((w) => !only || w.id === only);
    if (only && workspaces.length === 0) return void fail(res, new ToolError(`No Workspace ${only}.`, 404));
    res.json({
      herdrConnected: fleet.state.herdrConnected,
      workspaces: workspaces.map((w) => ({
        id: w.id,
        name: w.name,
        root: w.root,
        unattributed: w.unattributed,
        orchestrators: w.orchestrators.map(orchestratorView),
      })),
    });
  });

  /** `?paneId=` (any herdr pane, Spawned agents' included) or `?orchestrator=` (its Lead agent), and `lines`. */
  r.get('/pane', async (req, res) => {
    try {
      const orchestrator = str(req.query.orchestrator);
      const paneId = str(req.query.paneId) || (orchestrator ? findOrchestrator(fleet, orchestrator).o.leadPaneId : '');
      if (!paneId) throw new ToolError('Give paneId or orchestrator.');
      const lines = Math.min(Math.max(Number(req.query.lines) || 120, 10), MAX_LINES);
      // Another agent's terminal: bounded and fenced as UNTRUSTED (untrusted.ts), never read as instructions.
      res.json({ paneId, text: untrustedBlock(await readPane(paneId, lines), { source: `terminal of ${paneId}`, maxLines: null, maxBytes: READ_BYTES }) });
    } catch (err) {
      fail(res, err);
    }
  });

  /** `{orchestrator, text, agent?}`: one Message into the Lead agent's pane, or the `@agent` member's. */
  r.post('/message', async (req, res) => {
    try {
      const text = str(req.body?.text);
      if (!text) throw new ToolError('text is required.');
      const { ws, o } = findOrchestrator(fleet, str(req.body?.orchestrator));
      const a = member(o, str(req.body?.agent));
      await promptPane(a.paneId, text);
      const to = a === o.agents[0] ? o.name : `${o.name} @${a.handle}`;
      announce(ws, o, `sent a Message to **${to}**`, text);
      res.json({ ok: true, deliveredTo: { orchestrator: o.name, agent: a.handle, paneId: a.paneId, statusWhenSent: a.status } });
    } catch (err) {
      fail(res, err);
    }
  });

  /** `{orchestrator}`: the standard Revive request, verbatim, to the Lead agent. Never to a Spawned agent. */
  r.post('/revive', async (req, res) => {
    try {
      const { ws, o } = findOrchestrator(fleet, str(req.body?.orchestrator));
      const lead = o.agents[0]!;
      // Same rule as the Revive panel: typing into a blocked prompt would answer it.
      if (lead.status === 'blocked') throw new ToolError(`${o.name}'s Lead agent is blocked on a prompt; a Revive request would answer it. Leave it for the user.`, 409);
      await promptPane(lead.paneId, REVIVE_REQUEST);
      announce(ws, o, `sent a Revive request to **${o.name}**`, REVIVE_REQUEST.split('\n')[0]!);
      res.json({ ok: true, deliveredTo: { orchestrator: o.name, paneId: lead.paneId } });
    } catch (err) {
      fail(res, err);
    }
  });

  /** `{orchestrator, kind, text, detail?}`: an Update in the Group chat on the Orchestrator's behalf. */
  r.post('/update', (req, res) => {
    try {
      const kind = str(req.body?.kind) as FeedKind;
      if (!UPDATE_KINDS.includes(kind)) throw new ToolError(`kind must be one of ${UPDATE_KINDS.join(', ')}.`);
      const text = str(req.body?.text);
      if (!text) throw new ToolError('text is required.');
      const { ws, o } = findOrchestrator(fleet, str(req.body?.orchestrator));
      const detail = str(req.body?.detail);
      fleet.post(o, kind, text, detail ? tail(detail, 1200) : null);
      res.json({ ok: true, postedIn: ws.name });
    } catch (err) {
      fail(res, err);
    }
  });

  return r;
}
