import type { Agent, AgentStatus, Orchestrator, SpawnedAgent } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import type { WorkspaceAgents } from './agent.ts';
import { linkPr, remember, requestForSession } from './ledger.ts';
import { redact } from '../redact.ts';
import { asksUser, stillRunning } from './phase.ts';
import { prInScope, refWorkspace, workspaceRepos } from './scope.ts';
import { outcomeOf } from './outcomes.ts';
import type { MirrorEscalation } from '../cloud/reattach.ts';
import { harnessLabel } from '../herdr/model.ts';
import { untrustedQuote } from '../untrusted.ts';
import { ReportDecider, routeOf, type FactKind } from './report-router.ts';
import { ReportQueue } from './report-queue.ts';

/**
 * The Workspace agent listens to every session in its Workspace — Sessions it spawned, every other Project tab, and their
 * Workers — without anyone having to report. Shephrd turns herdr's changes into short facts:
 *
 * - a lead goes idle after working (with its closing reply, and whether it is still running — a turn end is never "done")
 *   or gets blocked (not every "started working": too noisy);
 * - a Worker gets blocked, finishes, or is gone;
 * - a tab (Project) opens or closes;
 * - a PR is opened (also linked in the ledger).
 *
 * Every fact has a kind, and its kind a route (report-router.ts): what needs an answer is delivered after about a second,
 * other news after a few or at most 45, as ONE `[report]` message per Workspace (priority `later`, so it waits for your turn);
 * bookkeeping wakes nobody and reaches the agent with its next turn (report-queue.ts). Each fact also goes into local
 * memory at once. The agent answers every report with a short, plain update for you (its role says how).
 *
 * Scoped: a fact about another Workspace's tab never reaches this Workspace's agent, and a PR outside the Workspace's
 * repo (`scope.ts`) is neither linked in the ledger nor reported. A fact is scoped by the record that owns it: a tab by
 * its own id, a Worker by its Session's (`scope`), since a fleet Worker runs in a herdr worktree workspace of its own
 * (`wJ:p1` under a Session in `w2`). A ref whose herdr workspace is no Shephrd Workspace any more (closed, a worktree
 * that's gone) is stale and dropped quietly; a genuinely foreign one is warned about once per pair per `WARN_MS`.
 */

const WARN_MS = 10 * 60_000;

/**
 * A fact for the Workspace agent, also kept in memory. `scope`: the ref whose Workspace it belongs to when that isn't
 * `ref` itself (a Worker's Session). `kind` decides when the agent hears it; without one it is reported soon.
 */
export type Note = (workspaceId: string, ref: string, fact: string, scope?: string, kind?: FactKind) => void;

export function wireReports(fleet: Fleet, agents: WorkspaceAgents): Note {
  const queue = new ReportQueue({
    deliver: (workspaceId, text) => agents.get(workspaceId).report(text),
    known: (workspaceId) => fleet.state.workspaces.some((w) => w.id === workspaceId),
  });
  agents.digest = queue;
  agents.decider = new ReportDecider({
    deliver: (workspaceId, text) => agents.get(workspaceId).report(text),
    hold: (workspaceId, text) => queue.add(workspaceId, 'routine', redact(text)),
    save: (workspaceId, text) => queue.save(workspaceId, redact(text)),
  });
  const warned = new Map<string, number>();
  /** A deleted box's fact, by its tab: the tab closing next makes it the echo of that close. */
  const boxGone = new Map<string, string>();

  const note: Note = (workspaceId, ref, raw, scope = ref, kind = 'other') => {
    // Facts quote replies and commands: redact before they are queued, remembered or reported.
    const fact = redact(raw);
    const owner = refWorkspace(scope);
    if (owner && owner !== workspaceId) {
      // Another Shephrd Workspace's: a routing bug worth one line. No Workspace at all: a stale ref, nothing to say.
      if (fleet.state.workspaces.some((w) => w.id === owner)) {
        const key = `${owner}>${workspaceId}`;
        const now = Date.now();
        if (now - (warned.get(key) ?? -Infinity) >= WARN_MS) {
          warned.set(key, now);
          console.warn(`[reports] dropped a fact about ${ref} (Workspace ${owner}) routed to Workspace ${workspaceId}`);
        }
      }
      return;
    }
    remember({ kind: 'report', ref, workspaceId, text: fact });
    queue.add(workspaceId, routeOf(kind), fact);
  };

  const label = (o: Orchestrator) => (o.session ? `Session "${o.name}" (${o.session.branch}${o.session.outcome && o.session.outcome !== 'pr' ? `, outcome ${o.session.outcome}` : ''})` : `"${o.name}"`);

  fleet.on('agent-status', async (e: { orchestrator: Orchestrator; agent: Agent; from: AgentStatus; to: AgentStatus }) => {
    const o = e.orchestrator;
    if (o.level !== 'project' || e.agent.paneId !== o.leadPaneId) return;
    if (e.to === 'blocked') {
      const tail = await fleet.lastMessage(o.leadPaneId).catch(() => null);
      note(o.workspaceId, o.id, `${label(o)} [${o.id}] is blocked, waiting on a decision.${tail ? ` Last message: ${untrustedQuote(tail.slice(-400), 400)}` : ''}`, o.id, 'agent-blocked');
    } else if (e.from === 'working' && (e.to === 'idle' || e.to === 'done')) {
      const reply = await fleet.lastMessage(o.leadPaneId).catch(() => null);
      if (reply) remember({ kind: 'reply', ref: o.id, workspaceId: o.workspaceId, text: `${o.name}: ${reply}` });
      // A turn ending is not the work being done. Say which it is, so nobody calls a mid-run pause "finished".
      const running = stillRunning(o);
      // A question waits for an answer whatever else still runs; "still running" keeps quiet only while a Worker works.
      const asks = !!reply && asksUser(reply);
      const working = !!running && o.spawned.some((w) => w.status === 'working');
      const state = asks
        ? `ended a turn with a question for the user${running ? `, but is NOT done: ${running}` : ''}`
        : running
          ? `ended a turn but is NOT done: ${running}`
          : outcomeOf(requestForSession(o.session?.requestId ?? null, o.leadPaneId), o.session?.outcome) === 'pr'
            ? 'ended a turn (not necessarily done: done means its PR merged or it says the request is delivered)'
            : `ended a turn (not necessarily done: its outcome is ${outcomeOf(requestForSession(o.session?.requestId ?? null, o.leadPaneId), o.session?.outcome)}, done when it reports it delivered, not when a PR merges)`;
      note(o.workspaceId, o.id, `${label(o)} [${o.id}] ${state}.${reply ? ` It said: ${untrustedQuote(reply, 700)}` : ''}`, o.id, asks ? 'agent-asks' : working ? 'turn-ended-running' : 'turn-ended');
    }
    // "Started working" is not reported: it fires on every turn of every agent and would cost a Workspace agent turn each time.
  });

  fleet.on('worker-status', (e: { orchestrator: Orchestrator; worker: SpawnedAgent; from: AgentStatus | null; to: AgentStatus }) => {
    const o = e.orchestrator;
    const w = `${e.worker.role} worker ${e.worker.paneId} (${harnessLabel(e.worker.harness)}${e.worker.topic ? `: ${e.worker.topic.slice(0, 60)}` : ''}) of ${label(o)}`;
    // Scoped by the Session: the Worker's own pane is in a herdr workspace of its own.
    if (e.from === null) note(o.workspaceId, e.worker.paneId, `A ${w} started.`, o.id, 'worker-started');
    else if (e.to === 'blocked') note(o.workspaceId, e.worker.paneId, `The ${w} is blocked.`, o.id, 'worker-blocked');
    else if (e.from === 'working' && (e.to === 'idle' || e.to === 'done')) note(o.workspaceId, e.worker.paneId, `The ${w} ended a turn.`, o.id, 'worker-turn');
  });

  fleet.on('worker-gone', (e: { paneId: string; orchestratorId: string }) => {
    const o = fleet.orchestrators().find((x) => x.id === e.orchestratorId);
    if (!o) return;
    // The last Worker gone under a lead that isn't working: nobody is on the Session, so the agent hears it now.
    const alone = !o.spawned.length && o.agents?.[0]?.status !== 'working';
    note(o.workspaceId, e.paneId, `Worker ${e.paneId} of ${label(o)} is gone (its pane closed).`, o.id, alone ? 'workers-gone' : 'worker-gone');
  });

  fleet.on('orchestrator-added', (e: { orchestrator: Orchestrator }) => {
    const o = e.orchestrator;
    if (o.level !== 'project') return;
    note(o.workspaceId, o.id, `New ${o.session ? 'Session' : 'tab'} opened: ${label(o)} [${o.id}], ${harnessLabel(o.harness)}.`, o.id, 'session-opened');
  });

  fleet.on('orchestrator-removed', (e: { id: string; name: string; workspaceId: string }) => {
    const box = boxGone.get(e.id);
    if (box) queue.demote(e.workspaceId, box);
    boxGone.delete(e.id);
    note(e.workspaceId, e.id, `"${e.name}" [${e.id}] was closed.`, e.id, 'session-closed');
  });

  // A cloud Session's tab that Shephrd could not put back (cloud/reattach.ts `onEscalate`): a fact for the agent, never a user card.
  fleet.on('cloud-link-escalated', (e: MirrorEscalation) => {
    const o = fleet.orchestrators().find((x) => x.leadPaneId === e.paneId);
    if (!o) return;
    const fact =
      e.kind === 'deleted'
        ? `The cloud box of ${label(o)} [${o.id}] was deleted (closed, or its 24-hour limit passed). Its work is on its pushed branch or PR: close the Session.`
        : e.kind === 'cpu'
          ? `The mirror tab of ${label(o)} [${o.id}] is burning CPU on this machine. ${e.detail}`
          : `The mirror tab of ${label(o)} [${o.id}] has not reattached to its running cloud box. ${e.detail} The box and agent keep running; look into why the reattach fails.`;
    if (e.kind === 'deleted') boxGone.set(o.id, redact(fact));
    note(o.workspaceId, o.id, fact, o.id, e.kind === 'deleted' ? 'box-deleted' : 'link-escalated');
  });

  fleet.on('pr-opened', async (e: { orchestrator: Orchestrator; paneId: string; url: string }) => {
    const o = e.orchestrator;
    const root = fleet.state.workspaces.find((w) => w.id === o.workspaceId)?.root ?? null;
    if (!prInScope(e.url, await workspaceRepos(root))) return;
    const req = requestForSession(o.session?.requestId ?? null, o.leadPaneId);
    if (req) linkPr(req, e.url, null);
    note(o.workspaceId, e.url, `${label(o)} opened ${e.url}${req ? ` (request ${req.id})` : ''}.`, undefined, 'pr-opened');
  });

  return note;
}
